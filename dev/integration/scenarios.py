"""One real relay, the packaged bot, and disposable LNbits wallets."""

import asyncio
import json
import os
import socket
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

import httpx
import nostr_sdk as sdk
from websockets.asyncio.client import connect

from client import (
    QUOTE,
    RELAY,
    authenticate,
    bot_api,
    private_command,
    public_command,
    receive,
    send,
    shared_socket_scenarios,
    wait_for,
)
from nostr_events import gift, invitation, member_tags, pub, signed, unwrap

RESUME = Path("/client-state/resume.json")
LNBITS = "http://lnbits:5000"


async def eventually(label, check, timeout=40):
    try:
        async with asyncio.timeout(timeout):
            while True:
                result = await check()
                if result:
                    return result
                await asyncio.sleep(0.5)
    except TimeoutError as exc:
        raise AssertionError(f"Timed out waiting for {label}") from exc


@asynccontextmanager
async def relay_client(*identities):
    async with connect(RELAY, proxy=None, open_timeout=10) as ws:
        async with asyncio.timeout(10):
            _, challenge = await wait_for(ws, "AUTH")
            for identity in identities:
                await authenticate(ws, challenge, identity)
        yield ws


async def publish(ws, event):
    async with asyncio.timeout(10):
        await send(ws, "EVENT", event)
        await wait_for(ws, "OK", event["id"])


async def history(ws, filters):
    sub = uuid4().hex
    events = []
    async with asyncio.timeout(10):
        await send(ws, "REQ", sub, {**filters, "limit": 200})
        while True:
            frame = await receive(ws)
            if frame[:2] == ["EOSE", sub]:
                break
            if frame[:2] == ["EVENT", sub]:
                assert sdk.Event.from_json(json.dumps(frame[2])).verify()
                events.append(frame[2])
        await send(ws, "CLOSE", sub)
    return events


class Inbox:
    def __init__(self, ws, keys, bot):
        self.ws = ws
        self.keys = keys
        self.bot = bot
        self.seen = set()
        self.rumors = []

    async def read(self):
        for event in await history(self.ws, {"kinds": [1059], "#p": [pub(self.keys)]}):
            if event["id"] in self.seen:
                continue
            opened = await unwrap(self.keys, event)
            if opened.sender() == self.bot:
                rumor = json.loads(opened.rumor().as_json())
                assert rumor["kind"] == 14
                assert ["p", pub(self.keys)] in rumor["tags"]
                self.rumors.append(rumor)
            self.seen.add(event["id"])
        return self.rumors

    async def replies(self, command):
        return [
            r
            for r in await self.read()
            if any(t[:2] == ["e", command] and t[3:4] == ["reply"] for t in r["tags"])
        ]

    async def expect(self, command, content):
        replies = await eventually(
            f"private reply to {command[:8]}", lambda: self.replies(command)
        )
        assert [r["content"] for r in replies] == [content], [
            r["content"] for r in replies
        ]


async def command(ws, sender, target, text, tags=None):
    ts = int(time.time())
    tags = [
        *(tags if tags is not None else [["p", target.to_hex()]]),
        ["subject", uuid4().hex],
    ]
    rumor = signed(sender, 14, tags, text, ts)
    outer = await gift(sender, target, tags, text, ts)
    await publish(ws, outer)
    return rumor, outer


async def wallets(api):
    response = await api.get("/api/v1/wallet/paginated")
    response.raise_for_status()
    return {w["name"]: w for w in response.json()["data"]}


def wallet_name(keys):
    npub = keys.public_key().to_bech32()
    return npub[:10] + "..." + npub[-5:]


async def ledger(wallet):
    async with httpx.AsyncClient(
        base_url=LNBITS, headers={"X-Api-Key": wallet["inkey"]}
    ) as api:
        response = await api.get("/api/v1/payments")
        response.raise_for_status()
        return sorted(
            (p["payment_hash"], p["amount"], p["status"]) for p in response.json()
        )


