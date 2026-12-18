import re

from .db import AppError, dumps, loads, one, stamp
from .draft_data import ERRORS, SELF_TAGS, SUBJECTS, choice, integer, list_value, object_value, review_data, string
from .verbal_index import attach_mechanisms


QUESTION_WITH_MATERIAL = """
    SELECT q.*, m.body AS material_body
    FROM questions q LEFT JOIN materials m ON q.material_id = m.id
    WHERE q.id = ?
"""
SUMMARY_SELECT = """
    SELECT q.id, q.sample, q.subject, q.type, q.front_json, q.review_json, q.created_at, m.body,
           COUNT(a.id) AS attempt_count, SUM(a.is_correct) AS correct_count, MAX(a.submitted_at) AS last_at
    FROM questions q LEFT JOIN attempts a ON a.question_id = q.id
    LEFT JOIN materials m ON q.material_id = m.id
"""
LIBRARY_READ_ONLY = ("officialExplanation", "agentSuggestion")
ATTEMPT_ID = re.compile(r"[A-Za-z0-9_-]{8,100}\Z")


def dataset(scope):
    return int(choice(scope, ("personal", "sample"), "题库") == "sample")


def publishable_front(question, front):
    # This projection is the sole response used to prepare a practice card.
    figures = []
    for item in front["figures"]:
        if item["kind"] == "image":
            figures.append({"kind": "image", "src": f"/api/figures/{item['assetId']}", "alt": item["alt"]})
        else:
            figures.append({"kind": "table", "title": item["title"], "headers": item["headers"], "rows": item["rows"]})
    material = {"id": question["material_id"], "text": question["material_body"]} if question["material_id"] else None
    return {
        "id": question["id"], "stem": front["stem"], "material": material, "figures": figures,
        "options": [{"id": item["id"], "text": item["text"]} for item in front["options"]],
    }


def attempt_record(row):
    return {
        "id": row["id"], "questionId": row["question_id"], "selectedOptionId": row["selected_id"],
        "correctOptionId": row["correct_id"], "correct": bool(row["is_correct"]),
        "elapsedMs": row["elapsed_ms"], "submittedAt": row["submitted_at"], "tags": loads(row["tags_json"]),
    }


def history(conn, question_id):
    return [attempt_record(row) for row in conn.execute(
        "SELECT * FROM attempts WHERE question_id = ? ORDER BY submitted_at DESC, rowid DESC",
        (question_id,),
    )]


def activity(conn, sample):
    # Scheduling and analytics deliberately exclude both selected and correct option IDs.
    result = {}
    sql = """SELECT a.question_id, a.elapsed_ms, a.submitted_at, a.tags_json, a.is_correct
             FROM attempts a JOIN questions q ON q.id = a.question_id WHERE q.sample = ?
             ORDER BY a.submitted_at DESC, a.rowid DESC"""
    for row in conn.execute(sql, (sample,)):
        result.setdefault(row["question_id"], []).append({
            "elapsedMs": row["elapsed_ms"], "correct": bool(row["is_correct"]),
            "submittedAt": row["submitted_at"], "tags": loads(row["tags_json"]),
        })
    return result


def summary(row, *, searchable=False):
    notes = loads(row["review_json"])
    front = loads(row["front_json"])
    extra = {}
    if searchable:
        extra["searchText"] = "\n".join([
            front["stem"], row["body"] or "", *(o["text"] for o in front["options"]),
            notes["source"],
        ])
    return {
        **extra, "id": row["id"], "sample": bool(row["sample"]), "subject": row["subject"], "type": row["type"],
        # The library needs the exact prompt, often at the end of a long argument.
        # Keep it separate from the passage and options in the free-text index.
        "stem": front["stem"] if searchable else front["stem"][:280],
        "createdAt": row["created_at"], "lastAt": row["last_at"],
        "attemptCount": row["attempt_count"], "correctCount": row["correct_count"] or 0,
        "topic": notes["topic"], "primaryError": notes["primaryError"], "secondaryErrors": notes["secondaryErrors"],
    }


