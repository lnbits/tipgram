// The host serializes every Tipgram export under the same operator lock.
// Command IDs and wallet bindings outlive the short relay delivery cache.
function read(host, table, id) {
  const row = host.storageGet({table, id}).dataJson
  return row ? JSON.parse(row) : null
}

function put(host, table, row) {
  host.storageSet({table, dataJson: JSON.stringify(row)})
}

function record(host, table, id) {
  const row = read(host, table, id)
  return row && JSON.parse(row.value_json)
}

function writeCommand(host, entry, status, nextCheck = 0) {
  put(host, 'commands', {
    id: entry.id,
    status,
    next_check: nextCheck,
    value_json: JSON.stringify(entry)
  })
}

function finish(host, entry, reply) {
  entry.reply = reply
  writeCommand(host, entry, 'done')
  return reply
}

function tipAmountText(entry) {
  if (!entry.fiat) return entry.amount + ' sats'
  const {currency, amount} = entry.fiat
  const fiat = currency === 'EUR' ? '€' + amount : amount + ' ' + currency
  return entry.amount + ' sats (' + fiat + ')'
}

function confirmTip(host, bot, entry, notifySender) {
  // Older pending tips recorded their Nostr recipient on the incoming invoice.
  if (entry.recipient === undefined) {
    const link = record(host, 'invoices', bot.id + ':' + entry.hash)
    if (link?.command === entry.id && link.notify === false)
      entry.recipient = link.recipient
  }
  if (entry.recipient) {
    // Creating the receipt first is safe to repeat after an interrupted debit.
    // The payment hash identifies one transfer, independently of relay events.
    const id = bot.id + ':tip-receipt:' + entry.hash
    if (!read(host, 'commands', id))
      writeCommand(
        host,
        {
          id,
          sender: entry.sender,
          recipient: entry.recipient,
          amountText: tipAmountText(entry)
        },
        'tip-receipt'
      )
  }
  entry.reply = 'Sent ' + tipAmountText(entry) + '.'
  if (notifySender) entry.notice = entry.reply
  writeCommand(host, entry, notifySender ? 'notify' : 'done')
  return entry.reply
}

export function acknowledgeTipReceipt(host, id, eventId, url, relays) {
  const row = read(host, 'commands', id)
  if (row?.status !== 'tip-receipt') return
  const entry = JSON.parse(row.value_json)
  if (entry.gift?.id !== eventId) return
  entry.acked ||= []
  if (!entry.acked.includes(url)) entry.acked.push(url)
  if (relays.every(relay => entry.acked.includes(relay))) {
    writeCommand(host, {id}, 'done')
  } else writeCommand(host, entry, 'tip-receipt', row.next_check)
}

function walletFor(host, bot, pubkey, encode) {
  const id = bot.id + ':' + pubkey
  const existing = read(host, 'wallets', id)
  if (existing && !existing.manual_only) return existing.wallet_id
  const npub = encode(pubkey)
  // Never recover by display name. Different pubkeys can have the same short name.
  put(host, 'wallets', {id, wallet_id: '', npub, manual_only: false})
  const wallet = host.createWallet({
    name: npub.slice(0, 10) + '...' + npub.slice(-5)
  })
  put(host, 'wallets', {id, wallet_id: wallet.walletId, npub})
  return wallet.walletId
}

function createInvoice(host, bot, entry, recipient, walletId, memo, notify) {
  const invoice = host.createInvoice({
    walletId,
    amount: entry.amount,
    currency: 'sat',
    memo,
    tag: 'tipgram',
    extra: [['source_id', entry.id]]
  })
  put(host, 'invoices', {
    id: bot.id + ':' + invoice.paymentHash,
    value_json: JSON.stringify({command: entry.id, recipient, walletId, notify})
  })
  return invoice
}

export function isBanned(bot, pubkey) {
  return (bot.banned || []).includes(pubkey)
}

export function rememberRelay(host, bot, event, origin) {
  const row = read(host, 'commands', bot.id + ':' + event)
  if (!row) return
  const entry = JSON.parse(row.value_json)
  if (entry.origins.includes(origin)) return
  entry.origins.push(origin)
  writeCommand(host, entry, row.status, row.next_check)
}