async def wallet_scenarios(api, ws, alice, bob, bot, group, epoch, room):
    sender = Inbox(ws, alice, bot)
    recipient = Inbox(ws, bob, bot)
    group_chat = Inbox(ws, epoch, bot)
    start, _ = await command(ws, alice, bot, "/balance")
    await sender.expect(start["id"], "Your balance: 0 sats.")
    alice_name, bob_name = wallet_name(alice), wallet_name(bob)
    before = await wallets(api)
    assert bob_name not in before
    funded = await api.put(
        "/users/api/v1/balance",
        json={
            "id": before[alice_name]["id"],
            "amount": 1000,
            "memo": "Test funding",
        },
    )
    funded.raise_for_status()
    alice_npub = alice.public_key().to_bech32()
    bob_npub = bob.public_key().to_bech32()
    tip, first_wrap = await command(ws, alice, bot, f"/tip {bob_npub} 100 lunch")
    await sender.expect(tip["id"], "Sent 100 sats.")
    replay = await gift(alice, bot, tip["tags"], tip["content"], tip["created_at"])
    assert replay["id"] != first_wrap["id"]
    await publish(ws, replay)
    balance, _ = await command(ws, alice, bot, "/balance")
    await sender.expect(balance["id"], "Your balance: 900 sats.")

    async def receipt():
        return [
            r
            for r in await recipient.read()
            if r["content"] == f"{alice_npub} sent you 100 sats."
        ]

    receipts = await eventually("recipient's tip receipt", receipt, timeout=150)
    assert len(receipts) == 1 and receipts[0]["tags"] == [["p", pub(bob)]]
    after = await wallets(api)
    alice_wallet, bob_wallet = after[alice_name], after[bob_name]
    assert (alice_wallet["balance_msat"], bob_wallet["balance_msat"]) == (
        900000,
        100000,
    )
    outgoing, incoming = await ledger(alice_wallet), await ledger(bob_wallet)
    assert len(outgoing) == 2 and len(incoming) == 1
    payment_hash = incoming[0][0]
    assert incoming == [(payment_hash, 100000, "success")]
    assert (payment_hash, -100000, "success") in outgoing
    assert len(await sender.replies(tip["id"])) == 1
    print(
        "PASS one transfer and one private receipt after replaying a rewrapped tip",
        flush=True,
    )

    blocked = {"npub": bob_npub, "blocked": True}
    await bot_api(api, "PUT", "user-block", blocked)
    denied, _ = await command(ws, bob, bot, f"/tip {alice_npub} 1")
    denied_recipient, _ = await command(ws, alice, bot, f"/tip {bob_npub} 1")
    await sender.expect(denied_recipient["id"], "This recipient is blocked.")
    assert not await recipient.replies(denied["id"])
    assert (await ledger(alice_wallet), await ledger(bob_wallet)) == (
        outgoing,
        incoming,
    )
    await bot_api(api, "PUT", "user-block", {**blocked, "blocked": False})
    restored, _ = await command(ws, bob, bot, "/balance")
    await recipient.expect(restored["id"], "Your balance: 100 sats.")
    print(
        "PASS blocked users cannot send or receive tips; unblock restores access",
        flush=True,
    )

    private, _ = await command(
        ws,
        alice,
        epoch.public_key(),
        "/balance",
        member_tags(group, epoch, alice, int(time.time())),
    )
    await sender.expect(private["id"], "Your balance: 900 sats.")
    room_command = signed(alice, 9, [["a", room]], "/balance", int(time.time()))
    await publish(ws, room_command)
    await sender.expect(room_command["id"], "Your balance: 900 sats.")
    await public_command(ws, alice, bot, room)
    assert not await group_chat.replies(private["id"])
    group_history = await group_chat.read()
    assert any(r["content"] == QUOTE for r in group_history)
    assert all("Your balance:" not in r["content"] for r in group_history)
    room_history = await history(
        ws, {"kinds": [9], "#a": [room], "authors": [bot.to_hex()]}
    )
    assert any(event["content"] == QUOTE for event in room_history)
    for event in room_history:
        assert "Your balance:" not in event["content"]
        assert not any(t[:2] == ["q", room_command["id"]] for t in event["tags"])
    print(
        "PASS balance requests in both kinds of group receive only a private DM",
        flush=True,
    )


