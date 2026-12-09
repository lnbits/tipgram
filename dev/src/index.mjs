import * as host from 'lnbits:extension/host'
import * as crypto from 'lnbits:extension/nostr'
import {listCurrencies, rate} from 'lnbits:extension/utils-currencies'
import * as lightning from 'lnbits:extension/utils-lightning'
import {
  runWalletCommand,
  isBanned,
  markInvoicePaid,
  maintainPayments,
  acknowledgeTipReceipt,
  rememberRelay
} from './wallets.mjs'
import {
  cleanProfile,
  emptyProfile,
  listUsers,
  indexLegacyWallets,
  registerManualUser,
  prepareLookup,
  receiveProfile,
  seedBlocked
} from './profiles.mjs'
import {
  acceptEnvelope,
  finishEnvelope,
  retryEnvelope,
  cleanEnvelopes
} from './envelopes.mjs'
import {
  deleteSchedule,
  listSchedules,
  setSchedule
} from 'lnbits:extension/scheduler'
import {
  hexKey,
  relayUrl,
  single,
  eventShape,
  parseCommand,
  helpText,
  nostrPubkey,
  nostrSecret,
  quoteText,
  openGift,
  verified,
  acceptTicket,
  groupReplyTags,
  directRecipients,
  roomAddress
} from './protocol.mjs'

const json = JSON.stringify
const now = () => Number(host.now().timestamp)
const ok = data => json({ok: true, data})
const fail = error => json({ok: false, error})
const WINDOW = 900
const MAX_RELAYS = 16
const MAX_PENDING = 24
const MAX_CACHED = 256
const encode = value => crypto.encodeNip19({prefix: 'npub', value}).encoded
const walletApi = {host, lightning, encode, listCurrencies, rate}
const eventJson = event => ({eventJson: json(event)})

const savedBotRows = new WeakMap()

function readBot(create = false) {
  const page = host.storageGetPaginated({
    table: 'bots',
    filtersJson: '{}',
    search: '',
    searchFields: [],
    sortBy: 'id',
    descending: false,
    limit: 1,
    offset: 0
  })
  const row = JSON.parse(page.rowsJson)[0]
  if (row) {
    const bot = JSON.parse(row.value_json)
    bot.id = row.id
    if (row.groups_json) bot.groups = JSON.parse(row.groups_json)
    if (row.sockets_json) bot.sockets = JSON.parse(row.sockets_json)
    savedBotRows.set(bot, row)
    if (!bot.sharedRelaySockets) {
      // LNbits closes extension sockets on upgrade. Rebuild only transport state.
      bot.sockets = {}
      delete bot.groupReader
      delete bot.groupClosing
      delete bot.groupCursor
      delete bot.groupReadsLeft
      delete bot.closeOnRotate
      bot.sharedRelaySockets = true
      save(bot)
    }
    // Older room/group replies recorded one origin. Older DMs recorded none.
    for (const item of bot.outgoing) {
      if (!item.delivery)
        item.delivery = item.origin ? {[item.origin]: false} : {}
    }
    return bot
  }
  if (!create) return null
  const {publicKey: pub, privateKey: secret} = crypto.generateKeypair()
  const npub = crypto.encodeNip19({prefix: 'npub', value: pub}).encoded
  const bot = {
    id: pub,
    pub,
    secret,
    npub,
    running: false,
    since: 0,
    relays: ['wss://relay.nostr.com'],
    splitJobs: true,
    relayJobsSynced: true,
    sharedRelaySockets: true,
    rooms: [],
    sockets: {},
    groups: {},
    retired: [],
    inbox: [],
    outgoing: [],
    seen: {},
    wraps: {},
    cursor: 0,
    advertisement: null
  }
  advertise(bot)
  save(bot)
  return bot
}

function save(bot) {
  // Keep group tickets and socket state in separate columns. A relay ACK
  // should only write transport changes, even with 32 group tickets stored.
  const {groups, sockets, ...config} = bot
  const previous = savedBotRows.get(bot)
  const value_json = json(config)
  const groups_json = json(groups)
  const sockets_json = json(sockets)
  const data = {id: bot.id, value_json}
  if (previous?.groups_json !== groups_json) data.groups_json = groups_json
  if (previous?.sockets_json !== sockets_json) data.sockets_json = sockets_json
  if (
    previous?.value_json === value_json &&
    data.groups_json === undefined &&
    data.sockets_json === undefined
  )
    return
  host.storageSet({table: 'bots', dataJson: json(data)})
  savedBotRows.set(bot, {value_json, groups_json, sockets_json})
}

// Keep ciphertext outside the frequently updated bot record. A fixed set of
// owner-specific slots bounds disk usage even if a host call is interrupted.
function storeMessage(bot, queue, event) {
  const entries = bot[queue]
  const used = new Set(entries.map(item => item.slot))
  let slot = 0
  while (used.has(slot)) slot++
  const id = bot.id + ':' + queue + ':' + slot
  host.storageSet({
    table: 'messages',
    dataJson: json({id, value_json: json(event)})
  })
  return {slot, id: event.id}
}

function readMessage(bot, queue, item) {
  const id = bot.id + ':' + queue + ':' + item.slot
  const row = host.storageGet({table: 'messages', id}).dataJson
  if (!row) return null
  const event = JSON.parse(JSON.parse(row).value_json)
  return event.id === item.id ? event : null
}

function state(bot) {
  const retries = relayRetries(bot)
  return {
    npub: bot.npub,
    profile: bot.profile || emptyProfile,
    profilePending: bot.publishTo?.length || 0,
    running: bot.running,
    relays: bot.relays,
    relayLimit: MAX_RELAYS,
    rooms: bot.rooms,
    banned: (bot.banned || []).map(encode),
    connected: bot.relays.filter(
      url => bot.sockets[url]?.id && (!retries[url]?.at || retries[url].group)
    ),
    nextRetry: Object.fromEntries(
      Object.entries(retries)
        .filter(([, retry]) => retry.at)
        .map(([url, retry]) => [url, retry.at])
    ),
    groups: Object.entries(bot.groups).map(([pubkey, group]) => ({
      pubkey,
      name: group.profile?.name || null,
      subscribed: group.subscribed !== false,
      epoch: group.epoch,
      conflict: !!group.conflict
    }))
  }
}

export function getState() {
  const bot = readBot(true)
  closeRetiredSockets(bot)
  if (!bot.relayJobsSynced || (!bot.splitJobs && bot.relays.length)) {
    prune(bot, now())
    schedule(bot, bot.running)
  }
  if (
    !bot.running &&
    bot.profileJob &&
    !hasMetadataWork(bot) &&
    !Object.keys(bot.sockets).length
  )
    scheduleProfile(bot, false)
  return ok(state(bot))
}

