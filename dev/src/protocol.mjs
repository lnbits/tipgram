export const hexKey = /^[0-9a-f]{64}$/
const signature = /^[0-9a-f]{128}$/
const curveOrder =
  'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'

export function relayUrl(input) {
  if (typeof input !== 'string' || input.length > 128) return null
  // Share the same spelling between operator settings and NIP-17 relay tags.
  const match =
    /^wss:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?(\/[^\s?#\\]*)?$/i.exec(
      input.trim()
    )
  if (!match || Number(match[2]) > 65535 || match[2] === '0') return null
  const port = match[2] && match[2] !== '443' ? ':' + match[2] : ''
  return (
    'wss://' +
    match[1].toLowerCase() +
    port +
    (match[3] === '/' ? '' : match[3] || '')
  )
}

export function tags(event, name) {
  return event.tags.filter(tag => tag[0] === name).map(tag => tag[1])
}

export function single(event, name) {
  const values = tags(event, name)
  return values.length === 1 ? values[0] : undefined
}

export function eventShape(event) {
  return (
    event &&
    hexKey.test(event.id) &&
    hexKey.test(event.pubkey) &&
    Number.isSafeInteger(event.created_at) &&
    event.created_at >= 0 &&
    Number.isSafeInteger(event.kind) &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.length <= 128 &&
    event.tags.every(
      tag =>
        Array.isArray(tag) &&
        tag.length > 0 &&
        tag.every(value => typeof value === 'string')
    )
  )
}

// Decode a checksummed npub or nprofile. Relay hints are never destinations.
export function nostrPubkey(token) {
  return decodeKey(token, ['npub', 'nprofile'])
}

export function nostrSecret(token) {
  const value = decodeKey(token, ['nsec'])
  return value && !/^0+$/.test(value) && value < curveOrder ? value : null
}

function decodeKey(token, prefixes) {
  if (typeof token !== 'string') return null
  if (token !== token.toLowerCase() && token !== token.toUpperCase())
    return null
  const encoded = token.toLowerCase()
  const prefix = encoded.split('1')[0]
  if (!prefixes.includes(prefix) || encoded.length > 1024) return null
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
  const generators = [
    0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3
  ]
  let check = 1
  function step(word) {
    const top = check >>> 25
    check = ((check & 0x1ffffff) << 5) ^ word
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) check ^= generators[i]
  }
  for (const char of prefix) step(char.charCodeAt(0) >>> 5)
  step(0)
  for (const char of prefix) step(char.charCodeAt(0) & 31)
  const bytes = []
  let bits = 0,
    buffer = 0
  for (let i = prefix.length + 1; i < encoded.length; i++) {
    const word = alphabet.indexOf(encoded[i])
    if (word === -1) return null
    step(word)
    if (i >= encoded.length - 6) continue
    buffer = (buffer << 5) | word
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >>> bits) & 255)
    }
  }
  if (check !== 1 || bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0)
    return null
  const hex = bytes => bytes.map(b => b.toString(16).padStart(2, '0')).join('')
  if (prefix !== 'nprofile') return bytes.length === 32 ? hex(bytes) : null
  let key = null
  for (let i = 0; i < bytes.length; ) {
    const type = bytes[i++],
      length = bytes[i++]
    if (length === undefined || i + length > bytes.length) return null
    if (type === 0) {
      if (key !== null || length !== 32) return null
      key = hex(bytes.slice(i, i + length))
    }
    i += length
  }
  return key
}

export function currencyCommand(content, npub, pub) {
  if (typeof content !== 'string' || content.length > 2048) return null
  const words = content.trim().split(/\s+/)
  const mentions = words.filter(token =>
    /^(?:@|nostr:|npub1|nprofile1)/i.test(token)
  )
  if (
    mentions.some(token => {
      if (
        ['@tipgram', '@' + npub, 'nostr:' + npub, npub].includes(
          token.toLowerCase()
        )
      )
        return false
      const identifier = token.replace(/^@|^nostr:/i, '')
      return !pub || nostrPubkey(identifier) !== pub
    })
  )
    return null
  const command = words.filter(token => !mentions.includes(token))
  if (command[0]?.toLowerCase() !== '/price') return null
  if (command.length === 1) return 'USD'
  if (command.length === 2 && /^[a-z]{3}$/i.test(command[1]))
    return command[1].toUpperCase()
  return '' // Recognized command with invalid arguments.
}

