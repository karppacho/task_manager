#!/usr/bin/env python3
"""Coherent backups of the dedicated Ubuntu deployment."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import time
from zoneinfo import ZoneInfo

PROJECT = "task-manager"
ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = re.compile(r"taskmanager-backup-\d{8}T\d{6}Z-[a-f0-9]{6}\.tar\.gz")
ARTIFACTS = ("database.dump", "data-counts.txt", "files.tar")
MSK = ZoneInfo("Europe/Moscow")


class BackupError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise BackupError(message)


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def private(path, directory=False):
    info = path.lstat()
    require(not stat.S_ISLNK(info.st_mode), "Private path must not be a link")
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "Private path must be owned by the current user and restricted")
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode),
            "Unexpected private path type")


def write_new(path, value):
    with path.open("x", encoding="utf-8") as stream:
        os.chmod(path, 0o600)
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())


def json_new(path, value):
    write_new(path, json.dumps(value, ensure_ascii=True, indent=2) + "\n")


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def atomic_json(path, value, replace=False):
    temporary = path.with_name(path.name + ".write-" + secrets.token_hex(6))
    json_new(temporary, value)
    if replace:
        private(path)
        os.replace(temporary, path)
    else:
        os.link(temporary, path)  # Do not overwrite an earlier recovery marker.
        temporary.unlink()
    sync_directory(path.parent)


@contextmanager
def exclusive(path):
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "a+") as stream:
        private(path)
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise BackupError("Another backup or recovery is active") from None
        yield


def validate_files(archive):
    count = total = 0
    with tarfile.open(archive, "r:") as source:
        for entry in source:
            path = PurePosixPath(entry.name)
            require(not path.is_absolute() and ".." not in path.parts
                    and (entry.isfile() or entry.isdir()), "Unsafe storage archive")
            if entry.isfile():
                count += 1
                total += entry.size
    return {"files": count, "bytes": total}


class DockerBackend:
    def __init__(self, root):
        self.root = root
        self.dc = str(root / "deploy/private/dc")

    def command(self, args, *, output=None, input_file=None, text=None, timeout=90):
        try:
            with (input_file.open("rb") if input_file else io.BytesIO()) as source:
                result = subprocess.run(
                    args, cwd=self.root, stdin=source if input_file else None,
                    input=text.encode() if text is not None else None,
                    stdout=output if output is not None else subprocess.PIPE,
                    stderr=subprocess.PIPE, timeout=timeout, check=False,
                )
        except (subprocess.TimeoutExpired, OSError):
            raise BackupError("Deployment command did not complete") from None
        require(result.returncode == 0, "Deployment command failed; inspect service locally")
        return result.stdout.decode() if result.stdout is not None else ""

    def inspect(self, identifier):
        return json.loads(self.command(["/usr/bin/docker", "inspect", identifier]))[0]

    def state(self, require_running=True):
        ids = self.command(["/usr/bin/docker", "ps", "-aq", "--filter",
                            "label=com.docker.compose.project=" + PROJECT,
                            "--filter", "label=com.docker.compose.service=app"]).split()
        require(len(ids) == 1, "Expected exactly one application container")
        app = self.inspect(ids[0])
        database = self.inspect(PROJECT + "-postgres-1")
        for row, service in ((app, "app"), (database, "postgres")):
            labels = row["Config"].get("Labels") or {}
            require(labels.get("com.docker.compose.project") == PROJECT
                    and labels.get("com.docker.compose.service") == service,
                    "Container does not belong to this deployment")
            require(not row["HostConfig"].get("PortBindings"),
                    "Application and database must not expose host ports")
        require(any(m.get("Type") == "volume" and m.get("Name") == PROJECT + "_files"
                    and m.get("Destination") == "/app/apps/server/storage"
                    for m in app["Mounts"]), "Unexpected application file volume")
        require(database["State"]["Running"]
                and database["State"].get("Health", {}).get("Status") == "healthy",
                "Database must be healthy")
        if require_running:
            require(app["State"]["Running"]
                    and app["State"].get("Health", {}).get("Status") == "healthy",
                    "Application must already be running and healthy")
        return app

    def stop(self, identifier):
        self.command(["/usr/bin/docker", "stop", "--time", "30", identifier], timeout=45)
        require(not self.inspect(identifier)["State"]["Running"], "Application did not stop")
        clients = self.command([self.dc, "exec", "-T", "postgres", "psql", "-XAtq",
                                "-v", "ON_ERROR_STOP=1", "-U", "tasks", "-d", "tasks", "-c",
                                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() "
                                "AND backend_type='client backend' AND pid<>pg_backend_pid()"])
        require(clients.strip() == "0", "Another client can write to the database")

    def resume(self, identifier):
        current = self.state(require_running=False)
        require(current["Id"] == identifier, "Application changed during backup; recovery needs review")
        if not current["State"]["Running"]:
            self.command(["/usr/bin/docker", "start", identifier], timeout=30)
        deadline = time.monotonic() + 100
        while time.monotonic() < deadline:
            current = self.inspect(identifier)
            if current["State"]["Running"] and current["State"].get("Health", {}).get("Status") == "healthy":
                return
            time.sleep(2)
        raise BackupError("Application has not recovered; resume marker retained")

    def export(self, snapshot):
        for name, command, source in (
            ("database.dump", [self.dc, "exec", "-T", "postgres", "pg_dump", "-U", "tasks",
                               "-d", "tasks", "--format=custom", "--no-owner", "--no-acl"], None),
            ("data-counts.txt", [self.dc, "exec", "-T", "postgres", "psql", "-XqAt", "-v",
                                "ON_ERROR_STOP=1", "-U", "tasks", "-d", "tasks"],
             self.root / "deploy/data-counts.sql"),
            ("files.tar", [self.dc, "run", "--rm", "-T", "--no-deps", "--user", "1000:1000",
                           "storage-init", "tar", "-cf", "-", "-C", "/data/files", "."], None),
        ):
            with (snapshot / name).open("xb") as output:
                os.chmod(snapshot / name, 0o600)
                self.command(command, output=output, input_file=source, timeout=90)
                output.flush()
                os.fsync(output.fileno())

    def validate_dump(self, path):
        self.command([self.dc, "exec", "-T", "postgres", "pg_restore", "--list"],
                     input_file=path, output=subprocess.DEVNULL, timeout=30)


class Backups:
    def __init__(self, root=ROOT, backend=None):
        self.root = root
        self.private = root / "deploy/private"
        self.output = self.private / "backups"
        self.marker = self.output / ".resume-required.json"
        self.backend = backend or DockerBackend(root)

    def prepare(self):
        private(self.private, directory=True)
        if not self.output.exists():
            self.output.mkdir(mode=0o700)
        private(self.output, directory=True)
        for name in ("app.env", "stack.env"):
            private(self.private / name)

    def descriptors(self):
        self.prepare()
        result = []
        for path in sorted(self.output.glob("taskmanager-backup-*.tar.gz.json")):
            private(path)
            row = json.loads(path.read_text())
            name = row.get("archive", "")
            require(ARCHIVE.fullmatch(name) and path.name == name + ".json"
                    and row.get("schema") == 1
                    and isinstance(row.get("bytes"), int) and row["bytes"] > 0
                    and re.fullmatch(r"[a-f0-9]{64}", row.get("sha256", "")),
                    "Invalid completed backup descriptor")
            datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00"))
            archive = self.output / name
            private(archive)
            require(archive.stat().st_size == row["bytes"], "Completed backup size changed")
            result.append(row)
        return sorted(result, key=lambda row: row["createdAt"])

    def resume(self):
        if not self.marker.exists():
            return False
        private(self.marker)
        row = json.loads(self.marker.read_text())
        require(row.get("schema") == 1 and re.fullmatch(r"[a-f0-9]{64}", row.get("appId", "")),
                "Invalid recovery marker")
        require(row.get("phase") in ("stop-pending", "stopped"), "Invalid recovery phase")
        if row["phase"] == "stop-pending":
            # A killed docker client can leave its daemon-side stop in progress. A
            # briefly healthy container must not cause us to clear this marker.
            deadline = datetime.fromisoformat(row["stopMayFinishAfter"])
            require(deadline.tzinfo is not None and datetime.now(timezone.utc) >= deadline,
                    "Stop request may still be active; recovery marker retained")
        self.backend.resume(row["appId"])
        self.marker.unlink()
        sync_directory(self.output)
        return True

    def recover(self):
        self.prepare()
        if not self.marker.exists():
            return False
        with exclusive(self.output / ".backup.lock"):
            return self.resume()

    def settings(self, snapshot, app):
        with tarfile.open(snapshot / "settings.tar", "x:") as archive:
            for relative in ("deploy/private/app.env", "deploy/private/stack.env",
                             "deploy/compose.yml", "deploy/Caddyfile", "deploy/postgres-init.sql",
                             "deploy/private/release.json"):
                path = self.root / relative
                require(path.is_file() and not path.is_symlink(), "Missing deployment settings")
                archive.add(path, arcname=relative, recursive=False)
            env = dict(item.split("=", 1) for item in app["Config"]["Env"] if "=" in item)
            keys = "".join(key + "=" + json.dumps(env[key]) + "\n"
                           for key in ("TOTP_ENCRYPTION_KEY", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY")
                           if key in env)
            require("TOTP_ENCRYPTION_KEY=" in keys, "Runtime TOTP key is missing")
            data = keys.encode()
            entry = tarfile.TarInfo("runtime-keys.env")
            entry.size, entry.mode = len(data), 0o600
            archive.addfile(entry, io.BytesIO(data))
        os.chmod(snapshot / "settings.tar", 0o600)

    def stage(self, created):
        suffix = created.strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
        work = self.output / (".partial-" + suffix)
        work.mkdir(mode=0o700)
        snapshot = work / ("migration-backup-" + suffix)
        snapshot.mkdir(mode=0o700)
        return suffix, work, snapshot

    def package(self, suffix, work, snapshot, created, kind, app):
        for name in ARTIFACTS:
            private(snapshot / name)
        self.backend.validate_dump(snapshot / "database.dump")
        storage = validate_files(snapshot / "files.tar")
        sums = "".join(digest(snapshot / name) + "  " + name + "\n" for name in ARTIFACTS)
        write_new(snapshot / "SHA256SUMS", sums)
        metadata = {"schema": 1, "createdAt": created.isoformat().replace("+00:00", "Z"),
                    "kind": kind, "project": PROJECT, "imageId": app["Image"],
                    "source": "consistent snapshot with stopped application", "storage": storage,
                    "applicationRestartVerified": kind == "scheduled"}
        json_new(snapshot / "metadata.json", metadata)
        write_new(snapshot / "COMPLETE", "Consistent snapshot; settings contain private keys.\n")
        files = {path.name: {"bytes": path.stat().st_size, "sha256": digest(path)}
                 for path in sorted(snapshot.iterdir()) if path.is_file()}
        json_new(snapshot / "MANIFEST.json", {"schema": 1, "files": files})
        name = "taskmanager-backup-" + suffix + ".tar.gz"
        temporary = work / name
        with tarfile.open(temporary, "x:gz", compresslevel=1) as archive:
            archive.add(snapshot, arcname=snapshot.name)
        os.chmod(temporary, 0o600)
        # Check the compressed archive, including every artifact, before publication.
        with tarfile.open(temporary, "r:gz") as archive:
            for member in archive:
                path = PurePosixPath(member.name)
                require(not path.is_absolute() and ".." not in path.parts
                        and (member.isdir() or member.isfile()), "Invalid backup bundle")
                if member.isfile() and path.name != "MANIFEST.json":
                    expected = files.get(path.name)
                    require(expected and member.size == expected["bytes"], "Bundle file mismatch")
                    require(hashlib.sha256(archive.extractfile(member).read()).hexdigest()
                            == expected["sha256"], "Bundle checksum mismatch")
        with temporary.open("rb") as stream:
            os.fsync(stream.fileno())
        row = {"schema": 1, "archive": name, "sha256": digest(temporary),
               "bytes": temporary.stat().st_size, "createdAt": metadata["createdAt"], "kind": kind}
        descriptor = work / (name + ".json")
        json_new(descriptor, row)
        # Atomic links never overwrite existing backups; the descriptor is published last.
        os.link(temporary, self.output / name)
        os.link(descriptor, self.output / descriptor.name)
        sync_directory(self.output)
        # Only this successfully packaged, private staging directory is removed.
        require(work.parent == self.output and work.name.startswith(".partial-")
                and not work.is_symlink(), "Unexpected staging directory")
        shutil.rmtree(work)
        return row

    def run(self, now=None):
        now = now or datetime.now(timezone.utc)
        local = now.astimezone(MSK)
        require(local.hour == 3 and local.minute < 10,
                "Application may only be stopped in the agreed 03:00 Moscow backup window")
        self.prepare()
        with exclusive(self.output / ".backup.lock"):
            self.resume()
            if any(row.get("kind") == "scheduled" and
                   datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00")).astimezone(MSK).date()
                   == local.date() for row in self.descriptors()):
                return {"status": "already-completed-today"}
            app = self.backend.state()
            require(shutil.disk_usage(self.output).free >= 512 * 1024 * 1024,
                    "Insufficient backup disk space")
            suffix, work, snapshot = self.stage(now)
            self.settings(snapshot, app)
            marker = {"schema": 1, "appId": app["Id"], "createdAt": now.isoformat(),
                      "phase": "stop-pending",
                      # Client timeout 45s + daemon stop 30s + a 15s safety margin.
                      "stopMayFinishAfter": (datetime.now(timezone.utc) + timedelta(seconds=90)).isoformat()}
            atomic_json(self.marker, marker)
            failure = None
            try:
                self.backend.stop(app["Id"])
                marker["phase"] = "stopped"
                atomic_json(self.marker, marker, replace=True)
                self.backend.export(snapshot)
            except BaseException as error:
                failure = error
            finally:
                # A separate once-a-minute recovery cron also uses this marker after SIGKILL/reboot.
                self.resume()
            if failure is not None:
                raise BackupError("Snapshot failed; application resumed, incomplete staging retained") from None
            return self.package(suffix, work, snapshot, now, "scheduled", app)

    def seed(self, source, created):
        """Publish an existing verified migration snapshot without stopping production."""
        self.prepare()
        require(source.parent == self.private and source.name.startswith("migration-")
                and not source.is_symlink(), "Seed must be an existing private migration snapshot")
        private(source, directory=True)
        private(source / "COMPLETE")
        expected = (source / "SHA256SUMS").read_text()
        actual = "".join(digest(source / name) + "  " + name + "\n" for name in ARTIFACTS)
        require(expected == actual, "Migration snapshot checksum mismatch")
        require(created.tzinfo is not None and created <= datetime.now(timezone.utc),
                "Seed snapshot must have a valid original timestamp")
        with exclusive(self.output / ".backup.lock"):
            app = self.backend.state()
            suffix, work, snapshot = self.stage(created)
            for name in ARTIFACTS:
                private(source / name)
                shutil.copyfile(source / name, snapshot / name)
                os.chmod(snapshot / name, 0o600)
            self.settings(snapshot, app)
            return self.package(suffix, work, snapshot, created, "migration-baseline", app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "run", "recover", "list", "seed"))
    parser.add_argument("--json", action="store_true", help="Machine-readable listing")
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--created-at")
    args = parser.parse_args()
    os.umask(0o077)
    backup = Backups()
    for name in ("SIGTERM", "SIGHUP"):
        signal.signal(getattr(signal, name), lambda *_: (_ for _ in ()).throw(BackupError("Interrupted")))
    if args.action == "list":
        print(json.dumps(backup.descriptors()))
    elif args.action == "check":
        backup.prepare()
        app = backup.backend.state()
        print(json.dumps({"status": "ready", "project": PROJECT, "imageId": app["Image"],
                          "schedule": "03:00 Europe/Moscow", "completedBackups": len(backup.descriptors()),
                          "recoveryRequired": backup.marker.exists()}))
    elif args.action == "recover":
        if backup.recover():
            print(json.dumps({"status": "application-recovered"}))
    elif args.action == "seed":
        require(args.snapshot and args.created_at, "Seed needs snapshot path and original timestamp")
        print(json.dumps(backup.seed(args.snapshot.resolve(),
                                    datetime.fromisoformat(args.created_at.replace("Z", "+00:00")))))
    else:
        print(json.dumps(backup.run()))


if __name__ == "__main__":
    try:
        main()
    except BackupError as error:
        print("FAIL: " + str(error), file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        # Third-party command errors and private file contents must not enter scheduler logs.
        print("FAIL: backup operation failed (" + type(error).__name__ + ")", file=sys.stderr)
        sys.exit(1)