export function getUsers(input) {
  const {
    offset = 0,
    limit = 20,
    search = '',
    blockedOnly = false
  } = JSON.parse(input)
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 32 ||
    typeof search !== 'string' ||
    search.length > 200 ||
    typeof blockedOnly !== 'boolean'
  )
    return fail('Invalid user list filter or page.')
  const bot = readBot(true)
  if ((bot.banCursor || 0) < (bot.banned || []).length) {
    const more = seedBlocked(host, bot, encode)
    save(bot)
    if (more) return ok({users: [], next: offset})
  }
  if (!bot.directoryReady) {
    bot.directoryReady = indexLegacyWallets(host, bot, encode)
    save(bot)
    if (!bot.directoryReady) return ok({users: [], next: offset})
  }
  return ok(
    listUsers(host, bot, {
      offset,
      limit,
      search: search.trim().toLowerCase(),
      blockedOnly
    })
  )
}

export function blockUser(input) {
  const {npub, blocked} = JSON.parse(input)
  const pub =
    typeof npub === 'string' && /^npub1/i.test(npub) && nostrPubkey(npub)
  if (!pub || typeof blocked !== 'boolean')
    return fail('Enter a valid user npub.')
  const bot = readBot(true)
  if (blocked) registerManualUser(host, bot, pub, encode)
  const previous = bot.banned || []
  bot.banned = blocked
    ? [...new Set([...previous, pub])]
    : previous.filter(key => key !== pub)
  bot.banCursor = 0
  save(bot)
  if (blocked && bot.relays.length) startMetadata(bot)
  return ok(state(bot))
}

export function exportBotKey() {
  const bot = readBot()
  if (!bot) return fail('Open Bot identity to create your bot first.')
  return ok({
    nsec: crypto.encodeNip19({prefix: 'nsec', value: bot.secret}).encoded
  })
}

export function setGroupSubscription(input) {
  const {pubkey, subscribed} = JSON.parse(input)
  const bot = readBot()
  if (
    !hexKey.test(pubkey) ||
    typeof subscribed !== 'boolean' ||
    !bot?.groups[pubkey]
  )
    return fail('Choose an existing private group.')
  const group = bot.groups[pubkey]
  if ((group.subscribed !== false) === subscribed) return ok(state(bot))
  group.subscribed = subscribed
  if (subscribed) group.resumedAt = now()
  else {
    for (const item of bot.outgoing) if (item.group === pubkey) item.expires = 0
  }
  save(bot)
  syncConnectedGroups(bot)
  return ok(state(bot))
}

const profileJob = 'maintain-profiles'

function setJob(bot, handler, enabled, relay, existingId) {
  setSchedule({
    id:
      handler === 'maintain' ? existingId : 'tipgram-' + bot.id + '-' + handler,
    handler,
    enabled,
    scope: 'user',
    payloadJson: json(relay ? {relay} : {}),
    timezone: 'UTC',
    cronExpression: handler === profileJob ? '*/5 * * * *' : '* * * * *'
  })
}

function syncRelayJobs(bot, running) {
  // Read the scheduler's actual rows so an interrupted update can be retried.
  const page = listSchedules({scope: 'user', limit: 100, offset: 0})
  const jobs = JSON.parse(page.schedulesJson)
    .filter(job => job.handler === 'maintain')
    .map(job => ({...job, relay: JSON.parse(job.payload_json).relay}))
  let legacy = jobs.find(job => !job.relay && job.id === 'tipgram-' + bot.id)
  const desired = bot.relays.map(relay => {
    let job = jobs.find(row => row.relay === relay)
    if (!job && legacy) {
      job = legacy
      legacy = null
    }
    return {relay, job}
  })
  // Paused jobs also count against the approved limit. Remove obsolete rows
  // before creating replacements, and keep the IDs of all retained relays.
  for (const job of jobs) {
    if (desired.some(item => item.job === job)) continue
    if (job.enabled) setJob(bot, 'maintain', false, job.relay, job.id)
    deleteSchedule({id: job.id, scope: 'user'})
  }
  for (const {relay, job} of desired) {
    if (job?.relay === relay && job.enabled === running) continue
    setJob(bot, 'maintain', running, relay, job?.id)
  }
  bot.relayJobsSynced = true
}

function hasMetadataWork(bot) {
  return !!(bot.publishTo?.length || bot.lookup?.relays.length)
}

function scheduleProfile(bot, enabled) {
  setJob(bot, profileJob, enabled)
  bot.profileJob = enabled
  save(bot)
}

function schedule(bot, running) {
  syncRelayJobs(bot, running)
  for (const handler of ['retry-messages', 'check-payments'])
    setJob(bot, handler, running)
  setJob(bot, profileJob, running || hasMetadataWork(bot))
  bot.profileJob = running || hasMetadataWork(bot)
  bot.splitJobs = true
  save(bot)
}

function sign(bot, event) {
  return JSON.parse(
    crypto.signEvent({...eventJson(event), privateKey: bot.secret}).eventJson
  )
}

function wrap(bot, event, recipient) {
  return JSON.parse(
    crypto.giftWrap({...eventJson(event), privateKey: bot.secret, recipient})
      .eventJson
  )
}

function advertise(bot) {
  const ts = Math.max(now(), (bot.advertisement?.created_at || 0) + 1)
  bot.advertisement = sign(bot, {
    kind: 10050,
    created_at: ts,
    tags: bot.relays.map(url => ['relay', url]),
    content: ''
  })
}

