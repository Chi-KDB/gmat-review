import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INBOX = ROOT / "Inbox"
EXAMPLES = ROOT / "examples" / "screenshots"
DEFAULT_DB = ROOT / "data" / "review.sqlite3"


class AppError(Exception):
    def __init__(self, message, status=422, **details):
        super().__init__(message)
        self.status = status
        self.details = details


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def new_id(prefix):
    return f"{prefix}_{uuid4().hex}"


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def loads(value):
    return json.loads(value)


def one(conn, sql, parameters=(), message="找不到该记录。"):
    row = conn.execute(sql, parameters).fetchone()
    if row is None:
        raise AppError(message, 404)
    return row


class Database:
    def __init__(self, path=None):
        self.path = Path(path or os.environ.get("GMAT_DB") or DEFAULT_DB).expanduser().resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect(write=None) as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))

    @contextmanager
    def connect(self, *, write=False):
        conn = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            if write is not None:
                conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()