export function quoteText(currency, currencies, rate) {
  if (!currency) return 'Usage: /price or /price EUR'
  if (!currencies().currencies.includes(currency))
    return 'Unsupported currency: ' + currency
  const price = rate({currency}).price
  if (!Number.isFinite(price) || price <= 0)
    return 'BTC price unavailable for ' + currency + '.'
  const amount = price.toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ',')
  return '1 BTC = ' + amount + ' ' + currency
}

function decimal(text) {
  return (
    typeof text === 'string' &&
    /^(0|[1-9][0-9]*)$/.test(text) &&
    Number.isSafeInteger(Number(text))
  )
}

export function openGift(crypto, wrap, secret) {
  const decrypt = event => {
    const {plaintext} = crypto.nip44Decrypt({
      privateKey: secret,
      publicKey: event.pubkey,
      ciphertext: event.content
    })
    try {
      return JSON.parse(plaintext)
    } catch {
      return null
    }
  }
  const seal = decrypt(wrap)
  if (!eventShape(seal) || seal.kind !== 13 || !verified(crypto, seal))
    return null
  const inner = decrypt(seal)
  if (!eventShape(inner) || inner.pubkey !== seal.pubkey) return null
  if (inner.kind === 1014) {
    // Anagram transports the ticket signature in the encrypted, signed seal.
    if (seal.tags.length === 1 && !('sig' in inner))
      inner.sig = single(seal, 'invitation_proof')
    else if (seal.tags.length) return null
    if (verified(crypto, inner)) return inner
    return null
  }
  if (inner.kind !== 14 || seal.tags.length || 'sig' in inner) return null
  if (crypto.eventId({eventJson: JSON.stringify(inner)}).eventId !== inner.id)
    return null
  return inner
}

export function verified(crypto, event) {
  return (
    signature.test(event.sig) &&
    crypto.verifyEvent({eventJson: JSON.stringify(event)}).valid
  )
}

export function acceptTicket(crypto, bot, ticket) {
  const epoch = single(ticket, 'epoch')
  if (
    single(ticket, 'p') !== bot.pub ||
    !decimal(epoch) ||
    ticket.tags.length !== 2 ||
    !hexKey.test(ticket.content) ||
    /^0+$/.test(ticket.content) ||
    ticket.content >= curveOrder ||
    ticket.pubkey === bot.pub
  )
    return false
  const existing = bot.groups[ticket.pubkey]
  if (!existing && Object.keys(bot.groups).length >= 32) return false
  if (existing && Number(epoch) < Number(existing.epoch)) return false
  if (existing?.epoch === epoch) {
    if (existing.conflict) return false
    if (existing.secret !== ticket.content) {
      existing.conflict = true
      return true
    }
    if (
      existing.at > ticket.created_at ||
      (existing.at === ticket.created_at && existing.id <= ticket.id)
    )
      return false
  }
  const key = crypto.getPublicKey({privateKey: ticket.content}).publicKey
  if (key === bot.pub || key === ticket.pubkey) return false
  bot.groups[ticket.pubkey] = {
    ...existing,
    conflict: false,
    epoch,
    secret: ticket.content,
    key,
    id: ticket.id,
    at: ticket.created_at,
    proof: ticket.sig
  }
  return true
}

export function groupReplyTags(crypto, bot, group, rumor) {
  const identity = single(rumor, 'h')
  const invited = single(rumor, 'invited_at')
  const proof = single(rumor, 'invitation_proof')
  if (
    !group ||
    group.conflict ||
    rumor.pubkey === identity ||
    single(rumor, 'p') !== group.key ||
    single(rumor, 'epoch') !== group.epoch ||
    !decimal(invited) ||
    !signature.test(proof)
  )
    return null
  const ticket = {
    kind: 1014,
    pubkey: identity,
    created_at: Number(invited),
    tags: [
      ['p', rumor.pubkey],
      ['epoch', group.epoch]
    ],
    content: group.secret
  }
  ticket.id = crypto.eventId({eventJson: JSON.stringify(ticket)}).eventId
  if (!verified(crypto, {...ticket, sig: proof})) return null
  return [
    ['p', group.key],
    ['h', identity],
    ['epoch', group.epoch],
    ['invited_at', String(group.at)],
    ['invitation_proof', group.proof]
  ]
}

