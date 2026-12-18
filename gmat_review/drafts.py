import hashlib

from . import ai_reviews
from .db import AppError, dumps, loads, new_id, one, stamp
from .draft_data import blank_draft, boolean, choice, compare_fronts, draft_data, front_issues, integer, list_value, object_value, string
from .ocr import crop_image, infer_labels


def refresh_import_status(conn, import_id):
    source = one(conn, "SELECT status, error, job_token FROM imports WHERE id = ?", (import_id,))
    if source["job_token"]:
        return
    states = {row["status"] for row in conn.execute(
        """SELECT d.status FROM drafts d JOIN draft_sources ds ON ds.draft_id = d.id
           WHERE ds.import_id = ?""", (import_id,)
    )}
    if states:
        status = next(state for state in ("review", "published", "duplicate") if state in states)
    else:
        status = "failed" if source["error"] else "pending"
    conn.execute("UPDATE imports SET status = ?, updated_at = ? WHERE id = ?", (status, stamp(), import_id))


def create_draft(conn, data, source_ids, origin):
    draft_id = new_id("draft")
    now = stamp()
    conn.execute(
        """INSERT INTO drafts (id, status, origin, data_json, initial_front_json, created_at, updated_at)
           VALUES (?, 'review', ?, ?, ?, ?, ?)""",
        (draft_id, origin, dumps(data), dumps(data["front"]), now, now),
    )
    conn.executemany(
        "INSERT INTO draft_sources (draft_id, import_id, position) VALUES (?, ?, ?)",
        [(draft_id, source_id, index) for index, source_id in enumerate(source_ids)],
    )
    for source_id in source_ids:
        refresh_import_status(conn, source_id)
    return draft_id


def source_files(conn, import_id):
    return [
        {"sha256": row["sha"], "name": row["name"], "createdAt": row["created_at"]}
        for row in conn.execute(
            "SELECT sha, name, created_at FROM source_files WHERE import_id = ? ORDER BY created_at DESC", (import_id,)
        )
    ]


def linked_sources(conn, draft_id):
    return [row["import_id"] for row in conn.execute(
        "SELECT import_id FROM draft_sources WHERE draft_id = ? ORDER BY position", (draft_id,)
    )]


def checked_sources(conn, raw):
    ids = list(dict.fromkeys(string(value, "导入 ID", 100) for value in list_value(raw, "关联截图", 24)))
    if not ids:
        raise AppError("每道草稿至少关联一条截图导入。")
    rows = [one(conn, "SELECT id, sample, current_sha FROM imports WHERE id = ?", (value,), "找不到关联截图。") for value in ids]
    if len({row["sample"] for row in rows}) != 1:
        raise AppError("请在同一个题库内关联截图。")
    return ids, rows[0]["sample"]


def verify_version(payload, row):
    if integer(payload.get("version"), "草稿版本", 1, 2**31) != row["version"]:
        raise AppError("草稿已在其他页面或由 Agent 修改。请重载后再保存。", 409)


def check_assets(conn, data, source_ids):
    for item in data["front"]["figures"]:
        if item["kind"] != "image":
            continue
        row = one(conn, "SELECT sf.import_id FROM figures f JOIN source_files sf ON f.source_sha = sf.sha WHERE f.id = ?",
                  (item["assetId"],), "找不到该裁图。")
        if row["import_id"] not in source_ids:
            raise AppError("裁图的原截图必须关联到这份草稿。")


def stored_crop(conn, source_ids, request):
    request = object_value(request, "裁图")
    source_id = string(request.get("importId"), "导入 ID", 100)
    if source_id not in source_ids:
        raise AppError("请先关联要裁剪的截图。")
    sha = request.get("sha256")
    if sha is None:
        sha = one(conn, "SELECT current_sha FROM imports WHERE id = ?", (source_id,))["current_sha"]
    sha = string(sha, "文件哈希", 64)
    original = one(conn, "SELECT content FROM source_files WHERE import_id = ? AND sha = ?", (source_id, sha))
    width, height, content = crop_image(original["content"], request)
    asset_id = "fig_" + hashlib.sha256(sha.encode("ascii") + content).hexdigest()[:32]
    conn.execute("INSERT OR IGNORE INTO figures VALUES (?, ?, ?, ?, ?)", (asset_id, sha, width, height, content))
    return {"assetId": asset_id, "width": width, "height": height}


def same_figures(conn, left, right):
    if len(left["figures"]) != len(right["figures"]):
        return False
    for a, b in zip(left["figures"], right["figures"]):
        if a == b:
            continue
        if a["kind"] != "image" or b["kind"] != "image":
            return False
        if not conn.execute(
            "SELECT 1 FROM figures a JOIN figures b ON a.content = b.content WHERE a.id = ? AND b.id = ?",
            (a["assetId"], b["assetId"]),
        ).fetchone():
            return False
    return True


