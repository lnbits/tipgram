// Each relay delivery has its own durable receipt. A fuel trap leaves only
// that envelope pending. Other live commands never wait for the retry job.
const table = 'envelopes'

function page(host, filters, limit) {
  const result = host.storageGetPaginated({
    table,
    filtersJson: JSON.stringify(filters),
    search: '',
    searchFields: [],
    sortBy: 'expires',
    descending: false,
    limit,
    offset: 0
  })
  return {rows: JSON.parse(result.rowsJson), total: Number(result.total)}
}

function put(host, row) {
  host.storageSet({table, dataJson: JSON.stringify(row)})
}

function drop(host, row) {
  host.storageDelete({table: 'messages', id: row.id})
  host.storageDelete({table, id: row.id})
}

export function acceptEnvelope(
  host,
  bot,
  event,
  origin,
  clock,
  window,
  attempts,
  verify
) {
  const id = bot.pub + ':' + event.id + ':' + origin
  const generation = bot.inboxGeneration || 0
  const existing = host.storageGet({table, id}).dataJson
  if (existing) {
    const row = JSON.parse(existing)
    if (row.generation === generation && row.expires > clock && row.attempts)
      return null
  }
  if (verify && !verify()) return null
  if (!existing && page(host, {}, 0).total >= 256) {
    const [oldest] = page(host, {}, 1).rows
    if (oldest.expires > clock) return null
    drop(host, oldest)
  }
  // With a full retry queue a fresh command can still run live. Persist the
  // failure receipt first so relay replay cannot repeatedly trap the socket.
  const pending = page(host, {pending: true, generation}, 0).total < 24
  const row = {
    id,
    generation,
    origin,
    expires: clock + window,
    pending,
    attempts,
    failed: !pending
  }
  if (pending) {
    // Reserve the receipt before the body, so cleanup can always reach it.
    // Redelivery can finish a reservation interrupted between the two writes.
    put(host, {...row, attempts: 0})
    host.storageSet({
      table: 'messages',
      dataJson: JSON.stringify({id, value_json: JSON.stringify(event)})
    })
  }
  put(host, row)
  return row
}

export function finishEnvelope(host, row, failed = false) {
  put(host, {...row, pending: false, failed})
  if (row.pending) host.storageDelete({table: 'messages', id: row.id})
}

export function retryEnvelope(host, bot, clock, process) {
  const [row] = page(
    host,
    {pending: true, generation: bot.inboxGeneration || 0},
    1
  ).rows
  if (!row) return
  if (
    row.expires <= clock ||
    !bot.relays.includes(row.origin) ||
    row.attempts >= 2
  ) {
    finishEnvelope(host, row, row.attempts >= 2)
    return
  }
  // Checkpoint before reading ciphertext. Even an oversized body that exhausts
  // fuel during the read cannot block the next envelope indefinitely.
  row.attempts++
  put(host, row)
  const data = host.storageGet({table: 'messages', id: row.id}).dataJson
  if (data) process(JSON.parse(JSON.parse(data).value_json), row.origin)
  finishEnvelope(host, row, !data)
}

export function cleanEnvelopes(host, clock) {
  for (const row of page(host, {}, 8).rows) {
    if (row.expires > clock) break
    drop(host, row)
  }
}
