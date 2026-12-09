"""Exercise the shipped WASM with LNbits crypto, private SQLite storage and simulated relays."""

import asyncio
import json
import os
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import nostr_sdk as sdk
import pytest

from nostr_events import gift, invitation, member_tags, pub, signed, unwrap
from recipient_relay import RecipientRelay

ROOT = Path(os.environ.get("TIPGRAM_PACKAGE_ROOT", Path(__file__).resolve().parents[2]))
RELAY = "wss://chat.example"
SECOND = "wss://second.example"
THIRD = "wss://third.example"


class RelayHarness:
    def __init__(self, ext):
        from lnbits.settings import settings

        self.ext = ext
        self.server = None
        self.sockets = {}
        self.frames = []
        self.closed = []
        self.now = int(time.time())
        self.rate_lookups = 0
        self.wraps = 0
        self.job_rows = {}
        self.open_attempts = []
        self.unavailable = set()
        self.socket_limit = None
        self.logs = []
        self.user = uuid4().hex
        self.limits = {
            k: v
            for k, v in settings.model_dump().items()
            if k.startswith("wasm_runtime_")
        }

    def host(self, api):
        from lnbits.core.wasm_ext.api.runtime import ExtensionAPIHost

        native = ExtensionAPIHost(api)

        async def invoke(name, raw=None):
            req = native._request_model(native._require_method(name), raw)
            if name == "system.now":
                return {"timestamp": self.now}
            if name == "nostr.gift_wrap":
                self.wraps += 1
            if name == "system.log":
                self.logs.append((req.level, req.message))
                return {"ok": True}
            if name == "websocket.open":
                self.open_attempts.append(req.url)
                if req.url in self.unavailable:
                    raise ValueError(f"Cannot open WebSocket {req.url}: connection refused")
                if (
                    self.socket_limit
                    and len(self.sockets) >= self.socket_limit
                    and req.name not in self.sockets
                ):
                    raise ValueError("Outbound WebSocket connection limit reached")
                if self.server:
                    assert req.url == self.server.url
                socket = self.sockets.setdefault(req.name, uuid4().hex)
                return {"connectionId": socket}
            if name == "websocket.close":
                if self.server:
                    self.server.disconnect(req.connection_id)
                self.closed.append(req.connection_id)
                self.sockets = {
                    k: v for k, v in self.sockets.items() if v != req.connection_id
                }
                return {"closed": True}
            if name == "websocket.send":
                url = next(k for k, v in self.sockets.items() if v == req.connection_id)
                frame = json.loads(req.text)
                self.frames.append((url, frame))
                if self.server:
                    self.server.receive(req.connection_id, frame)
                return {"sent": True}
            if name == "scheduler.set":
                assert api.context == "user"
                policy = next(
                    p for p in self.ext.config.permissions if p.id == "scheduler.user"
                )
                limit = next(
                    p["max_jobs_per_user"]
                    for p in policy.policies
                    if p["handler"] == req.handler
                    and p["cron_expression"] == req.cron_expression
                )
                assert (
                    req.id in self.job_rows
                    or sum(
                        row["handler"] == req.handler for row in self.job_rows.values()
                    )
                    < limit
                )
                self.job_rows[req.id] = req.model_dump()
                return {"scheduleJson": "{}"}
            if name == "scheduler.list":
                assert api.context == "user" and req.scope == "user"
                rows = list(self.job_rows.values())[req.offset : req.offset + req.limit]
                return {"schedulesJson": json.dumps(rows)}
            if name == "scheduler.delete":
                assert api.context == "user" and req.scope == "user"
                return {"deleted": self.job_rows.pop(req.id, None) is not None}
            if name == "utils.currencies.rate":
                self.rate_lookups += 1
                assert req.currency in ("EUR", "USD")
                return {"rate": 1100.0, "price": 92345.67}
            return await native.invoke(name, raw)

        return SimpleNamespace(invoke=invoke)

    async def call(self, export, payload=None, user=None, expect_error=False):
        from lnbits.core.wasm_ext.api.host import ExtensionHostAPI
        from lnbits.core.wasm_ext.wasm.invoke import _invoke_wasm_extension_export_sync

        context = "user"
        if export in {
            "maintain",
            "retry-messages",
            "check-payments",
            "maintain-profiles",
        }:
            context = "schedule"
        elif export == "relay-event":
            context = "websocket"
        api = ExtensionHostAPI(
            "tipgram",
            self.ext.config.permissions,
            context=context,
            user_id=user or self.user,
        )
        loop = asyncio.get_running_loop()
        with patch("lnbits.core.wasm_ext.wasm.invoke.ExtensionAPIHost", self.host):
            response = await asyncio.to_thread(
                _invoke_wasm_extension_export_sync,
                self.ext,
                export,
                payload or {},
                api,
                loop,
                uuid4().hex,
                self.limits,
            )
        if expect_error:
            assert not response["ok"]
            return response["error"]
        assert response["ok"], response
        while self.closed:
            await self.call(
                "relay-event", {"type": "closed", "connectionId": self.closed.pop(0)}
            )
        return response["data"]

    @property
    def jobs(self):
        return {key: row["enabled"] for key, row in self.job_rows.items()}

    def relay_jobs(self):
        return {
            json.loads(row["payload_json"])["relay"]: row["id"]
            for row in self.job_rows.values()
            if row["handler"] == "maintain"
        }

    async def maintain(self, url=RELAY):
        row = self.job_rows[self.relay_jobs()[url]]
        assert row["enabled"]
        await self.call(
            "maintain",
            {
                "scheduleId": row["id"],
                "scheduledAt": self.now,
                "data": json.loads(row["payload_json"]),
            },
        )

    async def frame(self, value, url=RELAY):
        await self.call(
            "relay-event",
            {
                "connectionId": self.sockets[url],
                "type": "message",
                "text": json.dumps(value),
            },
        )

    def published(self, kind, url=RELAY):
        return [
            f[1]
            for dest, f in self.frames
            if dest == url and f[0] == "EVENT" and f[1]["kind"] == kind
        ]


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def relay(tmp_path, monkeypatch):
    # Set these before the first LNbits import creates any database or instance keys.
    monkeypatch.setenv("LNBITS_DATA_FOLDER", str(tmp_path))
    monkeypatch.setenv("LNBITS_DATABASE_URL", "")
    import lnbits.db as db
    from lnbits.core.wasm_ext.api.permissions import validate_wasm_extension_permissions
    from lnbits.core.wasm_ext.storage.crud import _run_storage_migration
    from lnbits.core.wasm_ext.wasm.loader import load_wasm_extension
    from lnbits.settings import settings

    monkeypatch.setattr(db, "DB_TYPE", db.SQLITE)
    monkeypatch.setattr(settings, "lnbits_database_url", None)
    monkeypatch.setattr(settings, "lnbits_data_folder", str(tmp_path))
    monkeypatch.setattr(settings, "lnbits_allowed_currencies", ["USD", "EUR"])
    extensions = tmp_path / "extensions"
    extensions.mkdir()
    (extensions / "tipgram").symlink_to(ROOT, target_is_directory=True)
    monkeypatch.setattr(settings, "lnbits_wasm_extensions_path", str(extensions))
    async with db.Database("ext_tipgram").connect() as conn:
        for migration in sorted((ROOT / "storage/migrations").glob("*.json")):
            await _run_storage_migration(conn, migration)
    ext = load_wasm_extension("tipgram", ROOT)
    raw_config = json.loads((ROOT / "config.json").read_text())
    assert raw_config["admin_only"] is True
    assert ext.config.events.on_websocket == "relay-event"
    assert "websocket.connect" in {perm.id for perm in ext.config.permissions}
    info = SimpleNamespace(id="tipgram", is_admin_only=raw_config["admin_only"])
    validate_wasm_extension_permissions(info, ext.config.permissions, ext.config)
    info.is_admin_only = False
    with pytest.raises(ValueError, match="admin-only"):
        validate_wasm_extension_permissions(info, ext.config.permissions, ext.config)
    return RelayHarness(ext)