def front_differences(conn, left, right):
    # Automatic linking is stricter than the fuzzy shortlist. Even changes
    # to emphasis, math formatting or choice order require a comparison.
    changes = [key for key in ("stem", "material") if left[key] != right[key]]
    if left["options"] != right["options"]:
        a = sorted(item["text"] for item in left["options"])
        b = sorted(item["text"] for item in right["options"])
        changes.append("optionOrder" if a == b else "options")
    if not same_figures(conn, left, right):
        changes.append("figures")
    return changes


def duplicate_matches(conn, row, data, sample):
    if not data["front"]["stem"] or len(data["front"]["options"]) < 2:
        return []
    matches = []
    initial = loads(row["initial_front_json"])
    for other in conn.execute(
        """SELECT q.id, q.front_json, q.answer_json, m.body, d.initial_front_json FROM questions q
           LEFT JOIN materials m ON q.material_id = m.id
           JOIN drafts d ON d.question_id = q.id AND d.status = 'published'
           WHERE q.sample = ? AND q.id != ?""",
        (sample, row["question_id"] or ""),
    ):
        front = loads(other["front_json"])
        front["material"] = other["body"] or ""
        score = compare_fronts(data["front"], front)
        if score < 1:
            score = max(score, compare_fronts(initial, loads(other["initial_front_json"])))
        if score:
            changes = front_differences(conn, data["front"], front)
            answer = loads(other["answer_json"])
            exact = not changes and data["answer"]["optionId"] == answer["optionId"]
            matches.append({"questionId": other["id"], "stem": front["stem"][:240],
                            "similarity": score, "sameFront": not changes, "exact": exact,
                            "differences": changes, "answer": answer})
    return sorted(matches, key=lambda item: (item["exact"], item["sameFront"], item["similarity"]), reverse=True)[:8]


def fill_labels(data):
    front = data["front"]
    subject, kind, topic = infer_labels(front["stem"], front["material"], data["subject"], data["type"])
    data["subject"] = data["subject"] or subject
    data["type"] = data["type"] or kind
    data["review"]["topic"] = data["review"]["topic"] or topic


def related_drafts(conn, draft_id, front, sample):
    matches = []
    for other in conn.execute(
        """SELECT id, data_json FROM drafts d WHERE status = 'review' AND id != ? AND EXISTS (
               SELECT 1 FROM draft_sources ds JOIN imports i ON i.id = ds.import_id
               WHERE ds.draft_id = d.id AND i.sample = ?
           ) ORDER BY created_at DESC""", (draft_id, sample),
    ):
        candidate = loads(other["data_json"])["front"]
        if compare_fronts(front, candidate):
            matches.append({"draftId": other["id"], "stem": candidate["stem"][:240]})
            if len(matches) == 8:
                break
    return matches


def save_material(conn, material):
    if not material:
        return None
    material_id = "mat_" + hashlib.sha256(material.encode()).hexdigest()[:32]
    conn.execute("INSERT OR IGNORE INTO materials VALUES (?, ?)", (material_id, material))
    return material_id


def agent_content(conn, source_ids, raw):
    raw = object_value(raw, "草稿")
    front = object_value(raw.get("front", {}), "题面")
    figures = []
    for figure in list_value(front.get("figures", []), "图表", 12):
        figure = object_value(figure, "图表")
        if figure.get("kind") == "image" and "crop" in figure:
            figure = {**figure, **stored_crop(conn, source_ids, figure["crop"])}
        figures.append(figure)
    data = draft_data({**raw, "front": {**front, "figures": figures}, "confirmed": {}})
    fill_labels(data)
    check_assets(conn, data, source_ids)
    for check in data["checks"]:
        check["resolved"] = False
    answer = data["answer"]
    if answer["kind"] not in ("screenshot", "official") or not answer["evidence"]:
        answer.update(optionId="", kind="", evidence="", suggestedOptionId=answer["suggestedOptionId"] or answer["optionId"])
    notes = data["review"]
    suggested_errors = [item for item in [notes["primaryError"], *notes["secondaryErrors"]] if item]
    if suggested_errors:
        notes["agentSuggestion"] = "\n".join(filter(None, [notes["agentSuggestion"], "建议核对错因：" + "、".join(suggested_errors)]))
    notes.update(primaryError="", secondaryErrors=[], originalApproach="", firstTimeSeconds=None)
    return data


