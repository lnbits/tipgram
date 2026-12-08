import test from 'node:test'
import assert from 'node:assert/strict'
import {parseCommand} from '../src/protocol.mjs'
import {maintainPayments, runWalletCommand} from '../src/wallets.mjs'

const bot = {id: 'b'.repeat(64), pub: 'b'.repeat(64), banned: []}
const sender = 'a'.repeat(64)
const source = {id: 'f'.repeat(64), pubkey: sender}
const origin = 'wss://chat.example'
const npub = 'npub1q7k3m' + 'p'.repeat(48) + '9x4az'
const tip = {
  name: 'tip',
  address: 'alice@example.com',
  amount: 25,
  memo: 'thank you'
}

function fixture() {
  const rows = new Map(),
    debits = [],
    quotes = []
  const host = {
    storageGet({table, id}) {
      return {dataJson: rows.get(table + ':' + id)}
    },
    storageSet({table, dataJson}) {
      rows.set(table + ':' + JSON.parse(dataJson).id, dataJson)
    },
    storageGetPaginated({table, filtersJson}) {
      const {status} = JSON.parse(filtersJson)
      const found = [...rows]
        .filter(([key]) => key.startsWith(table + ':'))
        .map(([, value]) => JSON.parse(value))
        .filter(row => row.status === status)
        .sort((a, b) => a.next_check - b.next_check)
      return {rowsJson: JSON.stringify(found.slice(0, 1))}
    },
    createWallet({name}) {
      assert.equal(name, 'npub1q7k3m...9x4az')
      return {walletId: 'sender-wallet'}
    },
    walletBalance() {
      return {balanceSat: 1000n}
    },
    payLnurl(request) {
      quotes.push(request)
      assert.equal(request.fetchOnly, true)
      return {ok: true, paymentRequest: 'test-invoice'}
    },
    payInvoice(request) {
      debits.push(request)
      return {ok: true, pending: true}
    },
    refreshPayment(request) {
      assert.deepEqual(request, {walletId: 'sender-wallet', checkingId: 'h'})
      return {success: true, pending: false, paymentHash: 'h'}
    }
  }
  const lightning = {
    validateInvoice: () => ({valid: true}),
    decodeInvoice: () => ({paymentHash: 'h', amountMsat: 25000n})
  }
  return {api: {host, lightning, encode: () => npub}, debits, quotes, rows}
}

test('external tips fetch a single invoice, save its hash before paying and reconcile after a host interruption', () => {
  const {api, debits, quotes, rows} = fixture()
  api.host.payInvoice = req => {
    debits.push(req)
    const row = JSON.parse(rows.get('commands:' + bot.pub + ':' + source.id))
    assert.equal(row.status, 'checking')
    assert.equal(JSON.parse(row.value_json).hash, 'h')
    throw new Error('interrupted after submitting')
  }
  const run = relay => runWalletCommand(api, bot, source, tip, relay, 1000)
  assert.throws(() => run(origin), /interrupted/)
  assert.match(run('wss://second.example'), /Checking/)
  assert.equal(quotes.length, 1)
  assert.equal(quotes[0].comment, 'thank you')
  assert.equal(debits[0].description, 'thank you')
  assert.equal(debits[0].maxSat, 25n)
  const notices = []
  const notify = e => {
    notices.push(e)
    return true
  }
  maintainPayments(api.host, bot, 1060, notify)
  maintainPayments(api.host, bot, 1120, notify)
  maintainPayments(api.host, bot, 1180, notify)
  assert.equal(debits.length, 1)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0].origins, [origin, 'wss://second.example'])
  assert.match(run(origin), /^Sent 25 sats/)
})

test('an address returning an invoice for the wrong amount cannot debit a wallet', () => {
  const {api, debits} = fixture()
  api.lightning.decodeInvoice = () => ({paymentHash: 'h', amountMsat: 26000n})
  assert.match(
    runWalletCommand(api, bot, source, tip, origin, 1000),
    /does not match/
  )
  assert.equal(debits.length, 0)
})