export function runWalletCommand(api, bot, source, cmd, origin, clock) {
  const {host, encode, lightning} = api
  const id = bot.id + ':' + source.id
  const previous = read(host, 'commands', id)
  if (previous) {
    const old = JSON.parse(previous.value_json)
    if (!old.origins.includes(origin)) {
      old.origins.push(origin)
      writeCommand(host, old, previous.status, previous.next_check)
    }
    // A previous invocation stopped before recording a payable invoice.
    if (previous.status === 'processing')
      return finish(
        host,
        old,
        'This command was interrupted before payment. Send a new command to try again.'
      )
    return old.reply
  }
  if (cmd.recipient && isBanned(bot, cmd.recipient))
    return 'This recipient is blocked.'
  if (cmd.recipient === source.pubkey) return 'Choose a different recipient.'
  const entry = {
    id,
    event: source.id,
    sender: source.pubkey,
    origins: [origin],
    amount: cmd.amount,
    name: cmd.name,
    recipient: cmd.recipient || null
  }
  if (cmd.fiat) {
    const {currency, amount} = cmd.fiat
    if (!api.listCurrencies().currencies.includes(currency))
      return finish(host, entry, 'Unsupported currency: ' + currency + '.')
    const perUnit = api.rate({currency}).rate
    if (!Number.isFinite(perUnit) || perUnit <= 0)
      return finish(
        host,
        entry,
        'Exchange rate unavailable for ' + currency + '.'
      )
    // LNbits converts fiat to whole sats by rounding down.
    const sats = Math.floor(Number(amount) * perUnit)
    if (sats < 1 || !Number.isSafeInteger(sats * 1000))
      return finish(
        host,
        entry,
        'Choose an amount between 1 sat and the supported maximum.'
      )
    entry.fiat = {currency, amount, rate: perUnit}
    entry.amount = sats
  }
  writeCommand(host, entry, 'processing', clock + 60)
  let decoded
  if (cmd.invoice) {
    if (!lightning.validateInvoice({bolt11: cmd.invoice}).valid)
      return finish(host, entry, 'Invalid Lightning invoice.')
    decoded = lightning.decodeInvoice({bolt11: cmd.invoice})
    const msat = decoded.amountMsat
    if (
      !msat ||
      msat <= 0n ||
      msat % 1000n ||
      msat > BigInt(Number.MAX_SAFE_INTEGER)
    )
      return finish(
        host,
        entry,
        'Use an invoice for a positive whole number of sats.'
      )
    entry.amount = Number(msat / 1000n)
  }
  entry.walletId = walletFor(host, bot, source.pubkey, encode)
  const unavailable =
    'Wallet creation was interrupted. Ask the bot operator to check the wallet.'
  if (!entry.walletId) return finish(host, entry, unavailable)
  if (cmd.name === 'balance') {
    const {balanceSat} = host.walletBalance({walletId: entry.walletId})
    return finish(host, entry, 'Your balance: ' + balanceSat + ' sats.')
  }
  if (cmd.name === 'invoice') {
    const invoice = createInvoice(
      host,
      bot,
      entry,
      source.pubkey,
      entry.walletId,
      'Tipgram deposit',
      true
    )
    entry.hash = invoice.paymentHash
    entry.reply = invoice.paymentRequest
    writeCommand(host, entry, 'awaiting', clock + 300)
    return entry.reply
  }

  if (
    host.walletBalance({walletId: entry.walletId}).balanceSat <
    BigInt(entry.amount)
  )
    return finish(host, entry, 'Insufficient funds for this tip.')
  let bolt11 = cmd.invoice
  if (cmd.recipient) {
    const target = walletFor(host, bot, cmd.recipient, encode)
    if (!target) return finish(host, entry, unavailable)
    const invoice = createInvoice(
      host,
      bot,
      entry,
      cmd.recipient,
      target,
      cmd.memo || 'Tipgram tip',
      false
    )
    bolt11 = invoice.paymentRequest
    entry.hash = invoice.paymentHash
  } else {
    if (cmd.address) {
      // Only fetch an invoice here. The debit always uses the recorded payment hash.
      const quote = host.payLnurl({
        walletId: entry.walletId,
        lnurl: cmd.address,
        amount: entry.amount,
        currency: 'sat',
        comment: cmd.memo || undefined,
        description: cmd.memo,
        maxSat: BigInt(entry.amount),
        extra: [],
        fetchOnly: true
      })
      if (!quote.ok || !quote.paymentRequest)
        return finish(
          host,
          entry,
          'Could not get an invoice for that Lightning address.'
        )
      bolt11 = quote.paymentRequest
      decoded = lightning.decodeInvoice({bolt11})
    }
    if (
      !decoded.paymentHash ||
      decoded.amountMsat !== BigInt(entry.amount) * 1000n
    )
      return finish(host, entry, 'The invoice amount does not match the tip.')
    entry.hash = decoded.paymentHash
    const local = record(host, 'invoices', bot.id + ':' + entry.hash)
    if (local && isBanned(bot, local.recipient))
      return finish(host, entry, 'This recipient is blocked.')
    if (local?.walletId === entry.walletId)
      return finish(host, entry, 'Choose a different recipient.')
  }
  // From here on even an interrupted host call may have moved money. Recovery
  // only looks up this hash in the sender's wallet; it never submits a new debit.
  entry.reply =
    'Checking your ' + entry.amount + ' sat tip. I’ll DM you the result.'
  writeCommand(host, entry, 'checking', clock + 60)
  const result = host.payInvoice({
    walletId: entry.walletId,
    paymentRequest: bolt11,
    maxSat: BigInt(entry.amount),
    description: cmd.memo || 'Tipgram tip',
    extra: [['source_id', id]]
  })
  // The host can report an existing pending payment or an uncertain backend
  // result as an error without a structured status. Reconcile from its hash.
  if (!result.ok) return entry.reply
  if (result.success) return confirmTip(host, bot, entry, false)
  if (result.pending) return entry.reply
  return finish(host, entry, 'The tip failed.')
}

