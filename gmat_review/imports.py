import csv
import hashlib
import os
import time
from pathlib import Path

from . import ai_reviews, antigravity
from .db import AppError, DEFAULT_INBOX, EXAMPLES, dumps, loads, new_id, one, stamp
from .draft_data import SUBJECTS, choice, draft_data, front_issues, string
from .drafts import create_draft, duplicate_matches, publish_draft, refresh_import_status, source_files, stored_crop
from .external import enrich
from .ocr import IMAGE_TYPES, MAX_BYTES, OCR_TIMEOUT, Recognition, recognize


JOB_LEASE = OCR_TIMEOUT + antigravity.TIMEOUT + 60


def save_recognition(conn, import_id, result):
    """Save crops, OCR drafts and any automatic publications in one transaction."""
    previous = list(conn.execute(
        """SELECT d.*, (SELECT COUNT(*) FROM draft_sources s WHERE s.draft_id = d.id) AS source_count
           FROM drafts d JOIN draft_sources ds ON ds.draft_id = d.id
           WHERE ds.import_id = ? ORDER BY d.rowid""", (import_id,),
    ))
    # Retrying may improve an untouched OCR result. Never overwrite edits,
    # proposals or a published card, or guess which subquestion was replaced.
    if previous and len(previous) != len(result.drafts):
        return
    for index, extracted in enumerate(result.drafts):
        old = previous[index] if previous else None
        if old and (old["origin"] not in ("ocr", "ocr_auto") or old["status"] != "review"
                    or old["version"] != 1 or old["source_count"] != 1 or old["proposal_json"]):
            continue
        data = draft_data(extracted)
        crop = result.crops.get(index)
        if crop:
            data["expectsFigure"] = True
            try:
                alt = string(crop.get("alt", ""), "题图说明", 500)
                asset = stored_crop(conn, [import_id], {**crop, "importId": import_id})
                data["front"]["figures"].append({"kind": "image", "assetId": asset["assetId"], "alt": alt})
            except AppError:
                # Keep the text and let the learner recover the figure from the original.
                data["checks"].append({"note": "请重新裁出题图并保留单位和图例。", "resolved": False})
        answer = data["answer"]
        trusted = answer["kind"] in ("screenshot", "official") and bool(answer["optionId"] and answer["evidence"])
        data["confirmed"] = {
            "front": index in result.verified_fronts or index in result.automatic,
            "answer": trusted and (data["confirmed"]["answer"] or index in result.automatic),
        }
        ready = index in result.automatic and not front_issues(data)
        origin = "ocr_auto" if ready else "ocr"
        if old:
            if not ready and data == loads(old["data_json"]):
                continue
            draft_id, version = old["id"], old["version"] + 1
            conn.execute(
                """UPDATE drafts SET data_json = ?, origin = ?, version = ?, updated_at = ?
                   WHERE id = ?""", (dumps(data), origin, version, stamp(), draft_id),
            )
        else:
            draft_id, version = create_draft(conn, data, [import_id], origin), 1
        if ready:
            publish_draft(conn, draft_id, {"version": version}, automatic=True)


def import_info(conn, row):
    links = conn.execute(
        """SELECT d.id, d.status, d.question_id, d.data_json, d.initial_front_json, a.status AS ai_status
           FROM draft_sources ds JOIN drafts d ON ds.draft_id = d.id
           LEFT JOIN ai_reviews a ON a.question_id = d.question_id
           WHERE ds.import_id = ? ORDER BY d.created_at, d.rowid""", (row["id"],)
    )
    drafts, subjects = [], set()
    for link in links:
        data = loads(link["data_json"])
        if data["subject"]:
            subjects.add(data["subject"])
        issues = front_issues(data)[:1] if link["status"] == "review" else []
        if link["status"] == "review" and not issues:
            matches = duplicate_matches(conn, link, data, row["sample"])
            if any(match["sameFront"] and not match["exact"] for match in matches):
                issues = ["疑似重复，题面相同但答案不同，请核实原图反馈。"]
            elif matches and matches[0]["differences"] == ["optionOrder"]:
                issues = ["疑似重复，选项顺序不同，请核对正确选项的内容。"]
            elif matches:
                issues = ["疑似重复，请与已有题目核对后关联或保留为新题。"]
        drafts.append({"id": link["id"], "status": link["status"], "questionId": link["question_id"],
                       "format": data["format"], "issues": issues, "aiStatus": link["ai_status"] or "none"})
    return {
        "id": row["id"], "name": Path(row["path"]).name, "path": row["path"],
        "subject": next(iter(subjects)) if len(subjects) == 1 else row["subject"],
        "sample": bool(row["sample"]), "status": row["status"],
        "sha256": row["current_sha"], "scanCount": row["scan_count"], "engine": row["engine"],
        "error": row["error"], "updatedAt": row["updated_at"],
        "canRetry": row["job_started"] is None or row["job_started"] < time.time() - JOB_LEASE,
        "drafts": drafts,
    }


