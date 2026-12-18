"""Durable, single-consumer generation jobs, separate from grading and personal notes."""
import logging
import threading
import time

from . import antigravity
from .db import AppError, dumps, loads, new_id, one, stamp
from .draft_data import boolean


def enabled(conn):
    row = conn.execute("SELECT value FROM settings WHERE key = 'antigravity'").fetchone()
    return bool(row and row["value"] == "on")


def enqueue(conn, question_id):
    # Idempotent while pending, including across multiple tabs and servers.
    conn.execute("""
        INSERT INTO ai_reviews(question_id, status, updated_at) VALUES (?, 'queued', ?)
        ON CONFLICT(question_id) DO UPDATE SET status = 'queued', error = '', updated_at = excluded.updated_at
        WHERE status NOT IN ('queued','running')""", (question_id, stamp()))


def published(conn, question_id, previous, sample):
    if previous:
        # A worker still in flight must never attach a solution to a revised question.
        if not conn.execute("DELETE FROM ai_reviews WHERE question_id = ?", (question_id,)).rowcount:
            return
    if not sample and enabled(conn):
        enqueue(conn, question_id)


def config(conn):
    return {"enabled": enabled(conn), "available": bool(antigravity.executable()), "model": antigravity.MODEL}


class AIReviews:
    def __init__(self, db):
        self.db = db
        self.wake = threading.Event()
        self.stopping = threading.Event()

    def settings(self, payload=None):
        with self.db.connect(write=payload is not None) as conn:
            if payload is not None:
                turn_on = boolean(payload.get("enabled"), "启用 Antigravity")
                if turn_on and not antigravity.executable():
                    raise AppError("找不到 Antigravity CLI，请先安装 agy。")
                conn.execute("""INSERT INTO settings VALUES ('antigravity', ?)
                                ON CONFLICT(key) DO UPDATE SET value = excluded.value""",
                             ("on" if turn_on else "off",))
                if not turn_on:
                    conn.execute("""UPDATE ai_reviews SET status = 'failed', token = NULL, started = NULL,
                                    error = '已关闭 Antigravity，任务已取消。', updated_at = ?
                                    WHERE status IN ('queued', 'running')""", (stamp(),))
            return config(conn)

    def card(self, question_id, *, generate=False):
        with self.db.connect(write=generate) as conn:
            one(conn, "SELECT 1 FROM attempts WHERE question_id = ? LIMIT 1", (question_id,),
                "完成一次作答后可查看 AI 解析。")
            info = config(conn)
            if generate:
                if not info["enabled"] or not info["available"]:
                    raise AppError("请先在导入记录启用 Antigravity 并确认 agy 已安装。", 409)
                enqueue(conn, question_id)
            row = conn.execute("SELECT * FROM ai_reviews WHERE question_id = ?", (question_id,)).fetchone()
            return {**info, "status": row["status"] if row else "none",
                    "model": row["model"] if row and row["model"] else info["model"],
                    "review": loads(row["result_json"]) if row and row["result_json"] else None,
                    "error": row["error"] if row else "", "updatedAt": row["updated_at"] if row else ""}

    def _claim(self):
        # Idle checks take a read lock only. The write transaction rechecks all
        # conditions. Release it before launching agy, even for large RC sets.
        stale = time.time() - antigravity.TIMEOUT - 45
        with self.db.connect() as conn:
            if not enabled(conn) or not conn.execute(
                    "SELECT 1 FROM ai_reviews WHERE status IN ('queued','running') LIMIT 1").fetchone():
                return
        with self.db.connect(write=True) as conn:
            if not enabled(conn):
                return
            conn.execute("""UPDATE ai_reviews SET status = 'failed', error = '上次生成中断，请重试。',
                            started = NULL, token = NULL, updated_at = ?
                            WHERE status = 'running' AND started < ?""", (stamp(), stale))
            if conn.execute("SELECT 1 FROM ai_reviews WHERE status = 'running'").fetchone():
                return
            row = conn.execute("""SELECT question_id FROM ai_reviews WHERE status = 'queued'
                                  ORDER BY updated_at, rowid LIMIT 1""").fetchone()
            if not row:
                return
            token = new_id("ai")
            conn.execute("""UPDATE ai_reviews SET status = 'running', token = ?, started = ?, updated_at = ?
                            WHERE question_id = ?""", (token, time.time(), stamp(), row["question_id"]))
            return row["question_id"], token

    def _input(self, key, token):
        # Deliberate allowlist. No note, source path, evidence text, original
        # screenshot, attempt, or user's choice goes into the explanation prompt.
        with self.db.connect() as conn:
            row = one(conn, """SELECT q.subject, q.type, q.front_json, q.answer_json, m.body
                               FROM questions q JOIN ai_reviews a ON a.question_id = q.id
                               LEFT JOIN materials m ON m.id = q.material_id
                               WHERE q.id = ? AND a.token = ?""", (key, token))
            front = loads(row["front_json"])
            figures, images = [], []
            for fig in front["figures"]:
                if fig["kind"] == "image":
                    image = one(conn, """SELECT f.content FROM figures f JOIN question_figures qf
                                         ON qf.figure_id = f.id WHERE f.id = ? AND qf.question_id = ?""",
                                (fig["assetId"], key))
                    name = f"figure-{len(images) + 1}.png"
                    images.append((name, image["content"]))
                    figures.append({"file": name, "alt": fig["alt"]})
                else:
                    figures.append(fig)
            return ({"subject": row["subject"], "type": row["type"], "stem": front["stem"],
                     "material": row["body"] or "", "options": front["options"], "figures": figures,
                     "correctOptionId": loads(row["answer_json"])["optionId"]}, images)

    def process_next(self):
        job = self._claim()
        if not job:
            return False
        key, token = job
        try:
            result = antigravity.explain(*self._input(key, token))
            error = ""
        except antigravity.GenerationError as exc:
            error = str(exc)
        except Exception:
            # Never persist raw provider diagnostics, which may contain user data.
            error = "生成中断，请重试。"
        with self.db.connect(write=True) as conn:
            if error:
                conn.execute("""UPDATE ai_reviews SET status = 'failed', error = ?, token = NULL,
                                started = NULL, updated_at = ? WHERE question_id = ? AND token = ?""",
                             (error, stamp(), key, token))
            else:
                conn.execute("""UPDATE ai_reviews SET status = 'ready', model = ?, result_json = ?,
                                token = NULL, started = NULL, updated_at = ? WHERE question_id = ? AND token = ?""",
                             (antigravity.MODEL, dumps(result), stamp(), key, token))
        return True

    def run(self):
        while not self.stopping.is_set():
            self.wake.clear()
            try:
                if self.process_next():
                    continue
            except Exception:
                logging.exception("Could not process local review queue")
            self.wake.wait(8)  # Pick up imports from the CLI too.

    def close(self):
        self.stopping.set()
        self.wake.set()