export function saveSettings(input) {
  const bot = readBot(true)
  const settings = JSON.parse(input)
  if ('resetRetry' in settings) {
    const url = relayUrl(settings.resetRetry)
    if (!bot.relays.includes(url)) return fail('Choose a configured relay.')
    const retries = relayRetries(bot)
    if (retries[url]) {
      retries[url] = {...retries[url], at: now() + 60, minutes: 0}
      saveRetries(bot, retries)
    }
    return ok(state(bot))
  }
  const {rooms = bot.rooms, banned, profile, nsec, relay} = settings
  let {relays = bot.relays} = settings
  // Apply single-row edits to the stored list, including edits from another tab.
  if (relay !== undefined) {
    const url = relayUrl(relay?.url)
    if (
      !url ||
      typeof relay.enabled !== 'boolean' ||
      settings.relays !== undefined
    )
      return fail('Choose a valid wss:// relay URL to add or remove.')
    if (relay.enabled && bot.relays.includes(url))
      return fail('This relay is already configured.')
    relays = relay.enabled
      ? [...bot.relays, url]
      : bot.relays.filter(item => item !== url)
  }
  if (
    !Array.isArray(relays) ||
    relays.length > MAX_RELAYS ||
    !relays.every(relayUrl)
  )
    return fail(
      `Enter up to ${MAX_RELAYS} wss:// relay URLs (up to 128 characters each).`
    )
  if (!Array.isArray(rooms) || rooms.length > 16 || !rooms.every(roomAddress))
    return fail(
      'Enter up to 16 public room addresses in the form 34550:<owner hex>:<room>.'
    )
  const nextProfile =
    profile === undefined ? bot.profile : cleanProfile(profile)
  if (profile !== undefined && !nextProfile)
    return fail(
      'Enter a name of up to 120 characters, a description of up to 2,000 characters, and an HTTP or HTTPS picture URL.'
    )
  const secret =
    nsec === undefined || nsec === '' ? bot.secret : nostrSecret(nsec)
  if (!secret) return fail('Enter a valid nsec private key.')
  if (banned !== undefined) {
    if (
      !Array.isArray(banned) ||
      !banned.every(
        value =>
          typeof value === 'string' &&
          /^npub1/i.test(value) &&
          nostrPubkey(value)
      )
    )
      return fail('Enter one valid npub per line in Blocked users.')
    bot.banned = [...new Set(banned.map(nostrPubkey))]
    bot.banCursor = 0
  }
  const nextRelays = [...new Set(relays.map(relayUrl))]
  const previousRelays = bot.relays
  const changedKey = secret !== bot.secret
  if (changedKey) {
    const pub = crypto.getPublicKey({privateKey: secret}).publicKey
    retireSockets(bot, [])
    Object.assign(bot, {
      pub,
      npub: encode(pub),
      secret,
      since: now(),
      groups: {},
      retired: [],
      inbox: [],
      outgoing: [],
      wraps: {},
      seen: {},
      inboxGeneration: (bot.inboxGeneration || 0) + 1,
      decrypting: false,
      lookup: null,
      advertisement: null,
      profileEvent: null
    })
  }
  bot.relays = nextRelays
  const relaysChanged = json(nextRelays) !== json(previousRelays)
  if (relaysChanged) bot.relayJobsSynced = false
  if (changedKey || relaysChanged) advertise(bot)
  if (
    nextProfile &&
    (json(nextProfile) !== json(bot.profile) || !bot.profileEvent)
  ) {
    bot.profile = nextProfile
    bot.profileEvent = sign(bot, {
      kind: 0,
      created_at: Math.max(now(), (bot.profileEvent?.created_at || 0) + 1),
      content: json(nextProfile),
      tags: []
    })
    bot.publishTo = [...nextRelays]
  } else if (bot.profileEvent) {
    bot.publishTo = nextRelays.filter(
      url => !previousRelays.includes(url) || bot.publishTo?.includes(url)
    )
  }
  if (bot.lookup)
    bot.lookup.relays = bot.lookup.relays.filter(url =>
      nextRelays.includes(url)
    )
  const removedRooms = bot.rooms.length > 0 && rooms.length === 0
  bot.rooms = [...new Set(rooms)]
  for (const item of bot.outgoing) {
    if (item.room && !bot.rooms.includes(item.room)) item.expires = 0
    for (const url of Object.keys(item.delivery))
      if (!bot.relays.includes(url)) delete item.delivery[url]
  }
  if (!nextRelays.length && (relaysChanged || bot.running)) {
    stopBot(bot)
    return ok(state(bot))
  }
  if (relaysChanged) retireSockets(bot, nextRelays)
  prune(bot, now())
  bot.inbox = bot.inbox.filter(item => bot.relays.includes(item.origin))
  save(bot)
  if (!bot.relayJobsSynced) {
    syncRelayJobs(bot, bot.running)
    save(bot)
  }
  closeRetiredSockets(bot)
  if (bot.running) refresh(bot, removedRooms)
  if (
    bot.relays.length &&
    (bot.publishTo?.length || bot.banned?.length || changedKey || relaysChanged)
  )
    startMetadata(bot)
  return ok(state(bot))
}

function queueSocketClose(id) {
  host.storageSet({
    table: 'relay_sessions',
    dataJson: json({id, closing: true, value_json: ''})
  })
}

function retireSockets(bot, keepRelays) {
  const retries = relayRetries(bot)
  for (const url of Object.keys(retries)) {
    if (!keepRelays.includes(url)) delete retries[url]
  }
  saveRetries(bot, retries)
  for (const [url, socket] of Object.entries(bot.sockets)) {
    if (keepRelays.includes(url)) continue
    if (socket.id) queueSocketClose(socket.id)
    if (socket.reader?.id) queueSocketClose(socket.reader.id)
    delete bot.sockets[url]
  }
}

function closeRetiredSockets(bot) {
  // Resume any closes queued by releases before 0.4.6.
  if (bot.closeOnRotate?.length) {
    for (const id of bot.closeOnRotate) queueSocketClose(id)
    delete bot.closeOnRotate
    save(bot)
  }
  const page = host.storageGetPaginated({
    table: 'relay_sessions',
    filtersJson: json({closing: true}),
    search: '',
    searchFields: [],
    sortBy: 'id',
    descending: false,
    limit: MAX_RELAYS * 2,
    offset: 0
  })
  for (const {id} of JSON.parse(page.rowsJson)) {
    // A disconnected socket can reject the close. Continue with the next
    // pending ID on a retry without rewriting the whole bot for each attempt.
    host.storageDelete({table: 'relay_sessions', id})
    host.websocketClose({connectionId: id})
  }
}

function closeSocket(bot, url) {
  const id = bot.sockets[url]?.id
  forgetSocket(bot, url)
  save(bot)
  if (id) host.websocketClose({connectionId: id})
}

export function setRunning(input) {
  const {running} = JSON.parse(input)
  if (typeof running !== 'boolean') return fail('Choose Start or Stop.')
  const bot = readBot(true)
  if (running && !bot.relays.length)
    return fail('Save at least one relay first.')
  if (running) {
    if (!bot.running) {
      bot.since = now()
      for (const socket of Object.values(bot.sockets)) socket.resubscribe = true
    }
    bot.running = true
    bot.relayJobsSynced = false
    save(bot)
    schedule(bot, true)
    connectRelay(bot, bot.relays[0])
  } else {
    stopBot(bot)
  }
  return ok(state(bot))
}

function stopBot(bot) {
  if (bot.running) bot.inboxGeneration = (bot.inboxGeneration || 0) + 1
  bot.running = false
  bot.relayJobsSynced = false
  bot.inbox = []
  for (const item of bot.outgoing) item.expires = 0
  prune(bot, now())
  retireSockets(bot, [])
  save(bot)
  schedule(bot, false)
  closeRetiredSockets(bot)
}

function send(socket, message) {
  host.websocketSend({connectionId: socket.id, text: json(message)})
}

function subscribe(bot, url) {
  const socket = bot.sockets[url]
  if (!socket?.id || !bot.relays.includes(url)) return
  if (!bot.running) return
  // A still-current personal invitation may be older than the command window.
  send(socket, ['REQ', 'chat', {kinds: [1059], '#p': [bot.pub], limit: 64}])
  if (bot.rooms.length)
    send(socket, [
      'REQ',
      'rooms',
      {
        kinds: [9],
        '#a': bot.rooms,
        since: Math.max(bot.since, now() - WINDOW),
        limit: 64
      }
    ])
}

function isActiveGroup(group) {
  return group && group.subscribed !== false && !group.conflict
}

function activeGroups(bot) {
  return Object.entries(bot.groups).filter(([, group]) => isActiveGroup(group))
}

function subscribeGroup(socket, key, since = now() - 3 * 86400) {
  // The epoch pubkey is also the subscription ID (64 characters, NIP-01).
  send(socket, [
    'REQ',
    key,
    {
      kinds: [1059],
      '#p': [key],
      since,
      limit: 100
    }
  ])
}

function subscribeGroupProfiles(socket, groups) {
  if (groups.length) {
    // Relays can silently omit private messages from mixed public/private REQs.
    send(socket, [
      'REQ',
      'group-profiles',
      {
        kinds: [0],
        authors: groups.map(([pub]) => pub),
        limit: groups.length
      }
    ])
  } else send(socket, ['CLOSE', 'group-profiles'])
}