test('command parsing keeps the tip memo and distinguishes a recipient from the addressed bot', () => {
  const profile =
    'nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqpzdmhxue69uhhyetvv9ujuetcv9khqmr99mvt54'
  const pub = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  assert.equal(
    parseCommand('/tip nostr:' + profile + ' 10 hi @bob', npub, bot.pub)
      .recipient,
    pub
  )
  const command = parseCommand(
    'nostr:' + profile + ' /tip Alice@example.com 10 hi @bob',
    npub,
    pub
  )
  assert.equal(command.addressed, true)
  assert.equal(command.memo, 'hi @bob')
  assert.equal(
    parseCommand(
      'nostr:' + profile + ' /tip Alice@example.com 10',
      npub,
      bot.pub
    ),
    null
  )
  for (const amount of ['0', '-1', '1.5', '1e9', '9007199254740991'])
    assert.ok(parseCommand('/tip alice@example.com ' + amount, npub, pub).error)
  assert.ok(parseCommand('/tip @alice 10', npub, pub).error)
})

test('an unconfirmed debit gets bounded lookups, one review DM and no repeat debit', () => {
  const {api, debits} = fixture()
  api.host.payInvoice = req => {
    debits.push(req)
    return {ok: false, error: 'unknown'}
  }
  api.host.refreshPayment = () => {
    throw new Error('No payment record')
  }
  assert.match(runWalletCommand(api, bot, source, tip, origin, 0), /Checking/)
  const reports = []
  const notify = e => {
    reports.push(e.notice)
    return true
  }
  for (const clock of [60, 120, 180])
    assert.throws(
      () => maintainPayments(api.host, bot, clock, notify),
      /No payment/
    )
  maintainPayments(api.host, bot, 240, notify)
  maintainPayments(api.host, bot, 300, notify)
  assert.equal(reports.length, 1)
  assert.match(reports[0], /check payment h/)
  assert.equal(debits.length, 1)
})

test('one payment job handles one due record and gives other stages a turn', () => {
  const {api, rows, debits} = fixture()
  for (const [id, status] of [
    ['notice', 'notify'],
    ['tip', 'checking']
  ]) {
    api.host.storageSet({
      table: 'commands',
      dataJson: JSON.stringify({
        id,
        status,
        next_check: 0,
        value_json: JSON.stringify({
          id,
          sender,
          walletId: 'sender-wallet',
          hash: 'h',
          amount: 25
        })
      })
    })
  }
  let notices = 0
  const notify = () => {
    notices++
    return true
  }
  maintainPayments(api.host, bot, 0, notify)
  assert.equal(notices, 1)
  assert.equal(JSON.parse(rows.get('commands:tip')).status, 'checking')
  maintainPayments(api.host, bot, 60, notify)
  assert.equal(JSON.parse(rows.get('commands:tip')).status, 'notify')
  assert.equal(notices, 1)
  assert.equal(debits.length, 0)
})

test('fiat prefix accepts decimal amounts and keeps legacy sats, invoice amounts, and memos', () => {
  const cmd = input =>
    parseCommand('/tip alice@example.org ' + input, npub, bot.pub)
  assert.deepEqual(cmd('euR 5.50 coffee').fiat, {
    currency: 'EUR',
    amount: '5.50'
  })
  assert.equal(cmd('EUR 5.50 coffee').memo, 'coffee')
  assert.equal(cmd('5 EUR coffee').amount, 5)
  assert.equal(cmd('5 EUR coffee').memo, 'EUR coffee')
  assert.equal(
    parseCommand('/tip lnbc1abc EUR 5 memo', npub, bot.pub).memo,
    'EUR 5 memo'
  )
  for (const raw of [
    'EUR',
    'EUR -1',
    'EUR 0.00',
    'EUR Infinity',
    'EUR 1e4',
    'EUR 2,50',
    'EUR 5.0.5'
  ])
    assert.ok(cmd(raw).error)
})

test('fiat quote is saved before payment and pending success creates one recipient receipt', () => {
  const {api, rows, debits} = fixture()
  const recipient = 'c'.repeat(64)
  const cmd = {
    ...tip,
    address: null,
    recipient,
    amount: null,
    fiat: {currency: 'EUR', amount: '1.50'}
  }
  let lookups = 0
  api.listCurrencies = () => ({currencies: ['EUR']})
  api.rate = () => ({rate: lookups++ ? 200 : 10.3})
  api.host.createInvoice = req => {
    assert.equal(req.amount, 15)
    return {paymentHash: 'h', paymentRequest: 'invoice', checkingId: 'h'}
  }
  const receiptKey = 'commands:' + bot.id + ':tip-receipt:h'
  const originalPay = api.host.payInvoice
  api.host.payInvoice = req => {
    const saved = JSON.parse(
      JSON.parse(rows.get('commands:' + bot.id + ':' + source.id)).value_json
    )
    assert.equal(saved.amount, 15)
    assert.equal(saved.fiat.rate, 10.3)
    assert.equal(req.maxSat, 15n)
    return originalPay(req)
  }
  const liveBot = {...bot, relays: [origin]}
  const run = () => runWalletCommand(api, liveBot, source, cmd, origin, 1000)
  assert.match(run(), /Checking/)
  assert.match(run(), /Checking/)
  assert.equal(rows.has(receiptKey), false)
  maintainPayments(api.host, liveBot, 1060, () => true)
  assert.equal(JSON.parse(rows.get(receiptKey)).status, 'tip-receipt')
  assert.equal(run(), 'Sent 15 sats (€1.50).')
  assert.equal(debits.length, 1)
  assert.equal(lookups, 1)
})

