// Communicate through LNbits' authenticated iframe bridge; keys stay in the parent.
window.tipgramBridge = (() => {
  let connection
  function connect() {
    if (connection) return connection
    connection = new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const channel = new MessageChannel()
      const timeout = setTimeout(() => {
        channel.port1.close()
        connection = null
        reject(new Error('Open Tipgram inside LNbits to connect.'))
      }, 15000)
      channel.port1.onmessage = event => {
        if (
          event.data?.type !== 'lnbits-extension:connected' ||
          event.data.id !== id
        )
          return
        clearTimeout(timeout)
        channel.port1.onmessage = null
        resolve(channel.port1)
      }
      channel.port1.start()
      window.parent.postMessage(
        {type: 'lnbits-extension:connect', id},
        new URL(window.location.href).origin,
        [channel.port2]
      )
    })
    return connection
  }
  async function request(message) {
    const port = await connect()
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        port.removeEventListener('message', receive)
        reject(new Error('Tipgram request timed out. Please retry.'))
      }, 30000)
      function receive(event) {
        const value = event.data
        if (value?.type !== 'lnbits-extension:response' || value.id !== id)
          return
        clearTimeout(timeout)
        port.removeEventListener('message', receive)
        if (!value.ok) reject(new Error(value.error || 'Request failed.'))
        else resolve(value.data)
      }
      port.addEventListener('message', receive)
      port.postMessage({
        type: 'lnbits-extension:request',
        id,
        ...message
      })
    })
  }

  function applyTheme(theme) {
    if (!theme) return
    Quasar.Dark.set(theme.dark === true)
    document.body.dataset.theme = theme.name || ''
    document.body.classList.toggle('gradient-bg', theme.gradient === true)
    for (const name of [
      'primary',
      'secondary',
      'accent',
      'positive',
      'negative',
      'info',
      'warning',
      'dark',
      'dark-page'
    ]) {
      const color = theme.colors?.[name]
      const property = '--q-' + name
      if (
        typeof color === 'string' &&
        color.length <= 128 &&
        CSS.supports('color', color)
      )
        document.body.style.setProperty(property, color)
      else document.body.style.removeProperty(property)
    }
  }

  async function followTheme() {
    const port = await connect()
    port.addEventListener('message', ({data}) => {
      if (data?.type === 'lnbits-extension:event' && data.event === 'ui.theme')
        applyTheme(data.data)
    })
    const context = await request({action: 'context'})
    applyTheme(context.theme)
  }

  async function call(path, method = 'GET', body = null) {
    let value = await request({
      action: 'api',
      path: `/api/v1/ext/tipgram${path}`,
      method,
      body: body == null ? null : JSON.parse(JSON.stringify(body))
    })
    // Core wraps the JSON returned by the component.
    while (value?.ok === true && 'data' in value) value = value.data
    if (value?.ok === false) throw new Error(value.error || 'Request failed.')
    return value
  }
  return {call, followTheme}
})()
