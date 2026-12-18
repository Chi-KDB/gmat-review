"""Build an optional library-only mechanism index from local review cards."""

import argparse
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import NamedTemporaryFile


LABEL = re.compile(r"[\u4e00-\u9fff]{2,20}")


def fingerprint(stem):
    return hashlib.sha256(stem.encode("utf-8")).hexdigest()


def read_tags(path):
    # Only the two flat scalars emitted by the card template are supported.
    fields = {}
    with path.open(encoding="utf-8-sig") as note:
        if note.readline().rstrip() != "---":
            return {}
        for line in note:
            if line.rstrip() == "---":
                return fields
            key, sep, value = line.partition(":")
            if sep and key in ("网页题库ID", "逻辑机制"):
                if key in fields:
                    raise ValueError(f"{path.name} 有重复的 {key} 字段。")
                value = value.strip()
                if len(value) >= 2 and value[0] in ("'", '"') and value[-1] == value[0]:
                    value = value[1:-1]
                fields[key] = value
    raise ValueError(f"{path.name} 的属性区缺少结束标记。")


def build_index(db, notes):
    if not notes.is_dir():
        raise ValueError("请指定逐题复盘目录。")
    # Do not initialize Database here. This command never runs schema setup.
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        stems = dict(conn.execute("""
            SELECT id, json_extract(front_json, '$.stem')
            FROM questions WHERE sample = 0 AND subject = 'Verbal'
        """))
    index = {}
    for note in sorted(notes.glob("*.md")):
        if note.is_symlink() or not note.is_file():
            continue
        fields = read_tags(note)
        qid = fields.get("网页题库ID")
        label = fields.get("逻辑机制")
        if not qid or not label or label in ("待确认", "待核实", "未分类"):
            continue
        if not re.fullmatch(r"q_[0-9a-f]{32}", qid) or not LABEL.fullmatch(label):
            raise ValueError(f"{note.name} 的网页题库 ID 或逻辑机制格式有误。")
        if qid not in stems:
            continue
        if qid in index and index[qid]["mechanism"] != label:
            raise ValueError(f"{note.name} 与同一题的其他卡片标注冲突。")
        index[qid] = {"stemHash": fingerprint(stems[qid]), "mechanism": label}
    if not index:
        raise ValueError("没有匹配的个人 Verbal 题目，保留原索引。")
    target = db.with_suffix(".verbal.json")
    # Atomic replacement keeps the previous index usable during regeneration.
    tmp = NamedTemporaryFile("w", dir=target.parent, encoding="utf-8", delete=False)
    pending = Path(tmp.name)
    try:
        with tmp:
            json.dump(index, tmp, ensure_ascii=False, indent=2)
        pending.replace(target)
    finally:
        pending.unlink(missing_ok=True)
    return {"indexed": len(index), "path": str(target)}


def attach_mechanisms(db, items):
    try:
        index = json.loads(db.with_suffix(".verbal.json").read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        return
    if not isinstance(index, dict):
        return
    for item in items:
        record = index.get(item["id"])
        if item["subject"] != "Verbal" or not isinstance(record, dict):
            continue
        label = record.get("mechanism")
        if (isinstance(label, str) and LABEL.fullmatch(label)
                and record.get("stemHash") == fingerprint(item["stem"])):
            item["mechanism"] = label


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="从 Obsidian 逐题复盘生成本机 Verbal 逻辑机制索引")
    parser.add_argument("--db", type=Path, required=True, help="现有 SQLite 文件")
    parser.add_argument("--notes", type=Path, required=True, help="逐题复盘目录")
    args = parser.parse_args()
    try:
        result = build_index(args.db.expanduser().resolve(), args.notes.expanduser())
    except (OSError, sqlite3.Error, ValueError) as exc:
        parser.exit(1, json.dumps({"error": str(exc)}, ensure_ascii=False) + "\n")
    print(json.dumps(result, ensure_ascii=False))