async def group_scenarios(api, ws, alice, bot, group, epoch, rotated):
    old_chat = Inbox(ws, epoch, bot)
    new_chat = Inbox(ws, rotated, bot)
    ts = int(time.time())
    old_tags = member_tags(group, epoch, alice, ts)
    bad_tags = [t for t in old_tags if t[0] != "invitation_proof"] + [
        ["invitation_proof", "00" * 64]
    ]
    invalid, _ = await command(ws, alice, epoch.public_key(), "/price EUR", bad_tags)
    await private_command(
        ws, "valid group proof", alice, bot, epoch.public_key(), epoch, old_tags
    )
    assert not await old_chat.replies(invalid["id"])

    async def subscribe(enabled):
        state = await bot_api(
            api,
            "PUT",
            "group-subscription",
            {"pubkey": pub(group), "subscribed": enabled},
        )
        assert any(
            g["pubkey"] == pub(group) and g["subscribed"] is enabled
            for g in state["groups"]
        )

    await subscribe(False)
    paused, _ = await command(ws, alice, epoch.public_key(), "/price EUR", old_tags)
    await private_command(
        ws, "DM while group is paused", alice, bot, bot, alice, [["p", bot.to_hex()]]
    )
    # Nostr timestamps have one-second precision. This command predates resubscription.
    while int(time.time()) <= paused["created_at"]:
        await asyncio.sleep(0.1)
    await subscribe(True)
    await private_command(
        ws, "resubscribed group", alice, bot, epoch.public_key(), epoch, old_tags
    )
    assert not await old_chat.replies(paused["id"])

    ticket, proof = invitation(
        group, bot, 1, rotated.secret_key().to_hex(), int(time.time())
    )
    await publish(ws, ticket)

    async def rotated_group():
        state = await bot_api(api, "GET", "state")
        return any(
            g["pubkey"] == pub(group) and g["epoch"] == "1" and g["subscribed"]
            for g in state["groups"]
        )

    await eventually("accepted epoch 1 invitation", rotated_group)
    stale, _ = await command(ws, alice, epoch.public_key(), "/price EUR", old_tags)
    tags = member_tags(group, rotated, alice, int(time.time()), generation=1)
    await private_command(
        ws,
        "rotated group",
        alice,
        bot,
        rotated.public_key(),
        rotated,
        tags,
        [["h", pub(group)], ["epoch", "1"], ["invitation_proof", proof]],
    )
    assert not await old_chat.replies(stale["id"])
    assert not await new_chat.replies(stale["id"])
    print("PASS invalid proof, unsubscribe, resubscribe and epoch rotation", flush=True)
    return tags, proof


async def bot_connections(policy):
    r = await policy.get("/connections")
    r.raise_for_status()
    bot_ip = socket.gethostbyname("lnbits")
    return [s for s in r.json() if s["peer"] == bot_ip]


async def backoff(api, policy, ws, alice, bot):
    connections = await bot_connections(policy)
    last_id = max(s["id"] for s in connections)
    r = await policy.post("/rate-limit/" + bot.to_hex())
    r.raise_for_status()
    at = r.json()["at"]

    async def paused():
        state = await bot_api(api, "GET", "state")
        return RELAY not in state["connected"] and state["nextRetry"].get(RELAY)

    retry = await eventually("bot to record a retry deadline", paused)
    assert retry >= at + 59

    async def disconnected():
        return all(s["closed"] for s in await bot_connections(policy))

    await eventually("rate-limited socket to close", disconnected)
    offline, _ = await command(ws, alice, bot, "/price EUR")
    inbox = Inbox(ws, alice, bot)
    assert not await inbox.replies(offline["id"])

    async def reconnected():
        sessions = [s for s in await bot_connections(policy) if s["id"] > last_id]
        assert all(
            s["opened"] >= retry - 1 for s in sessions
        ), "Bot reconnected during backoff"
        return any(
            not s["closed"] and bot.to_hex() in s["keys"] and "chat" in s["ready"]
            for s in sessions
        )

    await eventually("scheduler to reconnect after backoff", reconnected, timeout=155)
    await inbox.expect(offline["id"], QUOTE)
    await private_command(
        ws,
        "DM after rate limit and reconnect",
        alice,
        bot,
        bot,
        alice,
        [["p", bot.to_hex()]],
    )
    print("PASS relay backoff and automatic recovery", flush=True)