// A relay job only needs its own subscriptions and authentication state.
const relaySessions = new WeakMap()

function readRelaySession(bot, url) {
  const socket = bot.sockets[url]
  const cached = relaySessions.get(socket)
  if (cached) return cached
  const data = host.storageGet({
    table: 'relay_sessions',
    id: socket.id
  }).dataJson
  const row = data && JSON.parse(data)
  // Older releases kept these fields in the bot row until the socket reopened.
  const session = row?.value_json
    ? JSON.parse(row.value_json)
    : {
        groups: socket.groups || {},
        authKeys: socket.authKeys || {},
        challenge: socket.challenge
      }
  relaySessions.set(socket, session)
  return session
}

function saveRelaySession(bot, url, session) {
  host.storageSet({
    table: 'relay_sessions',
    dataJson: json({
      id: bot.sockets[url].id,
      value_json: json(session)
    })
  })
}

function forgetSocket(bot, url) {
  const reader = bot.sockets[url]?.reader
  if (reader) retireGroupReader(bot, url)
  const id = bot.sockets[url]?.id
  if (id) host.storageDelete({table: 'relay_sessions', id})
  delete bot.sockets[url]
}

function retireGroupReader(bot, url) {
  const socket = bot.sockets[url]
  if (socket.reader.id) queueSocketClose(socket.reader.id)
  delete socket.reader
  const retries = relayRetries(bot)
  if (retries[url]?.group) {
    delete retries[url]
    saveRetries(bot, retries)
  }
}

function syncGroups(bot, url) {
  if (!bot.running) return
  const socket = bot.sockets[url]
  const groups = activeGroups(bot)
  const wanted = new Set(groups.map(([, group]) => group.key))
  const session = readRelaySession(bot, url)
  const subscriptions = session.groups
  if (socket.reader && !wanted.has(socket.reader.key)) {
    retireGroupReader(bot, url)
    save(bot)
  }
  let changed = false
  for (const key of Object.keys(subscriptions)) {
    if (wanted.has(key)) continue
    send(socket, ['CLOSE', key])
    delete subscriptions[key]
    delete session.authKeys[key]
    changed = true
  }
  if (!socket.reader) {
    const key = [...wanted].find(key => session.authKeys[key] === 'separate')
    if (key) {
      socket.reader = {key}
      save(bot)
    }
  }
  const since = now() - 3 * 86400
  for (const key of wanted) {
    if (
      subscriptions[key] ||
      session.authKeys[key] === 'separate' ||
      socket.reader?.key === key
    )
      continue
    subscribeGroup(socket, key, since)
    subscriptions[key] = true
    changed = true
  }
  if (changed) {
    subscribeGroupProfiles(socket, groups)
    saveRelaySession(bot, url, session)
  }
  authenticateNext(bot, url)
}

function syncConnectedGroups(bot, origin) {
  if (bot.sockets[origin]?.id) syncGroups(bot, origin)
  // Large relay lists already have a separate minute job for each relay.
  // Leave their remaining subscriptions to those jobs.
  if (bot.relays.length > 3) return
  for (const url of bot.relays)
    if (url !== origin && bot.sockets[url]?.id) syncGroups(bot, url)
}

// Send one proof per callback. The relay's OK drives the next key so large
// memberships don't use one invocation's entire WASM fuel allowance.
function authenticateNext(bot, url) {
  const socket = bot.sockets[url]
  const session = readRelaySession(bot, url)
  if (!session.challenge) return
  const auth = session.authKeys
  const keys = [
    bot.pub,
    ...Object.keys(session.groups).filter(key => key !== socket.reader?.key)
  ]
  const clock = now()
  const key =
    keys.find(key => !auth[key]) ||
    keys.find(key => auth[key]?.retryAt <= clock)
  if (!key) return
  const secret =
    key === bot.pub
      ? bot.secret
      : activeGroups(bot).find(([, group]) => group.key === key)?.[1].secret
  if (!secret) return
  const event = relayAuth(url, session.challenge, secret)
  auth[key] = {id: event.id, retryAt: clock + 60}
  saveRelaySession(bot, url, session)
  send(socket, ['AUTH', event])
}

function relayAuth(url, challenge, secret) {
  const {eventJson} = crypto.buildAuthEvent({relay: url, challenge})
  return JSON.parse(crypto.signEvent({eventJson, privateKey: secret}).eventJson)
}

function handleAuthResult(bot, url, id, accepted, reason) {
  const socket = bot.sockets[url]
  const session = readRelaySession(bot, url)
  const key = Object.keys(session.authKeys).find(
    key => session.authKeys[key]?.id === id
  )
  if (!key) return false
  if (accepted) {
    session.authKeys[key] = true
    if (key === bot.pub) {
      delete socket.resubscribe
      subscribe(bot, url)
      if (bot.running) {
        send(socket, ['EVENT', bot.advertisement])
        if (Object.keys(session.groups).length)
          subscribeGroupProfiles(socket, activeGroups(bot))
      }
      sendMetadata(bot, url, true)
    } else {
      session.groups[key] = true
      subscribeGroup(socket, key)
    }
    saveRelaySession(bot, url, session)
  }
  if (!accepted) {
    const identity = key === bot.pub ? 'bot' : 'group'
    logRelayFailure(url, identity + ' authentication rejected', reason)
    if (
      key !== bot.pub &&
      session.authKeys[bot.pub] === true &&
      typeof reason === 'string' &&
      /^(?:error:\s*)?already authenticated[.!]?$/i.test(
        reason.split(/[\r\n]/, 1)[0].trim()
      )
    ) {
      session.authKeys[key] = 'separate'
      session.groups[key] = false
      saveRelaySession(bot, url, session)
      if (!socket.reader) {
        socket.reader = {key}
        save(bot)
      }
      send(socket, ['CLOSE', key])
    }
  }
  authenticateNext(bot, url)
  if (accepted) save(bot)
  return true
}

function sendMetadata(bot, url, force = false) {
  const socket = bot.sockets[url]
  if (!socket?.id || !bot.relays.includes(url)) return
  if (bot.profileEvent && bot.publishTo?.includes(url))
    send(socket, ['EVENT', bot.profileEvent])
  const lookup = bot.lookup
  const sub = lookup?.relays.includes(url) ? lookup.id : null
  if (socket.lookup && socket.lookup !== sub)
    send(socket, ['CLOSE', socket.lookup])
  if (sub && (force || socket.lookup !== sub))
    send(socket, [
      'REQ',
      sub,
      ...lookup.authors.map(author => ({
        kinds: [0],
        authors: [author],
        limit: 1
      }))
    ])
  if ((socket.lookup || null) !== sub) {
    socket.lookup = sub
    save(bot)
  }
}

function startMetadata(bot) {
  if (!bot.running && !bot.profileJob) scheduleProfile(bot, true)
  seedBlocked(host, bot, encode)
  prepareLookup(host, bot, now())
  save(bot)
  if (!bot.running) return
  for (const url of bot.relays) sendMetadata(bot, url)
}

