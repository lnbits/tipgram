"""Exercise the shipped WASM with LNbits crypto, private SQLite storage and simulated relays."""

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import nostr_sdk as sdk
import pytest

from recipient_relay import RecipientRelay

ROOT = Path(__file__).resolve().parents[2]
RELAY = "wss://chat.example"
SECOND = "wss://second.example"
THIRD = "wss://third.example"


def pub(keys):
    return keys.public_key().to_hex()


def signed(keys, kind, tags, content, ts):
    obj = dict(pubkey=pub(keys), created_at=ts, kind=kind, tags=tags, content=content)
    event = sdk.UnsignedEvent.from_json(json.dumps(obj)).sign_with_keys(keys)
    return json.loads(event.as_json())


async def gift(keys, target, tags, text, ts):
    draft = dict(pubkey=pub(keys), created_at=ts, kind=14, tags=tags, content=text)
    rumor = sdk.UnsignedEvent.from_json(json.dumps(draft))
    event = await sdk.gift_wrap(sdk.NostrSigner.keys(keys), target, rumor)
    return json.loads(event.as_json())


def invitation(group, target, epoch, private_key, ts):
    peer = target.to_hex()
    invite = signed(group, 1014, [["p", peer], ["epoch", str(epoch)]], private_key, ts)
    proof = invite.pop("sig")

    def encrypt(keys, obj):
        return sdk.nip44_encrypt(
            keys.secret_key(), target, json.dumps(obj), sdk.Nip44Version.V2
        )

    seal = signed(group, 13, [["invitation_proof", proof]], encrypt(group, invite), ts)
    ephemeral = sdk.Keys.generate()
    return signed(ephemeral, 1059, [["p", peer]], encrypt(ephemeral, seal), ts), proof


def member_tags(group, epoch, member, ts):
    ticket = signed(
        group,
        1014,
        [["p", pub(member)], ["epoch", "0"]],
        epoch.secret_key().to_hex(),
        ts,
    )
    return [
        ["p", pub(epoch)],
        ["h", pub(group)],
        ["epoch", "0"],
        ["invited_at", str(ts)],
        ["invitation_proof", ticket["sig"]],
    ]