def image_file(path):
    try:
        with path.open("rb") as handle:
            content = handle.read(MAX_BYTES + 1)
    except OSError as error:
        raise AppError(f"无法读取 {path.name}。请检查文件权限。") from error
    return path.name, content


def image_metadata(name, content):
    name = string(name, "文件名", 255)
    if name != Path(name).name or "\\" in name:
        raise AppError("请提交有效的截图文件名。")
    mime = IMAGE_TYPES.get(Path(name).suffix.lower())
    if not mime:
        raise AppError("支持 PNG、JPEG 和 WebP 截图。")
    if len(content) > MAX_BYTES:
        raise AppError(f"{name} 超过 24 MiB。请压缩或分图。")
    return hashlib.sha256(content).hexdigest(), mime


class Imports:
    def __init__(self, db):
        self.db = db

    def inbox(self):
        with self.db.connect() as conn:
            row = conn.execute("SELECT value FROM settings WHERE key = 'inbox'").fetchone()
        return Path(row["value"]) if row else DEFAULT_INBOX

    def set_inbox(self, value):
        text = string(value, "Inbox 路径", 4_096)
        path = Path(text).expanduser() if text else DEFAULT_INBOX
        if not path.is_absolute():
            raise AppError("请输入本机绝对路径，或使用 ~ 开头的路径。")
        try:
            path = path.resolve(strict=True)
        except (OSError, RuntimeError) as error:
            raise AppError("找不到该目录，或没有读取权限。") from error
        if not path.is_dir():
            raise AppError("Inbox 路径须指向目录。")
        with self.db.connect(write=True) as conn:
            conn.execute("INSERT INTO settings VALUES ('inbox', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (str(path),))
        return {"inbox": str(path)}

    def info(self, import_id):
        with self.db.connect() as conn:
            row = one(conn, "SELECT * FROM imports WHERE id = ?", (import_id,), "找不到导入记录。")
            return {**import_info(conn, row), "rawText": row["raw_text"], "files": source_files(conn, import_id)}

    def all(self):
        with self.db.connect() as conn:
            return [import_info(conn, row) for row in conn.execute(
                """SELECT id, path, current_sha, subject, sample, status, scan_count, engine,
                          error, updated_at, job_started FROM imports
                   ORDER BY created_at DESC, rowid DESC"""
            )]

    def raw_file(self, import_id, sha):
        with self.db.connect() as conn:
            row = one(conn, "SELECT mime, content FROM source_files WHERE import_id = ? AND sha = ?", (import_id, sha))
            return row["mime"], row["content"]

    def _enqueue(self, path, subject, sample):
        name, content = image_file(path)
        return self._enqueue_image(name, content, subject, sample, str(path))

    def _enqueue_image(self, name, content, subject, sample, path=None):
        name = string(name, "文件名", 255)
        sha, mime = image_metadata(name, content)
        with self.db.connect(write=True) as conn:
            existing = conn.execute("SELECT import_id FROM source_files WHERE sha = ?", (sha,)).fetchone()
            if existing:
                import_id = existing["import_id"]
                conn.execute("UPDATE imports SET scan_count = scan_count + 1 WHERE id = ?", (import_id,))
                return import_id, True
            import_id = new_id("imp")
            now = stamp()
            conn.execute(
                """INSERT INTO imports (id, path, current_sha, subject, sample, status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)""",
                (import_id, path or f"浏览器上传/{name}", sha, subject, int(sample), now, now),
            )
            conn.execute("INSERT INTO source_files VALUES (?, ?, ?, ?, ?, ?)", (sha, import_id, name, mime, content, now))
            return import_id, False

    def upload(self, name, content, subject="", *, sample=False):
        subject = choice(subject, SUBJECTS, "科目", blank=True)
        import_id, duplicate = self._enqueue_image(name, content, subject, sample)
        self._run_job(import_id, automatic=True)
        return import_id, duplicate

    def scan(self, directory=None, *, sample=False):
        root = Path(directory).expanduser().resolve() if directory else EXAMPLES if sample else self.inbox()
        if not root.is_dir():
            raise AppError(f"找不到 Inbox 目录：{root}")
        candidates, errors = [], []
        subjects = {subject.casefold(): subject for subject in SUBJECTS}
        try:
            entries = sorted(root.iterdir())
        except OSError as error:
            raise AppError("无法读取 Inbox。请检查 macOS 的文件访问权限。") from error
        for path in entries:
            try:
                if path.is_symlink():
                    continue
                if path.is_dir() and path.name.casefold() in subjects:
                    candidates.extend((child, subjects[path.name.casefold()]) for child in sorted(path.iterdir()))
                else:
                    candidates.append((path, subjects.get(root.name.casefold(), "")))
            except OSError:
                errors.append({"path": str(path), "error": "无法读取该科目目录。"})
        pending = {}
        scanned = []
        for path, subject in candidates:
            try:
                if path.suffix.lower() not in IMAGE_TYPES or path.is_symlink() or not path.is_file():
                    continue
                import_id, duplicate = self._enqueue(path, subject, sample)
                pending[import_id] = None
                scanned.append((path, import_id, duplicate))
            except (AppError, OSError) as error:
                errors.append({"path": str(path), "error": str(error)})
        for import_id in pending:
            self._run_job(import_id, automatic=True)
        items = []
        for path, import_id, duplicate in scanned:
            with self.db.connect() as conn:
                row = one(conn, "SELECT * FROM imports WHERE id = ?", (import_id,))
                result = import_info(conn, row)
            items.append({
                **result, "scannedPath": str(path),
                "status": "duplicate" if duplicate else result["status"],
                "existingStatus": result["status"] if duplicate else None,
            })
        return {"directory": str(root), "items": items, "errors": errors}

    def _run_job(self, import_id, *, automatic=False, replacement=None):
        with self.db.connect(write=True) as conn:
            row = one(conn, "SELECT * FROM imports WHERE id = ?", (import_id,))
            started = row["job_started"]
            running = started is not None and started >= time.time() - JOB_LEASE
            if automatic and (running or row["status"] not in ("pending", "processing")):
                return
            if running:
                raise AppError("这张截图正在识别。请稍后再试。", 409)
            sha = row["current_sha"]
            if replacement is None:
                content = one(conn, "SELECT content FROM source_files WHERE sha = ?", (sha,))["content"]
            else:
                name, content = replacement
                sha, mime = image_metadata(name, content)
                known = conn.execute("SELECT import_id FROM source_files WHERE sha = ?", (sha,)).fetchone()
                if known and known["import_id"] != import_id:
                    raise AppError("替换图已属于另一条导入记录。", 409, existingImportId=known["import_id"])
                conn.execute("INSERT OR IGNORE INTO source_files VALUES (?, ?, ?, ?, ?, ?)", (sha, import_id, name, mime, content, stamp()))
            token = new_id("ocr")
            conn.execute(
                "UPDATE imports SET status = 'processing', current_sha = ?, job_started = ?, job_token = ?, updated_at = ? WHERE id = ?",
                (sha, time.time(), token, stamp(), import_id),
            )
        raw = row["raw_text"] if sha == row["current_sha"] else ""
        try:
            result = recognize(content, row["subject"], assess_automatic=True)
            raw = result.raw_text
            if not result.drafts:
                raise AppError("未找到可识别的题面，请换图重试。")
            engine = "Tesseract · eng"
            # Do not share a screenshot if its draft can't be replaced. Re-check
            # the opt-in after local OCR, before any call to the CLI.
            with self.db.connect() as conn:
                use_ai = not row["sample"] and ai_reviews.enabled(conn) and not conn.execute(
                    """SELECT 1 FROM draft_sources ds JOIN drafts d ON d.id = ds.draft_id
                       WHERE ds.import_id = ? AND (d.status != 'review' OR d.origin NOT IN ('ocr', 'ocr_auto')
                       OR d.version != 1 OR d.proposal_json IS NOT NULL OR
                       (SELECT COUNT(*) FROM draft_sources WHERE draft_id = d.id) > 1)""", (import_id,)
                ).fetchone()
            try:
                supplemented = enrich(content, result, use_antigravity=use_ai)
                if supplemented is not result:
                    engine += " + " + ("外部识别" if os.getenv("GMAT_OCR_URL", "").strip() else "Antigravity")
                    result = supplemented
            except antigravity.GenerationError as failure:
                # Keep the local draft editable and the import retryable.
                engine += " · 补识别未完成。" + str(failure)
            self._finish_job(import_id, token, result, engine=engine)
            return
        except AppError as failure:
            error = str(failure)
        except (csv.Error, KeyError, TypeError, ValueError, OSError):
            error = "无法解析这张截图的识别结果，请重试或换图。"
        # Validation can also fail after writing the first subquestion. Its
        # transaction rolls back before we release this job and resume the batch.
        self._finish_job(import_id, token, Recognition(raw, []), error)

    def _finish_job(self, import_id, token, result, error="", engine="Tesseract · eng"):
        with self.db.connect(write=True) as conn:
            changed = conn.execute(
                """UPDATE imports SET raw_text = ?, engine = ?, error = ?, job_started = NULL, job_token = NULL
                   WHERE id = ? AND job_token = ?""",
                (result.raw_text, engine, error, import_id, token),
            )
            if not changed.rowcount:
                return
            if result.drafts:
                save_recognition(conn, import_id, result)
            refresh_import_status(conn, import_id)

    def retry(self, import_id, replacement=None):
        self._run_job(import_id, replacement=replacement)
        return self.info(import_id)
