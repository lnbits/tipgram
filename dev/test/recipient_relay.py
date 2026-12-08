"""In-memory relay peer for the WASM component tests. All connections use test keys."""

import json
from collections import deque
from uuid import uuid4

import nostr_sdk as sdk


class RecipientRelay:
    def __init__(self, url, *, require_auth=True):
        self.url = url
        self.require_auth = require_auth
        self.events = {}
        self.subscriptions = {}
        self.challenges = {}
        self.authenticated = {}
        self.pending = deque()

    def disconnect(self, connection):
        self.authenticated.pop(connection, None)
        self.challenges.pop(connection, None)
        for key in list(self.subscriptions):
            if key[0] == connection:
                del self.subscriptions[key]

    def receive(self, connection, frame):
        verb, *args = frame
        if verb == "REQ":
            sub, *filters = args
            self.subscribe(connection, sub, filters)
        elif verb == "CLOSE":
            self.subscriptions.pop((connection, args[0]), None)
        elif verb == "AUTH":
            auth = args[0]
            challenge = self.challenges.get(connection)
            valid = (
                challenge is not None
                and auth["kind"] == 22242
                and ["relay", self.url] in auth["tags"]
                and ["challenge", challenge] in auth["tags"]
                and sdk.Event.from_json(json.dumps(auth)).verify()
            )
            if valid:
                self.authenticated.setdefault(connection, set()).add(auth["pubkey"])
            self.pending.append((connection, ["OK", auth["id"], valid, ""]))
        elif verb == "EVENT":
            self.publish(args[0])
            self.pending.append((connection, ["OK", args[0]["id"], True, ""]))
        else:
            raise AssertionError(f"Unexpected relay frame {verb}")

    def subscribe(self, connection, sub, filters):
        key = connection, sub
        self.subscriptions.pop(key, None)
        # The production relay challenges a gift-wrap-only request. A mixed public
        # and private request can succeed while silently omitting private events.
        if (
            self.require_auth
            and all(f.get("kinds") == [1059] for f in filters)
            and any(
                set(f["#p"]) - self.authenticated.get(connection, set())
                for f in filters
            )
        ):
            # A NIP-42 challenge remains valid for subsequent keys on this socket.
            new_challenge = connection not in self.challenges
            challenge = self.challenges.setdefault(connection, uuid4().hex)
            self.pending.append(
                (connection, ["CLOSED", sub, "auth-required: recipient"])
            )
            if new_challenge:
                self.pending.append((connection, ["AUTH", challenge]))
            return
        rules = [sdk.Filter.from_json(json.dumps(f)) for f in filters]
        self.subscriptions[key] = rules
        history = sorted(
            self.events.values(), key=lambda e: e.created_at().as_secs(), reverse=True
        )
        sent = set()
        for spec, rule in zip(filters, rules):
            matches = [e for e in history if self.matches(connection, rule, e)]
            for event in matches[: spec.get("limit")]:
                if event.id().to_hex() not in sent:
                    self.send_event(connection, sub, event)
                    sent.add(event.id().to_hex())
        self.pending.append((connection, ["EOSE", sub]))

    def matches(self, connection, rule, event):
        if self.require_auth and event.kind().as_u16() == 1059:
            recipients = {p.to_hex() for p in event.tags().public_keys()}
            if not recipients.intersection(self.authenticated.get(connection, set())):
                return False
        return rule.match_event(event)

    def publish(self, raw):
        event = sdk.Event.from_json(json.dumps(raw))
        assert event.verify(), "Relay received an invalid event"
        if raw["id"] in self.events:
            return
        self.events[raw["id"]] = event
        for (connection, sub), rules in self.subscriptions.items():
            if any(self.matches(connection, rule, event) for rule in rules):
                self.send_event(connection, sub, event)

    def send_event(self, connection, sub, event):
        self.pending.append((connection, ["EVENT", sub, json.loads(event.as_json())]))

    async def flush(self, harness):
        # Deliver on the original connection, after the current WASM call has returned.
        for _ in range(200):
            if not self.pending:
                return
            connection, frame = self.pending.popleft()
            if connection in harness.sockets.values():
                await harness.call(
                    "relay-event",
                    {
                        "connectionId": connection,
                        "type": "message",
                        "text": json.dumps(frame),
                    },
                )
        raise AssertionError("Relay and bot did not finish exchanging frames")
