#!/usr/bin/env python3
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "ops" / "release"))
import pack  # noqa: E402


class PackTests(unittest.TestCase):
    def run_git(self, cwd, *args):
        return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()

    def app_repo(self, root):
        self.run_git(root, "init", "-q")
        self.run_git(root, "config", "user.email", "pack-test@example.invalid")
        self.run_git(root, "config", "user.name", "pack-test")
        (root / "admin-web").mkdir()
        (root / "admin-web/package.json").write_text("{}")
        (root / "src").mkdir()
        (root / "src" / "main.js").write_text("export const ok = true;\n")
        (root / "server.js").write_text("console.log('ok');\n")
        build = "node -e \"require('fs').mkdirSync('admin-web/dist',{recursive:true});require('fs').mkdirSync('enterprise-panel/dist',{recursive:true});require('fs').writeFileSync('admin-web/dist/index.html','admin');require('fs').writeFileSync('enterprise-panel/dist/index.html','enterprise')\""
        (root / "package.json").write_text(json.dumps({"scripts": {"build": build}}))
        (root / "package-lock.json").write_text("{}\n")
        media = root / "public" / "player" / "media"
        media.mkdir(parents=True)
        video = b"teaching-video"
        (media / "intro.mp4").write_bytes(video)
        (media / "tutorial-manifest.json").write_text(json.dumps({"files": [{"path": "intro.mp4", "sha256": hashlib.sha256(video).hexdigest()}]}))
        self.run_git(root, "add", ".")
        self.run_git(root, "commit", "-qm", "release")
        return self.run_git(root, "rev-parse", "HEAD")

    def test_app_exact_commit_build_and_release_metadata(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td) / "repo"
            repo.mkdir()
            revision = self.app_repo(repo)
            output = Path(td) / "app.zip"
            self.assertEqual(pack.main(["app", "--source", str(repo), "--revision", revision, "--output", str(output)]), 0)
            with zipfile.ZipFile(output) as zf:
                names = set(zf.namelist())
                self.assertIn("server.js", names)
                self.assertNotIn("admin-web/package.json", names)
                self.assertIn("admin-web/dist/index.html", names)
                self.assertIn("enterprise-panel/dist/index.html", names)
                self.assertIn("public/player/media/intro.mp4", names)
                self.assertNotIn(".env", names)
                self.assertEqual(json.loads(zf.read("release.json")), {"target": "app", "revision": revision})

    def test_wrong_revision_and_tutorial_checksum_are_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td) / "repo"
            repo.mkdir()
            revision = self.app_repo(repo)
            output = Path(td) / "bad.zip"
            self.assertNotEqual(pack.main(["app", "--source", str(repo), "--revision", "0" * 40, "--output", str(output), "--skip-build"]), 0)
            manifest = repo / "public" / "player" / "media" / "tutorial-manifest.json"
            manifest.write_text(json.dumps({"files": [{"path": "intro.mp4", "sha256": "0" * 64}]}))
            self.run_git(repo, "add", ".")
            self.run_git(repo, "commit", "-qm", "bad media")
            bad_revision = self.run_git(repo, "rev-parse", "HEAD")
            self.assertNotEqual(pack.main(["app", "--source", str(repo), "--revision", bad_revision, "--output", str(output)]), 0)

    def test_brand_allows_static_assets_and_rejects_forms_secrets(self):
        with tempfile.TemporaryDirectory() as td:
            brand = Path(td) / "brand"
            brand.mkdir()
            (brand / "index.html").write_text("<h1>WQT</h1>")
            (brand / "assets").mkdir()
            (brand / "assets" / "logo.svg").write_text("<svg/>")
            output = Path(td) / "brand.zip"
            revision = "a" * 40
            self.assertEqual(pack.main(["brand", "--source", str(brand), "--revision", revision, "--output", str(output)]), 0)
            with zipfile.ZipFile(output) as zf:
                self.assertEqual(set(zf.namelist()), {"index.html", "assets/logo.svg", "release.json"})
            (brand / "bad.html").write_text("<form action='/leak'></form>")
            self.assertNotEqual(pack.main(["brand", "--source", str(brand), "--revision", revision, "--output", str(output)]), 0)


if __name__ == "__main__":
    unittest.main()
