import test from 'node:test'
import assert from 'node:assert/strict'
import {
  relayUrl,
  currencyCommand,
  quoteText,
  directRecipients,
  roomAddress
} from '../src/protocol.mjs'

test('commands may address one bot or every bot in the conversation', () => {
  const key = 'npub1example'
  for (const [text, result] of [
    ['/price', 'USD'],
    ['/PRICE eur', 'EUR'],
    ['nostr:' + key + ' /price EUR', 'EUR'],
    ['/price @' + key, 'USD'],
    ['@OtherBot /price', null],
    ['/price EUR nostr:npub1other', null],
    ['the /price', null],
    ['/pricey', null],
    ['/price USD EUR', ''],
    ['/price ???', '']
  ])
    assert.equal(currencyCommand(text, key), result)
})

test('Anagram profile mentions select the addressed bot', () => {
  const pub = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  const profile =
    'nprofile1qqs8n0nx0muaewav2ksx99wwsu9swq5mlndjmn3gm9vl9q2mzmup0xqpzdmhxue69uhhyetvv9ujuetcv9khqmr99mvt54'
  const command = '/price EUR nostr:' + profile
  assert.equal(currencyCommand(command, 'npub1example', pub), 'EUR')
  assert.equal(currencyCommand(command, 'npub1example', '0'.repeat(64)), null)
  assert.equal(
    currencyCommand(command.slice(0, -1) + '!', 'npub1example', pub),
    null
  )
  assert.equal(currencyCommand(command.slice(0, -2), 'npub1example', pub), null)
})

test('quotes use fiat per bitcoin and handle an unavailable or unsupported currency', () => {
  const currencies = () => ({currencies: ['EUR']})
  assert.equal(
    quoteText('EUR', currencies, () => ({rate: 1100, price: 92345.67})),
    '1 BTC = 92,345.67 EUR'
  )
  assert.match(
    quoteText('EUR', currencies, () => ({price: 0})),
    /unavailable/
  )
  assert.match(quoteText('XYZ', currencies, assert.fail), /Unsupported/)
  assert.match(quoteText('', assert.fail, assert.fail), /Usage/)
})

test('configured and advertised relays share one canonical form', () => {
  assert.equal(relayUrl('wss://Relay.Example:443/'), 'wss://relay.example')
  assert.equal(relayUrl('wss://a.example:9443/one'), 'wss://a.example:9443/one')
  for (const bad of [
    'ws://relay.test',
    'wss://user@relay.test',
    'wss://relay.test/#x',
    'wss://relay.test/?token=1',
    'wss://relay.test:98765',
    undefined
  ])
    assert.equal(relayUrl(bad), null)
})

test('a multi-person DM keeps its participants and cannot carry private group proof tags', () => {
  const bot = {pub: 'a'.repeat(64)},
    bob = 'b'.repeat(64),
    eve = 'c'.repeat(64)
  const rumor = {
    pubkey: bob,
    tags: [
      ['p', bot.pub],
      ['p', eve]
    ]
  }
  assert.deepEqual(directRecipients(bot, rumor), [bob, eve])
  assert.deepEqual(directRecipients(bot, {...rumor, tags: [['p', eve]]}), [])
  assert.deepEqual(
    directRecipients(bot, {...rumor, tags: [...rumor.tags, ['h', eve]]}),
    []
  )
  assert.equal(roomAddress('34550:' + bob + ':market'), true)
  assert.equal(roomAddress('34550:wrong:market'), false)
})
