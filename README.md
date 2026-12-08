# Tipgram

Tip and receive Lightning payments in a Nostr conversation. `/price` uses USD. `/price EUR` uses euros. Currency codes are case-insensitive and come from the LNbits instance’s exchange-rate settings.

## Set up a bot

1. Install the admin-only WASM extension on an LNbits build with the Nostr host utilities, outbound WebSockets and the WASM wallet creation host method (branch `wasm-create-wallets`). The administrator approves the extension permissions and grants access to each operator.
2. Open **Tipgram** to generate your bot identity. LNbits stores its private key in your owner-scoped extension database. The UI shows the public `npub`. Under **Bot identity**, its owner can select **Copy bot nsec** to back up the private key. Back up the LNbits database to preserve bot identities and private-group tickets.
3. Open **Settings → Relays** and enter one to three public `wss://` relay URLs, one per line. Include a relay shared with each group you want the bot to hear. For a public room, also enter its `34550:<owner hex>:<room identifier>` address. Save and select **Start bot**.
4. Send a command by DM, invite the bot’s public key to an Anagram private group, or post in a configured public room. Send `/help` for the available commands. If several bots are present, use `nostr:<bot npub> /price EUR` to address one. Anagram profile mentions (`nostr:nprofile…`) work too.

Under **Private groups**, Tipgram shows the name published by each group. **Unsubscribe** stops reading and replying in that group. **Subscribe again** resumes it.

Each approved LNbits user has one bot. Its key, relay list, and group tickets survive stopping the bot and restarting LNbits. Back up both the core and Tipgram databases together so the wallet links survive a restore.

## Commands

| Command | Result |
| --- | --- |
| `/help` | Show the available commands. |
| `/price EUR` | Quote one bitcoin in euros. Omit the currency for USD. |
| `/invoice 1000` | Create a 1,000-sat invoice. The bot sends the requester a private DM when LNbits confirms payment. |
| `/balance` | Send the requester their balance in a one-to-one DM, including when asked in a group. |
| `/tip nostr:<npub> 100 thanks` | Send 100 sats to that Nostr user, creating their wallet on their first tip. An Anagram nprofile mention also works. |
| `/tip alice@example.org 100 thanks` | Pay a Lightning address. The provider receives the memo if it supports comments. |
| `/tip <bolt11> thanks` | Pay the amount on a fixed, whole-sat invoice and record the memo on the outgoing payment. |

In a public room, private group or multi-person DM, prefix a tip with `nostr:<bot npub>` to select which bot should spend. In a one-to-one DM, a bare `/tip` is enough. Select recipients by their Nostr key or Lightning address. A display name alone cannot identify a payee.

The operator owns the LNbits wallets. Each bot links a full Nostr pubkey to a separate wallet. The visible wallet name keeps `npub1`, five characters of the key and its last five characters. The host grants spending on each newly created wallet up to the instance limit. The operator can reduce or revoke that wallet’s background spending grant. Under **Settings → Blocked users**, enter one npub per line to block commands and incoming tips for that identity. An external Lightning address or invoice does not identify a Nostr user. Tipgram also checks its own invoices against the block list.

Run one LNbits worker for the bot. LNbits serializes the bot’s event, settings and scheduled handlers per owner within that process. Tipgram persists each verified command ID and records the outgoing payment hash before calling LNbits. On restart it checks that payment in the sender’s wallet. If wallet creation is interrupted between LNbits creating it and Tipgram saving its ID, Tipgram leaves the binding pending for operator reconciliation and never selects a wallet by its shortened name.

## Delivery

- **DMs.** Tipgram advertises its own inbox with a signed kind 10050 event and uses NIP-17 gift wrapping. For compatibility with clients that have no published inbox, Tipgram sends replies back to each configured relay that actually delivered the command. This differs from the NIP-17 inbox-only publishing rule. In a multi-person DM, each recipient gets a separate encrypted wrap.
- **NIP-171 private groups.** The bot accepts an encrypted ticket signed by the group, listens for messages addressed to the current epoch key, verifies the sender’s ticket proof and attaches its own proof to its reply. Conflicting tickets pause replies for that epoch. A valid higher epoch restores them. Tipgram opens one additional read connection and authenticates it with the current epoch key. It checks the configured relays for each joined group in turn and uses the bot’s personal connection on the delivering relay to publish replies.
- **Anagram public rooms.** The bot reads signed kind 9 messages for the configured room addresses and replies on the originating relay with the same room address and a reference to the original post.
- **Timing and limits.** The bot processes incoming commands as they arrive. A per-user minute job recovers interrupted work, reconnects relays and retries unacknowledged replies for up to 15 minutes. The bot caches each finished reply for 15 minutes, keyed by the original command ID (the inner message ID for DMs). A copy arriving on a second relay gets the same signed reply. An acknowledgment stops retries on that relay only. The bot reuses its named connections to the configured relays.

## Development

The runtime package includes the compiled component at `wasm/module.wasm`. To rebuild with Node.js 24 and npm, run `make build`. The build uses the pinned JCO compiler. Run `make check` for the JavaScript checks.

Run `make check-host PYTHON=/path/to/lnbits/.venv/bin/python` with the Nostr-enabled LNbits checkout importable in that environment. The test runs the built component against LNbits’ native Nostr functions, Wasmtime limits and temporary SQLite storage. Simulated relays and a fixed exchange rate keep the test offline.

Run `make package` to create `dist/tipgram.zip` for installation. Git source archives also exclude the development tools and host test.

See the [NIP-17 private messaging specification](https://github.com/nostr-protocol/nips/blob/master/17.md) for inbox discovery and gift wrapping.

