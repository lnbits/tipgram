import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

test('Tipgram follows the initial LNbits theme and removes obsolete colors on a live update', async () => {
  const script = await readFile(
    new URL('../../static/bridge.js', import.meta.url),
    'utf8'
  )
  const colors = new Map(),
    classes = new Set()
  let dark, port, applied
  const body = {
    dataset: {},
    classList: {
      toggle(name, on) {
        on ? classes.add(name) : classes.delete(name)
      }
    },
    style: {
      setProperty: (name, value) => colors.set(name, value),
      removeProperty: name => colors.delete(name)
    }
  }
  const theme = {
    dark: true,
    gradient: true,
    name: 'bitcoin',
    colors: {primary: '#d97000', accent: '#a624da'}
  }
  const window = {
    location: {href: 'https://lnbits.test/ext-frame/tipgram/'},
    parent: {
      postMessage({id}, target, [channel]) {
        assert.equal(target, 'https://lnbits.test')
        port = channel
        port.onmessage = ({data}) => {
          assert.equal(data.action, 'context')
          port.postMessage({
            type: 'lnbits-extension:response',
            id: data.id,
            ok: true,
            data: {theme}
          })
        }
        port.postMessage({type: 'lnbits-extension:connected', id})
      }
    }
  }
  vm.runInNewContext(script, {
    window,
    URL,
    crypto,
    MessageChannel,
    setTimeout,
    clearTimeout,
    document: {body},
    CSS: {
      supports: (property, color) =>
        property === 'color' && /^#[a-f0-9]{6}$/.test(color)
    },
    Quasar: {
      Dark: {
        set(value) {
          dark = value
          applied?.()
        }
      }
    }
  })
  try {
    await window.tipgramBridge.followTheme()
    assert.equal(dark, true)
    assert.equal(body.dataset.theme, 'bitcoin')
    assert.ok(classes.has('gradient-bg'))
    assert.equal(colors.get('--q-primary'), '#d97000')

    const received = new Promise(resolve => {
      applied = resolve
    })
    port.postMessage({
      type: 'lnbits-extension:event',
      event: 'ui.theme',
      data: {
        dark: false,
        name: 'plain',
        gradient: false,
        colors: {primary: '#005599'}
      }
    })
    await received
    assert.equal(dark, false)
    assert.equal(body.dataset.theme, 'plain')
    assert.ok(!classes.has('gradient-bg'))
    assert.deepEqual([...colors], [['--q-primary', '#005599']])
  } finally {
    port?.close()
  }
})