test('unavailable, unsupported, sub-sat or overflowing fiat quotes cannot create a wallet or debit', () => {
  for (const [currency, rate, expected] of [
    ['ZZZ', 10, /Unsupported/],
    ['USD', 0, /unavailable/],
    ['USD', NaN, /unavailable/],
    ['USD', 0.001, /amount/],
    ['USD', 1e20, /amount/]
  ]) {
    const {api, debits} = fixture()
    api.listCurrencies = () => ({currencies: ['USD']})
    api.rate = () => {
      assert.notEqual(currency, 'ZZZ')
      return {rate}
    }
    api.host.createWallet = () => assert.fail('Unexpected wallet creation')
    assert.match(
      runWalletCommand(
        api,
        bot,
        source,
        {...tip, fiat: {currency, amount: '1.00'}},
        origin,
        0
      ),
      expected
    )
    assert.equal(debits.length, 0)
  }
})

test('fiat Lightning address uses the saved sats for both invoice and debit and creates no Nostr receipt', () => {
  const {api, rows, quotes, debits} = fixture()
  api.listCurrencies = () => ({currencies: ['USD']})
  api.rate = () => ({rate: 100})
  api.host.payInvoice = req => {
    debits.push(req)
    return {ok: true, success: true}
  }
  const reply = runWalletCommand(
    api,
    bot,
    source,
    {...tip, amount: null, fiat: {amount: '0.25', currency: 'USD'}},
    origin,
    1000
  )
  assert.equal(reply, 'Sent 25 sats (0.25 USD).')
  assert.equal(quotes[0].amount, 25)
  assert.equal(quotes[0].comment, tip.memo)
  assert.equal(debits[0].maxSat, 25n)
  assert.ok(![...rows.keys()].some(k => k.includes(':tip-receipt:')))
})

test('failed or blocked npub tips do not queue a recipient receipt', () => {
  const {api, rows, debits} = fixture()
  const recipient = 'c'.repeat(64)
  const cmd = {...tip, address: null, recipient}
  api.host.createInvoice = () => ({
    paymentHash: 'h',
    paymentRequest: 'invoice',
    checkingId: 'h'
  })
  api.host.payInvoice = req => {
    debits.push(req)
    return {ok: true, success: false, pending: false}
  }
  assert.match(
    runWalletCommand(
      api,
      {...bot, banned: [recipient]},
      source,
      cmd,
      origin,
      0
    ),
    /blocked/
  )
  assert.equal(debits.length, 0)
  assert.match(runWalletCommand(api, bot, source, cmd, origin, 0), /failed/)
  assert.ok(![...rows.keys()].some(k => k.includes(':tip-receipt:')))
})

test('a pending pre-upgrade npub tip recovers its recipient from its own invoice', () => {
  const {api, rows, debits} = fixture()
  const id = bot.id + ':' + source.id
  const recipient = 'c'.repeat(64)
  const entry = {
    id,
    event: source.id,
    sender,
    name: 'tip',
    amount: 25,
    hash: 'h',
    walletId: 'sender-wallet',
    origins: [origin]
  }
  api.host.storageSet({
    table: 'commands',
    dataJson: JSON.stringify({
      id,
      status: 'checking',
      next_check: 0,
      value_json: JSON.stringify(entry)
    })
  })
  api.host.storageSet({
    table: 'invoices',
    dataJson: JSON.stringify({
      id: bot.id + ':h',
      value_json: JSON.stringify({
        command: id,
        recipient,
        notify: false,
        walletId: 'alice'
      })
    })
  })
  maintainPayments(api.host, bot, 0, () => assert.fail('Unexpected sender DM'))
  const receipt = JSON.parse(rows.get('commands:' + bot.id + ':tip-receipt:h'))
  assert.equal(receipt.status, 'tip-receipt')
  assert.equal(JSON.parse(receipt.value_json).recipient, recipient)
  assert.equal(debits.length, 0)
})