class Drafts:
    def __init__(self, db):
        self.db = db

    def get(self, draft_id):
        with self.db.connect() as conn:
            row = one(conn, "SELECT * FROM drafts WHERE id = ?", (draft_id,), "找不到该草稿。")
            data = loads(row["data_json"])
            if row["status"] == "published":
                data["review"] = loads(one(conn, "SELECT review_json FROM questions WHERE id = ?", (row["question_id"],))["review_json"])
            sources = []
            for source_id in linked_sources(conn, draft_id):
                item = one(conn, "SELECT id, sample, current_sha, raw_text, error FROM imports WHERE id = ?", (source_id,))
                sources.append({
                    "id": source_id, "sha256": item["current_sha"], "sample": bool(item["sample"]),
                    "rawText": item["raw_text"], "error": item["error"], "files": source_files(conn, source_id),
                })
            return {
                "id": row["id"], "version": row["version"], "status": row["status"], "origin": row["origin"],
                "questionId": row["question_id"], "data": data, "sources": sources,
                "issues": front_issues(data)[:1], "matches": duplicate_matches(conn, row, data, int(sources[0]["sample"])),
                "relatedDrafts": related_drafts(conn, draft_id, data["front"], int(sources[0]["sample"])),
                "proposal": loads(row["proposal_json"]) if row["proposal_json"] else None,
            }

    def manual(self, import_id, payload):
        payload = object_value(payload, "新建草稿")
        with self.db.connect(write=True) as conn:
            origin = one(conn, "SELECT subject, sample FROM imports WHERE id = ?", (import_id,))
            data = blank_draft(origin["subject"])
            sources = [import_id]
            if payload.get("copyMaterialFrom"):
                parent_id = string(payload["copyMaterialFrom"], "草稿 ID", 100)
                parent = one(conn, "SELECT data_json FROM drafts WHERE id = ?", (parent_id,))
                old = loads(parent["data_json"])
                data.update(subject=old["subject"], type=old["type"], format=old["format"], optionCount=old["optionCount"])
                data["front"]["material"] = old["front"]["material"]
                sources.extend(linked_sources(conn, parent_id))
            sources, _ = checked_sources(conn, sources)
            draft_id = create_draft(conn, data, sources, "manual")
        return self.get(draft_id)

    def from_agent(self, payload):
        payload = object_value(payload, "Agent 草稿")
        with self.db.connect(write=True) as conn:
            if payload.get("draftId"):
                draft_id = string(payload["draftId"], "草稿 ID", 100)
                row = one(conn, "SELECT status, version FROM drafts WHERE id = ?", (draft_id,))
                if row["status"] == "duplicate":
                    raise AppError("已归为重复的草稿不能接收修订建议。", 409)
                verify_version(payload, row)
                current = linked_sources(conn, draft_id)
                sources, sample = checked_sources(conn, payload.get("importIds", current))
                if sample != checked_sources(conn, current)[1]:
                    raise AppError("修订建议须使用同一个题库的截图。")
                data = agent_content(conn, sources, payload.get("data"))
                conn.execute(
                    "UPDATE drafts SET proposal_json = ?, version = version + 1, updated_at = ? WHERE id = ?",
                    (dumps({"data": data, "importIds": sources, "submittedAt": stamp()}), stamp(), draft_id),
                )
            else:
                sources, _ = checked_sources(conn, payload.get("importIds"))
                data = agent_content(conn, sources, payload.get("data"))
                draft_id = create_draft(conn, data, sources, "agent")
        return self.get(draft_id)

    def save(self, draft_id, payload):
        payload = object_value(payload, "草稿保存请求")
        data = draft_data(payload.get("data"))
        fill_labels(data)
        clear_proposal = boolean(payload.get("clearProposal", False), "处理 Agent 建议")
        with self.db.connect(write=True) as conn:
            row = one(conn, "SELECT * FROM drafts WHERE id = ?", (draft_id,))
            verify_version(payload, row)
            if row["status"] == "duplicate":
                raise AppError("已归为重复的草稿不能修改。", 409)
            current = linked_sources(conn, draft_id)
            sources, sample = checked_sources(conn, payload.get("importIds", current))
            if sample != checked_sources(conn, current)[1]:
                raise AppError("草稿不能在示例和个人题库之间移动。")
            check_assets(conn, data, sources)
            if row["status"] == "published":
                data["review"] = loads(one(conn, "SELECT review_json FROM questions WHERE id = ?", (row["question_id"],))["review_json"])
            conn.execute(
                "UPDATE drafts SET data_json = ?, proposal_json = ?, version = version + 1, updated_at = ? WHERE id = ?",
                (dumps(data), None if clear_proposal else row["proposal_json"], stamp(), draft_id),
            )
            if sources != current:
                conn.execute("DELETE FROM draft_sources WHERE draft_id = ?", (draft_id,))
                conn.executemany("INSERT INTO draft_sources VALUES (?, ?, ?)", [
                    (draft_id, source, index) for index, source in enumerate(sources)
                ])
                for source in set(sources + current):
                    refresh_import_status(conn, source)
        return self.get(draft_id)

    def crop(self, draft_id, payload):
        with self.db.connect(write=True) as conn:
            one(conn, "SELECT id FROM drafts WHERE id = ?", (draft_id,))
            return stored_crop(conn, linked_sources(conn, draft_id), payload)

    def preview_figure(self, draft_id, asset_id):
        with self.db.connect() as conn:
            # An Agent proposal may have supplied a crop from a new associated screenshot.
            row = one(conn, "SELECT proposal_json FROM drafts WHERE id = ?", (draft_id,))
            sources = linked_sources(conn, draft_id)
            if row["proposal_json"]:
                sources.extend(loads(row["proposal_json"])["importIds"])
            asset = one(conn, """SELECT f.content, sf.import_id FROM figures f
                JOIN source_files sf ON sf.sha = f.source_sha WHERE f.id = ?""", (asset_id,))
            if asset["import_id"] not in sources:
                raise AppError("找不到该草稿的裁图。", 404)
            return asset["content"]

    def publish(self, draft_id, payload):
        with self.db.connect(write=True) as conn:
            return publish_draft(conn, draft_id, payload)