@pytest.mark.anyio
async def test_price_conversations(relay):
    bot = await relay.call("get-state")
    target = sdk.PublicKey.parse(bot["npub"])
    key = target.to_hex()
    assert bot == await relay.call("get-state")
    assert "nsec" not in bot
    owner_key = (await relay.call("export-bot-key"))["nsec"]
    assert (
        owner_key.startswith("nsec1")
        and sdk.Keys.parse(owner_key).public_key().to_hex() == key
    )
    other_user = uuid4().hex
    second = await relay.call("get-state", user=other_user)
    other_key = (await relay.call("export-bot-key", {"pubkey": key}, user=other_user))[
        "nsec"
    ]
    assert sdk.Keys.parse(other_key).public_key().to_bech32() == second["npub"]
    assert second["npub"] != bot["npub"]
    alice, group, epoch = (sdk.Keys.generate() for _ in range(3))
    room = "34550:" + pub(alice) + ":prices"
    await relay.call("save-settings", {"relays": [RELAY], "rooms": [room]})
    await relay.call("set-running", {"running": True})
    ts = relay.now
    advert = relay.published(10050)[-1]
    assert sdk.Event.from_json(json.dumps(advert)).verify()
    assert advert["pubkey"] == key and advert["tags"] == [["relay", RELAY]]
    personal = [
        f for dest, f in relay.frames if dest == RELAY and f[:2] == ["REQ", "chat"]
    ][-1]
    assert personal[2:] == [{"kinds": [1059], "#p": [key], "limit": 64}]
    rooms = [
        f for dest, f in relay.frames if dest == RELAY and f[:2] == ["REQ", "rooms"]
    ][-1]
    assert len(rooms) == 3 and rooms[2]["#a"] == [room]
    await relay.frame(["AUTH", "challenge"])
    auth = relay.frames[-1][1]
    assert auth[0] == "AUTH" and auth[1]["kind"] == 22242
    assert sdk.Event.from_json(json.dumps(auth[1])).verify()
    await relay.frame(["OK", auth[1]["id"], True, ""])

    post = signed(alice, 9, [["a", room]], "/price", ts)
    await relay.frame(["EVENT", "rooms", post])
    reply = relay.published(9)[-1]
    assert sdk.Event.from_json(json.dumps(reply)).verify()
    assert reply["content"] == "1 BTC = 92,345.67 USD"
    assert reply["tags"][1][:2] == ["q", post["id"]]
    await relay.frame(["OK", reply["id"], True, ""])
    await relay.frame(["EVENT", "rooms", post])
    await relay.frame(["EVENT", "rooms", {**post, "content": "/price EUR"}])
    await relay.frame(
        ["EVENT", "rooms", signed(alice, 9, [["a", room]], "@another /price", ts)]
    )
    assert len(relay.published(9)) == 1

    # Interoperate with Anagram's proof-carrying seal, then verify the bot's own ticket.
    invite, bot_proof = invitation(group, target, 0, epoch.secret_key().to_hex(), ts)
    await relay.frame(["EVENT", "chat", invite])
    await relay.maintain()
    joined = (await relay.call("get-state"))["groups"]
    assert joined == [
        {
            "pubkey": pub(group),
            "epoch": "0",
            "conflict": False,
            "name": None,
            "subscribed": True,
        }
    ]
    assert set(relay.sockets) == {RELAY}
    sub = pub(epoch)
    auth = next(
        f[1] for dest, f in reversed(relay.frames) if dest == RELAY and f[0] == "AUTH"
    )
    assert auth["pubkey"] == sub and sdk.Event.from_json(json.dumps(auth)).verify()
    assert ["relay", RELAY] in auth["tags"] and ["challenge", "challenge"] in auth[
        "tags"
    ]
    await relay.frame(["CLOSED", sub, "auth-required: authenticate as recipient"])
    assert (
        "warning",
        RELAY
        + " private group subscription closed: auth-required: authenticate as recipient",
    ) in relay.logs
    await relay.frame(["OK", auth["id"], True, ""])
    assert relay.frames[-1][1][:2] == ["REQ", sub]
    assert relay.frames[-1][1][2]["#p"] == [sub]
    assert any(
        frame
        == [
            "REQ",
            "group-profiles",
            {"kinds": [0], "authors": [pub(group)], "limit": 1},
        ]
        for _, frame in relay.frames
    )
    metadata = signed(
        group, 0, [], json.dumps({"display_name": "Our group", "name": "Fallback"}), ts
    )
    await relay.frame(["EVENT", "group-profiles", metadata])
    for incorrect in (
        signed(alice, 0, [], '{"name":"Impostor"}', ts + 1),
        {**metadata, "content": '{"name":"Wrong signature"}', "created_at": ts + 1},
        signed(group, 0, [], '{"name":"Older"}', ts - 1),
    ):
        await relay.frame(["EVENT", "group-profiles", incorrect])
    assert (await relay.call("get-state"))["groups"][0]["name"] == "Our group"
    proof = member_tags(group, epoch, alice, ts)
    forged = await gift(
        alice,
        epoch.public_key(),
        [*proof[:-1], ["invitation_proof", bot_proof]],
        "/price",
        ts,
    )
    await relay.frame(["EVENT", sub, forged])
    await relay.maintain()
    assert not relay.published(1059)
    profile = sdk.Nip19Profile(target, [sdk.RelayUrl.parse(RELAY)]).to_bech32()
    price = f"nostr:{profile} /price EUR"
    command = await gift(alice, epoch.public_key(), proof, price, ts)
    await relay.frame(
        ["EVENT", "chat", command]
    )  # Wrong subscription on the same connection.
    assert not relay.published(1059)
    await relay.frame(["EVENT", sub, command])
    await relay.maintain()
    group_reply = relay.published(1059)[-1]
    opened = await sdk.UnwrappedGift.from_gift_wrap(
        sdk.NostrSigner.keys(epoch), sdk.Event.from_json(json.dumps(group_reply))
    )
    rumor = json.loads(opened.rumor().as_json())
    assert opened.sender().to_hex() == key and rumor["content"].endswith(" EUR")
    assert ["invitation_proof", bot_proof] in rumor["tags"] and [
        "h",
        pub(group),
    ] in rumor["tags"]
    await relay.frame(["OK", group_reply["id"], True, ""])
    count = len(relay.published(1059))
    again = await gift(alice, epoch.public_key(), proof, price, ts)
    await relay.frame(["EVENT", sub, again])
    await relay.maintain()
    assert len(relay.published(1059)) == count

    new_epoch = sdk.Keys.generate()
    conflict, _ = invitation(group, target, 0, new_epoch.secret_key().to_hex(), ts)
    await relay.frame(["EVENT", "chat", conflict])
    await relay.maintain()
    assert (await relay.call("get-state"))["groups"][0]["conflict"]
    assert (RELAY, ["CLOSE", sub]) in relay.frames
    assert set(relay.sockets) == {RELAY}
    paused = await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": False}
    )
    assert paused["groups"][0]["subscribed"] is False
    rotated, _ = invitation(group, target, 1, new_epoch.secret_key().to_hex(), ts)
    await relay.frame(["EVENT", "chat", rotated])
    stored = (await relay.call("get-state"))["groups"][0]
    assert stored == {
        "pubkey": pub(group),
        "epoch": "1",
        "conflict": False,
        "subscribed": False,
        "name": "Our group",
    }
    new_sub = pub(new_epoch)
    assert not any(f[:2] == ["REQ", new_sub] for _, f in relay.frames)
    await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": True}
    )
    assert any(f[:2] == ["REQ", new_sub] for _, f in relay.frames)
    assert relay.frames[-1][1][1]["pubkey"] == new_sub
    assert relay.frames[-1][1][1]["kind"] == 22242

    # Restart drops all of the old socket's authorizations, then uses a new challenge.
    old_socket = relay.sockets.pop(RELAY)
    await relay.maintain()
    assert set(relay.sockets) == {RELAY} and relay.sockets[RELAY] != old_socket
    await relay.frame(["AUTH", "fresh"])
    auth = relay.frames[-1][1][1]
    assert auth["pubkey"] == key
    await relay.frame(["OK", auth["id"], True, ""])
    auth = relay.frames[-1][1][1]
    assert auth["pubkey"] == new_sub
    await relay.frame(
        ["OK", auth["id"], False, "error: already authenticated\ntoken=private"]
    )
    assert (
        "warning",
        RELAY
        + " group authentication rejected: error: already authenticated [redacted]",
    ) in relay.logs
    healthy_socket = relay.sockets[RELAY]
    relay.socket_limit = 1
    with pytest.raises(ValueError, match="connection limit reached"):
        await relay.maintain()
    state = await relay.call("get-state")
    assert state["nextRetry"][RELAY] == relay.now + 60
    assert state["connected"] == [RELAY]
    assert relay.sockets == {RELAY: healthy_socket}
    relay.socket_limit = 2
    relay.now += 61
    await relay.maintain()
    assert relay.sockets[RELAY] == healthy_socket
    (reader,) = set(relay.sockets) - {RELAY}
    await relay.frame(["AUTH", "group socket challenge"], reader)
    auth = relay.frames[-1][1][1]
    assert auth["pubkey"] == new_sub
    assert ["challenge", "group socket challenge"] in auth["tags"]
    assert ["relay", RELAY] in auth["tags"]
    assert sdk.Event.from_json(json.dumps(auth)).verify()
    await relay.frame(["OK", auth["id"], True, ""], reader)
    assert relay.frames[-1][0] == reader and relay.frames[-1][1][:2] == ["REQ", new_sub]
    tags = member_tags(group, new_epoch, alice, relay.now, generation=1)
    command = await gift(alice, new_epoch.public_key(), tags, "/price EUR", relay.now)
    await relay.frame(["EVENT", new_sub, command], RELAY)
    assert not relay.published(1059, reader)
    await relay.frame(["EVENT", new_sub, command], reader)
    (reply,) = relay.published(1059, reader)
    assert (await unwrap(new_epoch, reply)).rumor().content().endswith(" EUR")
    await relay.frame(["OK", reply["id"], True, ""], reader)
    paused = await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": False}
    )
    assert (RELAY, ["CLOSE", new_sub]) in relay.frames
    assert paused["groups"][0]["name"] == "Our group"
    await relay.call("set-running", {"running": False})
    assert not relay.sockets and not any(relay.jobs.values())


