"""Forward real Khatru frames, with two controllable relay policies for this suite."""

import asyncio
import json
import time

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

app = FastAPI()
strict = False
sessions = []
live = {}


@app.get("/connections")
async def connections():
    return sessions


@app.post("/single-identity")
async def single_identity():
    global strict
    strict = True


@app.post("/rate-limit/{pubkey}")
async def rate_limit(pubkey: str):
    matches = [s for s in sessions if s["id"] in live and pubkey in s["keys"]]
    if len(matches) != 1:
        raise HTTPException(409, "Expected exactly one authenticated connection")
    await live[matches[0]["id"]].send_json(["NOTICE", "rate-limited: slow down"])
    return {"at": int(time.time())}


@app.websocket("/")
async def forward(client: WebSocket):
    # The upstream relay issues challenges and validates all signatures.
    # Preserve the public endpoint for Khatru's NIP-42 relay URL check.
    async with connect(
        "ws://relay.test",
        host="relay",
        port=3334,
        proxy=None,
        additional_headers={
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "relay.test",
        },
    ) as relay:
        await client.accept()
        state = dict(
            id=len(sessions),
            peer=client.headers.get("x-forwarded-for"),
            opened=time.time(),
            closed=False,
            keys=[],
            refused=[],
            ready=[],
        )
        sessions.append(state)
        live[state["id"]] = client
        pending = {}

        async def to_relay():
            while True:
                text = await client.receive_text()
                frame = json.loads(text)
                if frame[0] == "AUTH":
                    event = frame[1]
                    key = event["pubkey"]
                    if strict and state["keys"] and key not in state["keys"]:
                        state["refused"].append(key)
                        await client.send_json(
                            ["OK", event["id"], False, "error: already authenticated"]
                        )
                        continue
                    pending[event["id"]] = key
                elif frame[0] in ("REQ", "CLOSE") and frame[1] in state["ready"]:
                    state["ready"].remove(frame[1])
                await relay.send(text)

        async def from_relay():
            async for text in relay:
                frame = json.loads(text)
                if frame[0] == "OK" and frame[1] in pending:
                    key = pending.pop(frame[1])
                    if frame[2] and key not in state["keys"]:
                        state["keys"].append(key)
                elif frame[0] == "EOSE" and frame[1] not in state["ready"]:
                    state["ready"].append(frame[1])
                elif frame[0] == "CLOSED" and frame[1] in state["ready"]:
                    state["ready"].remove(frame[1])
                await client.send_text(text)

        tasks = [asyncio.create_task(to_relay()), asyncio.create_task(from_relay())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        except (ConnectionClosed, WebSocketDisconnect):
            pass
        finally:
            live.pop(state["id"], None)
            state["closed"] = True
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
