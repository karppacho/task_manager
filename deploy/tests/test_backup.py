"""Failure and recovery tests; no Docker daemon or real application is used."""
from datetime import datetime, timezone
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("taskmanager_backup", Path(__file__).parents[1] / "backup.py")
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
NIGHT = datetime(2025, 1, 1, 0, 0, tzinfo=timezone.utc)
APP = "a" * 64


class FakeDocker:
    def __init__(self):
        self.calls = []
        self.running = True
        self.fail_stop = self.fail_export = self.fail_resume = self.fail_validation = False

    def state(self, require_running=True):
        self.calls.append("state")
        backup.require(not require_running or self.running, "Application is stopped")
        return {"Id": APP, "Image": "sha256:test-image",
                "Config": {"Env": ["TOTP_ENCRYPTION_KEY=original-runtime-key"]}}

    def stop(self, identifier):
        assert identifier == APP
        self.calls.append("stop")
        self.running = False
        if self.fail_stop:
            raise backup.BackupError("Client lost connection after stopping")

    def resume(self, identifier):
        self.calls.append("resume")
        backup.require(identifier == APP, "Foreign application")
        if self.fail_resume:
            raise backup.BackupError("Recovery failed")
        self.running = True

    def export(self, path):
        self.calls.append("export")
        assert not self.running
        if self.fail_export:
            raise backup.BackupError("Dump failed")
        (path / "database.dump").write_bytes(b"PGDMP fixture")
        (path / "data-counts.txt").write_text("public.users|9\n")
        with tarfile.open(path / "files.tar", "w:") as target:
            content = b"existing attachment"
            info = tarfile.TarInfo("nested/attachment.txt")
            info.size = len(content)
            target.addfile(info, io.BytesIO(content))
        for artifact in backup.ARTIFACTS:
            (path / artifact).chmod(0o600)

    def validate_dump(self, path):
        self.calls.append("validate")
        assert self.running, "Validation/compression must happen after recovery"
        if self.fail_validation:
            raise backup.BackupError("Invalid dump")
        assert path.read_bytes().startswith(b"PGDMP")


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="taskmanager-backup-tests-")
        self.root = Path(self.temporary.name)
        self.private = self.root / "deploy/private"
        self.private.mkdir(parents=True, mode=0o700)
        for name in ("app.env", "stack.env", "release.json"):
            (self.private / name).write_text("private-settings")
            (self.private / name).chmod(0o600)
        for name in ("compose.yml", "Caddyfile", "postgres-init.sql"):
            (self.root / "deploy" / name).write_text("fixture")
        self.docker = FakeDocker()
        self.service = backup.Backups(self.root, self.docker)

    def tearDown(self):
        self.temporary.cleanup()

    def seed_source(self):
        self.service.prepare()
        source = self.private / "migration-existing"
        source.mkdir(mode=0o700)
        self.docker.running = False
        self.docker.export(source)
        self.docker.running = True
        backup.write_new(source / "COMPLETE", "consistent migration\n")
        backup.write_new(source / "SHA256SUMS", "".join(
            backup.digest(source / name) + "  " + name + "\n" for name in backup.ARTIFACTS))
        self.docker.calls.clear()
        return source

    def test_success_is_atomic_and_includes_original_runtime_key(self):
        result = self.service.run(NIGHT)
        self.assertTrue(self.docker.running)
        self.assertEqual(self.docker.calls, ["state", "stop", "export", "resume", "validate"])
        self.assertFalse(self.service.marker.exists())
        self.assertEqual(self.service.descriptors(), [result])
        archive = self.service.output / result["archive"]
        self.assertEqual(backup.digest(archive), result["sha256"])
        self.assertEqual(list(self.service.output.glob(".partial-*")), [])
        with tarfile.open(archive) as bundle:
            member = next(m for m in bundle if m.name.endswith("/settings.tar"))
            with tarfile.open(fileobj=io.BytesIO(bundle.extractfile(member).read())) as settings:
                self.assertIn(b'original-runtime-key', settings.extractfile("runtime-keys.env").read())

    def test_no_service_change_outside_agreed_window(self):
        daytime = NIGHT.replace(hour=9)
        with self.assertRaisesRegex(backup.BackupError, "03:00"):
            self.service.run(daytime)
        self.assertEqual(self.docker.calls, [])

    def test_marker_write_failure_cannot_leave_partial_marker_or_stop_app(self):
        with mock.patch.object(backup.os, "fsync", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.service.run(NIGHT)
        self.assertFalse(self.service.marker.exists())
        self.assertNotIn("stop", self.docker.calls)
        self.assertTrue(self.docker.running)

    def test_marker_publish_failure_does_not_stop_app(self):
        with mock.patch.object(backup.os, "link", side_effect=OSError("publication failed")):
            with self.assertRaises(OSError):
                self.service.run(NIGHT)
        self.assertFalse(self.service.marker.exists())
        self.assertNotIn("stop", self.docker.calls)

    def test_recovery_marker_is_durable_before_stop_is_issued(self):
        original_stop = self.docker.stop
        with mock.patch.object(backup, "sync_directory", wraps=backup.sync_directory) as synced:
            def stop(identifier):
                self.assertTrue(self.service.marker.exists())
                self.assertEqual(json.loads(self.service.marker.read_text())["phase"], "stop-pending")
                self.assertIn(mock.call(self.service.output), synced.call_args_list)
                original_stop(identifier)
            with mock.patch.object(self.docker, "stop", side_effect=stop):
                self.service.run(NIGHT)

    def test_dump_failure_resumes_app_and_never_publishes(self):
        self.docker.fail_export = True
        with self.assertRaisesRegex(backup.BackupError, "application resumed"):
            self.service.run(NIGHT)
        self.assertTrue(self.docker.running)
        self.assertEqual(self.service.descriptors(), [])
        self.assertFalse(self.service.marker.exists())

    def test_stop_timeout_retains_marker_until_daemon_stop_is_settled(self):
        self.docker.fail_stop = True
        with self.assertRaises(backup.BackupError):
            self.service.run(NIGHT)
        self.assertFalse(self.docker.running)
        self.assertNotIn("export", self.docker.calls)
        self.assertNotIn("resume", self.docker.calls)
        self.assertTrue(self.service.marker.exists())
        row = json.loads(self.service.marker.read_text())
        row["stopMayFinishAfter"] = NIGHT.isoformat()
        self.service.marker.write_text(json.dumps(row))
        self.assertTrue(self.service.recover())
        self.assertTrue(self.docker.running)
        self.assertIn("resume", self.docker.calls)

    def test_pending_stop_cannot_clear_marker_while_app_still_looks_healthy(self):
        self.service.prepare()
        from datetime import timedelta
        backup.json_new(self.service.marker, {
            "schema": 1, "appId": APP, "phase": "stop-pending",
            "stopMayFinishAfter": (datetime.now(timezone.utc) + timedelta(seconds=90)).isoformat(),
        })
        with self.assertRaisesRegex(backup.BackupError, "Stop request"):
            self.service.recover()
        self.assertTrue(self.service.marker.exists())
        self.assertNotIn("resume", self.docker.calls)
        # The previously accepted daemon request finishes after the failed client.
        self.docker.running = False
        row = json.loads(self.service.marker.read_text())
        row["stopMayFinishAfter"] = NIGHT.isoformat()
        self.service.marker.write_text(json.dumps(row))
        self.assertTrue(self.service.recover())
        self.assertTrue(self.docker.running)
        self.assertFalse(self.service.marker.exists())

    def test_failed_restart_keeps_marker_for_independent_recovery(self):
        self.docker.fail_resume = True
        with self.assertRaises(backup.BackupError):
            self.service.run(NIGHT)
        self.assertTrue(self.service.marker.exists())
        self.assertFalse(self.docker.running)
        self.assertEqual(self.service.descriptors(), [])
        self.docker.fail_resume = False
        self.assertTrue(self.service.recover())
        self.assertTrue(self.docker.running)
        self.assertFalse(self.service.marker.exists())
        self.assertFalse(self.service.recover())

    def test_foreign_recovery_marker_cannot_start_another_application(self):
        self.service.prepare()
        backup.json_new(self.service.marker, {"schema": 1, "appId": "b" * 64, "phase": "stopped"})
        with self.assertRaisesRegex(backup.BackupError, "Foreign"):
            self.service.recover()
        self.assertTrue(self.service.marker.exists())

    def test_invalid_dump_after_restart_never_publishes(self):
        self.docker.fail_validation = True
        with self.assertRaises(backup.BackupError):
            self.service.run(NIGHT)
        self.assertTrue(self.docker.running)
        self.assertLess(self.docker.calls.index("resume"), self.docker.calls.index("validate"))
        self.assertEqual(self.service.descriptors(), [])

    def test_concurrent_backup_does_not_stop_app(self):
        self.service.prepare()
        with backup.exclusive(self.service.output / ".backup.lock"):
            with self.assertRaisesRegex(backup.BackupError, "Another"):
                self.service.run(NIGHT)
        self.assertEqual(self.docker.calls, [])

    def test_initial_snapshot_is_published_without_stopping_production(self):
        source = self.seed_source()
        result = self.service.seed(source, NIGHT)
        self.assertEqual(self.docker.calls, ["state", "validate"])
        self.assertEqual(self.service.descriptors(), [result])
        self.docker.calls.clear()
        self.service.run(NIGHT)
        self.assertIn("stop", self.docker.calls)  # A baseline cannot replace the nightly snapshot.
        self.docker.calls.clear()
        self.assertEqual(self.service.run(NIGHT), {"status": "already-completed-today"})
        self.assertEqual(self.docker.calls, [])

    def test_corrupt_initial_snapshot_is_rejected_before_docker(self):
        source = self.seed_source()
        with (source / "database.dump").open("ab") as stream:
            stream.write(b"changed")
        with self.assertRaisesRegex(backup.BackupError, "checksum"):
            self.service.seed(source, NIGHT)
        self.assertEqual(self.docker.calls, [])

    def test_operator_stopped_application_is_not_started_by_backup(self):
        self.docker.running = False
        with self.assertRaisesRegex(backup.BackupError, "stopped"):
            self.service.run(NIGHT)
        self.assertEqual(self.docker.calls, ["state"])

    def test_storage_archive_rejects_links(self):
        archive = self.root / "linked.tar"
        with tarfile.open(archive, "w:") as target:
            entry = tarfile.TarInfo("escape")
            entry.type, entry.linkname = tarfile.SYMTYPE, "/etc/passwd"
            target.addfile(entry)
        with self.assertRaisesRegex(backup.BackupError, "Unsafe"):
            backup.validate_files(archive)


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