def review_panel(conn, question, *, practice=False):
    records = history(conn, question["id"])
    notes = loads(question["review_json"])
    if not practice:
        notes = {key: value for key, value in notes.items() if key not in LIBRARY_READ_ONLY}
    return {
        "questionId": question["id"], "subject": question["subject"], "type": question["type"],
        "review": notes, "reviewVersion": question["review_version"],
        "history": records, "attemptCount": len(records), "correctCount": sum(item["correct"] for item in records),
    }


class Cards:
    def __init__(self, db):
        self.db = db

    def front(self, question_id):
        with self.db.connect() as conn:
            row = one(conn, QUESTION_WITH_MATERIAL, (question_id,), "找不到已发布的卡片。")
            return publishable_front(row, loads(row["front_json"]))

    def figure(self, asset_id):
        with self.db.connect() as conn:
            return one(conn, """SELECT content FROM figures f
                WHERE id = ? AND EXISTS (SELECT 1 FROM question_figures qf WHERE qf.figure_id = f.id)""",
                (asset_id,), "找不到已审核的图表。")["content"]

    def dashboard(self, scope):
        sample = dataset(scope)
        with self.db.connect() as conn:
            rows = [summary(row) for row in conn.execute(
                SUMMARY_SELECT + " WHERE q.sample = ? GROUP BY q.id ORDER BY q.created_at DESC, q.rowid DESC", (sample,)
            )]
            pending = conn.execute("""
                SELECT COUNT(*) FROM imports i WHERE i.sample = ? AND (
                    i.status IN ('pending','processing','failed') OR EXISTS (
                        SELECT 1 FROM draft_sources ds JOIN drafts d ON ds.draft_id = d.id
                        WHERE ds.import_id = i.id AND d.status = 'review'
                          AND coalesce(json_extract(d.data_json, '$.format'), '') NOT IN ('multi','blanks')
                    )
                )""", (sample,)).fetchone()[0]
            records = activity(conn, sample)
        candidates = []
        for row in rows:
            attempts = records.get(row["id"], [])
            candidates.append({
                "id": row["id"], "subject": row["subject"], "type": row["type"],
                "history": attempts, "last": attempts[0] if attempts else None,
            })
        return {
            "candidates": candidates, "questionCount": len(rows), "attemptCount": sum(row["attemptCount"] for row in rows),
            "correctCount": sum(row["correctCount"] for row in rows), "pendingCount": pending,
            "subjects": {subject: sum(row["subject"] == subject for row in rows) for subject in SUBJECTS},
            "newCards": rows[:5],
            "recentCards": sorted((row for row in rows if row["lastAt"]), key=lambda row: row["lastAt"], reverse=True)[:5],
        }

    def library(self, scope, subject="", topic="", error="", *, searchable=False, include_activity=False):
        sample = dataset(scope)
        subject = choice(subject, SUBJECTS, "科目", blank=True)
        topic = string(topic, "知识点", 200).casefold()
        error = choice(error, ERRORS, "错因", blank=True)
        params = (sample, subject) if subject else (sample,)
        sql = SUMMARY_SELECT + " WHERE q.sample = ?" + (" AND q.subject = ?" if subject else "")
        with self.db.connect() as conn:
            items = [summary(row, searchable=searchable) for row in conn.execute(
                sql + " GROUP BY q.id ORDER BY q.created_at DESC, q.rowid DESC", params)]
            if include_activity:
                records = activity(conn, sample)
                for item in items:
                    item["history"] = records.get(item["id"], [])
        if searchable and not sample:
            attach_mechanisms(self.db.path, items)
        return [row for row in items if (not topic or topic in row["topic"].casefold()) and (
            not error or error == row["primaryError"] or error in row["secondaryErrors"]
        )]

    def queue(self, scope, subject="", *, include_rc=False, include_subjects=False):
        sample = dataset(scope)
        choice(subject, SUBJECTS, "科目", blank=True)
        with self.db.connect() as conn:
            rows = conn.execute(
                """SELECT q.id, q.type, q.subject FROM questions q LEFT JOIN attempts a ON q.id = a.question_id
                   WHERE q.sample = ? AND (? = '' OR q.subject = ?)
                   GROUP BY q.id ORDER BY MAX(a.submitted_at), q.created_at DESC, q.rowid DESC""",
                (sample, subject, subject),
            ).fetchall()
        result = {"ids": [row["id"] for row in rows]}
        if include_subjects:
            result["subjects"] = {row["id"]: row["subject"] for row in rows}
        if include_rc:
            result["rcIds"] = [row["id"] for row in rows if row["type"].casefold() == "rc"]
        return result

    def explanation(self, question_id):
        with self.db.connect() as conn:
            row = one(conn, """SELECT answer_json, review_json FROM questions q WHERE id = ?
                          AND EXISTS (SELECT 1 FROM attempts a WHERE a.question_id = q.id)""",
                      (question_id,), "完成一次作答后可查看解析。")
            notes = loads(row["review_json"])
            return {"answer": loads(row["answer_json"]), **{key: notes[key] for key in LIBRARY_READ_ONLY}}

    def notes(self, question_id):
        with self.db.connect() as conn:
            row = one(conn, "SELECT * FROM questions WHERE id = ?", (question_id,))
            return review_panel(conn, row)

    def save_notes(self, question_id, payload):
        payload = object_value(payload, "复盘保存请求")
        version = integer(payload.get("version"), "复盘版本", 1, 2**31)
        fields = object_value(payload.get("review"), "复盘")
        with self.db.connect(write=True) as conn:
            row = one(conn, "SELECT * FROM questions WHERE id = ?", (question_id,))
            if row["review_version"] != version:
                raise AppError("复盘已在其他页面修改。请重载当前记录后再保存。", 409)
            updated = review_data({
                **loads(row["review_json"]),
                **{key: value for key, value in fields.items() if key not in LIBRARY_READ_ONLY},
            })
            conn.execute(
                "UPDATE questions SET review_json = ?, review_version = review_version + 1, updated_at = ? WHERE id = ?",
                (dumps(updated), stamp(), question_id),
            )
            return review_panel(conn, one(conn, "SELECT * FROM questions WHERE id = ?", (question_id,)))

    def submit(self, question_id, payload):
        payload = object_value(payload, "提交请求")
        attempt_id = string(payload.get("attemptId"), "尝试 ID", 100)
        if not ATTEMPT_ID.fullmatch(attempt_id):
            raise AppError("尝试 ID 格式无效。")
        selected = string(payload.get("optionId"), "选项 ID", 10)
        elapsed = integer(payload.get("elapsedMs"), "答题用时", 0, 86_400_000)
        with self.db.connect(write=True) as conn:
            question = one(conn, "SELECT * FROM questions WHERE id = ?", (question_id,), "找不到已发布的卡片。")
            answer = loads(question["answer_json"])
            attempt = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
            if attempt is None:
                front = loads(question["front_json"])
                if selected not in {item["id"] for item in front["options"]}:
                    raise AppError("请选择此题的一个选项。")
                correct = answer["optionId"]
                conn.execute(
                    """INSERT INTO attempts (id, question_id, selected_id, correct_id, is_correct, elapsed_ms, submitted_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (attempt_id, question_id, selected, correct, int(selected == correct), elapsed, stamp()),
                )
                attempt = one(conn, "SELECT * FROM attempts WHERE id = ?", (attempt_id,))
            elif attempt["question_id"] != question_id or attempt["selected_id"] != selected:
                raise AppError("此尝试 ID 已提交过其他选择。", 409)
            return {
                "attempt": attempt_record(attempt), "answer": answer,
                **review_panel(conn, question, practice=True),
            }

    def rate(self, attempt_id, payload):
        payload = object_value(payload, "自评")
        tags = list(dict.fromkeys(
            choice(tag, SELF_TAGS, "自评标签") for tag in list_value(payload.get("tags"), "自评标签", len(SELF_TAGS))
        ))
        with self.db.connect(write=True) as conn:
            changed = conn.execute("UPDATE attempts SET tags_json = ? WHERE id = ?", (dumps(tags), attempt_id))
            if not changed.rowcount:
                raise AppError("找不到该次复习。", 404)
            return attempt_record(one(conn, "SELECT * FROM attempts WHERE id = ?", (attempt_id,)))
