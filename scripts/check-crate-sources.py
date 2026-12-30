"""Compare the crates cargo has unpacked with what Cargo.lock names.

usage: python3 -I check-crate-sources.py Cargo.lock REGISTRY

Cargo checks a crate against its checksum in Cargo.lock when it downloads it,
not when it finds the archive or the unpacked folder on disk, and other builds
on this Mac write in the same folders. So every archive must have the checksum
of the lock file, and every unpacked folder must hold exactly the files of its
archive. A crate that is not there yet is downloaded, and checked, by cargo.
"""

import hashlib
import os
import re
import sys
import tarfile
from concurrent.futures import ThreadPoolExecutor

# Written by cargo itself in an unpacked folder.
CARGO_MARKS = {".cargo-ok"}


def digest(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def locked_packages(lock):
    """The packages of a Cargo.lock, which cargo writes one key to a line."""
    with open(lock, encoding="utf-8") as f:
        blocks = f.read().split("[[package]]\n")[1:]
    return [dict(re.findall(r'^(\w+) = "([^"]*)"$', b, re.M)) for b in blocks]


def unpacked_problem(folder, archive, name):
    """What is wrong with the unpacked `folder` of `archive`, or None."""
    want = set()
    with tarfile.open(archive, "r:gz") as tar:
        for entry in tar:
            rel = os.path.relpath(entry.name, name)
            if entry.isdir() or rel in CARGO_MARKS:
                continue
            path = os.path.join(folder, rel)
            want.add(rel)
            if entry.issym():
                same = os.path.islink(path) and os.readlink(path) == entry.linkname
            elif os.path.islink(path) or not os.path.isfile(path):
                same = False
            else:
                with open(path, "rb") as f:
                    same = f.read() == tar.extractfile(entry).read()
            if not same:
                return f"{folder}: {rel} is not the file of the crate"
    for at, dirs, files in os.walk(folder):
        links = [d for d in dirs if os.path.islink(os.path.join(at, d))]
        for f in files + links:
            rel = os.path.relpath(os.path.join(at, f), folder)
            if rel not in want and rel not in CARGO_MARKS:
                return f"{folder}: {rel} does not belong to the crate"
    return None


def crate_problems(crate, registry):
    """(problems, whether anything of the crate was there)."""
    name = f"{crate['name']}-{crate['version']}"
    problems, there = [], False
    cache, src = os.path.join(registry, "cache"), os.path.join(registry, "src")
    for index in sorted({*listed(cache), *listed(src)}):
        archive = os.path.join(cache, index, f"{name}.crate")
        folder = os.path.join(src, index, name)
        there = there or os.path.lexists(archive) or os.path.lexists(folder)
        if os.path.lexists(archive):
            if digest(archive) != crate["checksum"]:
                problems.append(f"{archive} does not have the checksum in Cargo.lock")
                continue
            if os.path.lexists(folder):
                problem = unpacked_problem(folder, archive, name)
                if problem:
                    problems.append(problem)
        elif os.path.lexists(folder):
            problems.append(f"{folder} cannot be checked, its archive is missing")
    return problems, there


def listed(folder):
    try:
        return os.listdir(folder)
    except FileNotFoundError:
        return []


def main():
    lock, registry = sys.argv[1:]
    packages = locked_packages(lock)
    crates = [p for p in packages if p.get("source", "").startswith("registry+")]
    unchecked = [
        p["name"]
        for p in packages
        if "source" in p and ("checksum" not in p or p not in crates)
    ]
    if unchecked:
        sys.exit(f"✗ Cargo.lock has no checksum for: {', '.join(unchecked)}")
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda c: crate_problems(c, registry), crates))
    problems = [p for found, _ in results for p in found]
    if problems:
        print("✗ Crate sources on this Mac are not the ones Cargo.lock names:", file=sys.stderr)
        for p in problems:
            print(f"    {p}", file=sys.stderr)
        print("  Delete what is named above; cargo downloads it again.", file=sys.stderr)
        sys.exit(1)
    there = sum(found for _, found in results)
    print(
        f"✓ {there} of {len(crates)} crates in Cargo.lock are on this Mac and are exactly "
        "the published ones; cargo downloads and checks the rest"
    )


main()
