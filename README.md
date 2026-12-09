# Tipgram

Tip and receive Lightning payments in a Nostr conversation. `/price` uses USD. `/price EUR` uses euros. Currency codes are case-insensitive and come from the LNbits instance’s exchange-rate settings.

## Set up a bot

1. Install the admin-only WASM extension on an LNbits build with the Nostr host utilities, outbound WebSockets and the WASM wallet creation host method (branch `wasm-create-wallets`). The administrator approves the extension permissions and grants access to each operator.
2. Open **Tipgram** to generate your bot identity. LNbits stores its private key in your owner-scoped extension database. The UI shows the public `npub`. Under **Bot identity**, its owner can select **Copy bot nsec** to back up the private key. Back up the LNbits database to preserve bot identities and private-group tickets.
3. Expand **Relays** to see connection status and add or remove relay URLs. **Next retry** shows the local time at which a relay can be tried again. Failed attempts wait 1, 2, 3 minutes and so on, up to 10 minutes. **Reset** sets the wait back to one minute. The recovery job tries again on its first scheduled check after that time. New bots have `wss://relay.nostr.com` configured. Each bot supports up to 16 relays. To connect all 16, set **Outbound WebSockets per user** to 16 in Tipgram’s LNbits WASM runtime limits and approve 16 jobs for its `maintain` handler. Include one shared with each group you want the bot to hear. Configure public room addresses under **Settings**, then select **Start bot**. Removing the last relay stops the bot.
4. Send a command by DM, invite the bot’s public key to an Anagram private group, or post in a configured public room. Send `/help` for the available commands. If several bots are present, use `nostr:<bot npub> /price EUR` to address one. Anagram profile mentions (`nostr:nprofile…`) work too.

Expand **Private groups** to see each group by name. **Unsubscribe** stops the bot from reading and replying in that group. **Subscribe** resumes it.

Each approved LNbits user has one bot. Its key, relay list, and group tickets survive stopping the bot and restarting LNbits. Back up both the core and Tipgram databases together so the wallet links survive a restore.

## Bot settings and users

Open **Settings** to edit the bot’s name, description, picture URL and public rooms. Save a profile change to publish its signed Nostr metadata to each configured relay. When chat is stopped, the profiles job handles outstanding profile requests. Opening Tipgram pauses the idle job once those requests have finished. A relay acknowledgment clears its pending publication.

Paste a replacement nsec in **Settings** to switch identities. Leaving the field blank keeps the current key. The new npub keeps the same wallets, command history and block list. Private groups must invite the new npub. The bot drops queued chat messages and private-group tickets tied to the previous identity.

The **Users** table includes senders and tip recipients with a wallet, plus people added manually using **Block an npub**. Unblocking a manually added person keeps their directory entry and does not create a wallet. Price and help requests do not register users. Tipgram looks up signed profiles on its configured relays and shows the npub when a name is unavailable. Use the search field for part of a name or npub, and **Blocked only** to show blocked users.

## Commands

| Command | Result |
| --- | --- |
| `/help` | Show the available commands. |
| `/price EUR` | Quote one bitcoin in euros. Omit the currency for USD. |
| `/invoice 1000` | Create a 1,000-sat invoice. The bot sends the requester a private DM when LNbits confirms payment. |
| `/balance` | Send the requester their balance in a one-to-one DM, including when asked in a group. |
| `/tip <npub or Lightning address> EUR 5.50 coffee` | Convert €5.50 to whole sats at the LNbits rate and tip that amount. |
| `/tip nostr:<npub> 100 thanks` | Send 100 sats to that Nostr user, creating their wallet on their first tip. An Anagram nprofile mention also works. |
| `/tip alice@example.org 100 thanks` | Pay a Lightning address. The provider receives the memo if it supports comments. |
| `/tip <bolt11> thanks` | Pay the amount on a fixed, whole-sat invoice and record the memo on the outgoing payment. |

In a public room, private group or multi-person DM, prefix a tip with `nostr:<bot npub>` to select which bot should spend. In a one-to-one DM, a bare `/tip` is enough. Select recipients by their Nostr key or Lightning address. A display name alone cannot identify a payee.

Put the currency before the amount. For example, `EUR 5.50` means euros, while `500 coffee` means 500 sats with a memo. Tipgram uses the currencies enabled in LNbits, rounds down to whole sats, and saves the conversion before paying. A BOLT11 invoice sets its own amount.

After a confirmed tip to an npub, the payment job sends a private receipt with the sender’s profile name (or npub), the sats received, and the original fiat amount if specified. Tipgram publishes the same encrypted receipt to the bot’s configured relays. The recipient’s client needs to read at least one of those relays.

The operator owns the LNbits wallets. Each bot links a full Nostr pubkey to a separate wallet. The visible wallet name keeps `npub1`, five characters of the key and its last five characters. The host grants spending on each newly created wallet up to the instance limit. The operator can reduce or revoke that wallet’s background spending grant. Under **Users**, enter an npub or use the Block button on its row to block commands and incoming tips for that identity. An external Lightning address or invoice does not identify a Nostr user. Tipgram also checks its own invoices against the block list.

