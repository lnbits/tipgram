"""Build the runtime-only archive accepted by the LNbits extension installer."""

from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
output = root / "dist" / "tipgram.zip"
output.parent.mkdir(exist_ok=True)
with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
    for name in (
        "config.json",
        "LICENSE",
        "README.md",
        "static",
        "storage",
        "ui",
        "wasm",
    ):
        path = root / name
        for file in sorted(path.rglob("*")) if path.is_dir() else [path]:
            if file.is_file():
                archive.write(file, "tipgram/" + file.relative_to(root).as_posix())
print(output)
