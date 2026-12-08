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
    element('open-settings').disabled = false
    element('block-new').disabled = false
    if (settings) loadUsers()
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
      return true
    } catch (error) {
      element('notice').textContent = error.message
      element('notice').dataset.error = 'true'
      if (settingsDialog.open)
        element('settings-notice').textContent = error.message
      return false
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
  const settingsDialog = element('settings-dialog')
  element('open-settings').addEventListener('click', () => {
    element('bot-name').value = current.profile.name
    element('bot-about').value = current.profile.about
    element('bot-picture').value = current.profile.picture
    element('relays').value = current.relays.join('\n')
    element('rooms').value = current.rooms.join('\n')
    element('settings-notice').textContent = current.profilePending
      ? 'Profile waiting for relay confirmation.'
      : ''
    settingsDialog.showModal()
  })
  settingsDialog.addEventListener('close', () => {
    element('import-key').value = ''
  })
  window.addEventListener('pagehide', () => {
    element('import-key').value = ''
  })
  element('cancel-settings').addEventListener('click', () =>
    settingsDialog.close()
  )
  element('save').addEventListener('click', async () => {
    if (!element('bot-picture').reportValidity()) return
    const profile = {
      name: element('bot-name').value.trim(),
      about: element('bot-about').value.trim(),
      picture: element('bot-picture').value.trim()
    }
    const data = {relays: lines('relays'), rooms: lines('rooms')}
    if (Object.keys(profile).some(key => profile[key] !== current.profile[key]))
      data.profile = profile
    if (element('import-key').value.trim())
      data.nsec = element('import-key').value.trim()
    if (
      await perform(
        () => call('/settings', 'PUT', data),
        true,
        'Settings saved.'
      )
    )
      settingsDialog.close()
  })

  let cursors = [0],
    nextPage = null,
    loadId = 0,
    filterTimer
  const pageSize = 20
  async function loadUsers() {
    const version = ++loadId
    const search = element('user-filter').value.trim()
    const blockedOnly = element('blocked-only').checked
    const users = []
    let offset = cursors[cursors.length - 1]
    let continuation = null
    try {
      // Read only the visible page. For a sparse block filter, one extra match
      // determines whether there is another page.
      do {
        const probing = users.length === pageSize
        if (probing && continuation === null) continuation = offset
        const batch = await call('/users', 'POST', {
          offset,
          search,
          blockedOnly,
          limit: probing ? 1 : pageSize - users.length
        })
        if (loadId !== version) return
        if (probing && batch.users.length) break
        users.push(...batch.users)
        offset = batch.next
        if (offset === null) continuation = null
      } while (offset !== null)
      if (!users.length && cursors.length > 1) {
        cursors.pop()
        return loadUsers()
      }
      nextPage = continuation
      renderUsers(users)
    } catch (error) {
      if (loadId === version)
        element('users-status').textContent = error.message
    }
  }

  function renderUsers(users) {
    element('users').replaceChildren(
      ...users.map(user => {
        const row = document.createElement('tr')
        const name = row.insertCell(),
          key = row.insertCell(),
          access = row.insertCell()
        name.textContent = user.name || '—'
        key.textContent = user.npub
        const action = document.createElement('button')
        action.type = 'button'
        action.className = 'secondary'
        action.textContent = user.blocked ? 'Unblock' : 'Block'
        action.setAttribute(
          'aria-label',
          action.textContent + ' ' + (user.name || user.npub)
        )
        action.addEventListener('click', () =>
          changeBlock(user.npub, !user.blocked)
        )
        access.append(action)
        return row
      })
    )
    const start = (cursors.length - 1) * pageSize
    element('users-status').textContent = users.length
      ? 'Showing ' + (start + 1) + '–' + (start + users.length)
      : element('user-filter').value || element('blocked-only').checked
        ? 'No matching users.'
        : 'No registered users yet.'
    element('user-pages').hidden = cursors.length === 1 && nextPage === null
    element('prev-page').disabled = cursors.length === 1
    element('next-page').disabled = nextPage === null
  }

  async function changeBlock(npub, blocked) {
    return perform(
      () => call('/user-block', 'PUT', {npub, blocked}),
      true,
      blocked ? 'User blocked.' : 'User unblocked.'
    )
  }
  element('block-new').addEventListener('click', async () => {
    if (!element('block-npub').reportValidity()) return
    if (await changeBlock(element('block-npub').value.trim(), true))
      element('block-npub').value = ''
  })
  element('block-npub').addEventListener('keydown', event => {
    if (event.key === 'Enter') element('block-new').click()
  })
  for (const id of ['user-filter', 'blocked-only'])
    element(id).addEventListener('input', () => {
      cursors = [0]
      nextPage = null
      ++loadId
      clearTimeout(filterTimer)
      filterTimer = setTimeout(loadUsers, 150)
    })
  element('prev-page').addEventListener('click', () => {
    if (cursors.length > 1) cursors.pop()
    nextPage = null
    loadUsers()
  })
  element('next-page').addEventListener('click', () => {
    if (nextPage === null) return
    cursors.push(nextPage)
    nextPage = null
    loadUsers()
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
    if (!busy && !document.hidden && current && !settingsDialog.open)
      perform(() => call('/state'), true, '')
  }, 30000)
})()