def publish_draft(conn, draft_id, payload, *, automatic=False):
    payload = object_value(payload, "发布请求")
    keep = choice(payload.get("decision", ""), ("keep", "link"), "重复处理", blank=True)
    row = one(conn, "SELECT * FROM drafts WHERE id = ?", (draft_id,))
    verify_version(payload, row)
    if row["status"] == "duplicate":
        raise AppError("该草稿已关联到重复题。", 409)
    sources, sample = checked_sources(conn, linked_sources(conn, draft_id))
    data = loads(row["data_json"])
    matches = duplicate_matches(conn, row, data, sample)
    if automatic and matches:
        identical = [match for match in matches if match["exact"]]
        if len(identical) != 1 or sum(match["sameFront"] for match in matches) != 1:
            return  # Ambiguous recapture, leave the OCR draft available for review.
        keep = "link"
        payload = {**payload, "questionId": identical[0]["questionId"]}
    if matches and not keep:
        raise AppError("请确认是否为已有题目的重新截图。", 409, matches=matches)
    if keep == "link":
        question_id = string(payload.get("questionId"), "重复题 ID", 100)
        if row["status"] == "published" or question_id not in {match["questionId"] for match in matches}:
            raise AppError("请选择该草稿的有效疑似重复题。", 409)
        status = "duplicate"
    else:
        issues = front_issues(data)
        if issues:
            raise AppError(issues[0], 422, issues=issues[:1])
        check_assets(conn, data, sources)
        question_id = row["question_id"] or new_id("q")
        front = data["front"]
        material_id = save_material(conn, front["material"])
        question_front = {key: front[key] for key in ("stem", "options", "figures")}
        answer = {key: data["answer"][key] for key in ("optionId", "kind", "evidence")}
        previous = None
        if row["question_id"]:
            previous = one(conn, """SELECT subject, type, front_json, material_id, answer_json
                                    FROM questions WHERE id = ?""", (question_id,))
        notes = {**data["review"]}
        if data["answer"]["suggestedOptionId"] and not notes["agentSuggestion"]:
            notes["agentSuggestion"] = "Agent 建议选项 " + data["answer"]["suggestedOptionId"]
        conn.execute(
            """INSERT INTO questions
                (id, sample, subject, type, front_json, material_id, answer_json, review_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, type = excluded.type,
               front_json = excluded.front_json, material_id = excluded.material_id,
               answer_json = excluded.answer_json, updated_at = excluded.updated_at""",
            (question_id, sample, data["subject"], data["type"], dumps(question_front),
             material_id, dumps(answer), dumps(notes), stamp(), stamp()),
        )
        conn.execute("DELETE FROM question_figures WHERE question_id = ?", (question_id,))
        conn.executemany("INSERT OR IGNORE INTO question_figures VALUES (?, ?)", [
            (question_id, item["assetId"]) for item in front["figures"] if item["kind"] == "image"
        ])
        if not previous or tuple(previous) != (data["subject"], data["type"], dumps(question_front),
                                               material_id, dumps(answer)):
            ai_reviews.published(conn, question_id, previous, sample)
        status = "published"
    conn.execute(
        "UPDATE drafts SET status = ?, question_id = ?, version = version + 1, updated_at = ? WHERE id = ?",
        (status, question_id, stamp(), draft_id),
    )
    for source in sources:
        refresh_import_status(conn, source)
    return {"draftId": draft_id, "questionId": question_id, "status": status, "version": row["version"] + 1}
