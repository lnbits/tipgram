import {eventShape, verified} from './protocol.mjs'

const page = (host, sortBy, limit, offset = 0, search = '', filters = {}) => {
  const result = host.storageGetPaginated({
    table: 'wallets',
    filtersJson: JSON.stringify(filters),
    search,
    searchFields: search ? ['name', 'npub'] : [],
    sortBy,
    descending: false,
    limit,
    offset
  })
  return {rows: JSON.parse(result.rowsJson), total: Number(result.total)}
}

function userRow(host, bot, pub) {
  const data = host.storageGet({
    table: 'wallets',
    id: bot.id + ':' + pub
  }).dataJson
  return data ? JSON.parse(data) : null
}

function saveUser(host, row) {
  host.storageSet({table: 'wallets', dataJson: JSON.stringify(row)})
}

export function registerManualUser(host, bot, pub, encode) {
  if (!userRow(host, bot, pub))
    saveUser(host, {
      id: bot.id + ':' + pub,
      wallet_id: '',
      npub: encode(pub),
      manual_only: true
    })
}

// Older installations kept manually blocked users only in the bot settings.
export function seedBlocked(host, bot, encode) {
  const keys = bot.banned || []
  const start = bot.banCursor || 0
  for (const pub of keys.slice(start, start + 8))
    registerManualUser(host, bot, pub, encode)
  bot.banCursor = Math.min(start + 8, keys.length)
  return bot.banCursor < keys.length
}

// Pre-0.3 wallets used the full pubkey in the row ID but had no npub column.
export function indexLegacyWallets(host, bot, encode) {
  const {rows, total} = page(host, 'id', 12, 0, '', {npub: ''})
  for (const row of rows) {
    const pub = row.id.slice(bot.id.length + 1)
    saveUser(host, {...row, npub: encode(pub)})
  }
  return total <= rows.length
}

export function listUsers(host, bot, {offset, limit, search, blockedOnly}) {
  const banned = bot.banned || []
  const users = []
  function add(row, blocked) {
    if (
      !row ||
      (search &&
        !row.name.toLowerCase().includes(search) &&
        !row.npub.includes(search))
    )
      return
    users.push({npub: row.npub, name: row.name, blocked})
  }
  if (blockedOnly) {
    // The moderation list is the authority for both enforcement and display.
    let cursor = offset
    for (const pub of banned.slice(offset, offset + 32)) {
      add(userRow(host, bot, pub), true)
      cursor++
      if (users.length === limit) break
    }
    return {users, next: cursor < banned.length ? cursor : null}
  }
  const {rows, total} = page(host, 'id', limit, offset, search)
  for (const row of rows)
    add(row, banned.includes(row.id.slice(bot.id.length + 1)))
  return {
    users,
    next: offset + rows.length < total ? offset + rows.length : null
  }
}

export function prepareLookup(host, bot, clock) {
  if (!bot.relays.length || (bot.lookup && bot.lookup.until > clock)) return
  const authors = []
  for (const row of page(host, 'lookup_after', 8).rows) {
    if (row.lookup_after > clock) break
    const pub = row.id.slice(bot.id.length + 1)
    authors.push(pub)
    saveUser(host, {...row, lookup_after: clock + 6 * 3600})
  }
  bot.lookup = null
  if (authors.length) {
    bot.lookupSeq = (bot.lookupSeq || 0) + 1
    bot.lookup = {
      id: 'users-' + bot.lookupSeq,
      authors,
      relays: [...bot.relays],
      until: clock + 300
    }
  }
}

export function receiveProfile(host, crypto, bot, event) {
  if (
    !eventShape(event) ||
    event.kind !== 0 ||
    !bot.lookup?.authors.includes(event.pubkey) ||
    event.content.length > 16000 ||
    !verified(crypto, event)
  )
    return
  const row = userRow(host, bot, event.pubkey)
  if (
    !row ||
    row.profile_at > event.created_at ||
    (row.profile_at === event.created_at &&
      row.profile_id &&
      row.profile_id <= event.id)
  )
    return
  let profile
  try {
    profile = JSON.parse(event.content)
  } catch {
    return
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return
  const name = [profile.display_name, profile.name].find(
    v => typeof v === 'string' && v.trim()
  )
  saveUser(host, {
    ...row,
    name: name?.trim().slice(0, 120) || '',
    about:
      typeof profile.about === 'string' ? profile.about.slice(0, 2000) : '',
    picture:
      typeof profile.picture === 'string' ? profile.picture.slice(0, 2048) : '',
    profile_at: event.created_at,
    profile_id: event.id,
    lookup_after: Number.MAX_SAFE_INTEGER
  })
}

export const emptyProfile = {name: '', about: '', picture: ''}

export function cleanProfile(profile) {
  if (!profile || typeof profile !== 'object') return null
  const clean = {}
  for (const [field, max] of [
    ['name', 120],
    ['about', 2000],
    ['picture', 2048]
  ]) {
    if (typeof profile[field] !== 'string' || profile[field].length > max)
      return null
    clean[field] = profile[field].trim()
  }
  if (
    clean.picture &&
    !/^https?:\/\/[a-z\d.-]+(?::\d{1,5})?(?:[/?#][^\s\\]*)?$/i.test(
      clean.picture
    )
  )
    return null
  return clean
}
