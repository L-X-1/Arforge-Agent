"""Restore a private backup into a random disposable database and compare rows."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import psycopg2
from psycopg2 import sql
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT
from sqlalchemy.engine import make_url

from arforge.database.backup import _database_args, _find_pg_tool, restore_backup, verify_backup


TARGET_PREFIX = "arforge_restore_drill_"
EVIDENCE_SQL = Path(__file__).resolve().parents[1] / "script" / "postgres-recovery-table-evidence.sql"


def _endpoint(url) -> tuple[str, int]:
    host = (url.host or "").lower()
    if host in {"localhost", "127.0.0.1", "::1"}:
        host = "loopback"
    return host, url.port or 5432


def _load_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def _autocommit(dsn: str):
    connection = psycopg2.connect(dsn)
    connection.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    return connection


def _table_evidence(psql: str, dsn: str, database_label: str) -> dict[str, tuple[int, str]]:
    args, env = _database_args(dsn)
    run = subprocess.run(
        [
            psql, *args, "--no-psqlrc", "--quiet", "--tuples-only", "--no-align",
            "--no-password", "--set", "ON_ERROR_STOP=1", "--file", str(EVIDENCE_SQL),
        ],
        env=env,
        capture_output=True,
        check=False,
    )
    if run.returncode != 0:
        # The native error may contain sensitive values from a custom type.
        raise SystemExit(
            f"table content comparison failed for the {database_label}; "
            "check the configured maintenance role's connection and full-table read permissions"
        )
    result: dict[str, tuple[int, str]] = {}
    try:
        for line in run.stdout.splitlines():
            record = json.loads(line)
            table = bytes.fromhex(record["tableUtf8"]).decode("utf-8")
            rows, digest = record["rows"], record["sha256"]
            if (
                not table or table in result or type(rows) is not int or rows < 0
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
            ):
                raise ValueError("invalid evidence")
            result[table] = rows, digest
    except (KeyError, TypeError, ValueError):
        raise SystemExit("PostgreSQL returned invalid table comparison evidence") from None
    return result


def _archive_digest(archive: Path) -> str:
    digest = hashlib.sha256()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _check_manifest(backup: Path, digest: str, database: str) -> bool:
    manifest = backup.with_name(backup.name + ".json")
    try:
        record = json.loads(manifest.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        # An ad-hoc archive can still be drilled. The dashboard only binds
        # the resulting report if it also sees a matching backup manifest.
        return False
    except (OSError, ValueError):
        raise SystemExit("backup manifest is unreadable or invalid") from None
    if (
        not isinstance(record, dict)
        or record.get("backup") != backup.name
        or record.get("database") != database
        or not isinstance(record.get("sha256"), str)
        or not hmac.compare_digest(record["sha256"].lower().encode("utf-8"), digest.encode("ascii"))
    ):
        raise SystemExit("backup file, source database or SHA-256 does not match the manifest")
    return True


def _restore_evidence(
    psql: str, archive: Path, admin_source_dsn: str, admin_dsn: str, target_dsn: str, target_name: str
) -> tuple[dict[str, tuple[int, str]], dict[str, tuple[int, str]]]:
    with closing(_autocommit(admin_dsn)) as connection:
        with connection.cursor() as cursor:
            cursor.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(target_name)))
    try:
        result = restore_backup(archive, target_dsn, require_confirm=False)
        if not result.success:
            raise RuntimeError(f"restore failed: {result.error}")
        return (
            _table_evidence(psql, admin_source_dsn, "source database"),
            _table_evidence(psql, target_dsn, "temporary restore database"),
        )
    finally:
        with closing(_autocommit(admin_dsn)) as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(target_name))
                )


def _publish_report(directory: Path, report: dict[str, object]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    target = directory / f"postgres-recovery-{stamp}-{secrets.token_hex(6)}.json"
    fd, name = tempfile.mkstemp(prefix=".recovery-", suffix=".tmp", dir=directory)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(report, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    return target


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("backup", type=Path)
    parser.add_argument("--private-env", type=Path, default=Path.home() / ".arforge" / ".env")
    parser.add_argument("--admin-url-env", default="ARFORGE_DB_ADMIN_URL")
    parser.add_argument(
        "--report-directory",
        type=Path,
        help="Publish the drill report here. Defaults to recovery-drills next to the archive.",
    )
    parser.add_argument(
        "--database",
        choices=("main", "multiagent"),
        default="main",
        help="Select which configured source database must match the restored backup.",
    )
    args = parser.parse_args()

    backup = args.backup.expanduser().resolve()
    if not backup.is_file():
        raise SystemExit("backup file not found")

    values = _load_env(args.private_env.expanduser().resolve())
    source_url = values.get("ARFORGE_DB_URL", "")
    if args.database == "multiagent":
        source_url = values.get("ARFORGE_MULTIAGENT_DB_URL", "")
        if not source_url:
            main = make_url(values.get("ARFORGE_DB_URL", ""))
            if main.drivername.split("+", 1)[0] != "postgresql" or not main.database:
                raise SystemExit("ARFORGE_DB_URL must identify a PostgreSQL database")
            source_url = main.set(database=f"{main.database}_ma").render_as_string(
                hide_password=False
            )
    source = make_url(source_url)
    admin_url = (
        os.getenv(args.admin_url_env, "").strip()
        or values.get(args.admin_url_env, "").strip()
    )
    admin = make_url(admin_url)
    if source.drivername.split("+", 1)[0] != "postgresql" or not source.database:
        raise SystemExit("ARFORGE_DB_URL must identify a PostgreSQL database")
    if admin.drivername.split("+", 1)[0] != "postgresql":
        raise SystemExit(f"{args.admin_url_env} must identify PostgreSQL")
    if _endpoint(source) != _endpoint(admin):
        raise SystemExit("source and administrative URLs must target the same PostgreSQL server")
    psql = _find_pg_tool("psql")
    if not psql or not EVIDENCE_SQL.is_file():
        raise SystemExit("psql and the Arforge PostgreSQL recovery comparison script are required")

    target_name = TARGET_PREFIX + secrets.token_hex(5)
    if not target_name.startswith(TARGET_PREFIX):
        raise SystemExit("invalid temporary database name")
    admin_dsn = admin.set(database=admin.database or "postgres").render_as_string(hide_password=False)
    # The application URL selects the source. The maintenance role must see
    # all rows, including those hidden from the application by row security.
    admin_source_dsn = admin.set(database=source.database).render_as_string(hide_password=False)
    target_dsn = admin.set(database=target_name).render_as_string(hide_password=False)
    started = datetime.now(timezone.utc)
    # Verify and restore the same private copy. The selected file can be
    # rotated separately while a drill is running.
    with tempfile.TemporaryDirectory(prefix="arforge-recovery-archive-") as folder:
        archive = Path(folder) / backup.name
        shutil.copyfile(backup, archive)
        digest = _archive_digest(archive)
        checksum_verified = _check_manifest(backup, digest, source.database)
        verified = verify_backup(archive)
        if not verified.success:
            raise SystemExit(f"backup verification failed: {verified.error}")
        source_evidence, target_evidence = _restore_evidence(
            psql, archive, admin_source_dsn, admin_dsn, target_dsn, target_name
        )
    tables = sorted(source_evidence.keys() | target_evidence.keys())
    source_counts = {table: evidence[0] for table, evidence in source_evidence.items()}
    target_counts = {table: evidence[0] for table, evidence in target_evidence.items()}
    differences = {
        key: {"source": source_counts.get(key), "restored": target_counts.get(key)}
        for key in tables
        if source_counts.get(key) != target_counts.get(key)
    }
    content_differences = [
        table for table in tables if source_evidence.get(table) != target_evidence.get(table)
    ]
    report = {
        "formatVersion": 2,
        "product": "Arforge",
        "startedAtUtc": started.isoformat(),
        "completedAtUtc": datetime.now(timezone.utc).isoformat(),
        "backupFile": backup.name,
        "backupSha256": digest,
        "sourceDatabase": source.database,
        "sourceTableCounts": source_counts,
        "restoredTableCounts": target_counts,
        "rowContent": {
            "algorithm": "postgres-ordered-row-sha256-v1",
            "scope": "live-source",
            "comparedTables": len(tables),
            "differentTables": content_differences,
        },
        "mismatchCount": len(content_differences),
        "temporaryDatabaseRemoved": True,
        "passed": not content_differences,
    }
    if checksum_verified:
        report["checksumVerified"] = True
    directory = args.report_directory or backup.parent / "recovery-drills"
    report_path = _publish_report(directory.expanduser().resolve(), report)
    # Preserve the console contract used by maintenance and audit scripts.
    print(json.dumps({
        "source_database": source.database,
        "temporary_database_prefix_valid": True,
        "backup": str(backup),
        "backup_catalog_verified": True,
        "restored_table_count": len(target_counts),
        "exact_row_count_match": not differences,
        "row_count_differences": differences,
        "exact_row_content_match": not content_differences,
        "row_content_differences": content_differences,
        "passed": not content_differences,
        "temporary_database_removed": True,
        "report": str(report_path),
    }, ensure_ascii=False, indent=2))
    return 1 if content_differences else 0


if __name__ == "__main__":
    raise SystemExit(main())