// When chat is stopped, open a personal connection only long enough to finish
// the operator's metadata request. Chat subscriptions are enabled by Start bot.
function maintainStopped(bot) {
  const pending = bot.relays.filter(
    url => bot.publishTo?.includes(url) || bot.lookup?.relays.includes(url)
  )
  for (const url of Object.keys(bot.sockets))
    if (!pending.includes(url)) closeSocket(bot, url)
  if (!pending.length) return
  const url = pending[(bot.metaCursor || 0) % pending.length]
  bot.metaCursor = (bot.metaCursor || 0) + 1
  save(bot)
  const id = openRelaySocket(bot, url)
  if (!id) return
  if (id !== bot.sockets[url]?.id) {
    forgetSocket(bot, url)
    bot.sockets[url] = {id}
    save(bot)
  }
  sendMetadata(bot, url, true)
}

function refresh(bot, removedRooms) {
  for (const url of bot.relays) {
    if (!bot.sockets[url]?.id) continue
    if (removedRooms) send(bot.sockets[url], ['CLOSE', 'rooms'])
    subscribe(bot, url)
    send(bot.sockets[url], ['EVENT', bot.advertisement])
  }
}

function deliver(bot, url, entries = bot.outgoing) {
  const socket = bot.sockets[url]
  if (!socket?.id || !bot.relays.includes(url)) return
  const clock = now()
  const pending = entries.filter(
    item => item.expires > clock && item.delivery[url] === false
  )
  let batch = pending
  if (pending.length > 3) {
    const start = (socket.nextDelivery || 0) % pending.length
    batch = [0, 1, 2].map(offset => pending[(start + offset) % pending.length])
    socket.nextDelivery = (start + batch.length) % pending.length
    save(bot)
  }
  for (const item of batch) publishCached(bot, url, item)
}

function deliverySocket(bot, url, item) {
  const socket = bot.sockets[url]
  const reader = socket?.reader
  if (reader && item.group && bot.groups[item.group]?.key === reader.key)
    return reader.authenticated ? reader : null
  return socket
}

function publishCached(bot, url, item) {
  const socket = deliverySocket(bot, url, item)
  if (!socket?.id) return
  if (item.recipient && isBanned(bot, item.recipient)) return
  const event = readMessage(bot, 'outgoing', item)
  if (event) send(socket, ['EVENT', event])
}

function logRelayFailure(url, operation, reason) {
  // Relay text is untrusted. Keep protocol diagnostics on one line and
  // strip credentials, encoded events and keys before writing the server log.
  const detail =
    typeof reason === 'string'
      ? reason
          .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
          .replace(/(?:wss?|https?):\/\/\S+/gi, '[URL]')
          .replace(
            /(?:bearer\s+|(?:token|secret|password|authorization|api[-_ ]?key)\s*[:=]\s*)\S+/gi,
            '[redacted]'
          )
          .replace(/[a-z0-9+/_=-]{32,}/gi, '[redacted]')
          .trim()
          .slice(0, 160)
      : ''
  const [origin, ...path] = url.slice(6).split('/')
  const endpoint =
    'wss://' +
    [
      origin,
      ...path.map(part => (part.length >= 32 ? '[redacted]' : part))
    ].join('/')
  host.log({
    level: 'warning',
    message: endpoint + ' ' + operation + (detail ? ': ' + detail : '')
  })
}

function logRecovery(step) {
  host.log({level: 'debug', message: 'Relay recovery ' + step})
}

function relayRetries(bot) {
  const data = host.storageGet({
    table: 'relay_sessions',
    id: 'retry:' + bot.id
  }).dataJson
  return data ? JSON.parse(JSON.parse(data).value_json) : {}
}

function saveRetries(bot, retries) {
  const id = 'retry:' + bot.id
  if (Object.keys(retries).length)
    host.storageSet({
      table: 'relay_sessions',
      dataJson: json({id, value_json: json(retries)})
    })
  else host.storageDelete({table: 'relay_sessions', id})
}

// Host errors trap the invocation. Save the retry time before attempting I/O.
function openRelaySocket(bot, url, group = false, scheduledAt) {
  const retries = relayRetries(bot)
  const last = retries[url]
  const clock = now()
  const checkingPrimary = !group && last?.group && bot.sockets[url]?.reader
  if (last?.at > clock && !checkingPrimary) return null
  const minutes = Math.min(10, (last?.group === group ? last.minutes : 0) + 1)
  // A cron run may start a few seconds late. Base its next check on the
  // scheduled minute so small timing changes don't skip an extra tick.
  const start =
    Number.isSafeInteger(scheduledAt) &&
    scheduledAt <= clock &&
    clock - scheduledAt < 60
      ? scheduledAt
      : clock
  retries[url] = {at: start + minutes * 60, minutes, group}
  saveRetries(bot, retries)
  const name = group ? 'group:' + bot.sockets[url].id : url
  logRecovery((group ? 'open group relay=' : 'open relay=') + url.split('/')[2])
  const {connectionId} = host.websocketOpen({url, name})
  // Checking the primary must preserve a pending retry for the group socket.
  if (checkingPrimary && connectionId === bot.sockets[url].id)
    retries[url] = last
  // An immediate protocol refusal after a successful handshake is still a
  // consecutive rate limit. A healthy subsequent check clears this history.
  else if (!group && last?.limited && last.at) retries[url] = {...last, at: 0}
  else delete retries[url]
  saveRetries(bot, retries)
  return connectionId
}

function connectRelay(bot, url, scheduledAt) {
  const relay = url.split('/')[2]
  logRecovery('prepare relay=' + relay)
  for (const active of Object.keys(bot.sockets)) {
    if (!bot.relays.includes(active)) closeSocket(bot, active)
  }
  const id = openRelaySocket(bot, url, false, scheduledAt)
  if (!id) return
  let socket = bot.sockets[url]
  if (id !== socket?.id) {
    forgetSocket(bot, url)
    socket = bot.sockets[url] = {id, resubscribe: true}
  }
  if (socket.resubscribe) {
    logRecovery('subscribe relay=' + relay)
    delete socket.resubscribe
    save(bot)
    subscribe(bot, url)
    send(socket, ['EVENT', bot.advertisement])
  }
  logRecovery(
    'sync groups relay=' + relay + ' groups=' + Object.keys(bot.groups).length
  )
  syncGroups(bot, url)
  const reader = socket.reader
  if (reader) {
    const readerId = openRelaySocket(bot, url, true, scheduledAt)
    if (readerId && readerId !== reader.id) {
      socket.reader = {key: reader.key, id: readerId}
      save(bot)
      subscribeGroup(socket.reader, reader.key)
    }
  }
}

function prune(bot, clock) {
  // Bound host calls after a long shutdown. Expired rows are never served.
  let deleted = 0
  bot.outgoing = bot.outgoing.filter(item => {
    if (item.expires > clock || deleted >= 8) return true
    host.storageDelete({
      table: 'messages',
      id: bot.id + ':outgoing:' + item.slot
    })
    deleted++
    return false
  })
  bot.inbox = bot.inbox.filter(item => item.received + WINDOW > clock)
  for (const entries of [bot.seen, bot.wraps])
    for (const [id, expires] of Object.entries(entries))
      if (expires <= clock) delete entries[id]
}