@pytest.mark.anyio
async def test_relay_edits_and_stop_on_last_removal(relay):
    default = "wss://relay.nostr.com"
    state = await relay.call("get-state")
    assert state["relays"] == [default] and not state["running"]
    assert state["connected"] == [] and not relay.sockets
    target = sdk.PublicKey.parse(state["npub"])
    group, epoch = sdk.Keys.generate(), sdk.Keys.generate()
    room = "34550:" + pub(group) + ":room"

    async def edit(url, enabled, expect_error=False):
        return await relay.call(
            "save-settings",
            {"relay": {"url": url, "enabled": enabled}},
            expect_error=expect_error,
        )

    await relay.call("set-running", {"running": True})
    assert relay.published(10050, default)[-1]["tags"] == [["relay", default]]
    await edit(RELAY, True)
    await edit(SECOND, True)
    await edit(RELAY.upper() + "/", True, expect_error=True)
    await edit("https://invalid.example", True, expect_error=True)
    state = await relay.call("save-settings", {"rooms": [room]})
    assert state["relays"] == [default, RELAY, SECOND]
    await edit(SECOND, False)
    state = await edit(default, False)
    assert state["running"] and state["rooms"] == [room]
    assert state["relays"] == [RELAY] and default not in relay.sockets
    await relay.maintain()
    invite, _ = invitation(group, target, 0, epoch.secret_key().to_hex(), relay.now)
    await relay.frame(["EVENT", "chat", invite])
    await relay.maintain()
    state = await relay.call("get-state")
    assert state["connected"] == [RELAY] and set(relay.sockets) == {RELAY}
    assert len(state["groups"]) == 1

    stopped = await edit(RELAY, False)
    assert not stopped["running"] and stopped["groups"] == state["groups"]
    assert stopped["relays"] == stopped["connected"] == []
    assert not relay.sockets and not any(relay.jobs.values())
    await relay.call("maintain", {"data": {"relay": RELAY}})
    await relay.call("set-running", {"running": True}, expect_error=True)
    assert (await relay.call("get-state"))["relays"] == []
    assert not relay.sockets
    added = await edit(SECOND, True)
    assert added["relays"] == [SECOND] and not added["running"]


@pytest.mark.anyio
async def test_sixteen_relay_limit(relay):
    urls = [f"wss://relay-{i}.example" for i in range(16)]
    await relay.call("save-settings", {"relays": urls[:-1]})
    await relay.call("set-running", {"running": True})
    state = await relay.call(
        "save-settings", {"relay": {"url": urls[-1], "enabled": True}}
    )
    assert state["relayLimit"] == len(urls)
    assert state["relays"] == urls
    jobs = relay.relay_jobs()
    assert set(jobs) == set(urls)
    for url in urls[1:]:
        await relay.maintain(url)
    assert set(relay.sockets) == set(urls)

    extra = "wss://extra.example"
    for payload in (
        {"relay": {"url": extra, "enabled": True}},
        {"relays": [*urls, extra]},
    ):
        error = await relay.call("save-settings", payload, expect_error=True)
        assert "up to 16" in error
    assert (await relay.call("get-state"))["relays"] == urls
    assert relay.relay_jobs() == jobs
    await relay.call("save-settings", {"relay": {"url": urls[-1], "enabled": False}})
    await relay.call("save-settings", {"relay": {"url": extra, "enabled": True}})
    await relay.maintain(extra)
    assert set(relay.sockets) == set(relay.relay_jobs()) == {*urls[:-1], extra}


