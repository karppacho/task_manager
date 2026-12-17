#!/bin/sh
# Restore only into this project's EMPTY database and file volume. Never deletes data.
set -eu
umask 077
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
# Acquire the lock before touching the marker: a rejected concurrent invocation
# must not invalidate another restore. A stale lock after SIGKILL fails closed.
lock=deploy/private/.restore.lock
if ! mkdir "$lock"; then
    echo 'Restore lock unavailable; check for an active restore before removing a stale lock' >&2
    exit 1
fi
finish() {
    result=$?
    trap - 0 HUP INT TERM
    if [ "$result" -ne 0 ]; then
        rm -f deploy/private/RESTORED || result=1
    fi
    if ! rm -f "$lock/RESTORED" || ! rmdir "$lock"; then
        rm -f deploy/private/RESTORED || :
        result=1
    fi
    exit "$result"
}
trap finish 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# Even argument, checksum and preflight failures invalidate a previous success.
rm -f deploy/private/RESTORED
if [ "$#" -ne 1 ]; then
    echo 'Usage: sh deploy/restore.sh deploy/private/migration-<timestamp>' >&2
    exit 1
fi
snapshot=$(realpath -- "$1")
case "$snapshot" in
    "$root"/deploy/private/migration-*) ;;
    *) echo 'Snapshot must be inside deploy/private/migration-*' >&2; exit 1 ;;
esac
test -f "$snapshot/COMPLETE" || { echo 'Snapshot is incomplete' >&2; exit 1; }
python3 deploy/preflight.py
dc() {
    docker compose --project-name task-manager --env-file deploy/private/stack.env -f deploy/compose.yml "$@"
}
# Compare only the three expected artifacts; do not follow arbitrary checksum paths.
(cd "$snapshot" && sha256sum database.dump data-counts.txt files.tar) > deploy/private/restore-checksums.txt
cmp "$snapshot/SHA256SUMS" deploy/private/restore-checksums.txt
# Verify archive paths/types before changing any target data. Extract as uid 1000 later.
python3 - "$snapshot/files.tar" <<'PY'
from pathlib import PurePosixPath
import sys
import tarfile
with tarfile.open(sys.argv[1]) as archive:
    for entry in archive:
        path = PurePosixPath(entry.name)
        if path.is_absolute() or '..' in path.parts or not (entry.isfile() or entry.isdir()):
            raise SystemExit('Unsafe file archive entry; restore refused')
PY
running=$(dc --profile serve ps --status running --services)
if printf '%s\n' "$running" | sed -n '/^app$/p; /^caddy$/p' | head -n 1 | grep -q .; then
    echo 'Stop this project app and caddy before restoring; source app must also stay stopped' >&2
    exit 1
fi
tables=$(dc exec -T postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -U tasks -d tasks -c \
    "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_toast%' AND schemaname NOT LIKE 'pg_temp%'")
test "$tables" = 0 || { echo 'Target database is not empty; nothing was restored' >&2; exit 1; }
dc run --rm -T --no-deps --user 1000:1000 storage-init node -e \
    "if(require('node:fs').readdirSync('/data/files').length) { console.error('Target file volume is not empty'); process.exit(1) }"
dc exec -T postgres pg_restore -U tasks -d tasks --no-owner --no-acl --exit-on-error --single-transaction < "$snapshot/database.dump"
dc exec -T postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -U tasks -d tasks < deploy/data-counts.sql > deploy/private/restored-data-counts.txt
cmp "$snapshot/data-counts.txt" deploy/private/restored-data-counts.txt
dc run --rm -T --no-deps --user 1000:1000 storage-init tar --extract --file=- --directory=/data/files --no-same-owner < "$snapshot/files.tar"
printf 'Restored from %s\n' "$snapshot" > "$lock/RESTORED"
mv "$lock/RESTORED" deploy/private/RESTORED
echo 'Restored database and files; table counts match the source snapshot.'
echo 'Application and Caddy have NOT been started. Keep source app stopped through cutover.'
