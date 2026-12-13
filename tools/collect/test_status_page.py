import io
import json
import os
import runpy
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).parent
page = runpy.run_path(str(HERE / "status-page.py"))
endpoint = runpy.run_path(str(HERE / "status-cgi/key"))


class StatusPage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_windows_match_bars_and_exclude_partial_writes(self):
        now = datetime.now(timezone.utc)
        folder = self.root / "riot-archive-kr/samples"
        folder.mkdir(parents=True)
        samples = folder / "samples-test.jsonl"
        with samples.open("w") as stream:
            for age in (0, 1, 23, 24):
                stream.write(json.dumps(dict(kind="archive", tier="MASTER", regime="forward_stratified",
                                             archivedAt=(now - timedelta(hours=age)).isoformat())) + "\n")
            stream.write('{"kind":"archive"')
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        page["update_index"](self.root, db)
        page["update_index"](self.root, db)
        result = page["archive_rows"](db, "kr", now)
        self.assertEqual(result["tiers"]["5m"]["MASTER"], 1)
        later = page["archive_rows"](db, "kr", now + timedelta(minutes=5))
        self.assertEqual(later["tiers"]["5m"]["MASTER"], 0)
        with samples.open("a") as stream:
            stream.write(',"tier":"GOLD","regime":"forward_stratified","archivedAt":"' + now.isoformat() + '"}\n')
        page["update_index"](self.root, db)
        self.assertEqual(page["archive_rows"](db, "kr", now)["tiers"]["5m"]["GOLD"], 1)
        self.assertEqual(result["hourly"], [1] + [0] * 21 + [1, 1])
        self.assertEqual([result["tiers"][period]["MASTER"] for period in ("1h", "24h", "all")], [1, 3, 4])

    def test_backfill_overlap(self):
        for suffix, matches in [("", "EUW1_1\nEUW1_2\n"), ("-euw1", "EUW1_2\nEUW1_3\n")]:
            folder = self.root / ("riot-archive" + suffix)
            folder.mkdir()
            (folder / "seen_matches.txt").write_text(matches)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        page["update_index"](self.root, db)
        self.assertEqual(page["archive_totals"](db), (2, 2, 3))
        (self.root / "riot-archive-euw1/seen_matches.txt").write_text("EUW1_2\n")
        page["update_index"](self.root, db)
        self.assertEqual(page["archive_totals"](db), (2, 1, 2))

    def test_missing_key_still_renders_form(self):
        page["main"](["--root", str(self.root), "--out", str(self.root)])
        self.assertIn("No Riot API key saved", (self.root / "index.html").read_text())

    def test_key_update(self):
        target = self.root / ".env"
        target.write_text("KEEP=1\nRIOT_API_KEY=old\n")
        key = "RGAPI-00000000-0000-0000-0000-000000000000"
        body = json.dumps({"key": key})
        env = dict(STATUS_ALLOWED_ORIGIN="https://test", HTTP_ORIGIN="https://test",
                   STATUS_OWNER_LOGIN="owner", HTTP_TAILSCALE_USER_LOGIN="owner", REQUEST_METHOD="POST",
                   COLLECT_ENV_FILE=str(target), SCRIPT_FILENAME=str(self.root / "cgi-bin/key"),
                   CONTENT_TYPE="application/json", CONTENT_LENGTH=str(len(body)))

        def submit(**overrides):
            with patch.dict(os.environ, env | overrides), patch("sys.stdin", io.StringIO(body)), \
                    patch("sys.stdout", new_callable=io.StringIO) as output:
                endpoint["main"]()
                self.assertNotIn(key, output.getvalue())
                return json.loads(output.getvalue().split("\r\n\r\n")[1])["ok"]

        with patch("urllib.request.urlopen") as riot, patch("subprocess.run") as run:
            self.assertFalse(submit(HTTP_TAILSCALE_USER_LOGIN="guest"))
            self.assertFalse(submit(HTTP_ORIGIN="https://other"))
            riot.assert_not_called()
            riot.side_effect = TimeoutError
            self.assertFalse(submit())
            self.assertEqual(target.read_text(), "KEEP=1\nRIOT_API_KEY=old\n")
            run.assert_not_called()
            riot.side_effect = None
            run.return_value.returncode = 0
            self.assertTrue(submit())
            self.assertEqual(target.read_text(), f"RIOT_API_KEY={key}\nKEEP=1\n")
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertIn("rift-delta-collect.target", run.call_args_list[0].args[0])
