"""Measure packaged bytes and cross-image content overlap without modifying assets."""
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
MIB = 1024 ** 2


def audit(archive):
    fsck = shutil.which("fsck.erofs") or ROOT / "dist/erofs/usr/bin/fsck.erofs"
    owners = defaultdict(set)
    sizes = {}
    names = {}
    blocks = Counter()
    totals = Counter()
    for entry in sorted(archive.infolist(), key=lambda item: item.filename):
        name = Path(entry.filename).name
        if name.endswith(".erofs"):
            totals["images_zip"] += entry.compress_size
            with tempfile.TemporaryDirectory(dir=ROOT / "dist") as stage:
                image = Path(stage) / "image"
                directory = Path(stage) / "root"
                with archive.open(entry) as source, image.open("wb") as output:
                    shutil.copyfileobj(source, output)
                subprocess.run([fsck, f"--extract={directory}", image], check=True)
                files = {}
                for file in directory.rglob("*"):
                    if file.is_symlink() or not file.is_file():
                        continue
                    with file.open("rb") as stream:
                        digest = sha256()
                        for chunk in iter(lambda: stream.read(MIB), b""):
                            digest.update(chunk)
                    key = digest.digest()
                    owners[key].add(name)
                    sizes[key] = file.stat().st_size
                    names[key] = file.name
                    files[key] = sizes[key]
                biggest = sorted(files, key=files.get, reverse=True)[:3]
                print(name, f"{entry.compress_size/MIB:.1f} ZIP MiB", ", ".join(
                    f"{names[key]} {sizes[key]/MIB:.1f}" for key in biggest))
        elif name.endswith(".kwsnap.dr"):
            totals["snapshots_zip"] += entry.compress_size
            raw = zlib.decompress(archive.read(entry), -15)
            totals["snapshot_raw"] += len(raw)
            seen = set()
            for offset in range(0, len(raw) - 4095, 4096):
                chunk = raw[offset:offset + 4096]
                if not chunk.strip(b"\0"):
                    totals["zero_blocks"] += 4096
                    continue
                seen.add(sha256(chunk).digest())
            blocks.update(seen)
    shared = {key: (len(images) - 1) * sizes[key] for key, images in owners.items()}
    totals["unique_per_image_raw"] = sum(sizes.values()) + sum(shared.values())
    totals["cross_image_duplicate_raw"] = sum(shared.values())
    totals["cross_snapshot_nonzero_duplicate_raw"] = (sum(blocks.values()) - len(blocks)) * 4096
    for key in sorted(shared, key=shared.get, reverse=True)[:10]:
        print(names[key], f"{shared[key]/MIB:.2f} duplicate MiB", sorted(owners[key]))
    for label, size in totals.items():
        print(label, f"{size/MIB:.2f} MiB")


if __name__ == "__main__":
    with zipfile.ZipFile(sys.argv[1]) as package:
        audit(package)