// Each scheduled export gets its own WASM fuel allowance and the same owner lock.
export function maintain(input) {
  logRecovery('load bot')
  const bot = readBot()
  if (bot?.running) {
    logRecovery('close retired sockets')
    closeRetiredSockets(bot)
    const {data, scheduleId, scheduledAt} = JSON.parse(input)
    const relay = data?.relay
    if (bot.relays.includes(relay)) connectRelay(bot, relay, scheduledAt)
    else if (
      !relay &&
      scheduleId === 'tipgram-' + bot.id &&
      !bot.relayJobsSynced &&
      bot.relays.length
    ) {
      // Only an authenticated request can replace legacy schedules. Keep
      // recovery running until the operator first opens the upgraded bot.
      const index = (bot.cursor || 0) % bot.relays.length
      bot.cursor = index + 1
      save(bot)
      connectRelay(bot, bot.relays[index], scheduledAt)
    }
  }
  return ok({})
}

export function retryMessages() {
  const bot = readBot()
  if (!bot?.running) return ok({})
  const clock = now()
  const pending = bot.outgoing.flatMap(item =>
    Object.keys(item.delivery)
      .filter(
        url =>
          item.expires > clock &&
          item.delivery[url] === false &&
          deliverySocket(bot, url, item)?.id &&
          !(item.retries?.[url]?.after > clock)
      )
      .map(url => ({item, url}))
  )
  // Alternate inbound and outbound, and advance before potentially trapping.
  if (pending.length && !bot.retryIncoming) {
    const i = (bot.retryCursor || 0) % pending.length
    const {item, url} = pending[i]
    item.retries ||= {}
    const attempts = (item.retries[url]?.attempts || 0) + 1
    item.retries[url] = {attempts, after: clock + 60 * 2 ** (attempts - 1)}
    if (attempts >= 4) item.delivery[url] = 'failed'
    bot.retryIncoming = true
    bot.retryCursor = i + 1
    save(bot)
    publishCached(bot, url, item)
    return ok({})
  }
  if (bot.retryIncoming) {
    bot.retryIncoming = false
    save(bot)
  }
  // Drain one old-format inbox entry per run after upgrading from 0.3.0.
  const legacy = bot.inbox[0]
  if (legacy) {
    bot.inbox.shift()
    // Older versions saved bodies in numbered slots. Record the new retry
    // receipt before removing the legacy pointer so upgrades can resume.
    if (
      legacy.received + WINDOW > clock &&
      bot.relays.includes(legacy.origin)
    ) {
      const event = readMessage(bot, 'inbox', legacy)
      if (event) {
        const row = acceptEnvelope(
          host,
          bot,
          event,
          legacy.origin,
          legacy.received,
          WINDOW,
          legacy.attempts ? 2 : 1
        )
        save(bot)
        if (row) {
          processGift(bot, event, legacy.origin)
          finishEnvelope(host, row)
        }
        return ok({})
      }
    }
    save(bot)
  } else
    retryEnvelope(host, bot, clock, (event, origin) =>
      processGift(bot, event, origin)
    )
  return ok({})
}

export function checkPayments() {
  const bot = readBot()
  if (bot?.running)
    maintainPayments(
      host,
      bot,
      now(),
      entry => deliverNotice(bot, entry),
      (entry, checkpoint) => deliverTipReceipt(bot, entry, checkpoint)
    )
  return ok({})
}

export function maintainProfiles() {
  const bot = readBot()
  if (
    !bot ||
    (!bot.running && !hasMetadataWork(bot) && !Object.keys(bot.sockets).length)
  )
    return ok({})
  const clock = now()
  cleanEnvelopes(host, clock)
  prune(bot, clock)
  if (bot.running || hasMetadataWork(bot)) {
    seedBlocked(host, bot, encode)
    prepareLookup(host, bot, clock)
  }
  save(bot)
  if (!bot.running) maintainStopped(bot)
  else for (const url of bot.relays) sendMetadata(bot, url, true)
  return ok({})
}

function processGift(bot, event, origin) {
  const target = single(event, 'p')
  const secret =
    target === bot.pub
      ? bot.secret
      : Object.values(bot.groups).find(
          group => group.key === target && isActiveGroup(group)
        )?.secret
  if (!secret) return
  const inner = openGift(crypto, event, secret)
  if (
    !inner ||
    inner.pubkey === bot.pub ||
    bot.retired.includes(inner.pubkey) ||
    Object.values(bot.groups).some(g => g.key === inner.pubkey)
  )
    return
  if (inner.kind === 1014) {
    if (target !== bot.pub) return
    const previous = bot.groups[inner.pubkey]
    const old = previous?.key
    const wasConflict = !!previous?.conflict
    if (!acceptTicket(crypto, bot, inner)) return
    const current = bot.groups[inner.pubkey]
    if (old && old !== current.key) bot.retired.push(old)
    for (const item of bot.outgoing) {
      if (
        item.group === inner.pubkey &&
        (current.conflict || item.epoch !== current.epoch)
      )
        item.expires = 0
    }
    prune(bot, now())
    save(bot)
    if (current.key !== old || !!current.conflict !== wasConflict)
      syncConnectedGroups(bot, origin)
    return
  }
  if (inner.kind !== 14) return
  if (target !== bot.pub) {
    const identity = single(inner, 'h')
    const group = bot.groups[identity]
    if (
      !isActiveGroup(group) ||
      group.key !== target ||
      inner.created_at < (group.resumedAt || 0)
    )
      return
    const proof = groupReplyTags(crypto, bot, group, inner)
    if (proof)
      reply(bot, inner, {
        origin,
        group: identity,
        epoch: group.epoch,
        proof,
        target
      })
  } else {
    const peers = directRecipients(bot, inner)
    if (peers.length) reply(bot, inner, {peers, origin})
  }
}