@pytest.mark.anyio
async def test_relay_retry_delay_reset_and_rate_limit(relay):
    await relay.call("save-settings", {"relays": [RELAY, SECOND]})
    await relay.call("set-running", {"running": True})
    relay.unavailable.add(SECOND)
    for attempt in range(1, 12):
        delay = min(attempt, 10)
        with pytest.raises(ValueError, match="connection refused"):
            await relay.maintain(SECOND)
        retry_at = relay.now + delay * 60
        state = await relay.call("get-state")
        assert state["nextRetry"] == {SECOND: retry_at}
        assert state["connected"] == [RELAY]
        relay.now += 60 if attempt == 11 else delay * 60 - 1
        relay.open_attempts.clear()
        await relay.maintain(SECOND)
        await relay.maintain(RELAY)
        assert relay.open_attempts == [RELAY]
        if attempt < 11:
            relay.now = retry_at

    reset = await relay.call("save-settings", {"resetRetry": SECOND})
    assert reset["nextRetry"] == {SECOND: relay.now + 60}
    await relay.maintain(SECOND)
    assert relay.open_attempts == [RELAY]
    relay.now += 60
    relay.unavailable.clear()
    await relay.maintain(SECOND)
    assert (await relay.call("get-state"))["nextRetry"] == {}
    refusals = [
        ["NOTICE", "rate-limited: slow down"],
        ["OK", "f" * 64, False, "rate-limited: wait"],
    ]
    for delay, refusal in enumerate(refusals, 1):
        await relay.frame(refusal, SECOND)
        assert set(relay.sockets) == {RELAY}
        state = await relay.call("get-state")
        assert state["nextRetry"][SECOND] == relay.now + delay * 60
        relay.now += delay * 60
        await relay.maintain(SECOND)
    await relay.call("set-running", {"running": False})
    assert (await relay.call("get-state"))["nextRetry"] == {}


@pytest.mark.anyio
async def test_relay_schedules_track_config_and_ignore_removed_relays(relay):
    await relay.call("save-settings", {"relays": [RELAY, SECOND, THIRD]})
    await relay.call("set-running", {"running": True})
    ids = relay.relay_jobs()
    assert len(set(ids.values())) == 3
    relay.open_attempts.clear()
    relay.unavailable.add(SECOND)
    with pytest.raises(Exception, match="connection refused"):
        await relay.maintain(SECOND)
    await relay.maintain(THIRD)
    assert relay.open_attempts == [SECOND, THIRD]
    assert set(relay.sockets) == {RELAY, THIRD}
    await relay.call("save-settings", {"relays": [THIRD, RELAY, SECOND]})
    assert relay.relay_jobs() == ids
    await relay.call("save-settings", {"relays": [THIRD, RELAY]})
    assert relay.relay_jobs() == {url: ids[url] for url in (RELAY, THIRD)}
    relay.open_attempts.clear()
    await relay.call("maintain", {"scheduleId": ids[SECOND], "data": {"relay": SECOND}})
    assert not relay.open_attempts
    await relay.call("set-running", {"running": False})
    assert not any(relay.jobs.values())
    await relay.call("set-running", {"running": True})
    assert all(relay.jobs.values())
    assert relay.relay_jobs() == {url: ids[url] for url in (RELAY, THIRD)}


@pytest.mark.anyio
async def test_cached_replies_follow_command_relays(relay):
    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    alice = sdk.Keys.generate()
    tags = [["p", target.to_hex()]]
    room = "34550:" + pub(alice) + ":prices"
    await relay.call(
        "save-settings", {"relays": [RELAY, SECOND, THIRD], "rooms": [room]}
    )
    await relay.call("set-running", {"running": True})
    await relay.maintain(SECOND)
    await relay.maintain(THIRD)
    assert set(relay.sockets) == {RELAY, SECOND, THIRD}

    command = await gift(alice, target, tags, "/price EUR", relay.now)
    await relay.frame(["EVENT", "chat", command])
    (envelope,) = relay.published(1059)
    assert not relay.published(1059, SECOND) and not relay.published(1059, THIRD)
    opened = await sdk.UnwrappedGift.from_gift_wrap(
        sdk.NostrSigner.keys(alice), sdk.Event.from_json(json.dumps(envelope))
    )
    assert opened.sender().to_hex() == target.to_hex()
    assert opened.rumor().content() == "1 BTC = 92,345.67 EUR"
    ack = ["OK", envelope["id"], True, ""]
    await relay.frame(ack, SECOND)  # This relay has not delivered the command.
    await relay.frame(ack)
    await relay.frame(["EVENT", "chat", command])
    await relay.frame(["EVENT", "chat", {**command, "sig": "0" * 128}], SECOND)
    assert not relay.published(1059, SECOND)
    await relay.frame(["EVENT", "chat", command], SECOND)
    assert relay.published(1059, SECOND) == [envelope]
    await relay.frame(["OK", envelope["id"], False, "try again"], SECOND)
    for _ in range(3):
        await relay.call("retry-messages")
    assert relay.published(1059, SECOND) == [envelope, envelope]
    assert relay.published(1059) == [envelope]
    assert not relay.published(1059, THIRD)
    await relay.frame(ack, SECOND)

    rewrapped = await gift(alice, target, tags, "/price EUR", relay.now)
    assert command["id"] != rewrapped["id"]
    await relay.frame(["EVENT", "chat", rewrapped], THIRD)
    assert relay.published(1059, THIRD) == [envelope]
    await relay.frame(ack, THIRD)
    await relay.frame(["EVENT", "chat", rewrapped], RELAY)
    for _ in range(3):
        await relay.call("retry-messages")
    assert [len(relay.published(1059, url)) for url in (RELAY, SECOND, THIRD)] == [
        1,
        2,
        1,
    ]
    assert (relay.wraps, relay.rate_lookups) == (1, 1)

    # Public-room posts reuse their original signature and reply reference too.
    post = signed(alice, 9, [["a", room]], "/price", relay.now)
    await relay.frame(["EVENT", "rooms", post])
    (public_reply,) = relay.published(9)
    await relay.frame(["OK", public_reply["id"], True, ""])
    await relay.frame(["EVENT", "rooms", post], SECOND)
    assert relay.published(9, SECOND) == [public_reply]
    assert not relay.published(9, THIRD)

    relay.now += 901
    await relay.call("maintain-profiles")
    await relay.frame(["EVENT", "chat", rewrapped], SECOND)
    await relay.frame(["EVENT", "rooms", post], THIRD)
    assert not relay.published(9, THIRD)
    assert relay.published(1059, SECOND) == [envelope, envelope]
    assert (relay.wraps, relay.rate_lookups) == (1, 2)
    fresh = await gift(alice, target, tags, "/price EUR", relay.now)
    await relay.frame(["EVENT", "chat", fresh], THIRD)
    assert (relay.wraps, relay.rate_lookups) == (2, 3)
    await relay.call("save-settings", {"relays": [RELAY, SECOND, THIRD], "rooms": []})
    for dest in (RELAY, SECOND, THIRD):
        assert (dest, ["CLOSE", "rooms"]) in relay.frames
    assert relay.published(1059, THIRD)[-1]["id"] != envelope["id"]