async def unwrap(keys, event):
    return await sdk.UnwrappedGift.from_gift_wrap(
        sdk.NostrSigner.keys(keys), sdk.Event.from_json(json.dumps(event))
    )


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
        self.jobs = {}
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
            if name == "websocket.open":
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
                self.jobs[req.id] = req.enabled
                return {"scheduleJson": "{}"}
            if name == "utils.currencies.rate":
                self.rate_lookups += 1
                assert req.currency in ("EUR", "USD")
                return {"rate": 1100.0, "price": 92345.67}
            return await native.invoke(name, raw)

        return SimpleNamespace(invoke=invoke)

    async def call(self, export, payload=None, user=None):
        from lnbits.core.wasm_ext.api.host import ExtensionHostAPI
        from lnbits.core.wasm_ext.wasm.invoke import _invoke_wasm_extension_export_sync

        context = {"maintain": "schedule", "relay-event": "websocket"}.get(
            export, "user"
        )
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
        assert response["ok"], response
        while self.closed:
            await self.call(
                "relay-event", {"type": "closed", "connectionId": self.closed.pop(0)}
            )
        return response["data"]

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
    await relay.call("maintain")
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
    reader = "private-groups"
    assert set(relay.sockets) == {RELAY, reader}
    personal_filters = [
        f[2:] for dest, f in relay.frames if dest == RELAY and f[:2] == ["REQ", "chat"]
    ][-1]
    assert [f["#p"] for f in personal_filters if "#p" in f] == [[key]]
    await relay.frame(
        ["CLOSED", "group", "auth-required: authenticate as recipient"], reader
    )
    await relay.frame(["AUTH", "group challenge"], reader)
    name, frame = relay.frames[-1]
    auth = frame[1]
    assert name == reader and frame[0] == "AUTH" and auth["kind"] == 22242
    assert (
        auth["pubkey"] == pub(epoch) and sdk.Event.from_json(json.dumps(auth)).verify()
    )
    assert ["relay", RELAY] in auth["tags"] and [
        "challenge",
        "group challenge",
    ] in auth["tags"]
    await relay.frame(["OK", auth["id"], True, ""], reader)
    assert relay.frames[-1][1][:2] == ["REQ", "group-auth"]
    assert relay.frames[-1][1][2]["#p"] == [pub(epoch)]
    assert len(relay.frames[-1][1]) == 3
    await relay.frame(["EOSE", "group-auth"], reader)
    assert relay.frames[-1][1] == [
        "REQ",
        "group-auth-profile",
        {"kinds": [0], "authors": [pub(group)], "limit": 1},
    ]
    metadata = signed(
        group, 0, [], json.dumps({"display_name": "Our group", "name": "Fallback"}), ts
    )
    await relay.frame(["EVENT", "group-auth-profile", metadata], reader)
    for incorrect in (
        signed(alice, 0, [], '{"name":"Impostor"}', ts + 1),
        {**metadata, "content": '{"name":"Wrong signature"}', "created_at": ts + 1},
        signed(group, 0, [], '{"name":"Older"}', ts - 1),
    ):
        await relay.frame(["EVENT", "group-auth-profile", incorrect], reader)
    assert (await relay.call("get-state"))["groups"][0]["name"] == "Our group"
    proof = member_tags(group, epoch, alice, ts)
    forged = await gift(
        alice,
        epoch.public_key(),
        [*proof[:-1], ["invitation_proof", bot_proof]],
        "/price",
        ts,
    )
    await relay.frame(["EVENT", "group-auth", forged], reader)
    await relay.call("maintain")
    assert not relay.published(1059)
    profile = sdk.Nip19Profile(target, [sdk.RelayUrl.parse(RELAY)]).to_bech32()
    price = f"nostr:{profile} /price EUR"
    command = await gift(alice, epoch.public_key(), proof, price, ts)
    await relay.frame(["EVENT", "chat", command])  # Wrong identity's connection.
    assert not relay.published(1059)
    await relay.frame(["EVENT", "group-auth", command], reader)
    # The group connection reads gift wraps. Only the bot connection publishes.
    assert not relay.published(1059, reader)
    await relay.call("maintain")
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
    await relay.frame(["EVENT", "group-auth", again], reader)
    await relay.call("maintain")
    assert len(relay.published(1059)) == count

    new_epoch = sdk.Keys.generate()
    conflict, _ = invitation(group, target, 0, new_epoch.secret_key().to_hex(), ts)
    await relay.frame(["EVENT", "chat", conflict])
    await relay.call("maintain")
    assert (await relay.call("get-state"))["groups"][0]["conflict"]
    assert reader not in relay.sockets
    paused = await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": False}
    )
    assert paused["groups"][0]["subscribed"] is False
    rotated, _ = invitation(group, target, 1, new_epoch.secret_key().to_hex(), ts)
    await relay.frame(["EVENT", "chat", rotated])
    await relay.call("maintain")
    stored = (await relay.call("get-state"))["groups"][0]
    assert stored == {
        "pubkey": pub(group),
        "epoch": "1",
        "conflict": False,
        "subscribed": False,
        "name": "Our group",
    }
    assert reader not in relay.sockets
    await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": True}
    )
    await relay.call("maintain")
    await relay.frame(["AUTH", "rotated"], reader)
    assert relay.frames[-1][1][1]["pubkey"] == pub(new_epoch)
    assert relay.frames[-1][1][1]["kind"] == 22242

    # Simulate a host restart. Stored connection IDs become invalid.
    relay.sockets.clear()
    await relay.call("maintain")
    assert set(relay.sockets) == {RELAY, reader}
    assert relay.frames[-1][1][2]["#p"] == [pub(new_epoch)]
    rejected = relay.sockets[reader]
    await relay.frame(["AUTH", "denied"], reader)
    await relay.frame(["OK", relay.frames[-1][1][1]["id"], False, "restricted"], reader)
    await relay.call("maintain")
    assert relay.sockets[reader] != rejected
    assert relay.frames[-1][1][2]["#p"] == [pub(new_epoch)]
    assert (await relay.call("get-state"))["npub"] == bot["npub"]
    paused = await relay.call(
        "set-group-subscription", {"pubkey": pub(group), "subscribed": False}
    )
    assert reader not in relay.sockets and RELAY in relay.sockets
    assert paused["groups"][0]["name"] == "Our group"
    await relay.call("maintain")
    assert reader not in relay.sockets
    await relay.call("set-running", {"running": False})
    assert not relay.sockets and list(relay.jobs.values()) == [False]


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
    await relay.call("maintain")
    await relay.call("maintain")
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
        await relay.call("maintain")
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
        await relay.call("maintain")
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
    await relay.call("maintain")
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
async def test_private_groups_share_one_extra_connection(relay):
    target = sdk.PublicKey.parse((await relay.call("get-state"))["npub"])
    await relay.call("save-settings", {"relays": [RELAY, SECOND], "rooms": []})
    await relay.call("set-running", {"running": True})
    epochs = [sdk.Keys.generate(), sdk.Keys.generate()]
    for keys in epochs:
        ticket, _ = invitation(
            sdk.Keys.generate(), target, 0, keys.secret_key().to_hex(), relay.now
        )
        await relay.frame(["EVENT", "chat", ticket])
    await relay.call("maintain")
    reader = "private-groups"
    visited = []
    for _ in range(4):
        assert set(relay.sockets) == {RELAY, SECOND, reader}
        await relay.frame(["AUTH", "read group"], reader)
        auth = relay.frames[-1][1][1]
        url = next(t[1] for t in auth["tags"] if t[0] == "relay")
        visited.append((auth["pubkey"], url))
        await relay.frame(["OK", auth["id"], True, ""], reader)
        await relay.frame(["EOSE", "group"], reader)
        assert relay.frames[-1][1][:2] == ["REQ", "group-auth"]
        await relay.frame(["EOSE", "group-auth"], reader)
        assert relay.frames[-1][1][:2] == ["REQ", "group-auth-profile"]
        await relay.frame(["EOSE", "group-auth-profile"], reader)
    assert set(visited) == {(pub(k), url) for k in epochs for url in (RELAY, SECOND)}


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
    await relay.call("maintain")
    await server.flush(relay)
    assert (await relay.call("get-state"))["groups"][0]["name"] == "Price club"
    assert len(relay.published(1059)) == 1, "No reply to the stored group command"

    live = await gift(alice, epoch.public_key(), proof, "/price USD", relay.now)
    server.publish(live)
    await server.flush(relay)
    assert len(relay.published(1059)) == 2, "No reply on the live group subscription"

    # One command arrives while the reader is offline. Reconnecting must also
    # tolerate replay of the two already-answered commands and the bot's replies.
    old = relay.sockets.pop("private-groups")
    server.disconnect(old)
    await relay.call("relay-event", {"connectionId": old, "type": "closed"})
    relay.now += 1
    offline = await gift(alice, epoch.public_key(), proof, "/price EUR", relay.now)
    server.publish(offline)
    await relay.call("maintain")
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
    await relay.call("maintain")
    await relay.call("maintain")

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
    await relay.call("invoice-paid", event)
    await relay.call("invoice-paid", event)
    await relay.call("maintain")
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