export function markInvoicePaid(host, bot, event) {
  if (
    event.status !== 'success' ||
    event.pending ||
    event.extension !== 'tipgram'
  )
    return
  const link = record(host, 'invoices', bot.id + ':' + event.paymentHash)
  if (
    !link?.notify ||
    link.walletId !== event.walletId ||
    link.command !== event.extra?.source_id
  )
    return
  const entry = record(host, 'commands', link.command)
  if (
    !entry ||
    entry.name !== 'invoice' ||
    entry.hash !== event.paymentHash ||
    entry.notified ||
    entry.notice
  )
    return
  entry.notice = 'Your invoice for ' + entry.amount + ' sats was paid.'
  writeCommand(host, entry, 'notify')
}

function nextDue(host, status, clock) {
  const page = host.storageGetPaginated({
    table: 'commands',
    filtersJson: JSON.stringify({status}),
    search: '',
    searchFields: [],
    sortBy: 'next_check',
    descending: false,
    limit: 1,
    offset: 0
  })
  const row = JSON.parse(page.rowsJson)[0]
  return row && row.next_check <= clock ? JSON.parse(row.value_json) : null
}

export function maintainPayments(host, bot, clock, notify, sendReceipt) {
  // Rotate the starting status so a busy deposit queue cannot starve tip checks.
  const statuses = [
    'notify',
    'checking',
    'awaiting',
    'processing',
    'tip-receipt'
  ]
  const start = Math.floor(clock / 60) % statuses.length
  let entry, stage
  for (let i = 0; i < statuses.length; i++) {
    stage = statuses[(start + i) % statuses.length]
    entry = nextDue(host, stage, clock)
    if (entry) break
  }
  if (!entry) return
  if (stage === 'tip-receipt') {
    if (
      isBanned(bot, entry.recipient) ||
      (bot.relays.length && bot.relays.every(url => entry.acked?.includes(url)))
    ) {
      writeCommand(host, {id: entry.id}, 'done')
      return
    }
    const checkpoint = delay => writeCommand(host, entry, stage, clock + delay)
    checkpoint(60)
    sendReceipt(entry, checkpoint)
    return
  }
  if (stage === 'processing') {
    entry.reply =
      'This command was interrupted before payment. Send a new command to try again.'
    entry.notice = entry.reply
    writeCommand(host, entry, 'notify')
    return
  }
  if (stage === 'notify') {
    writeCommand(host, entry, 'notify', clock + 60)
    if (isBanned(bot, entry.sender) || notify(entry)) {
      entry.notified = true
      delete entry.notice
      writeCommand(host, entry, 'done')
    }
    return
  }
  if (stage === 'awaiting') {
    writeCommand(host, entry, 'awaiting', clock + 600)
    const status = host.refreshPayment({
      walletId: entry.walletId,
      checkingId: entry.hash
    })
    if (status.paymentHash === entry.hash && !status.pending) {
      if (status.success) {
        entry.notice = 'Your invoice for ' + entry.amount + ' sats was paid.'
        writeCommand(host, entry, 'notify')
      } else writeCommand(host, entry, 'done')
    }
    return
  }
  // Move this row behind other checks before any host call that might trap.
  entry.missedChecks = (entry.missedChecks || 0) + 1
  const nextCheck = clock + Math.min(3600, (entry.checks || 1) * 60)
  if (entry.missedChecks >= 3) {
    entry.reply =
      'Could not confirm your tip. Ask the operator to check payment ' +
      entry.hash +
      ' before trying again.'
    entry.notice = entry.reply
    writeCommand(host, entry, 'notify')
  } else writeCommand(host, entry, 'checking', nextCheck)
  const status = host.refreshPayment({
    walletId: entry.walletId,
    checkingId: entry.hash
  })
  if (status.paymentHash !== entry.hash) return
  if (status.pending) {
    entry.missedChecks = 0
    entry.checks = (entry.checks || 1) + 1
    entry.reply =
      'Checking your ' + entry.amount + ' sat tip. I’ll DM you the result.'
    delete entry.notice
    writeCommand(host, entry, 'checking', nextCheck)
    return
  }
  if (status.success) return confirmTip(host, bot, entry, true)
  entry.reply = 'The tip failed.'
  entry.notice = entry.reply
  writeCommand(host, entry, 'notify')
}
