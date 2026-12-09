"""Publish real commands and verify Tipgram's replies on a single Nostr relay."""

import asyncio
import json
import secrets
import socket
import time
from pathlib import Path
from uuid import uuid4

import httpx
import nostr_sdk as sdk
from websockets.asyncio.client import connect

from nostr_events import gift, invitation, member_tags, pub, signed, unwrap

RELAY = "wss://relay.test"
QUOTE = "1 BTC = 92,345.67 EUR"


async def send(ws, *frame):
    await ws.send(json.dumps(frame))


async def receive(ws):
    frame = json.loads(await ws.recv())
    if frame[0] == "CLOSED" or (frame[0] == "OK" and not frame[2]):
        raise AssertionError(f"Relay rejected {frame[0]}: {frame[-1]}")
    return frame


async def wait_for(ws, verb, identifier=None):
    while True:
        frame = await receive(ws)
        if frame[0] == verb and (identifier is None or frame[1] == identifier):
            return frame


async def authenticate(ws, challenge, keys):
    auth = signed(
        keys, 22242, [["relay", RELAY], ["challenge", challenge]], "", int(time.time())
    )
    await send(ws, "AUTH", auth)
    await wait_for(ws, "OK", auth["id"])


async def check_reply(ws, label, command, filters, decode):
    sub = uuid4().hex
    try:
        async with asyncio.timeout(35):
            await send(ws, "REQ", sub, {**filters, "limit": 0})
            await wait_for(ws, "EOSE", sub)
            await send(ws, "EVENT", command)
            accepted = replied = False
            while not (accepted and replied):
                frame = await receive(ws)
                if frame[:2] == ["OK", command["id"]]:
                    accepted = True
                elif frame[:2] == ["EVENT", sub]:
                    event = frame[2]
                    assert sdk.Event.from_json(
                        json.dumps(event)
                    ).verify(), f"{label}: invalid signature"
                    if await decode(event):
                        replied = True
            await send(ws, "CLOSE", sub)
    except TimeoutError as error:
        raise AssertionError(
            f"{label}: timed out waiting for the relay or the bot"
        ) from error
    print(f"PASS {label}", flush=True)


async def private_command(
    ws, label, alice, bot, recipient, reply_key, tags, proof=None
):
    ts = int(time.time())
    # Give each DM its own rumor ID even when both commands run in the same second.
    tags = [*tags, ["subject", label]]
    command_id = signed(alice, 14, tags, "/price EUR", ts)["id"]
    command = await gift(alice, recipient, tags, "/price EUR", ts)

    async def decode(event):
        opened = await unwrap(reply_key, event)
        if opened.sender() != bot:
            return False  # The group subscription also sees Alice's own command.
        rumor = json.loads(opened.rumor().as_json())
        if not any(
            t[:2] == ["e", command_id] and t[3:4] == ["reply"] for t in rumor["tags"]
        ):
            return False
        assert rumor["kind"] == 14 and rumor["content"] == QUOTE
        assert ["p", pub(reply_key)] in rumor["tags"]
        if proof:
            assert all(t in rumor["tags"] for t in proof)
        return True

    await check_reply(
        ws, label, command, {"kinds": [1059], "#p": [pub(reply_key)]}, decode
    )


async def public_command(ws, alice, bot, room):
    command = signed(alice, 9, [["a", room]], "/price EUR", int(time.time()))

    async def decode(event):
        if event["pubkey"] != bot.to_hex() or not any(
            t[:2] == ["q", command["id"]] for t in event["tags"]
        ):
            return False
        assert event["kind"] == 9 and event["content"] == QUOTE
        assert ["a", room] in event["tags"]
        return True

    await check_reply(ws, "public room", command, {"kinds": [9], "#a": [room]}, decode)


async def configure(api, room):
    password = secrets.token_urlsafe(24)
    response = await api.put(
        "/api/v1/auth/first_install",
        json={
            "username": "tipgramtester",
            "password": password,
            "password_repeat": password,
        },
    )
    response.raise_for_status()
    api.headers["Authorization"] = "Bearer " + response.json()["access_token"]
    (await api.put("/api/v1/extension/tipgram/enable")).raise_for_status()
    await bot_api(api, "PUT", "settings", {"relays": [RELAY], "rooms": [room]})
    state = await bot_api(api, "POST", "running", {"running": True})
    assert state["connected"] == [RELAY]
    return sdk.PublicKey.parse(state["npub"])


async def bot_api(api, method, path, body=None):
    r = await api.request(method, "/api/v1/ext/tipgram/" + path, json=body)
    r.raise_for_status()
    result = r.json()
    if "ok" in result:
        assert result["ok"], result.get("error")
        return result["data"]
    return result


async def check_connections():
    # Caddy writes one access record when each upgraded WebSocket closes.
    # Count both peers so an absent or incomplete log cannot pass this check.
    bot_ip = socket.gethostbyname("lnbits")
    client_ip = socket.gethostbyname(socket.gethostname())
    log = Path("/relay-info/access.json")
    async with asyncio.timeout(10):
        while True:
            records = (
                [json.loads(line) for line in log.read_text().splitlines()]
                if log.exists()
                else []
            )
            peers = [
                r["request"]["remote_ip"] for r in records if r.get("status") == 101
            ]
            if bot_ip in peers and client_ip in peers:
                assert (
                    peers.count(bot_ip) == 1
                ), f"Bot opened {peers.count(bot_ip)} WebSockets"
                assert peers.count(client_ip) == 1
                print("PASS one bot WebSocket for all conversations", flush=True)
                return
            await asyncio.sleep(0.1)


async def main():
    alice, group, epoch = (sdk.Keys.generate() for _ in range(3))
    room = f"34550:{pub(alice)}:prices"
    async with httpx.AsyncClient(
        base_url="http://lnbits:5000", timeout=60, trust_env=False
    ) as api:
        bot = await configure(api, room)
        async with connect(RELAY, proxy=None, open_timeout=10) as ws:
            async with asyncio.timeout(15):
                _, challenge = await wait_for(ws, "AUTH")
                await authenticate(ws, challenge, alice)
            dm_tags = [["p", bot.to_hex()]]
            await private_command(ws, "NIP-17 DM", alice, bot, bot, alice, dm_tags)

            ts = int(time.time())
            ticket, bot_proof = invitation(
                group, bot, 0, epoch.secret_key().to_hex(), ts
            )
            async with asyncio.timeout(30):
                await send(ws, "EVENT", ticket)
                await wait_for(ws, "OK", ticket["id"])
                while True:
                    state = await bot_api(api, "GET", "state")
                    if any(
                        g["pubkey"] == pub(group) and g["subscribed"]
                        for g in state["groups"]
                    ):
                        break
                    await asyncio.sleep(0.25)
                await authenticate(ws, challenge, epoch)

            tags = member_tags(group, epoch, alice, ts)
            await private_command(
                ws,
                "NIP-171 private group",
                alice,
                bot,
                epoch.public_key(),
                epoch,
                tags,
                [["h", pub(group)], ["epoch", "0"], ["invitation_proof", bot_proof]],
            )
            await private_command(
                ws,
                "NIP-17 DM after group authentication",
                alice,
                bot,
                bot,
                alice,
                dm_tags,
            )
            definition = signed(alice, 34550, [["d", "prices"]], "Price room", ts)
            async with asyncio.timeout(10):
                await send(ws, "EVENT", definition)
                await wait_for(ws, "OK", definition["id"])
            await public_command(ws, alice, bot, room)
        await bot_api(api, "POST", "running", {"running": False})
        await check_connections()


if __name__ == "__main__":
    asyncio.run(main())