export function directRecipients(bot, rumor) {
  if (
    rumor.tags.some(tag =>
      ['h', 'epoch', 'invited_at', 'invitation_proof'].includes(tag[0])
    )
  )
    return []
  const peers = tags(rumor, 'p')
  if (
    !peers.includes(bot.pub) ||
    peers.length > 8 ||
    !peers.every(peer => hexKey.test(peer))
  )
    return []
  return [...new Set([rumor.pubkey, ...peers])].filter(peer => peer !== bot.pub)
}

export function roomAddress(value) {
  return (
    typeof value === 'string' &&
    /^34550:[0-9a-f]{64}:[^\s\x00-\x1f]{1,128}$/.test(value)
  )
}

export const helpText = [
  '/price [EUR] — bitcoin price (defaults to USD)',
  '/invoice 1000 — receive 1,000 sats and get a paid notification',
  '/balance — get your balance in a private DM',
  '/tip <npub or Lightning address> 100 [memo] — send 100 sats',
  '/tip <npub or Lightning address> EUR 5.50 [memo] — send the equivalent in sats',
  'Tips to an npub also send the recipient a private receipt.',
  '/tip <BOLT11 invoice> [memo] — pay the amount on the invoice',
  'In a group, mention the bot before /tip to choose which bot pays.',
  '/help — show these commands'
].join('\n')

function tipAmount(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value) * 1000)
    ? Number(value)
    : null
}

export function parseCommand(content, npub, pub) {
  if (typeof content !== 'string' || content.length > 9500) return null
  const priceCurrency = currencyCommand(content, npub, pub)
  if (priceCurrency !== null) return {name: 'price', currency: priceCurrency}
  const words = content.trim().split(/\s+/)
  const isBot = token => {
    const id = token?.replace(/^(?:@|nostr:)/i, '')
    return !!id && (id.toLowerCase() === npub || nostrPubkey(id) === pub)
  }
  let addressed = false
  if (isBot(words[0])) {
    words.shift()
    addressed = true
  } else if (words[0]?.toLowerCase() === '@tipgram') words.shift()
  const verb = words.shift()?.toLowerCase()
  if (!verb?.startsWith('/')) return null
  const name = verb.slice(1)
  if (!['tip', 'invoice', 'balance', 'help'].includes(name)) return null
  if (name !== 'tip' && isBot(words.at(-1))) words.pop()
  if (name === 'help' || name === 'balance') return words.length ? null : {name}
  if (name === 'invoice') {
    const amount = tipAmount(words[0])
    return words.length === 1 && amount
      ? {name, amount}
      : {name, error: 'Usage: /invoice 1000'}
  }
  const token = words.shift() || ''
  const id = token.replace(/^(?:nostr:|@)/i, '')
  const recipient = nostrPubkey(id)
  const address =
    /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(token) &&
    token.length <= 254
      ? token
      : null
  const invoice =
    /^ln(?:bc|tb|bcrt|tbs)[0-9a-z]+$/i.test(token) && token.length <= 8192
      ? token
      : null
  const currency =
    !invoice && /^[a-z]{3}$/i.test(words[0] || '')
      ? words.shift().toUpperCase()
      : null
  const tokenAmount = invoice ? '' : words.shift() || ''
  const amount = !invoice && !currency ? tipAmount(tokenAmount) : null
  const fiat =
    currency &&
    /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(tokenAmount) &&
    tokenAmount.length <= 16 &&
    Number(tokenAmount) > 0
      ? {currency, amount: tokenAmount}
      : null
  const memo = words.join(' ')
  if (
    (!invoice && (!(recipient || address) || !(amount || fiat))) ||
    memo.length > 512
  )
    return {
      name,
      error:
        'Usage: /tip <npub or Lightning address> 100 [memo], /tip <npub or Lightning address> EUR 5.50 [memo], or /tip <BOLT11 invoice> [memo] (up to 512 characters).'
    }
  return {name, recipient, address, invoice, amount, fiat, memo, addressed}
}
