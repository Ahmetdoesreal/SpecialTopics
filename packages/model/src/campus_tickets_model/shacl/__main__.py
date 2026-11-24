"""``python -m campus_tickets_model.shacl lock|check`` (MODEL-05 shape versioning).

``check`` exits 1 when a shape file changed without a version bump.
``lock`` writes shapes.lock.json for the current version; it refuses when the
files changed but version.ttl still names the locked version.
"""

from __future__ import annotations

import argparse
import json
import sys
from importlib.resources import files

from campus_tickets_model.shacl import (
    LOCK_FILE,
    lock_problem,
    read_lock,
    shape_hashes,
    shapes_version,
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m campus_tickets_model.shacl")
    parser.add_argument("command", choices=("check", "lock"))
    args = parser.parse_args(argv)
    if args.command == "check":
        problem = lock_problem()
        print(problem or f"shapes {shapes_version()}: lock is current")
        return 1 if problem else 0
    lock = read_lock()
    hashes = shape_hashes()
    if lock["version"] == shapes_version() and lock["files"] != hashes:
        print(f"shapes changed but the version is still {shapes_version()}: bump version.ttl first")
        return 1
    path = files("campus_tickets_model.shacl") / LOCK_FILE
    path.write_text(json.dumps({"version": shapes_version(), "files": hashes}, indent=2) + "\n")
    print(f"locked shapes {shapes_version()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
