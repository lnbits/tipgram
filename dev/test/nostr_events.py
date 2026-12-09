"""Signed Nostr messages shared by the component and real-relay tests."""

import json

import nostr_sdk as sdk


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


def member_tags(group, epoch, member, ts, generation=0):
    ticket = signed(
        group,
        1014,
        [["p", pub(member)], ["epoch", str(generation)]],
        epoch.secret_key().to_hex(),
        ts,
    )
    return [
        ["p", pub(epoch)],
        ["h", pub(group)],
        ["epoch", str(generation)],
        ["invited_at", str(ts)],
        ["invitation_proof", ticket["sig"]],
    ]


async def unwrap(keys, event):
    return await sdk.UnwrappedGift.from_gift_wrap(
        sdk.NostrSigner.keys(keys), sdk.Event.from_json(json.dumps(event))
    )
