"""Read hashes, renderer inputs and template texts from an archive, without extracting files."""
import hashlib
import json
import re
import sys
import tarfile

inputs = {"package/package.json", "package/bin/global-inventory.json"}
files = {}
with tarfile.open(sys.argv[1], "r|*") as archive:
    for member in archive:
        key = member.name
        if key not in inputs and not key.startswith("package/src/"):
            continue
        if not member.isfile():
            continue
        if (key in files or not re.fullmatch(r"[A-Za-z0-9._/@+-]+", key)
                or any(part in ("", ".", "..") for part in key.split("/"))
                or member.size > 8 * 1024 * 1024):
            raise ValueError(f"Unsafe template archive member: {key!r}")
        data = archive.extractfile(member).read()
        try:
            text = None if "/skills/" in key else data.decode("utf-8")
        except UnicodeDecodeError:
            text = None
        files[key] = (hashlib.sha256(data).hexdigest(), text)
json.dump(files, sys.stdout)
