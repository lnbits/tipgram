// Use render functions because the iframe's CSP disables Vue's template compiler.
window.tipgramView = (() => {
  const {h} = Vue
  const {
    QBadge,
    QBtn,
    QCard,
    QCardSection,
    QCardActions,
    QCheckbox,
    QDialog,
    QExpansionItem,
    QInput,
    QItem,
    QItemLabel,
    QItemSection,
    QList,
    QMarkupTable
  } = Quasar
  const section = children => h(QCardSection, null, () => children)
  const actions = children =>
    h('div', {class: 'row items-center q-gutter-sm'}, children)
  const title = (id, text) => h('h2', {id, class: 'text-h6 q-my-none'}, text)
  const button = (label, onClick, attrs = {}) =>
    h(QBtn, {label, onClick, color: 'primary', flat: true, ...attrs})
  const field = (id, label, modelValue, update, attrs = {}) =>
    h(QInput, {
      for: id,
      label,
      modelValue,
      'onUpdate:modelValue': update,
      filled: true,
      dense: true,
      ...attrs
    })
  const card = (id, children) =>
    h(QCard, {tag: 'section', 'aria-labelledby': id}, () => section(children))

  function settings(s, a) {
    const input = (key, id, label, attrs = {}) =>
      field(
        id,
        label,
        s.form[key] || '',
        value => {
          s.form[key] = value
        },
        attrs
      )
    return h(
      QDialog,
      {
        modelValue: s.settingsOpen,
        'onUpdate:modelValue': a.closeSettings,
        'aria-labelledby': 'settings'
      },
      () =>
        h(QCard, {id: 'settings-dialog', class: 'lnbits__dialog-card'}, () => [
          section(title('settings', 'Settings')),
          h(QCardSection, {class: 'q-pt-none q-gutter-y-md'}, () => [
            input('name', 'bot-name', 'Bot name', {maxlength: 120}),
            input('about', 'bot-about', 'Description', {
              type: 'textarea',
              rows: 2,
              maxlength: 2000
            }),
            input('picture', 'bot-picture', 'Picture URL', {
              type: 'url',
              maxlength: 2048
            }),
            input('nsec', 'import-key', 'Replace private key (nsec)', {
              type: 'password',
              autocomplete: 'off',
              spellcheck: false,
              placeholder: 'Leave blank to keep your key',
              'aria-describedby': 'key-help'
            }),
            h(
              'p',
              {id: 'key-help', class: 'text-caption q-mb-none'},
              'Changing the key keeps wallets, payment history and blocked users. Private groups must invite the new npub.'
            ),
            button('Copy current nsec', a.copyKey, {
              id: 'copy-key',
              loading: s.copying
            }),
            input('rooms', 'rooms', 'Public rooms', {
              type: 'textarea',
              rows: 2,
              spellcheck: false,
              hint: 'One room address per line, in the form 34550:owner-hex:room-name.'
            }),
            s.settingsNotice &&
              h('p', {id: 'settings-notice', role: 'status'}, s.settingsNotice)
          ]),
          h(QCardActions, {align: 'right'}, () => [
            button('Cancel', a.closeSettings, {
              id: 'cancel-settings',
              color: undefined
            }),
            button('Save settings', a.saveSettings, {
              id: 'save',
              flat: false,
              disable: s.busy
            })
          ])
        ])
    )
  }

  function keyDialog(s, a) {
    const close = () => {
      s.manualKey = ''
    }
    return h(
      QDialog,
      {
        modelValue: Boolean(s.manualKey),
        'onUpdate:modelValue': close,
        onShow: a.selectKey,
        'aria-labelledby': 'copy-heading'
      },
      () =>
        h(QCard, {id: 'manual-copy', class: 'lnbits__dialog-card'}, () => [
          section(title('copy-heading', 'Copy your bot’s private key')),
          section(
            field(
              'manual-key',
              'Select and copy this nsec',
              s.manualKey,
              undefined,
              {readonly: true, spellcheck: false, autocomplete: 'off'}
            )
          ),
          h(QCardActions, {align: 'right'}, () =>
            button('Done', close, {id: 'hide-key'})
          )
        ])
    )
  }

  function users(s, a) {
    return card('users-heading', [
      title('users-heading', 'Users'),
      h('div', {class: 'row items-center q-col-gutter-md q-my-sm'}, [
        field(
          'user-filter',
          'Filter by name or npub',
          s.search,
          value => a.filter('search', value),
          {
            type: 'search',
            maxlength: 200,
            autocomplete: 'off',
            class: 'tipgram-grow'
          }
        ),
        h(QCheckbox, {
          id: 'blocked-only',
          label: 'Blocked only',
          modelValue: s.blockedOnly,
          'onUpdate:modelValue': value => a.filter('blockedOnly', value)
        })
      ]),
      h(
        QMarkupTable,
        {
          flat: true,
          dense: true,
          class: 'tipgram-users',
          separator: 'horizontal'
        },
        () => [
          h(
            'thead',
            h(
              'tr',
              ['Name', 'Npub', 'Access'].map(label =>
                h('th', {scope: 'col', class: 'text-left'}, label)
              )
            )
          ),
          h(
            'tbody',
            {id: 'users'},
            s.users.map(user => {
              const label = user.blocked ? 'Unblock' : 'Block'
              return h('tr', {key: user.npub}, [
                h('td', user.name || '—'),
                h('td', user.npub),
                h(
                  'td',
                  button(label, () => a.block(user.npub, !user.blocked), {
                    dense: true,
                    disable: s.busy,
                    'aria-label': label + ' ' + (user.name || user.npub)
                  })
                )
              ])
            })
          )
        ]
      ),
      h('div', {class: 'row items-center justify-between q-my-sm'}, [
        h(
          'span',
          {class: 'text-caption', id: 'users-status', role: 'status'},
          s.usersStatus
        ),
        (s.cursors.length > 1 || s.nextPage !== null) &&
          actions([
            button('Previous', () => a.page(false), {
              id: 'prev-page',
              disable: s.cursors.length === 1
            }),
            button('Next', () => a.page(true), {
              id: 'next-page',
              disable: s.nextPage === null
            })
          ])
      ]),
      h('div', {class: 'row items-center q-col-gutter-md'}, [
        field(
          'block-npub',
          'Block an npub',
          s.blockNpub,
          value => {
            s.blockNpub = value
          },
          {
            class: 'tipgram-grow',
            required: true,
            spellcheck: false,
            autocomplete: 'off',
            placeholder: 'npub1…',
            onKeydown: event => {
              if (event.key === 'Enter' && s.bot) a.blockNew()
            }
          }
        ),
        h(
          'div',
          button('Block', a.blockNew, {
            id: 'block-new',
            outline: true,
            flat: false,
            disable: !s.bot || s.busy
          })
        )
      ])
    ])
  }

  function expandableCard(id, label, caption, contents) {
    return h(QCard, {key: id, tag: 'section', 'aria-labelledby': id}, () =>
      h(
        QExpansionItem,
        {},
        {
          header: () =>
            h(QItemSection, null, () => [
              title(id, label),
              h(QItemLabel, {caption: true}, () => caption)
            ]),
          default: () => section(contents())
        }
      )
    )
  }

  function relays(s, a) {
    const bot = s.bot
    const urls = bot?.relays || []
    const connected = bot?.connected || []
    const summary = bot
      ? connected.length + ' / ' + urls.length + ' relays connected'
      : 'Loading relays…'
    const atLimit = bot && urls.length >= bot.relayLimit
    const canAdd = bot && !s.busy && !atLimit && s.relayUrl.trim()
    const add = () => {
      if (canAdd) a.changeRelay(s.relayUrl.trim(), true)
    }
    return expandableCard('relays-heading', 'Relays', summary, () => [
      h(
        QMarkupTable,
        {flat: true, dense: true, class: 'tipgram-relays'},
        () => [
          h(
            'thead',
            h(
              'tr',
              ['Relay URL', 'Status', 'Next retry', 'Actions'].map(name =>
                h('th', {scope: 'col', class: 'text-left'}, name)
              )
            )
          ),
          h(
            'tbody',
            urls.length
              ? urls.map(url =>
                  h('tr', {key: url}, [
                    h('td', url),
                    h(
                      'td',
                      connected.includes(url)
                        ? bot.nextRetry?.[url]
                          ? 'Connected (group waiting)'
                          : 'Connected'
                        : 'Disconnected'
                    ),
                    h(
                      'td',
                      bot.nextRetry?.[url]
                        ? new Date(
                            bot.nextRetry[url] * 1000
                          ).toLocaleTimeString()
                        : '—'
                    ),
                    h('td', [
                      button('Reset', () => a.resetRetry(url), {
                        dense: true,
                        disable: s.busy || !bot.nextRetry?.[url],
                        'aria-label': 'Reset retry for ' + url
                      }),
                      button('Remove', () => a.changeRelay(url, false), {
                        dense: true,
                        disable: s.busy,
                        'aria-label': 'Remove ' + url
                      })
                    ])
                  ])
                )
              : h('tr', h('td', {colspan: 4}, 'No relays configured.'))
          )
        ]
      ),
      h('div', {class: 'row items-center q-col-gutter-md q-mt-sm'}, [
        field(
          'relay-url',
          'New relay URL',
          s.relayUrl,
          value => {
            s.relayUrl = value
          },
          {
            class: 'tipgram-grow',
            maxlength: 128,
            hint: atLimit ? `Maximum of ${bot.relayLimit} relays.` : undefined,
            placeholder: 'wss://…',
            spellcheck: false,
            autocomplete: 'off',
            disable: !bot || atLimit,
            onKeydown: event => {
              if (event.key === 'Enter') add()
            }
          }
        ),
        h('div', button('Add relay', add, {disable: !canAdd, flat: false}))
      ])
    ])
  }

  function groups(bot, a, busy) {
    const groups = bot?.groups || []
    const summary = bot
      ? groups.filter(group => group.subscribed).length +
        ' / ' +
        groups.length +
        ' groups subscribed'
      : 'Loading groups…'
    return expandableCard('groups-heading', 'Private groups', summary, () => [
      !groups.length && h('p', {class: 'q-mb-none'}, 'No private groups yet.'),
      h(QList, {separator: true}, () =>
        groups.map(group => {
          const name = group.name || 'Private group'
          const detail =
            group.pubkey.slice(0, 10) +
            '…' +
            group.pubkey.slice(-6) +
            ' · Epoch ' +
            group.epoch +
            (group.conflict ? ' · Conflicting tickets' : '')
          const label = group.subscribed ? 'Unsubscribe' : 'Subscribe'
          return h(QItem, {key: group.pubkey}, () => [
            h(QItemSection, null, () => [
              h(QItemLabel, null, () => name),
              h(QItemLabel, {caption: true, title: group.pubkey}, () => detail)
            ]),
            h(QItemSection, {side: true}, () =>
              button(label, () => a.subscribe(group), {
                dense: true,
                disable: busy,
                'aria-label': label + ' · ' + (group.name || detail)
              })
            )
          ])
        })
      )
    ])
  }

  return (s, a) => {
    const bot = s.bot
    return h('main', {class: 'q-pa-md q-gutter-y-md'}, [
      h('header', {class: 'row items-center justify-between'}, [
        h('h1', {class: 'text-h4 q-my-none'}, 'Tipgram'),
        h(
          QBadge,
          {
            id: 'status',
            role: 'status',
            outline: true,
            color: bot?.running ? 'positive' : undefined
          },
          () => (bot ? (bot.running ? 'Running' : 'Stopped') : 'Connecting…')
        )
      ]),
      card('identity', [
        title('identity', 'Bot identity'),
        h(
          'p',
          {class: 'q-mb-md'},
          'Send /help to see the available commands. Invite this public key to a private group to use them there.'
        ),
        field('npub', 'Public key', bot?.npub || '', undefined, {
          readonly: true,
          spellcheck: false
        }),
        h(
          'div',
          {class: 'q-mt-md'},
          actions([
            button(bot?.running ? 'Stop bot' : 'Start bot', a.toggle, {
              id: 'toggle',
              flat: false,
              disable: !bot || s.busy || (!bot.running && !bot.relays.length)
            }),
            button('Settings', a.openSettings, {
              id: 'open-settings',
              icon: 'settings',
              disable: !bot
            })
          ])
        )
      ]),
      relays(s, a),
      s.notice &&
        h(
          'p',
          {id: 'notice', role: 'status', class: s.error ? 'text-negative' : ''},
          s.notice
        ),
      users(s, a),
      groups(bot, a, s.busy),
      settings(s, a),
      keyDialog(s, a)
    ])
  }
})()