async def initial(api, policy):
    alice, bob, group, epoch, rotated = [sdk.Keys.generate() for _ in range(5)]
    room = f"34550:{pub(alice)}:prices"
    bot = await shared_socket_scenarios(api, alice, group, epoch, room)
    limits = await api.put(
        "/api/v1/extension/wasm/runtime-limits/tipgram",
        json={"limits": {"wasm_runtime_max_websockets_per_user": 2}},
    )
    limits.raise_for_status()
    await bot_api(api, "POST", "running", {"running": True})
    async with relay_client(alice, bob, epoch, rotated) as ws:
        await wallet_scenarios(api, ws, alice, bob, bot, group, epoch, room)
        tags, proof = await group_scenarios(api, ws, alice, bot, group, epoch, rotated)
        await backoff(api, policy, ws, alice, bot)
    (await policy.post("/single-identity")).raise_for_status()
    # Only disposable test credentials enter this client-only Compose volume.
    state = dict(
        token=api.headers["Authorization"],
        alice=alice.secret_key().to_hex(),
        epoch=rotated.secret_key().to_hex(),
        group=pub(group),
        tags=tags,
        proof=proof,
        bot=bot.to_hex(),
        last_id=max(s["id"] for s in await bot_connections(policy)),
    )
    with open(os.open(RESUME, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as f:
        json.dump(state, f)


async def resume(api, policy):
    saved = json.loads(RESUME.read_text())
    api.headers["Authorization"] = saved["token"]
    alice, epoch = sdk.Keys.parse(saved["alice"]), sdk.Keys.parse(saved["epoch"])
    bot = sdk.PublicKey.parse(saved["bot"])
    state = await bot_api(api, "GET", "state")
    assert state["npub"] == bot.to_bech32() and state["running"]
    assert any(
        g["pubkey"] == saved["group"] and g["epoch"] == "1" and g["subscribed"]
        for g in state["groups"]
    )

    async def fallback():
        active = [
            s
            for s in await bot_connections(policy)
            if s["id"] > saved["last_id"] and not s["closed"]
        ]
        primary = [
            s
            for s in active
            if s["keys"] == [bot.to_hex()]
            and pub(epoch) in s["refused"]
            and "chat" in s["ready"]
        ]
        reader = [
            s for s in active if s["keys"] == [pub(epoch)] and pub(epoch) in s["ready"]
        ]
        return len(active) == 2 and len(primary) == len(reader) == 1

    await eventually(
        "separate bot and group connections after LNbits restart", fallback, timeout=195
    )
    async with relay_client(epoch) as ws:
        await private_command(
            ws,
            "private group after restart on strict relay",
            alice,
            bot,
            epoch.public_key(),
            epoch,
            saved["tags"],
            [["epoch", "1"], ["invitation_proof", saved["proof"]]],
        )
    async with relay_client(alice) as ws:
        await private_command(
            ws,
            "DM alongside dedicated group connection",
            alice,
            bot,
            bot,
            alice,
            [["p", bot.to_hex()]],
        )
    assert await fallback()
    await bot_api(api, "POST", "running", {"running": False})
    RESUME.unlink()
    print(
        "PASS LNbits restart preserves membership and a single-identity relay uses two bot connections",
        flush=True,
    )


async def main():
    async with httpx.AsyncClient(base_url=LNBITS, timeout=60) as api, httpx.AsyncClient(
        base_url="http://policy:8080"
    ) as policy:
        if sys.argv[1:] == ["resume"]:
            await resume(api, policy)
        else:
            await initial(api, policy)


if __name__ == "__main__":
    asyncio.run(main())
