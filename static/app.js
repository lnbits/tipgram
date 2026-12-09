;(() => {
  const {createApp, nextTick, reactive, onMounted, onBeforeUnmount} = Vue
  const {call, followTheme} = window.tipgramBridge

  const app = createApp({
    setup() {
      const state = reactive({
        bot: null,
        busy: false,
        notice: '',
        error: false,
        settingsOpen: false,
        settingsNotice: '',
        form: {},
        copying: false,
        manualKey: '',
        relayUrl: '',
        blockNpub: '',
        users: [],
        usersStatus: 'Loading users…',
        search: '',
        blockedOnly: false,
        cursors: [0],
        nextPage: null
      })
      let loadId = 0,
        filterTimer,
        refreshTimer

      async function perform(work, refreshUsers, message = '') {
        if (state.busy) return false
        state.busy = true
        try {
          state.bot = await work()
          if (refreshUsers) loadUsers()
          state.notice = message
          state.error = false
          return true
        } catch (error) {
          state.notice = error.message
          state.error = true
          if (state.settingsOpen) state.settingsNotice = error.message
          return false
        } finally {
          state.busy = false
        }
      }

      function openSettings() {
        const {profile, rooms, profilePending} = state.bot
        state.form = {
          ...profile,
          rooms: rooms.join('\n'),
          nsec: ''
        }
        state.settingsNotice = profilePending
          ? 'Profile waiting for relay confirmation.'
          : ''
        state.settingsOpen = true
      }

      function closeSettings() {
        state.form.nsec = ''
        state.settingsOpen = false
        state.manualKey = ''
      }

      async function saveSettings() {
        if (!document.getElementById('bot-picture').reportValidity()) return
        const lines = text =>
          text
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
        const form = state.form
        const data = {rooms: lines(form.rooms)}
        const profile = {
          name: form.name.trim(),
          about: form.about.trim(),
          picture: form.picture.trim()
        }
        if (
          Object.keys(profile).some(
            key => profile[key] !== state.bot.profile[key]
          )
        )
          data.profile = profile
        if (form.nsec.trim()) data.nsec = form.nsec.trim()
        if (
          await perform(
            () => call('/settings', 'PUT', data),
            true,
            'Settings saved.'
          )
        )
          closeSettings()
      }

      async function copyKey() {
        if (state.copying) return
        state.copying = true
        try {
          const {nsec} = await call('/bot-key', 'POST')
          if (!state.settingsOpen) return
          try {
            await navigator.clipboard.writeText(nsec)
          } catch {
            if (state.settingsOpen) state.manualKey = nsec
            return
          }
          state.settingsNotice = 'Bot nsec copied.'
        } catch {
          state.settingsNotice = 'Could not copy the bot key.'
        } finally {
          state.copying = false
        }
      }

      async function selectKey() {
        await nextTick()
        const input = document.getElementById('manual-key')
        if (!input || !state.manualKey) return
        input.select()
        if (document.execCommand('copy')) {
          state.manualKey = ''
          state.settingsNotice = 'Bot nsec copied.'
        }
      }

      async function loadUsers() {
        const version = ++loadId
        const search = state.search.trim()
        const blockedOnly = state.blockedOnly
        const users = []
        const pageSize = 20
        let offset = state.cursors.at(-1),
          continuation = null
        try {
          // A sparse filter can need multiple reads. Probe for one extra result.
          do {
            const probing = users.length === pageSize
            if (probing && continuation === null) continuation = offset
            const batch = await call('/users', 'POST', {
              offset,
              search,
              blockedOnly,
              limit: probing ? 1 : pageSize - users.length
            })
            if (version !== loadId) return
            if (probing && batch.users.length) break
            users.push(...batch.users)
            offset = batch.next
            if (offset === null) continuation = null
          } while (offset !== null)
          if (!users.length && state.cursors.length > 1) {
            state.cursors.pop()
            return loadUsers()
          }
          state.users = users
          state.nextPage = continuation
          const start = (state.cursors.length - 1) * pageSize
          state.usersStatus = users.length
            ? 'Showing ' + (start + 1) + '–' + (start + users.length)
            : search || blockedOnly
              ? 'No matching users.'
              : 'No registered users yet.'
        } catch (error) {
          if (version === loadId) state.usersStatus = error.message
        }
      }

      function filter(name, value) {
        state[name] = value
        state.cursors = [0]
        state.nextPage = null
        ++loadId
        clearTimeout(filterTimer)
        filterTimer = setTimeout(loadUsers, 150)
      }

      function page(forward) {
        if (forward && state.nextPage !== null)
          state.cursors.push(state.nextPage)
        else if (!forward && state.cursors.length > 1) state.cursors.pop()
        else return
        state.nextPage = null
        loadUsers()
      }

      function block(npub, blocked) {
        return perform(
          () => call('/user-block', 'PUT', {npub, blocked}),
          true,
          blocked ? 'User blocked.' : 'User unblocked.'
        )
      }
      async function blockNew() {
        if (
          document.getElementById('block-npub').reportValidity() &&
          (await block(state.blockNpub.trim(), true))
        )
          state.blockNpub = ''
      }

      async function changeRelay(url, enabled) {
        const updated = await perform(
          () => call('/settings', 'PUT', {relay: {url, enabled}}),
          false,
          enabled ? 'Relay added.' : 'Relay removed.'
        )
        if (updated && enabled) state.relayUrl = ''
      }

      function subscribe(group) {
        perform(
          () =>
            call('/group-subscription', 'PUT', {
              pubkey: group.pubkey,
              subscribed: !group.subscribed
            }),
          false,
          group.subscribed ? 'Unsubscribed from group.' : 'Subscribed to group.'
        )
      }
      function toggle() {
        perform(
          () => call('/running', 'POST', {running: !state.bot.running}),
          false
        )
      }
      const refresh = () => perform(() => call('/state'), true)
      onMounted(() => {
        followTheme().catch(() => {}) // Older hosts can lack theme context.
        refresh()
        refreshTimer = setInterval(() => {
          if (
            !state.busy &&
            !document.hidden &&
            state.bot &&
            !state.settingsOpen
          )
            refresh()
        }, 30000)
        window.addEventListener('pagehide', closeSettings)
      })
      onBeforeUnmount(() => {
        clearInterval(refreshTimer)
        clearTimeout(filterTimer)
        window.removeEventListener('pagehide', closeSettings)
      })

      return () =>
        window.tipgramView(state, {
          openSettings,
          closeSettings,
          saveSettings,
          copyKey,
          selectKey,
          toggle,
          filter,
          page,
          block,
          blockNew,
          changeRelay,
          resetRetry: url =>
            perform(
              () => call('/settings', 'PUT', {resetRetry: url}),
              false,
              'Retry reset to one minute.'
            ),
          subscribe
        })
    }
  })
  app.use(Quasar, {config: {dark: 'auto'}})
  app.mount('#tipgram')
})()
