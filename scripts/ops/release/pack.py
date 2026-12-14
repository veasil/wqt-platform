#!/usr/bin/env python3
"""Build the offline WQT app and brand release archives.

This module intentionally uses only the Python standard library.  It does not
publish or install anything; its output is a self-contained zip file.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


REVISION_RE = re.compile(r"^[0-9a-f]{40}$")
APP_FILES = ("server.js", "package.json", "package-lock.json")
APP_DIRS = ("src", "public", "shared")
SENSITIVE_RE = re.compile(r"(^|[._-])(env|secret|secrets|credentials?|private[-_]?key)([._-]|$)", re.I)
SECRET_SUFFIXES = {".pem", ".key", ".p12", ".pfx", ".crt"}


class PackError(RuntimeError):
    pass


def fail(message: str) -> "NoReturn":
    raise PackError(message)


def validate_revision(value: str) -> str:
    if not REVISION_RE.fullmatch(value):
        fail("revision must be a complete lowercase 40-character SHA-1")
    return value


def safe_relative(path: Path, root: Path) -> str:
    try:
        rel = path.resolve().relative_to(root.resolve())
    except ValueError:
        fail(f"path escapes source: {path}")
    if path.is_symlink():
        fail(f"symbolic links are not allowed: {path}")
    return PurePosixPath(rel).as_posix()


def is_sensitive(name: str) -> bool:
    lower = name.lower()
    return lower in {".env", ".env.local", ".env.production", ".env.staging"} or bool(SENSITIVE_RE.search(name)) or Path(name).suffix.lower() in SECRET_SUFFIXES


def copy_tree_item(source: Path, destination: Path, root: Path) -> None:
    if source.is_symlink():
        fail(f"symbolic links are not allowed: {source}")
    if source.is_dir():
        for child in source.iterdir():
            copy_tree_item(child, destination / child.name, root)
        return
    if not source.is_file():
        fail(f"unsupported filesystem entry: {source}")
    safe_relative(source, root)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)


def git_archive(source: Path, revision: str, destination: Path) -> None:
    if not source.is_dir():
        fail(f"app source is not a directory: {source}")
    try:
        resolved = subprocess.check_output(
            ["git", "-C", str(source), "rev-parse", "--verify", f"{revision}^{{commit}}"],
            text=True, stderr=subprocess.STDOUT,
        ).strip()
    except (OSError, subprocess.CalledProcessError) as exc:
        fail(f"cannot resolve app revision: {exc}")
    if resolved != revision:
        fail("revision does not resolve to the requested complete commit")
    allowed = []
    for item in list(APP_FILES) + list(APP_DIRS) + ["admin-web", "enterprise-panel"]:
        try:
            subprocess.run(["git", "-C", str(source), "cat-file", "-e", f"{revision}:{item}"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            allowed.append(item)
        except subprocess.CalledProcessError:
            # The whitelist is strict, but optional entries (for example a
            # repository without shared/) need not exist in every revision.
            continue
    try:
        archive_bytes = subprocess.check_output(
            ["git", "-C", str(source), "archive", "--format=tar", revision, *allowed],
            stderr=subprocess.STDOUT,
        )
        with tarfile.open(fileobj=__import__("io").BytesIO(archive_bytes), mode="r:") as archive:
            for member in archive.getmembers():
                member_path = (destination / member.name).resolve()
                try:
                    member_path.relative_to(destination.resolve())
                except ValueError:
                    fail(f"git archive contains path traversal: {member.name}")
                if member.issym() or member.islnk():
                    fail(f"symbolic links are not allowed in app archive: {member.name}")
            archive.extractall(destination)
    except (OSError, subprocess.CalledProcessError, tarfile.TarError) as exc:
        fail(f"git archive failed: {exc}")
    # Git archives may contain symlinks; reject them before any build or copy.
    for item in destination.rglob("*"):
        if item.is_symlink():
            fail(f"symbolic links are not allowed in app archive: {item}")


def manifest_mp4s(manifest: Path, media_root: Path) -> list[tuple[Path, str | None]]:
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"invalid tutorial manifest: {exc}")
    found: list[tuple[str, str | None]] = []

    def walk(value: object) -> None:
        if isinstance(value, dict):
            path_value = next((value[k] for k in ("path", "file", "filename", "src") if isinstance(value.get(k), str)), None)
            if path_value and path_value.lower().endswith(".mp4"):
                digest = next((value[k] for k in ("sha256", "hash", "checksum") if isinstance(value.get(k), str)), None)
                found.append((path_value, digest.lower() if digest else None))
            for child in value.values():
                if not isinstance(child, str):
                    walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)
        elif isinstance(value, str) and value.lower().endswith(".mp4"):
            found.append((value, None))
    walk(data)
    if not found:
        fail("tutorial manifest contains no teaching mp4")
    result = []
    seen = set()
    for rel, expected in found:
        rel_path = PurePosixPath(rel)
        if rel_path.is_absolute() or ".." in rel_path.parts:
            fail(f"tutorial path escapes media directory: {rel}")
        candidate = (media_root / Path(*rel_path.parts)).resolve()
        try:
            candidate.relative_to(media_root.resolve())
        except ValueError:
            fail(f"tutorial path escapes media directory: {rel}")
        if candidate in seen:
            continue
        seen.add(candidate)
        if not candidate.is_file() or candidate.is_symlink():
            fail(f"manifest mp4 is missing: {rel}")
        if not expected:
            fail("tutorial checksum required")
        if expected:
            actual = hashlib.sha256(candidate.read_bytes()).hexdigest()
            if actual != expected:
                fail(f"tutorial checksum mismatch: {rel}")
        result.append((candidate, expected))
    return result


def build_app(source: Path, revision: str, skip_build: bool, tutorial: Path | None = None) -> Path:
    temp = Path(tempfile.mkdtemp(prefix="wqt-app-"))
    try:
        git_archive(source, revision, temp)
        if tutorial is not None:
            if tutorial.is_symlink() or not tutorial.is_file() or tutorial.suffix.lower() != ".mp4":
                fail("--tutorial must name a regular .mp4 file")
            media = temp / "public" / "player" / "media"
            media.mkdir(parents=True, exist_ok=True)
            shutil.copy2(tutorial, media / tutorial.name)
        if not skip_build:
            try:
                npm = "npm.cmd" if os.name == "nt" else "npm"
                subprocess.run([npm, "run", "build"], cwd=temp, check=True)
            except (OSError, subprocess.CalledProcessError) as exc:
                fail(f"app build failed: {exc}")
        for dist in (temp / "admin-web" / "dist", temp / "enterprise-panel" / "dist"):
            if not dist.is_dir():
                fail(f"required build output is missing: {dist.relative_to(temp)}")
        manifest = temp / "public" / "player" / "media" / "tutorial-manifest.json"
        if not manifest.is_file():
            fail("public/player/media/tutorial-manifest.json is required")
        manifest_mp4s(manifest, manifest.parent)
        return temp
    except Exception:
        shutil.rmtree(temp, ignore_errors=True)
        raise


def validate_brand(source: Path) -> None:
    if not source.is_dir() or source.is_symlink():
        fail("brand source must be a real directory")
    for item in source.rglob("*"):
        if item.is_symlink():
            fail(f"symbolic links are not allowed: {item}")
        if item.is_file() and is_sensitive(item.name):
            fail(f"sensitive file is not allowed: {item.name}")
    for item in source.iterdir():
        if item.is_file():
            if item.name == "release.json":
                fail("reserved metadata")
            if item.suffix.lower() not in {".html", ".json", ".txt", ".xml"}:
                fail(f"root file type is not allowed: {item.name}")
            if b"<form" in item.read_bytes().lower():
                fail(f"forms are not allowed: {item.name}")
        elif item.name != "assets":
            fail(f"brand source may only contain root files and assets/: {item.name}")
    assets = source / "assets"
    if assets.exists() and not assets.is_dir():
        fail("assets must be a directory")
    if assets.exists():
        for item in assets.rglob("*"):
            if item.is_file() and is_sensitive(item.name):
                fail(f"sensitive file is not allowed: {item.name}")


def make_zip(source: Path, target: Path, target_name: str, revision: str, brand: bool) -> tuple[str, int]:
    entries: list[tuple[str, Path]] = []
    if brand:
        for item in source.iterdir():
            if item.name == "assets":
                for file in item.rglob("*"):
                    if file.is_file(): entries.append((PurePosixPath(file.relative_to(source)).as_posix(), file))
            elif item.is_file():
                entries.append((item.name, item))
    else:
        for item in source.rglob("*"):
            parts = item.relative_to(source).parts
            if parts[0] in ("admin-web", "enterprise-panel") and parts[1:2] != ("dist",):
                continue
            if item.is_symlink():
                fail("symlink in output")
            if item.is_file() and ".git" not in parts and "node_modules" not in parts:
                if is_sensitive(item.name) or any(p.startswith(".") for p in parts):
                    fail(f"unexpected file in output: {item.name}")
                entries.append((PurePosixPath(item.relative_to(source)).as_posix(), item))
    entries.sort(key=lambda x: x[0])
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, path in entries:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            zf.writestr(info, path.read_bytes())
        release = json.dumps({"target": target_name, "revision": revision}, separators=(",", ":"))
        info = zipfile.ZipInfo("release.json", date_time=(1980, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        zf.writestr(info, release.encode())
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    print(f"SHA256 {digest} revision={revision} files={len(entries) + 1}")
    return digest, len(entries) + 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=("app", "brand"))
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--tutorial", type=Path)
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args(argv)
    try:
        revision = validate_revision(args.revision)
        if args.tutorial is not None and not args.tutorial.exists():
            fail("tutorial path does not exist")
        if args.target == "app":
            staged = build_app(args.source.resolve(), revision, args.skip_build, args.tutorial.resolve() if args.tutorial else None)
            try:
                make_zip(staged, args.output.resolve(), "app", revision, False)
            finally:
                shutil.rmtree(staged, ignore_errors=True)
        else:
            if args.skip_build:
                fail("--skip-build is only valid for app")
            validate_brand(args.source.resolve())
            make_zip(args.source.resolve(), args.output.resolve(), "brand", revision, True)
        return 0
    except PackError as exc:
        print(f"pack.py: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