Run one LNbits worker for the bot. LNbits serializes the bot’s event, settings and scheduled handlers per owner within that process. Tipgram persists each verified command ID and records the outgoing payment hash before calling LNbits. On restart it checks that payment in the sender’s wallet. If wallet creation is interrupted between LNbits creating it and Tipgram saving its ID, Tipgram leaves the binding pending for operator reconciliation and never selects a wallet by its shortened name.

## Delivery

- **DMs.** Tipgram advertises its own inbox with a signed kind 10050 event and uses NIP-17 gift wrapping. For compatibility with clients that have no published inbox, Tipgram sends replies back to each configured relay that actually delivered the command. This differs from the NIP-17 inbox-only publishing rule. In a multi-person DM, each recipient gets a separate encrypted wrap.
- **NIP-171 private groups.** The bot accepts an encrypted ticket signed by the group, listens for messages addressed to the current epoch key, verifies the sender’s ticket proof and attaches its own proof to its reply. Conflicting tickets pause replies for that epoch. A valid higher epoch restores them. Tipgram normally shares one WebSocket per configured relay for DMs, public rooms and subscribed groups. When a relay requests NIP-42 authentication, Tipgram signs its challenge with the bot key and each active group epoch key. If the relay accepts the bot and then rejects a group as already authenticated, Tipgram uses one extra connection on that relay for the group. It signs that connection’s own challenge with the group key. Only one such group can use the extra connection at a time, and both sockets count toward the host limit. A rate-limit reply pauses the entire relay. Group subscriptions stay live and replies go back to the relays that delivered the command.
- **Anagram public rooms.** The bot reads signed kind 9 messages for the configured room addresses and replies on the originating relay with the same room address and a reference to the original post.
- **Timing and limits.** The bot processes incoming commands as they arrive. Each configured relay gets its own recovery job every minute. Adding or removing a relay updates its job. With more than three relays, private group subscription changes reach the other relays on their next recovery check. Two shared jobs retry one message and check one payment or notification each minute. A separate job refreshes profiles and clears expired receipts every five minutes. Each job has its own WASM fuel budget. Opening Tipgram after upgrading registers the new jobs for an existing bot. An interrupted envelope gets one retry; a second failure leaves a short-lived failure receipt and other commands continue. The bot caches each finished reply for 15 minutes, keyed by the original command ID (the inner message ID for DMs). A copy arriving on a second relay gets the same signed reply. An acknowledgment stops retries on that relay only. The bot reuses its named connections to the configured relays.

## Development

The runtime package includes the compiled component at `wasm/module.wasm`. To rebuild with Node.js 24 and npm, run `make build`. The build uses the pinned JCO compiler. Run `make check` for the JavaScript checks.

Run `make check-host PYTHON=/path/to/lnbits/.venv/bin/python` with the Nostr-enabled LNbits checkout importable in that environment. The test runs the built component against LNbits’ native Nostr functions, Wasmtime limits and temporary SQLite storage. Simulated relays and a fixed exchange rate keep the test offline.

Run `make package` to create `dist/tipgram.zip` for installation. Git source archives also exclude the development tools and host test. CI builds the component, runs the host tests against the installable ZIP, and uploads the ZIP and its checksum. A stable `vX.Y.Z` tag matching `config.json` publishes that package and opens a WASM registry PR using the repository’s `EXT_GITHUB` secret.

See the [NIP-17 private messaging specification](https://github.com/nostr-protocol/nips/blob/master/17.md) for inbox discovery and gift wrapping.

### One-relay integration test

Run `make check-relay` with Docker Compose v2 and Python 3 installed. The first run builds the pinned LNbits revision and pulls the relay and TLS proxy images. The test starts a fresh LNbits instance with the packaged Tipgram extension, one Nostr relay, and a client on an isolated Docker network.

The client checks the following using signed Nostr messages and the packaged bot.

- A DM, private group and public room all receive a price reply over one bot WebSocket. A DM still works after the group authenticates.
- A rewrapped copy of the same tip produces one debit, one credit and one encrypted receipt to the recipient. The client checks both FakeWallet balances and payment histories. Blocked users cannot send or receive tips.
- A balance request in either kind of group gets a private reply. The client also checks the group history for a balance disclosure.
- A private group rejects an invalid membership proof, stops replying while unsubscribed, resumes on subscription and switches to the new epoch key when the group rotates.
- A rate-limit notice makes the bot wait until its retry time and reconnect on its scheduled check. A DM published during the outage gets its reply after reconnection. After a real LNbits restart, the bot keeps its identity and group membership. If the relay refuses a second identity on the same connection, group replies and DMs work on separate connections.

A test proxy forwards messages to the same Khatru relay and can enforce the single-identity rule or issue a rate-limit notice. LNbits uses a fixed EUR price and disposable test funds. The runner removes its containers and volumes on exit.
