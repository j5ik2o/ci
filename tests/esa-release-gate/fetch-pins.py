"""Fetch only the reviewed GitHub REST contents, verifying every file before use."""

import argparse
import base64
import hashlib
import subprocess
from pathlib import Path

from support import PINS


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="fresh temporary directory")
    destination = parser.parse_args().destination.resolve()
    if any(destination.iterdir()):
        parser.error("destination must be an empty directory")
    for language, pin in PINS.items():
        for relative, digest in pin["files"].items():
            route = f"repos/j5ik2o/event-store-adapter-{language}/contents/.github/{relative}?ref={pin['sha']}"
            response = subprocess.check_output(["gh", "api", route, "--jq", ".content"])
            content = base64.b64decode(response.replace(b"\n", b""), validate=True)
            if hashlib.sha256(content).hexdigest() != digest:
                raise ValueError(f"pinned content mismatch: {language}/{relative}")
            target = destination / language / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)


if __name__ == "__main__":
    main()
