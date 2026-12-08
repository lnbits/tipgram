;(() => {
  const element = id => document.getElementById(id)
  const call = window.tipgramBridge.call
  const lines = id =>
    element(id)
      .value.split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
  let current,
    busy = false

  function render(data, settings) {
    current = data
    element('npub').value = data.npub
    element('copy-key').disabled = false
    element('status').textContent = data.running ? 'Running' : 'Stopped'
    element('status').dataset.running = String(data.running)
    element('connections').textContent = data.running
      ? data.connected.length + ' / ' + data.relays.length + ' relays connected'
      : ''
    element('toggle').textContent = data.running ? 'Stop bot' : 'Start bot'
    element('toggle').disabled = !data.running && !data.relays.length
    if (settings) {
      element('relays').value = data.relays.join('\n')
      element('banned').value = data.banned.join('\n')
      element('rooms').value = data.rooms.join('\n')
    }
    element('groups-section').hidden = !data.groups.length
    element('groups').replaceChildren(
      ...data.groups.map(group => {
        const li = document.createElement('li')
        const label = document.createElement('div')
        const name = document.createElement('strong')
        name.textContent = group.name || 'Private group'
        const detail = document.createElement('small')
        detail.textContent =
          group.pubkey.slice(0, 10) +
          '…' +
          group.pubkey.slice(-6) +
          ' · Epoch ' +
          group.epoch +
          (group.conflict ? ' · Conflicting tickets' : '')
        detail.title = group.pubkey
        label.append(name, detail)
        const action = document.createElement('button')
        action.type = 'button'
        action.textContent = group.subscribed
          ? 'Unsubscribe'
          : 'Subscribe again'
        action.setAttribute(
          'aria-label',
          action.textContent + ' · ' + (group.name || detail.textContent)
        )
        action.addEventListener('click', () =>
          perform(
            () =>
              call('/group-subscription', 'PUT', {
                pubkey: group.pubkey,
                subscribed: !group.subscribed
              }),
            false,
            group.subscribed
              ? 'Unsubscribed from group.'
              : 'Subscribed to group.'
          )
        )
        li.append(label, action)
        return li
      })
    )
  }

  async function perform(work, settings, message) {
    if (busy) return
    busy = true
    element('toggle').disabled = element('save').disabled = true
    try {
      render(await work(), settings)
      element('notice').textContent = message
      element('notice').dataset.error = 'false'
    } catch (error) {
      element('notice').textContent = error.message
      element('notice').dataset.error = 'true'
    } finally {
      busy = false
      element('toggle').disabled =
        !current || (!current.running && !current.relays.length)
      element('save').disabled = !current
    }
  }

  const keyDialog = element('manual-copy')
  const manualKey = element('manual-key')
  const copyButton = element('copy-key')
  keyDialog.addEventListener('close', () => {
    manualKey.value = ''
  })
  element('hide-key').addEventListener('click', () => keyDialog.close())
  window.addEventListener('pagehide', () => {
    if (keyDialog.open) keyDialog.close()
    manualKey.value = ''
  })
  copyButton.addEventListener('click', async () => {
    copyButton.disabled = true
    const notice = element('notice')
    try {
      const {nsec} = await call('/bot-key', 'POST')
      try {
        await navigator.clipboard.writeText(nsec)
      } catch {
        keyDialog.showModal()
        manualKey.value = nsec
        manualKey.select()
        if (!document.execCommand('copy')) return
        keyDialog.close()
      }
      notice.textContent = 'Bot nsec copied.'
      notice.dataset.error = 'false'
    } catch {
      notice.textContent = 'Could not copy the bot key.'
      notice.dataset.error = 'true'
    } finally {
      copyButton.disabled = false
    }
  })
  element('save').addEventListener('click', () => {
    perform(
      () =>
        call('/settings', 'PUT', {
          relays: lines('relays'),
          rooms: lines('rooms'),
          banned: lines('banned')
        }),
      true,
      'Settings saved.'
    )
  })
  element('toggle').addEventListener('click', () => {
    perform(
      () => call('/running', 'POST', {running: !current.running}),
      false,
      ''
    )
  })
  perform(() => call('/state'), true, '')
  setInterval(() => {
    if (!busy && !document.hidden && current?.running)
      perform(() => call('/state'), false, '')
  }, 30000)
})()
