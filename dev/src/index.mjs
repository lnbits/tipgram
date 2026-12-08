import * as host from 'lnbits:extension/host'
import * as crypto from 'lnbits:extension/nostr'
import {listCurrencies, rate} from 'lnbits:extension/utils-currencies'
import * as lightning from 'lnbits:extension/utils-lightning'
import {
  runWalletCommand,
  isBanned,
  markInvoicePaid,
  maintainPayments,
  rememberRelay
} from './wallets.mjs'
import {setSchedule} from 'lnbits:extension/scheduler'
import {
  hexKey,
  relayUrl,
  single,
  eventShape,
  parseCommand,
  helpText,
  nostrPubkey,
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
const MAX_PENDING = 24
const MAX_CACHED = 256
const encode = value => crypto.encodeNip19({prefix: 'npub', value}).encoded
const walletApi = {host, lightning, encode}
const eventJson = event => ({eventJson: json(event)})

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
    pub,
    secret,
    npub,
    running: false,
    since: 0,
    relays: [],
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
  save(bot)
  return bot
}

function save(bot) {
  host.storageSet({
    table: 'bots',
    dataJson: json({id: bot.pub, value_json: json(bot)})
  })
}

// Keep ciphertext outside the frequently updated bot record. A fixed set of
// owner-specific slots bounds disk usage even if a host call is interrupted.
function storeMessage(bot, queue, event) {
  const entries = bot[queue]
  const used = new Set(entries.map(item => item.slot))
  let slot = 0
  while (used.has(slot)) slot++
  const id = bot.pub + ':' + queue + ':' + slot
  host.storageSet({
    table: 'messages',
    dataJson: json({id, value_json: json(event)})
  })
  return {slot, id: event.id}
}

function readMessage(bot, queue, item) {
  const id = bot.pub + ':' + queue + ':' + item.slot
  const row = host.storageGet({table: 'messages', id}).dataJson
  if (!row) return null
  const event = JSON.parse(JSON.parse(row).value_json)
  return event.id === item.id ? event : null
}

function state(bot) {
  return {
    npub: bot.npub,
    running: bot.running,
    relays: bot.relays,
    rooms: bot.rooms,
    banned: (bot.banned || []).map(encode),
    connected: bot.relays.filter(url => bot.sockets[url]?.id),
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
  return ok(state(readBot(true)))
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
  if (!subscribed && bot.groupReader?.group === pubkey) closeGroupReader(bot)
  return ok(state(bot))
}

function schedule(bot, enabled) {
  setSchedule({
    id: 'tipgram-' + bot.pub,
    handler: 'maintain',
    cronExpression: '* * * * *',
    timezone: 'UTC',
    payloadJson: '{}',
    enabled,
    scope: 'user'
  })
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
  const {relays, rooms, banned} = JSON.parse(input)
  if (!Array.isArray(relays) || relays.length > 3 || !relays.every(relayUrl))
    return fail(
      'Enter one to three wss:// relay URLs (up to 128 characters each).'
    )
  if (!Array.isArray(rooms) || rooms.length > 16 || !rooms.every(roomAddress))
    return fail(
      'Enter up to 16 public room addresses in the form 34550:<owner hex>:<room>.'
    )
  const bot = readBot(true)
  if (bot.running && !relays.length)
    return fail('Stop the bot before removing all relays.')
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
  }
  const nextRelays = [...new Set(relays.map(relayUrl))]
  if (json(nextRelays) !== json(bot.relays)) {
    bot.relays = nextRelays
    advertise(bot)
  }
  const removedRooms = bot.rooms.length > 0 && rooms.length === 0
  bot.rooms = [...new Set(rooms)]
  for (const item of bot.outgoing) {
    if (item.room && !bot.rooms.includes(item.room)) item.expires = 0
    for (const url of Object.keys(item.delivery))
      if (!bot.relays.includes(url)) delete item.delivery[url]
  }
  prune(bot, now())
  bot.inbox = bot.inbox.filter(item => bot.relays.includes(item.origin))
  save(bot)
  if (bot.running) refresh(bot, removedRooms)
  return ok(state(bot))
}

