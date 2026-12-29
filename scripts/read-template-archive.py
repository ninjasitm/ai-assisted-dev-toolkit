"""Read hashes and small renderer inputs from an archive, without extracting files."""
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
        files[key] = (hashlib.sha256(data).hexdigest(),
                      data.decode("utf-8") if key in inputs or key.endswith("/.claude/prompt-snippets/bootstrap.md") else None)
json.dump(files, sys.stdout)