@pytest.mark.anyio
async def test_groups_and_dms_share_one_connection_per_relay(relay):
    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    await relay.call("save-settings", {"relays": [RELAY, SECOND], "rooms": []})
    await relay.call("set-running", {"running": True})
    await relay.maintain(SECOND)
    sockets = relay.sockets.copy()
    assert set(sockets) == {RELAY, SECOND}
    epochs = [sdk.Keys.generate(), sdk.Keys.generate()]
    groups = [sdk.Keys.generate(), sdk.Keys.generate()]
    for group, epoch in zip(groups, epochs):
        ticket, _ = invitation(group, target, 0, epoch.secret_key().to_hex(), relay.now)
        await relay.frame(["EVENT", "chat", ticket])

    for index, url in enumerate(sockets):
        challenge = f"relay challenge {index}"
        await relay.frame(["AUTH", challenge], url)
        for key in [target.to_hex(), *map(pub, epochs)]:
            dest, (verb, auth) = relay.frames[-1]
            assert dest == url and verb == "AUTH" and auth["pubkey"] == key
            assert ["relay", url] in auth["tags"] and ["challenge", challenge] in auth[
                "tags"
            ]
            assert sdk.Event.from_json(json.dumps(auth)).verify()
            await relay.frame(["OK", auth["id"], True, ""], url)

    # Deliver on both relays and both groups without a scheduler tick.
    alice = sdk.Keys.generate()
    for url, group, epoch in zip(sockets, groups, epochs):
        command = await gift(
            alice,
            epoch.public_key(),
            member_tags(group, epoch, alice, relay.now),
            "/price EUR",
            relay.now,
        )
        await relay.frame(["EVENT", pub(epoch), command], url)
        (reply,) = relay.published(1059, url)
        assert (await unwrap(epoch, reply)).sender() == target
        dm = await gift(alice, target, [["p", target.to_hex()]], "/price", relay.now)
        await relay.frame(["EVENT", "chat", dm], url)
        assert (await unwrap(alice, relay.published(1059, url)[-1])).sender() == target
    assert relay.sockets == sockets


@pytest.mark.anyio
async def test_shared_connections_at_group_limit(relay, tmp_path):
    import sqlite3

    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    urls = [f"wss://group-relay-{i}.example" for i in range(16)]
    await relay.call("save-settings", {"relays": urls, "rooms": []})
    groups = {}
    for _ in range(32):
        group, epoch = sdk.Keys.generate(), sdk.Keys.generate()
        secret = epoch.secret_key().to_hex()
        event, proof = invitation(group, target, 0, secret, relay.now)
        groups[pub(group)] = {
            "key": pub(epoch),
            "secret": secret,
            "proof": proof,
            "epoch": "0",
            "at": relay.now,
            "id": event["id"],
        }
    with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
        db.execute(
            "UPDATE bots SET groups_json=?",
            (json.dumps(groups, separators=(",", ":")),),
        )
    await relay.call("set-running", {"running": True})
    for url in urls[1:]:
        await relay.maintain(url)
    assert set(relay.sockets) == set(urls)
    expected = {target.to_hex(), *(group["key"] for group in groups.values())}
    for url in urls:
        await relay.frame(["AUTH", "capacity-test"], url)
        authenticated = set()
        for _ in expected:
            dest, (verb, event) = relay.frames[-1]
            assert dest == url and verb == "AUTH"
            authenticated.add(event["pubkey"])
            await relay.frame(["OK", event["id"], True, ""], url)
        assert authenticated == expected

    peer = sdk.Keys.generate()
    command = await gift(
        peer,
        epoch.public_key(),
        member_tags(group, epoch, peer, relay.now),
        "/price",
        relay.now,
    )
    await relay.frame(["EVENT", pub(epoch), command], urls[-1])
    assert (await unwrap(epoch, relay.published(1059, urls[-1])[-1])).sender() == target
    dm = await gift(peer, target, [["p", target.to_hex()]], "/price", relay.now)
    await relay.frame(["EVENT", "chat", dm], urls[-1])
    assert (await unwrap(peer, relay.published(1059, urls[-1])[-1])).sender() == target

    await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": False}
    )
    await relay.maintain(urls[-1])
    assert (urls[-1], ["CLOSE", pub(epoch)]) in relay.frames
    await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": True}
    )
    stopped = await relay.call("set-running", {"running": False})
    assert not stopped["connected"] and not any(relay.jobs.values())
    with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
        assert db.execute("SELECT COUNT(*) FROM relay_sessions").fetchone() == (0,)


@pytest.mark.anyio
@pytest.mark.parametrize(
    "require_auth", [True, False], ids=["recipient-auth", "open-relay"]
)
async def test_group_price_delivery_through_relay(relay, require_auth):
    server = relay.server = RecipientRelay(RELAY, require_auth=require_auth)
    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    alice, group, epoch = (sdk.Keys.generate() for _ in range(3))
    invite, bot_proof = invitation(
        group, target, 0, epoch.secret_key().to_hex(), relay.now
    )
    proof = member_tags(group, epoch, alice, relay.now)
    server.publish(invite)
    server.publish(signed(group, 0, [], '{"name":"Price club"}', relay.now))
    backlog = await gift(alice, epoch.public_key(), proof, "/price EUR", relay.now)
    server.publish(backlog)

    await relay.call("save-settings", {"relays": [RELAY], "rooms": []})
    await relay.call("set-running", {"running": True})
    await server.flush(relay)
    assert len((await relay.call("get-state"))["groups"]) == 1
    assert set(relay.sockets) == {RELAY}
    if require_auth:
        assert server.authenticated[relay.sockets[RELAY]] == {
            target.to_hex(),
            pub(epoch),
        }
    assert (await relay.call("get-state"))["groups"][0]["name"] == "Price club"
    assert len(relay.published(1059)) == 1, "No reply to the stored group command"

    live = await gift(alice, epoch.public_key(), proof, "/price USD", relay.now)
    server.publish(live)
    await server.flush(relay)
    assert len(relay.published(1059)) == 2, "No reply on the live group subscription"

    # One command arrives while the shared socket is offline. Reconnecting must also
    # tolerate replay of the two already-answered commands and the bot's replies.
    old = relay.sockets.pop(RELAY)
    server.disconnect(old)
    await relay.call("relay-event", {"connectionId": old, "type": "closed"})
    relay.now += 1
    offline = await gift(alice, epoch.public_key(), proof, "/price EUR", relay.now)
    server.publish(offline)
    await relay.maintain()
    await server.flush(relay)
    replies = relay.published(1059)
    assert len(replies) == relay.rate_lookups == 3
    expected = {}
    for command, currency in [(backlog, "EUR"), (live, "USD"), (offline, "EUR")]:
        source = await unwrap(epoch, command)
        expected[source.rumor().id().to_hex()] = "1 BTC = 92,345.67 " + currency
    actual = {}
    for event in replies:
        opened = await unwrap(epoch, event)
        rumor = json.loads(opened.rumor().as_json())
        assert opened.sender() == target
        assert ["h", pub(group)] in rumor["tags"]
        assert ["invitation_proof", bot_proof] in rumor["tags"]
        (reply_to,) = [
            tag[1] for tag in rumor["tags"] if tag[0] == "e" and tag[3] == "reply"
        ]
        actual[reply_to] = rumor["content"]
    assert actual == expected

    # Group AUTH must leave the personal inbox live on the same connection.
    server.publish(
        await gift(alice, target, [["p", target.to_hex()]], "/price", relay.now)
    )
    await server.flush(relay)
    dm = await unwrap(alice, relay.published(1059)[-1])
    assert dm.sender() == target and dm.rumor().content().endswith(" USD")
    assert set(relay.sockets) == {RELAY}