function reply(bot, source, context) {
  const clock = now()
  const {origin} = context
  if (source.pubkey === bot.pub || isBanned(bot, source.pubkey)) return
  const cmd = parseCommand(source.content, bot.npub, bot.pub)
  if (!cmd) return
  const blocked = cmd.recipient && isBanned(bot, cmd.recipient)
  if (
    bot.outgoing.length >= MAX_PENDING ||
    Object.keys(bot.seen).length >= MAX_CACHED
  )
    prune(bot, clock)
  const cached = bot.outgoing.filter(
    item => item.command === source.id && item.expires > clock
  )
  if (cached.length) {
    const added = cached.filter(item => !(origin in item.delivery))
    if (!added.length || blocked) return
    if (['balance', 'invoice', 'tip'].includes(cmd.name))
      rememberRelay(host, bot, source.id, origin)
    for (const item of added) item.delivery[origin] = false
    save(bot)
    deliver(bot, origin, added)
    return
  }
  if (
    bot.seen[source.id] > clock ||
    source.created_at < Math.max(bot.since, clock - WINDOW) ||
    source.created_at > clock + 60
  )
    return
  const shared = !!(context.room || context.group || context.peers?.length > 1)
  if (cmd.name === 'balance') context = {origin, peers: [source.pubkey]}
  const slots = context.peers?.length || 1
  const pending = bot.outgoing.filter(
    item => item.expires > clock && Object.values(item.delivery).includes(false)
  )
  if (
    pending.length + slots > MAX_PENDING ||
    bot.outgoing.length + slots > MAX_CACHED ||
    Object.keys(bot.seen).length >= MAX_CACHED
  )
    return
  let content
  if (cmd.error) content = cmd.error
  else if (cmd.name === 'help') content = helpText
  else if (cmd.name === 'price')
    content = quoteText(cmd.currency, listCurrencies, rate)
  else if (cmd.name === 'tip' && shared && !cmd.addressed)
    content =
      'Mention this bot before /tip in a group: nostr:' +
      bot.npub +
      ' /tip <recipient> 100 [memo]'
  else if (blocked) content = 'This recipient is blocked.'
  else content = runWalletCommand(walletApi, bot, source, cmd, origin, clock)

  const common = {created_at: clock, content}
  const expires = clock + WINDOW
  const first = bot.outgoing.length
  const enqueue = (event, route = {}) =>
    bot.outgoing.push({
      ...storeMessage(bot, 'outgoing', event),
      expires,
      command: source.id,
      delivery: {[origin]: false},
      ...route
    })
  if (context.room) {
    const event = sign(bot, {
      ...common,
      kind: 9,
      tags: [
        ['a', context.room],
        ['q', source.id, context.origin, source.pubkey]
      ]
    })
    enqueue(event, {room: context.room})
  } else {
    const replyTags = context.proof || context.peers.map(pub => ['p', pub])
    const rumor = {
      ...common,
      kind: 14,
      tags: [...replyTags, ['e', source.id, '', 'reply', source.pubkey]]
    }
    if (context.group) {
      enqueue(wrap(bot, rumor, context.target), {
        group: context.group,
        epoch: context.epoch
      })
    } else {
      for (const peer of context.peers) enqueue(wrap(bot, rumor, peer))
    }
  }
  bot.seen[source.id] = Math.max(expires, source.created_at + WINDOW + 1)
  // Reuse the exact signed event on duplicate deliveries, retries and reconnects.
  save(bot)
  deliver(bot, origin, bot.outgoing.slice(first))
}

// Settlement events have an owner but no user WebSocket. The scheduled job
// delivers their signed DM over the operator's existing relay connections.
export function invoicePaid(input) {
  const bot = readBot()
  if (bot) markInvoicePaid(host, bot, JSON.parse(input))
  return ok({})
}

function deliverNotice(bot, entry) {
  const command = 'settled:' + entry.event
  const origins = entry.origins.filter(url => bot.relays.includes(url))
  if (!origins.length) return false
  let item = bot.outgoing.find(item => item.command === command)
  if (!item) {
    if (bot.outgoing.length >= MAX_CACHED) return false
    const event = wrap(
      bot,
      {
        kind: 14,
        created_at: now(),
        content: entry.notice,
        tags: [
          ['p', entry.sender],
          ['e', entry.event, '', 'reply', entry.sender]
        ]
      },
      entry.sender
    )
    item = {
      ...storeMessage(bot, 'outgoing', event),
      expires: now() + WINDOW,
      command,
      delivery: Object.fromEntries(origins.map(url => [url, false]))
    }
    bot.outgoing.push(item)
    save(bot)
  }
  for (const url of origins) deliver(bot, url, [item])
  return true
}

function deliverTipReceipt(bot, entry, checkpoint) {
  const clock = now()
  const relays = bot.relays.filter(url => !entry.acked?.includes(url))
  if (!relays.some(url => bot.sockets[url]?.id)) return
  // The message retry job owns this cached copy until it expires.
  const cached = bot.outgoing.find(
    item => item.receipt === entry.id && item.expires > clock
  )
  if (cached) {
    checkpoint(cached.expires - clock)
    return
  }
  if (bot.outgoing.length >= MAX_CACHED) return
  if (!entry.gift) {
    const profile = host.storageGet({
      table: 'wallets',
      id: bot.id + ':' + entry.sender
    }).dataJson
    const name = (profile && JSON.parse(profile).name) || encode(entry.sender)
    entry.gift = wrap(
      bot,
      {
        kind: 14,
        created_at: clock,
        tags: [['p', entry.recipient]],
        content: name + ' sent you ' + entry.amountText + '.'
      },
      entry.recipient
    )
    // Keep this exact gift across traps, relay outages, restarts and cache expiry.
    checkpoint(60)
  }
  const item = {
    ...storeMessage(bot, 'outgoing', entry.gift),
    expires: clock + WINDOW,
    receipt: entry.id,
    recipient: entry.recipient,
    delivery: Object.fromEntries(relays.map(url => [url, false]))
  }
  bot.outgoing.push(item)
  save(bot)
  checkpoint(WINDOW)
  for (const url of relays) deliver(bot, url, [item])
}

