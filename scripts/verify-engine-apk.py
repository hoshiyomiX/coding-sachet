#!/usr/bin/env python3
"""Validate actual APK contents, independently of the vendor/build workspace."""
import hashlib
import io
import json
import struct
import sys
import tarfile
import zipfile

apk, target = sys.argv[1:]
pins = json.load(open(__file__.replace("verify-engine-apk.py", "opencode-releases.json")))
with zipfile.ZipFile(apk) as package:
    expected = {f"assets/opencode/{name}" for version in pins for name in
                (f"manifest-{target}-{version}.json", f"opencode-{target}-{version}.tgz")}
    actual = [name for name in package.namelist()
              if name.startswith("assets/opencode/") and not name.endswith("/") and
              name != "assets/opencode/.gitignore"]
    assert len(actual) == len(set(actual)), "Duplicate OpenCode assets"
    assert set(actual) == expected, f"Unexpected or missing OpenCode assets: {set(actual) ^ expected}"
    for version, targets in pins.items():
        manifest = json.loads(package.read(f"assets/opencode/manifest-{target}-{version}.json"))
        assert (manifest["target"], manifest["version"]) == (target, version)
        archive = package.read("assets/opencode/" + manifest["asset"])
        assert hashlib.sha256(archive).hexdigest() == manifest["archiveSha256"]
        if version != "1.19.6":
            assert manifest["archiveSha256"] == targets[target]
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            binaries = [entry for entry in tar.getmembers() if entry.name.removeprefix("./") == "opencode" and entry.isfile()]
            assert len(binaries) == 1, "Archive must contain one regular opencode binary"
            binary = tar.extractfile(binaries[0]).read()
        assert len(binary) == manifest["binarySize"]
        assert hashlib.sha256(binary).hexdigest() == manifest["binarySha256"]
        if version == "1.19.6":
            # The unguarded release publishes a raw executable, not a tarball.
            assert manifest["binarySha256"] == targets[target]
        assert binary[:6] == b"\x7fELF\x02\x01"
        assert struct.unpack_from("<H", binary, 18)[0] == {"linux-arm64": 183, "linux-x64": 62}[target]
        print(f"{apk}: OpenCode {version} {target}, archive + ELF + SHA256 verified")