@pytest.mark.anyio
async def test_personal_inbox_with_public_room_through_relay(relay):
    server = relay.server = RecipientRelay(RELAY)
    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    alice = sdk.Keys.generate()
    room = "34550:" + pub(alice) + ":prices"
    dm = await gift(alice, target, [["p", target.to_hex()]], "/price EUR", relay.now)
    post = signed(alice, 9, [["a", room]], "/price USD", relay.now)
    server.publish(dm)
    server.publish(post)
    await relay.call("save-settings", {"relays": [RELAY], "rooms": [room]})
    await relay.call("set-running", {"running": True})
    await server.flush(relay)

    # Authentication can finish before the relay ACKs the public reply.
    # Retrying that same signed event still gives the sender one reply.
    public_posts = relay.published(9)
    assert len({event["id"] for event in public_posts}) == 1
    public = public_posts[0]
    assert public["content"] == "1 BTC = 92,345.67 USD"
    assert public["pubkey"] == target.to_hex()
    assert any(t[:2] == ["q", post["id"]] for t in public["tags"])
    wraps = relay.published(1059)
    assert (
        len({event["id"] for event in wraps}) == 1
    ), "Expected a private reply alongside the public reply"
    private = await unwrap(alice, wraps[0])
    assert private.sender() == target
    assert private.rumor().content() == "1 BTC = 92,345.67 EUR"
    assert relay.rate_lookups == 2


@pytest.mark.anyio
async def test_wallet_commands_use_verified_authors_and_real_wallets(
    relay, monkeypatch
):
    from bolt11 import decode

    from lnbits.core.crud.extensions import create_user_extension
    from lnbits.core.crud.payments import get_standalone_payment
    from lnbits.core.crud.users import create_account
    from lnbits.core.crud.wallets import get_wallets
    from lnbits.core.db import db as core_db
    from lnbits.core.helpers import migrate_databases
    from lnbits.core.models.extensions import UserExtension
    from lnbits.core.services.payments import update_wallet_balance
    from lnbits.core.wasm_ext.wasm.events import _wasm_invoice_paid_payload
    from lnbits.db import Database
    from lnbits.wallets.fake import FakeWallet

    monkeypatch.setattr(core_db, "engine", Database("database").engine)
    backend = FakeWallet()
    monkeypatch.setattr(
        "lnbits.core.services.payments.get_funding_source", lambda: backend
    )
    await migrate_databases()
    account = await create_account()
    relay.user = account.id
    await create_user_extension(
        UserExtension(user=account.id, extension="tipgram", active=True)
    )
    bob, alice = sdk.Keys.generate(), sdk.Keys.generate()
    bot = await relay.call("get-state")
    target = sdk.PublicKey.parse(bot["npub"])
    room = f"34550:{pub(bob)}:tips"
    config = {"relays": [RELAY, SECOND], "rooms": [room]}
    await relay.call("save-settings", config)
    await relay.call("set-running", {"running": True})
    await relay.maintain()
    await relay.maintain(SECOND)

    def post(author, command, ts=None):
        return signed(author, 9, [["a", room]], command, ts or relay.now)

    async def dm_text(keys):
        opened = await unwrap(keys, relay.published(1059)[-1])
        return json.loads(opened.rumor().as_json())["content"]

    await relay.frame(["EVENT", "rooms", post(bob, "/help")])
    assert "/tip" in relay.published(9)[-1]["content"]
    assert not await get_wallets(account.id)
    await relay.frame(["EVENT", "rooms", post(bob, "/balance")])
    assert await dm_text(bob) == "Your balance: 0 sats."
    assert len(relay.published(9)) == 1
    (sender,) = await get_wallets(account.id)
    npub = bob.public_key().to_bech32()
    assert sender.name == npub[:10] + "..." + npub[-5:]
    await update_wallet_balance(sender, 1000)
    mention = "nostr:" + alice.public_key().to_bech32()
    tip = post(bob, f"nostr:{bot['npub']} /tip {mention} 100 coffee")
    await relay.frame(["EVENT", "rooms", tip])
    sent = relay.published(9)[-1]
    assert sent["content"] == "Sent 100 sats."
    await relay.frame(["EVENT", "rooms", tip], SECOND)
    assert relay.published(9, SECOND)[-1] == sent
    wallets = await get_wallets(account.id)
    assert len(wallets) == 2
    assert {w.balance for w in wallets} == {100, 900}
    alice_wallet = next(w for w in wallets if w.id != sender.id)
    alice_npub = alice.public_key().to_bech32()
    assert alice_wallet.name == alice_npub[:10] + "..." + alice_npub[-5:]

    await relay.call("check-payments")
    receipt = relay.published(1059)[-1]
    assert receipt == relay.published(1059, SECOND)[-1]
    assert await dm_text(alice) == f"{npub} sent you 100 sats."
    await relay.frame(["OK", receipt["id"], True, ""])
    relay.now += 901  # The second relay missed the initial publication and retries.
    await relay.call("maintain-profiles")
    await relay.call("check-payments")
    assert relay.published(1059, SECOND)[-2:] == [receipt, receipt]
    assert relay.published(1059).count(receipt) == 1
    await relay.frame(["OK", receipt["id"], True, ""], SECOND)

    await relay.frame(["EVENT", "rooms", post(alice, "/invoice 15")])
    bolt11 = relay.published(9)[-1]["content"]
    assert decode(bolt11).amount_msat == 15000
    direct = post(bob, f"nostr:{bot['npub']} /tip {bolt11} lunch")
    await relay.call("save-settings", {**config, "banned": [alice_npub]})
    before = len(relay.published(1059))
    await relay.frame(["EVENT", "rooms", post(alice, "/balance")])
    assert len(relay.published(1059)) == before
    for cmd in (post(bob, f"nostr:{bot['npub']} /tip {mention} 2"), direct):
        await relay.frame(["EVENT", "rooms", cmd])
        assert relay.published(9)[-1]["content"] == "This recipient is blocked."
    await relay.call("save-settings", {**config, "banned": []})
    await relay.frame(
        [
            "EVENT",
            "rooms",
            post(bob, f"nostr:{bot['npub']} /tip {bolt11} lunch", relay.now + 1),
        ]
    )
    assert relay.published(9)[-1]["content"] == "Sent 15 sats."
    payment = await get_standalone_payment(
        decode(bolt11).payment_hash, incoming=True, wallet_id=alice_wallet.id
    )
    assert payment.success
    event = _wasm_invoice_paid_payload(payment)
    # Rotating the signer must preserve existing wallet links, pending invoice
    # bindings, command receipts, the ban list and the existing scheduler jobs.
    blocked = sdk.Keys.generate().public_key().to_bech32()
    await relay.call("block-user", {"npub": blocked, "blocked": True})
    directory = (await relay.call("get-users"))["users"]
    assert {u["npub"] for u in directory} == {npub, alice_npub, blocked}
    replacement = sdk.Keys.generate()
    target = replacement.public_key()
    updated = await relay.call(
        "save-settings", {**config, "nsec": replacement.secret_key().to_bech32()}
    )
    assert updated["npub"] == target.to_bech32() and updated["banned"] == [blocked]
    assert list(relay.jobs.values()) == [True] * 5
    await relay.maintain()
    await relay.maintain(SECOND)
    assert (await relay.call("get-users"))["users"] == directory
    await relay.frame(["EVENT", "rooms", post(bob, "/balance", relay.now + 2)])
    assert await dm_text(bob) == "Your balance: 885 sats."
    assert len(await get_wallets(account.id)) == 2
    await relay.call("invoice-paid", event)
    await relay.call("invoice-paid", event)
    await relay.call("check-payments")
    assert await dm_text(alice) == "Your invoice for 15 sats was paid."

    # Resolve a Lightning address through the normal host, using an offline payee.
    external = await backend.create_invoice(9, memo="external")
    callback = AsyncMock(
        return_value=(
            SimpleNamespace(description="tip"),
            SimpleNamespace(pr=external.payment_request, successAction=None),
        )
    )
    monkeypatch.setattr("lnbits.core.services.lnurl.fetch_lnurl_pay_request", callback)
    address_tip = await gift(
        bob,
        target,
        [["p", target.to_hex()]],
        "/tip alice@example.org 9 good coffee",
        relay.now,
    )
    await relay.frame(["EVENT", "chat", address_tip])
    assert await dm_text(bob) == "Sent 9 sats."
    quote = callback.await_args.kwargs["data"]
    assert quote.amount == 9000 and quote.comment == "good coffee"
    assert callback.await_args.kwargs["wallet"] is None
    payment = await get_standalone_payment(external.checking_id, wallet_id=sender.id)
    assert payment.success and payment.memo == "good coffee"
    rewrapped = await gift(
        bob,
        target,
        [["p", target.to_hex()]],
        "/tip alice@example.org 9 good coffee",
        relay.now,
    )
    await relay.frame(["EVENT", "chat", rewrapped], SECOND)
    assert callback.await_count == 1

    # Start a new DM containing a fiat tip after fetching Bob's signed name.
    relay.now += 6 * 3600 + 901
    await relay.call("maintain-profiles")
    sub = next(
        frame[1]
        for dest, frame in reversed(relay.frames)
        if dest == RELAY
        and frame[0] == "REQ"
        and frame[1].startswith("users-")
        and any(pub(bob) in f.get("authors", []) for f in frame[2:])
    )
    await relay.frame(["EVENT", sub, signed(bob, 0, [], '{"name":"Bob"}', relay.now)])
    fiat_tip = await gift(
        bob,
        target,
        [["p", target.to_hex()]],
        f"/tip {mention} eur 0.25 coffee",
        relay.now,
    )
    balances = {w.id: w.balance for w in await get_wallets(account.id)}
    rates_before = relay.rate_lookups
    await relay.frame(["EVENT", "chat", fiat_tip])
    assert await dm_text(bob) == "Sent 275 sats (€0.25)."
    await relay.frame(["EVENT", "chat", fiat_tip], SECOND)
    assert relay.rate_lookups == rates_before + 1
    balances[sender.id] -= 275
    balances[alice_wallet.id] += 275
    assert {w.id: w.balance for w in await get_wallets(account.id)} == balances
    await relay.call("check-payments")
    fiat_receipt = relay.published(1059)[-1]
    private = await unwrap(alice, fiat_receipt)
    assert private.sender() == target
    assert private.rumor().content() == "Bob sent you 275 sats (€0.25)."
    assert json.loads(private.rumor().as_json())["tags"] == [["p", pub(alice)]]
    assert relay.published(1059, SECOND)[-1] == fiat_receipt
    for url in (RELAY, SECOND):
        await relay.frame(["OK", fiat_receipt["id"], True, ""], url)
    await relay.call("check-payments")
    assert relay.published(1059).count(fiat_receipt) == 1