function updateGroupName(bot, event) {
  const group = bot.groups[event.pubkey]
  if (!isActiveGroup(group) || event.content.length > 16000) return
  const previous = group.profile
  if (
    previous &&
    (previous.at > event.created_at ||
      (previous.at === event.created_at && previous.id <= event.id))
  )
    return
  if (!verified(crypto, event)) return
  let profile
  try {
    profile = JSON.parse(event.content)
  } catch {
    return
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return
  const name = [profile.display_name, profile.name].find(
    value => typeof value === 'string' && value.trim()
  )
  group.profile = {
    name: name?.trim().slice(0, 120) || null,
    at: event.created_at,
    id: event.id
  }
  save(bot)
}

function handleEvent(bot, url, event, recipient) {
  if (
    !bot.relays.includes(url) ||
    !eventShape(event) ||
    event.pubkey === bot.pub
  )
    return
  const clock = now()
  if (event.kind === 0) {
    updateGroupName(bot, event)
  } else if (event.kind === 9) {
    const room = single(event, 'a')
    if (
      !bot.rooms.includes(room) ||
      !parseCommand(event.content, bot.npub, bot.pub) ||
      !verified(crypto, event)
    )
      return
    reply(bot, event, {origin: url, room})
  } else if (event.kind === 1059) {
    const target = single(event, 'p')
    if (target !== recipient) return
    const receipt =
      (target !== bot.pub ? target + ':' : '') + event.id + ':' + url
    if (bot.wraps[receipt] > clock || event.content.length > 24000) return
    const row = acceptEnvelope(host, bot, event, url, clock, WINDOW, 1, () =>
      verified(crypto, event)
    )
    if (!row) return
    processGift(bot, event, url)
    finishEnvelope(host, row)
  }
}

function groupReaderFrame(bot, url, reader, frame) {
  const group = activeGroups(bot).find(
    ([, group]) => group.key === reader.key
  )?.[1]
  if (!group || !bot.running) return
  const [type, sub, value, reason] = frame
  if (
    type === 'AUTH' &&
    typeof sub === 'string' &&
    sub.length &&
    sub.length <= 512 &&
    sub !== reader.challenge
  ) {
    const event = relayAuth(url, sub, group.secret)
    Object.assign(reader, {
      challenge: sub,
      authId: event.id,
      authenticated: false
    })
    save(bot)
    send(reader, ['AUTH', event])
  } else if (type === 'OK' && reader.authId && sub === reader.authId) {
    delete reader.authId
    reader.authenticated = value === true
    save(bot)
    if (reader.authenticated) subscribeGroup(reader, reader.key)
    else logRelayFailure(url, 'group authentication rejected', reason)
  } else if (type === 'CLOSED' && sub === reader.key) {
    logRelayFailure(url, 'private group subscription closed', value)
  } else if (reader.authenticated) {
    if (type === 'EVENT' && sub === reader.key && value?.kind === 1059)
      handleEvent(bot, url, value, reader.key)
    if (
      type === 'OK' &&
      hexKey.test(sub) &&
      typeof value === 'boolean' &&
      bot.outgoing.some(
        item =>
          item.id === sub &&
          item.group &&
          bot.groups[item.group]?.key === reader.key
      )
    )
      handlePublication(bot, url, sub, value, reason)
  }
}

function rateLimited(reason) {
  return (
    typeof reason === 'string' &&
    /rate[- ]limit(?:ed)?\b|too many requests/i.test(reason)
  )
}

function pauseRelay(bot, url, reason, closedId) {
  const retries = relayRetries(bot)
  const minutes = Math.min(10, (retries[url]?.minutes || 0) + 1)
  retries[url] = {
    minutes,
    at: now() + minutes * 60,
    group: false,
    limited: true
  }
  saveRetries(bot, retries)
  logRelayFailure(url, 'rate limited', reason)
  const socket = bot.sockets[url]
  if (socket.id !== closedId) queueSocketClose(socket.id)
  else host.storageDelete({table: 'relay_sessions', id: closedId})
  if (socket.reader?.id && socket.reader.id !== closedId)
    queueSocketClose(socket.reader.id)
  delete bot.sockets[url]
  save(bot)
  closeRetiredSockets(bot)
}

export function relayEvent(input) {
  const message = JSON.parse(input)
  const bot = readBot()
  if (!bot || typeof message.connectionId !== 'string') return ok({})
  const url = Object.keys(bot.sockets).find(
    url =>
      bot.sockets[url].id === message.connectionId ||
      bot.sockets[url].reader?.id === message.connectionId
  )
  if (!url) return ok({})
  const socket = bot.sockets[url]
  const reader = socket.reader
  const isReader = reader?.id === message.connectionId
  if (message.type === 'closed') {
    if (rateLimited(message.reason)) {
      pauseRelay(bot, url, message.reason, message.connectionId)
      return ok({})
    }
    if (Number.isInteger(message.code) && ![1000, 1001].includes(message.code))
      logRelayFailure(
        url,
        'connection closed (' + message.code + ')',
        message.reason
      )
    if (isReader) socket.reader = {key: reader.key}
    else forgetSocket(bot, url)
    save(bot)
    return ok({})
  }
  if (
    message.type !== 'message' ||
    typeof message.text !== 'string' ||
    message.text.length > 32000
  )
    return ok({})
  let frame
  try {
    frame = JSON.parse(message.text)
  } catch {
    return ok({})
  }
  if (!Array.isArray(frame)) return ok({})
  const refusal =
    frame[0] === 'OK' && frame[2] === false
      ? frame[3]
      : frame[0] === 'CLOSED'
        ? frame[2]
        : frame[0] === 'NOTICE'
          ? frame[1]
          : ''
  if (rateLimited(refusal)) {
    pauseRelay(bot, url, refusal)
    return ok({})
  }
  if (isReader) {
    groupReaderFrame(bot, url, reader, frame)
    return ok({})
  }
  const session = readRelaySession(bot, url)
  if (frame[0] === 'CLOSED') {
    const sub = frame[1]
    const label =
      session.groups[sub] !== undefined && hexKey.test(sub)
        ? 'private group'
        : sub === 'chat'
          ? 'DM'
          : sub === 'rooms'
            ? 'public room'
            : sub === 'group-profiles' || (bot.lookup && sub === bot.lookup.id)
              ? 'profile'
              : null
    if (label) logRelayFailure(url, label + ' subscription closed', frame[2])
  }
  if (
    bot.lookup &&
    socket.lookup === bot.lookup.id &&
    frame[1] === bot.lookup.id
  ) {
    if (frame[0] === 'EVENT') receiveProfile(host, crypto, bot, frame[2])
    if (frame[0] === 'EOSE' || frame[0] === 'CLOSED') {
      if (frame[0] === 'EOSE') {
        send(socket, ['CLOSE', bot.lookup.id])
        bot.lookup.relays = bot.lookup.relays.filter(relay => relay !== url)
        if (!bot.lookup.relays.length) bot.lookup = null
      }
      delete socket.lookup
      save(bot)
    }
    return ok({})
  }
  if (
    frame[0] === 'OK' &&
    frame[1] === bot.profileEvent?.id &&
    frame[2] === true
  ) {
    bot.publishTo = (bot.publishTo || []).filter(relay => relay !== url)
    save(bot)
    return ok({})
  }
  if (!bot.running && !['AUTH', 'OK'].includes(frame[0])) return ok({})
  const [type, sub, value] = frame
  if (type === 'EVENT') {
    if (sub === 'chat' && value?.kind === 1059)
      handleEvent(bot, url, value, bot.pub)
    else if (
      hexKey.test(sub) &&
      session.groups[sub] !== undefined &&
      session.authKeys[sub] !== 'separate' &&
      reader?.key !== sub &&
      value?.kind === 1059
    )
      handleEvent(bot, url, value, sub)
    else if (
      (sub === 'rooms' && value?.kind === 9) ||
      (sub === 'group-profiles' && value?.kind === 0)
    )
      handleEvent(bot, url, value)
  }
  if (type === 'CLOSED') {
    if (sub === 'chat' || (sub === 'rooms' && bot.rooms.length)) {
      socket.resubscribe = true
      save(bot)
    } else if (hexKey.test(sub) && session.groups[sub]) {
      session.groups[sub] = false
      saveRelaySession(bot, url, session)
    }
  }
  if (
    type === 'AUTH' &&
    typeof sub === 'string' &&
    sub.length &&
    sub.length <= 512
  ) {
    if (session.challenge !== sub) {
      session.challenge = sub
      session.authKeys = {}
    }
    authenticateNext(bot, url)
  }
  if (type === 'OK' && hexKey.test(sub) && typeof value === 'boolean') {
    if (handleAuthResult(bot, url, sub, value, frame[3])) return ok({})
    handlePublication(bot, url, sub, value, frame[3])
  }
  return ok({})
}

function handlePublication(bot, url, sub, value, reason) {
  if (
    !value &&
    (sub === bot.advertisement?.id ||
      sub === bot.profileEvent?.id ||
      bot.outgoing.some(item => item.id === sub))
  )
    logRelayFailure(url, 'event publication rejected', reason)
  if (value) {
    const item = bot.outgoing.find(
      item =>
        item.id === sub && url in item.delivery && item.delivery[url] !== true
    )
    if (item) {
      if (item.receipt)
        acknowledgeTipReceipt(host, item.receipt, sub, url, bot.relays)
      item.delivery[url] = true
      if (item.retries) delete item.retries[url]
      save(bot)
    }
  }
}
