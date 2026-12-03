#!/usr/bin/env python3
"""Exercise archive/raw-release packaging with synthetic ELF fixtures only."""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import zipfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


with tempfile.TemporaryDirectory(prefix="sachet-packaging-") as tmp:
    root = Path(tmp)
    scripts = root / "scripts"
    scripts.mkdir()
    for name in ("vendor-opencode.sh", "verify-engine-apk.py"):
        shutil.copyfile(Path(__file__).parent / name, scripts / name)
    pins = {"2.4.2": {}, "1.19.6": {}}
    for abi, target, machine in (("arm64-v8a", "linux-arm64", 183), ("x86_64", "linux-x64", 62)):
        binary = bytearray(128)
        binary[:6] = b"\x7fELF\x02\x01"
        binary[18:20] = machine.to_bytes(2, "little")
        raw = root / f"fixture-{target}"
        raw.write_bytes(binary)
        archive = root / f"fixture-{target}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            entry = tarfile.TarInfo("opencode")
            entry.size = len(binary)
            entry.mode = 0o755
            tar.addfile(entry, io.BytesIO(binary))
        pins["2.4.2"][target] = digest(archive.read_bytes())
        pins["1.19.6"][target] = digest(binary)
        (scripts / "opencode-releases.json").write_text(json.dumps(pins))
        assets = root / "assets" / abi / "opencode"
        for version, source in (("2.4.2", archive), ("1.19.6", raw)):
            subprocess.run(["bash", str(scripts / "vendor-opencode.sh"), abi], check=True, env={
                **os.environ, "OC_VERSION": version, "SACHET_OC_TARBALL": str(source),
                "SACHET_OC_ASSET_DIR": str(assets), "SACHET_OC_SKIP_SMOKE": "1",
            })
            manifest = json.loads((assets / f"manifest-{target}-{version}.json").read_text())
            assert manifest["asset"] == f"opencode-{target}-{version}.tgz"
        apk = root / f"fixture-{abi}.apk"
        with zipfile.ZipFile(apk, "w") as package:
            for asset in assets.iterdir():
                package.write(asset, "assets/opencode/" + asset.name)
        subprocess.run(["python3", str(scripts / "verify-engine-apk.py"), str(apk), target], check=True)
        broken = root / f"broken-{abi}.apk"
        with zipfile.ZipFile(apk) as package, zipfile.ZipFile(broken, "w") as out:
            for name in package.namelist():
                content = package.read(name)
                if name.endswith("2.4.2.tgz"):
                    content += b"corruption"
                out.writestr(name, content)
        result = subprocess.run(["python3", str(scripts / "verify-engine-apk.py"), str(broken), target], capture_output=True)
        assert result.returncode != 0, "Corrupted bundle must be rejected"
        for extra in (f"opencode-{target}-2.2.0.gz", "OPENCODE-PATCH.sha256", "opencode-config.json"):
            unexpected = root / f"unexpected-{abi}.apk"
            shutil.copyfile(apk, unexpected)
            with zipfile.ZipFile(unexpected, "a") as out:
                out.writestr("assets/opencode/" + extra, b"stale fixture")
            result = subprocess.run(["python3", str(scripts / "verify-engine-apk.py"), str(unexpected), target], capture_output=True)
            assert result.returncode != 0, f"Unexpected asset must be rejected: {extra}"
print("Synthetic packaging passed: both ABIs, corrupted bundles and stale assets rejected")