@pytest.mark.anyio
async def test_bot_and_registered_profiles(relay):
    profile = {
        "name": "Tipgram",
        "about": "A test bot",
        "picture": "https://example.test/bot.png",
    }
    alice = sdk.Keys.generate()
    alice_npub = alice.public_key().to_bech32()
    operator = sdk.Keys.generate()
    cfg = {"relays": [RELAY, SECOND], "rooms": [], "profile": profile}
    original = await relay.call("get-state")
    invalid = await relay.call(
        "save-settings", {**cfg, "nsec": alice_npub}, expect_error=True
    )
    assert "valid nsec" in invalid and (await relay.call("get-state")) == original
    assert "picture URL" in await relay.call(
        "save-settings",
        {**cfg, "profile": {**profile, "picture": "javascript:alert(1)"}},
        expect_error=True,
    )
    state = await relay.call(
        "save-settings", {**cfg, "nsec": operator.secret_key().to_bech32()}
    )
    assert state["npub"] == operator.public_key().to_bech32()
    assert state["profile"] == profile and state["profilePending"] == 2
    assert not state["running"] and "nsec" not in state
    assert await relay.call("get-users") == {"users": [], "next": None}
    await relay.call("block-user", {"npub": alice_npub, "blocked": True})
    await relay.call("maintain-profiles")
    await relay.call("maintain-profiles")
    events = [relay.published(0, url)[-1] for url in (RELAY, SECOND)]
    assert events[0] == events[1]
    assert json.loads(events[0]["content"]) == profile
    assert events[0]["pubkey"] == pub(operator)
    assert sdk.Event.from_json(json.dumps(events[0])).verify()
    for url in (RELAY, SECOND):
        await relay.frame(["OK", events[0]["id"], True, ""], url)
    assert (await relay.call("get-state"))["profilePending"] == 0
    assert not any(frame[:2] == ["REQ", "chat"] for _, frame in relay.frames)
    sub = next(
        frame[1]
        for _, frame in relay.frames
        if frame[0] == "REQ" and frame[1].startswith("users-")
    )
    good = signed(
        alice,
        0,
        [],
        json.dumps({"name": "alice", "display_name": "Alice B."}),
        relay.now,
    )
    await relay.frame(["EVENT", sub, {**good, "content": '{"name":"Forged"}'}])
    impostor = signed(operator, 0, [], '{"name":"Other"}', relay.now)
    await relay.frame(["EVENT", sub, impostor])
    assert (await relay.call("get-users"))["users"] == [
        {"npub": alice_npub, "name": "", "blocked": True}
    ]
    await relay.frame(["EVENT", sub, good])
    await relay.frame(
        ["EVENT", sub, signed(alice, 0, [], '{"name":"Old"}', relay.now - 1)], SECOND
    )
    await relay.frame(["EOSE", sub])
    await relay.frame(["EOSE", sub], SECOND)
    await relay.call("maintain-profiles")
    for query in ("iCe B", alice_npub[9:20].upper()):
        found = await relay.call("get-users", {"search": query, "blockedOnly": True})
        assert [user["npub"] for user in found["users"]] == [alice_npub]
        found = await relay.call("get-users", {"search": query})
        assert [user["npub"] for user in found["users"]] == [alice_npub]
    assert (await relay.call("get-users", {"search": "missing"}))["users"] == []
    await relay.call("get-state")
    assert not relay.sockets and not any(relay.jobs.values())
    await relay.call("block-user", {"npub": alice_npub, "blocked": False})
    assert (await relay.call("get-users"))["users"] == [
        {"npub": alice_npub, "name": "Alice B.", "blocked": False}
    ]
    assert (await relay.call("get-users", user=uuid4().hex))["users"] == []


@pytest.mark.anyio
async def test_directory_indexes_legacy_wallets_without_creating_wallets(relay):
    from lnbits.core.wasm_ext.storage.crud import storage_set_row
    from lnbits.helpers import sha256s

    bot = await relay.call("get-state")
    stable_id = sdk.PublicKey.parse(bot["npub"]).to_hex()
    old_users = [sdk.Keys.generate().public_key() for _ in range(24)]
    for key in old_users:
        await storage_set_row(
            "tipgram",
            "wallets",
            {
                "id": f"{stable_id}:{key.to_hex()}",
                "wallet_id": uuid4().hex,
            },
            sha256s(relay.user),
        )
    expected = sorted(old_users, key=lambda k: k.to_hex())
    page = await relay.call("get-users")
    assert page == {"users": [], "next": 0}
    page = await relay.call("get-users")
    assert page["next"] == 20
    assert [u["npub"] for u in page["users"]] == [k.to_bech32() for k in expected[:20]]
    last = await relay.call("get-users", {"offset": page["next"]})
    assert last["next"] is None and len(last["users"]) == 4
    query = expected[-1].to_bech32()[10:26].upper()
    result = await relay.call("get-users", {"search": query})
    assert [u["npub"] for u in result["users"]] == [expected[-1].to_bech32()]
    assert (await relay.call("get-users", {"blockedOnly": True}))["users"] == []