function closeSocket(bot, url) {
  const id = bot.sockets[url]?.id
  delete bot.sockets[url]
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
    schedule(bot, true)
    if (!bot.running) bot.since = now()
    bot.running = true
    save(bot)
    connectNext(bot)
  } else {
    bot.running = false
    bot.inbox = []
    for (const item of bot.outgoing) item.expires = 0
    prune(bot, now())
    save(bot)
    closeGroupReader(bot)
    for (const url of Object.keys(bot.sockets)) closeSocket(bot, url)
    schedule(bot, false)
  }
  return ok(state(bot))
}

function send(socket, message) {
  host.websocketSend({connectionId: socket.id, text: json(message)})
}

function subscribe(bot, url) {
  const socket = bot.sockets[url]
  if (!socket?.id || !bot.relays.includes(url)) return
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

function currentGroup(bot, reader) {
  const group = bot.groups[reader.group]
  if (
    group &&
    group.subscribed !== false &&
    !group.conflict &&
    group.key === reader.key &&
    bot.relays.includes(reader.url)
  )
    return group
}

function subscribeGroup(reader) {
  // Gift wrap timestamps may be randomized up to two days into the past.
  send(reader, [
    'REQ',
    reader.sub,
    {kinds: [1059], '#p': [reader.key], since: now() - 3 * 86400, limit: 100}
  ])
}

function closeGroupReader(bot) {
  const reader = bot.groupReader
  if (!reader) return
  bot.groupClosing = reader.id
  delete bot.groupReader
  save(bot)
  host.websocketClose({connectionId: reader.id})
}

function advanceGroupReader(bot, newSweep = false) {
  // Keep one extra socket per bot, regardless of its number of groups or relays.
  const routes = Object.entries(bot.groups)
    .filter(([, g]) => g.subscribed !== false && !g.conflict)
    .flatMap(([group, g]) => bot.relays.map(url => ({group, key: g.key, url})))
  if (newSweep) {
    delete bot.groupClosing // Recover if the host restarted during a close.
    bot.groupReadsLeft = Math.min(8, routes.length)
  }
  if (!routes.length) {
    closeGroupReader(bot)
    return
  }
  if (!bot.groupReadsLeft || bot.groupClosing) return
  const index = (bot.groupCursor || 0) % routes.length
  const route = routes[index]
  const reader = bot.groupReader
  if (
    reader &&
    (reader.retry ||
      reader.url !== route.url ||
      reader.group !== route.group ||
      reader.key !== route.key)
  ) {
    // The host frees the socket quota when it dispatches the close callback.
    closeGroupReader(bot)
    return
  }
  bot.groupCursor = index + 1
  bot.groupReadsLeft--
  save(bot)
  const id = host.websocketOpen({
    url: route.url,
    name: 'private-groups'
  }).connectionId
  if (reader?.id === id) return
  bot.groupReader = {id, ...route, sub: 'group'}
  save(bot)
  subscribeGroup(bot.groupReader)
}

function authenticate(bot, socket, url, challenge, privateKey) {
  const unsigned = crypto.buildAuthEvent({relay: url, challenge}).eventJson
  const event = JSON.parse(
    crypto.signEvent({eventJson: unsigned, privateKey}).eventJson
  )
  socket.auth = event.id
  save(bot)
  send(socket, ['AUTH', event])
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
  for (const item of batch) {
    const event = readMessage(bot, 'outgoing', item)
    if (event) send(socket, ['EVENT', event])
  }
}

function connectNext(bot) {
  const index = bot.cursor % bot.relays.length
  const url = bot.relays[index]
  bot.cursor = index + 1
  // Advance before I/O so an unreachable relay cannot starve the others.
  save(bot)
  for (const active of Object.keys(bot.sockets)) {
    if (!bot.relays.includes(active)) closeSocket(bot, active)
  }
  const id = host.websocketOpen({url, name: url}).connectionId
  if (id !== bot.sockets[url]?.id || bot.sockets[url]?.resubscribe) {
    bot.sockets[url] = {id}
    save(bot)
    subscribe(bot, url)
    send(bot.sockets[url], ['EVENT', bot.advertisement])
  }
  deliver(bot, url)
}

function prune(bot, clock) {
  // Bound host calls after a long shutdown. Expired rows are never served.
  let deleted = 0
  bot.outgoing = bot.outgoing.filter(item => {
    if (item.expires > clock || deleted >= 8) return true
    host.storageDelete({
      table: 'messages',
      id: bot.pub + ':outgoing:' + item.slot
    })
    deleted++
    return false
  })
  bot.inbox = bot.inbox.filter(item => item.received + WINDOW > clock)
  for (const entries of [bot.seen, bot.wraps])
    for (const [id, expires] of Object.entries(entries))
      if (expires <= clock) delete entries[id]
}

export function maintain() {
  const bot = readBot()
  if (!bot) return ok({})
  if (!bot.running) {
    for (const url of Object.keys(bot.sockets)) closeSocket(bot, url)
    return ok({})
  }
  prune(bot, now())
  // Repair the connection before retrying a failed decryption. A trapped
  // WebSocket callback causes LNbits to close that connection.
  const repairFirst = !!bot.decrypting
  if (repairFirst) {
    bot.decrypting = false
    save(bot)
    connectNext(bot)
  }
  // Live delivery handles one envelope per callback. This job retries one
  // interrupted envelope per run to stay within the invocation fuel budget.
  if (bot.inbox.length) {
    const item = bot.inbox[0]
    if (item.attempts) bot.inbox.shift()
    else item.attempts = 1
    bot.decrypting = true
    save(bot)
    const event = readMessage(bot, 'inbox', item)
    if (event) processGift(bot, event, item.origin)
    if (bot.inbox[0] === item) bot.inbox.shift()
    bot.decrypting = false
    save(bot)
  }
  save(bot)
  if (!repairFirst) connectNext(bot)
  advanceGroupReader(bot, true)
  maintainPayments(host, bot, now(), entry => deliverNotice(bot, entry))
  return ok({})
}

function processGift(bot, event, origin) {
  const target = single(event, 'p')
  const group = Object.values(bot.groups).find(
    g => g.key === target && g.subscribed !== false && !g.conflict
  )
  if (!group && target !== bot.pub) return
  const inner = openGift(crypto, event, group ? group.secret : bot.secret)
  if (
    !inner ||
    inner.pubkey === bot.pub ||
    bot.retired.includes(inner.pubkey) ||
    Object.values(bot.groups).some(g => g.key === inner.pubkey)
  )
    return
  if (inner.kind === 1014) {
    if (target !== bot.pub) return
    const old = bot.groups[inner.pubkey]?.key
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
    // The next maintenance run opens the current epoch's reader and collects backlog.
    return
  }
  if (inner.kind !== 14) return
  if (group) {
    const identity = single(inner, 'h')
    if (
      bot.groups[identity] !== group ||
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
    bot.seen[source.id] ||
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

function updateGroupName(bot, reader, event) {
  if (!reader || event.pubkey !== reader.group || event.content.length > 16000)
    return
  const group = bot.groups[reader.group]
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

function handleEvent(bot, url, event, reader) {
  if (
    !bot.relays.includes(url) ||
    !eventShape(event) ||
    event.pubkey === bot.pub
  )
    return
  const clock = now()
  if (event.kind === 0) {
    updateGroupName(bot, reader, event)
  } else if (event.kind === 9) {
    const room = single(event, 'a')
    if (
      reader ||
      !bot.rooms.includes(room) ||
      !parseCommand(event.content, bot.npub, bot.pub) ||
      !verified(crypto, event)
    )
      return
    reply(bot, event, {origin: url, room})
  } else if (event.kind === 1059) {
    const target = single(event, 'p')
    if (target !== (reader ? reader.key : bot.pub)) return
    const receipt = (reader ? reader.key + ':' : '') + event.id + ':' + url
    if (
      bot.wraps[receipt] > clock ||
      event.content.length > 24000 ||
      !verified(crypto, event)
    )
      return
    prune(bot, clock)
    if (bot.inbox.length >= 24 || Object.keys(bot.wraps).length >= 256) return
    const item = {
      ...storeMessage(bot, 'inbox', event),
      origin: url,
      received: clock
    }
    bot.wraps[receipt] = clock + WINDOW
    bot.inbox.push(item)
    // Defer input during recovery. Otherwise a valid command gets an immediate reply.
    if (bot.decrypting) {
      save(bot)
      return
    }
    bot.decrypting = true
    item.attempts = 1
    save(bot)
    processGift(bot, event, url)
    bot.inbox = bot.inbox.filter(pending => pending !== item)
    bot.decrypting = false
    save(bot)
  }
}

export function relayEvent(input) {
  const message = JSON.parse(input)
  const bot = readBot()
  if (!bot) return ok({})
  if (
    bot.groupClosing &&
    message.connectionId === bot.groupClosing &&
    message.type === 'closed'
  ) {
    delete bot.groupClosing
    save(bot)
    if (bot.running) advanceGroupReader(bot)
    return ok({})
  }
  const reader =
    bot.groupReader?.id === message.connectionId ? bot.groupReader : null
  const url =
    reader?.url ||
    Object.keys(bot.sockets).find(
      url => bot.sockets[url].id === message.connectionId
    )
  if (!url) return ok({})
  if (message.type === 'closed') {
    if (reader) delete bot.groupReader
    else delete bot.sockets[url]
    save(bot)
    if (reader && bot.running) advanceGroupReader(bot)
    return ok({})
  }
  if (reader && !currentGroup(bot, reader)) return ok({})
  if (
    !bot.running ||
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
  const socket = reader || bot.sockets[url]
  const sub = reader ? reader.sub : 'chat'
  const publicSub = reader ? sub + '-profile' : 'rooms'
  if (
    frame[0] === 'EVENT' &&
    ((frame[1] === sub && frame[2]?.kind === 1059) ||
      (frame[1] === publicSub && frame[2]?.kind === (reader ? 0 : 9)))
  )
    handleEvent(bot, url, frame[2], reader)
  if (
    frame[0] === 'CLOSED' &&
    (frame[1] === sub || (!reader && frame[1] === 'rooms' && bot.rooms.length))
  ) {
    if (reader) reader.retry = true
    else socket.resubscribe = true
    save(bot)
  }
  if (reader && !reader.auth) {
    // Some relays silently withhold gift wraps when a REQ also asks for public metadata.
    if (frame[0] === 'EOSE' && frame[1] === sub)
      send(reader, [
        'REQ',
        publicSub,
        {kinds: [0], authors: [reader.group], limit: 1}
      ])
    if (
      (frame[0] === 'EOSE' || frame[0] === 'CLOSED') &&
      frame[1] === publicSub
    )
      advanceGroupReader(bot)
  }
  if (
    frame[0] === 'AUTH' &&
    typeof frame[1] === 'string' &&
    frame[1].length &&
    frame[1].length <= 512
  ) {
    authenticate(
      bot,
      socket,
      url,
      frame[1],
      reader ? currentGroup(bot, reader).secret : bot.secret
    )
  }
  if (
    reader?.auth &&
    frame[0] === 'OK' &&
    frame[1] === reader.auth &&
    frame[2] === false
  ) {
    reader.retry = true
    save(bot)
  }
  if (frame[0] === 'OK' && frame[2] === true && hexKey.test(frame[1])) {
    if (socket.auth === frame[1]) {
      delete socket.auth
      if (reader) {
        // Ignore delayed EOSE from the pre-authentication subscription.
        if (reader.sub !== 'group-auth') send(reader, ['CLOSE', reader.sub])
        reader.sub = 'group-auth'
        delete reader.retry
        save(bot)
        subscribeGroup(reader)
      } else {
        save(bot)
        subscribe(bot, url)
        if (bot.relays.includes(url)) send(socket, ['EVENT', bot.advertisement])
        deliver(bot, url)
      }
    } else if (!reader) {
      const item = bot.outgoing.find(item => item.id === frame[1])
      if (item && item.delivery[url] === false) {
        item.delivery[url] = true
        save(bot)
      }
    }
  }
  return ok({})
}
