"""Start an isolated LNbits instance with the Tipgram release archive installed."""

import asyncio
import hashlib
import json
import shutil
from pathlib import Path
from zipfile import ZipFile

import uvicorn

from lnbits.core.crud.extensions import get_installed_extension
from lnbits.core.helpers import migrate_databases
from lnbits.core.models.extensions import (
    ExtensionConfig,
    ExtensionMeta,
    ExtensionRelease,
    InstallableExtension,
)
from lnbits.core.services.extensions import install_extension
from lnbits.core.wasm_ext.api import outbound_websockets
from lnbits.utils.cache import cache
from lnbits.utils.safe_http import safe_websocket


def test_relay_socket(url, **options):
    if url == "wss://relay.test":
        options["private_endpoint"] = "https://relay.test"
    return safe_websocket(url, **options)


async def main():
    archive = Path("/package/tipgram.zip")
    with ZipFile(archive) as release_zip:
        manifest = json.loads(release_zip.read("tipgram/config.json"))
    config = ExtensionConfig.model_validate(manifest)
    release = ExtensionRelease(
        name="Tipgram",
        version=manifest["version"],
        archive=archive.as_uri(),
        source_repo="lnbits/tipgram",
        hash=hashlib.sha256(archive.read_bytes()).hexdigest(),
    )
    release.apply_config(config)
    extension = InstallableExtension(
        id="tipgram",
        name=release.name,
        version=release.version,
        active=True,
        meta=ExtensionMeta(installed_release=release),
    )
    await migrate_databases()
    if not await get_installed_extension("tipgram"):
        shutil.copyfile(archive, extension.zip_path)
        await install_extension(
            extension,
            skip_download=True,
            granted_permissions=config.permissions,
            allow_admin_policy_overrides=True,
        )

    # Use LNbits' trusted-endpoint path and its normal certificate checks.
    outbound_websockets.safe_websocket = test_relay_socket
    cache.set("btc-price-EUR", 92345.67, expiry=3600)
    cache.set("btc-price-USD", 100000, expiry=3600)  # LNbits wallet accounting
    await uvicorn.Server(
        uvicorn.Config("lnbits.__main__:app", host="0.0.0.0", port=5000)
    ).serve()


if __name__ == "__main__":
    asyncio.run(main())
