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