@pytest.mark.anyio
async def test_backlog_and_fuel_trap_do_not_block_reconnect_or_live_price(
    relay, tmp_path
):
    import sqlite3

    from wasmtime import WasmtimeError
    from lnbits.core.wasm_ext.wasm import host as native_host, invoke

    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    peer = sdk.Keys.generate()
    tags = [["p", target.to_hex()]]
    await relay.call("save-settings", {"relays": [RELAY], "rooms": []})
    await relay.call("set-running", {"running": True})
    bad = await gift(peer, target, tags, "/price", relay.now)
    original_set = invoke._set_store_fuel
    original_import = native_host._make_host_import
    stores = []

    def capture(store, limits):
        original_set(store, limits)
        stores[:] = [store]

    def imports(api, name, empty, loop):
        native = original_import(api, name, empty, loop)
        if name != "nostr.nip44_decrypt":
            return native

        def decrypt(store, request):
            if getattr(request, "ciphertext") == bad["content"]:
                stores[0].set_fuel(0)
            return native(store, request)

        return decrypt

    with (
        patch.object(invoke, "_set_store_fuel", capture),
        patch.object(native_host, "_make_host_import", imports),
    ):
        with pytest.raises(WasmtimeError, match="fuel"):
            await relay.frame(["EVENT", "chat", bad])
        # Fill the same owner’s queue to the size seen on the local instance.
        # Only the first item is deliberately forced to trap.
        with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
            template = db.execute(
                "SELECT generation, pending, attempts, expires, origin, __lnbits_owner_id__ "
                "FROM envelopes"
            ).fetchone()
            for i in range(17):
                event = await gift(peer, target, tags, "hello", relay.now)
                db.execute(
                    "INSERT INTO envelopes (id,generation,pending,attempts,expires,origin,"
                    "__lnbits_owner_id__) VALUES (?,?,?,?,?,?,?)",
                    (
                        target.to_hex() + ":" + event["id"] + ":" + RELAY,
                        *template[:3],
                        template[3] + i + 1,
                        RELAY,
                        template[5],
                    ),
                )

                db.execute(
                    "INSERT INTO messages (id,value_json,__lnbits_owner_id__) VALUES (?,?,?)",
                    (
                        target.to_hex() + ":" + event["id"] + ":" + RELAY,
                        json.dumps(event),
                        template[5],
                    ),
                )

        old = relay.sockets.pop(RELAY)
        await relay.call("relay-event", {"connectionId": old, "type": "closed"})
        with pytest.raises(WasmtimeError, match="fuel"):
            await relay.call("retry-messages")
        await relay.maintain()
        assert relay.sockets[RELAY] != old
        # The next command must reply before any other scheduled handler runs.
        fresh = await gift(peer, target, tags, "/price EUR", relay.now)
        await relay.frame(["EVENT", "chat", fresh])
        (response,) = relay.published(1059)
        assert (await unwrap(peer, response)).rumor().content().endswith(" EUR")
        await relay.frame(["OK", response["id"], True, ""])
        await relay.call("retry-messages")
        await relay.call("retry-messages")
        with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
            assert db.execute(
                "SELECT COUNT(*) FROM envelopes WHERE failed"
            ).fetchone() == (1,)
            assert db.execute(
                "SELECT COUNT(*) FROM envelopes WHERE pending"
            ).fetchone() == (16,)


@pytest.mark.anyio
async def test_upgrade_recovers_existing_schedule_and_legacy_inbox(relay, tmp_path):
    import sqlite3

    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    peer = sdk.Keys.generate()
    await relay.call("save-settings", {"relays": [RELAY], "rooms": []})
    event = await gift(peer, target, [["p", target.to_hex()]], "/price", relay.now)
    with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
        raw, owner = db.execute(
            "SELECT value_json, __lnbits_owner_id__ FROM bots"
        ).fetchone()
        bot = json.loads(raw)
        bot.pop("splitJobs", None)
        bot.pop("relayJobsSynced", None)
        bot.pop("sharedRelaySockets")
        group, epoch = sdk.Keys.generate(), sdk.Keys.generate()
        bot["groups"] = {
            pub(group): {"key": pub(epoch), "epoch": "0", "subscribed": False}
        }
        bot["sockets"] = {RELAY: {"id": "stale-personal"}}
        bot["groupReader"] = {"id": "stale-reader", "url": RELAY}
        bot["groupClosing"] = "stale-closing"
        bot.update(
            running=True,
            decrypting=True,
            inbox=[
                {
                    "id": event["id"],
                    "received": relay.now,
                    "origin": RELAY,
                    "slot": 0,
                    "attempts": 1,
                }
            ],
        )
        db.execute(
            "UPDATE bots SET value_json=?, groups_json='', sockets_json=''",
            (json.dumps(bot),),
        )
        db.execute(
            "INSERT INTO messages (id,value_json,__lnbits_owner_id__) VALUES (?,?,?)",
            (bot["id"] + ":inbox:0", json.dumps(event), owner),
        )
    old_job = "tipgram-" + bot["id"]
    relay.job_rows = {
        old_job: {
            "id": old_job,
            "enabled": True,
            "handler": "maintain",
            "payload_json": "{}",
        }
    }
    upgraded = await relay.call("get-state")
    assert upgraded["npub"] == target.to_bech32() and upgraded["connected"] == []
    assert [g["pubkey"] for g in upgraded["groups"]] == [pub(group)]
    assert upgraded["groups"][0]["subscribed"] is False
    assert relay.jobs == {
        old_job + suffix: True
        for suffix in ("", "-retry-messages", "-check-payments", "-maintain-profiles")
    }
    await relay.maintain()
    assert not relay.published(1059)
    await relay.call("retry-messages")
    (reply,) = relay.published(1059)
    assert (await unwrap(peer, reply)).rumor().content().endswith(" USD")
    await relay.frame(["EVENT", "chat", event])
    assert len(relay.published(1059)) == 1


@pytest.mark.anyio
async def test_unacknowledged_reply_has_bounded_retries_and_accepts_late_ack(
    relay, tmp_path
):
    import sqlite3

    peer = sdk.Keys.generate()
    room = f"34550:{pub(peer)}:prices"
    await relay.call("save-settings", {"relays": [RELAY], "rooms": [room]})
    await relay.call("set-running", {"running": True})
    event = signed(peer, 9, [["a", room]], "/price", relay.now)
    await relay.frame(["EVENT", "rooms", event])
    (response,) = relay.published(9)
    for _ in range(14):
        relay.now += 60
        await relay.call("retry-messages")
    assert relay.published(9) == [response] * 5

    def delivery():
        with sqlite3.connect(tmp_path / "ext_tipgram.sqlite3") as db:
            (raw,) = db.execute("SELECT value_json FROM bots").fetchone()
        return json.loads(raw)["outgoing"][0]["delivery"][RELAY]

    assert delivery() == "failed"
    await relay.frame(["OK", response["id"], True, ""])
    assert delivery() is True
