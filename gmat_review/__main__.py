import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path

from .db import AppError, Database, dumps
from .drafts import Drafts
from .imports import Imports, image_file
from .server import lan_addresses, make_server


def backup(db, filename):
    path = Path(filename).expanduser().resolve()
    try:
        with path.open("xb"):
            pass
    except FileExistsError as error:
        raise AppError("备份目标已存在，请指定新文件。", 409) from error
    try:
        with db.connect(write=None) as source:
            target = sqlite3.connect(path)
            try:
                source.backup(target)
            finally:
                target.close()
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return {"backup": str(path)}


def parser():
    cli = argparse.ArgumentParser(description="GMAT 本机错题本")
    cli.add_argument("--db", metavar="PATH", help="SQLite 文件路径，也可设置 GMAT_DB")
    commands = cli.add_subparsers(dest="command", required=True)

    serve = commands.add_parser("serve", help="在本机启动网页")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--lan", action="store_true", help="允许同 Wi-Fi 局域网设备访问（需口令，本机免密）")
    serve.add_argument("--pin", help="指定 4–32 位局域网访问口令（也可设置 GMAT_LAN_PIN）")
    scan = commands.add_parser("scan", help="扫描 Inbox 并执行本机 OCR")
    scan.add_argument("--path", help="仅本次使用的本机目录")
    scan.add_argument("--sample", action="store_true", help="导入为自拟样例。省略 --path 时用随附的截图")
    status = commands.add_parser("status", help="查询导入与草稿状态")
    status.add_argument("id", nargs="?", help="导入 ID 或草稿 ID")
    retry = commands.add_parser("retry", help="重试原导入记录")
    retry.add_argument("id", help="导入 ID")
    retry.add_argument("--replace", metavar="IMAGE", help="使用另一个文件重试，保留原图和草稿")
    draft = commands.add_parser("draft", help="提交 Agent 草稿或修订建议")
    draft.add_argument("file", help="JSON 路径，或用 - 从 stdin 读取")
    inbox = commands.add_parser("inbox", help="读取或设置扫描目录")
    inbox.add_argument("path", nargs="?", help="绝对路径，空字符串恢复默认")
    save = commands.add_parser("backup", help="导出包含图表和截图的 SQLite 快照")
    save.add_argument("file", help="尚不存在的目标文件")
    return cli


def run(args, db):
    imports = Imports(db)
    command = args.command
    if command == "serve":
        if not 0 <= args.port <= 65535:
            raise AppError("端口须在 0 至 65535 之间。")
        if args.pin is not None and not args.lan:
            raise AppError("请同时指定 --lan 以启用局域网访问口令。")
        lan_pin = args.pin
        if args.lan and lan_pin is None:
            lan_pin = os.environ.get("GMAT_LAN_PIN")
        with make_server(db, args.port, lan=args.lan, pin=lan_pin) as server:
            port = server.server_port
            print(f"GMAT 错题本 · http://localhost:{port}", flush=True)
            if server.lan_auth is not None:
                ips, mdns = lan_addresses()
                urls = [f"http://{ip}:{port}" for ip in ips]
                if mdns:
                    urls.append(f"http://{mdns}:{port}")
                where = " 或 ".join(urls) if urls else f"http://<本机局域网IP>:{port}"
                print(f"手机局域网访问 · {where} · 访问口令：{server.lan_auth.pin}", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
        return None
    if command == "scan":
        return imports.scan(args.path, sample=args.sample)
    if command == "status":
        if args.id:
            return Drafts(db).get(args.id) if args.id.startswith("draft_") else imports.info(args.id)
        return {"items": imports.all()}
    if command == "retry":
        replacement = image_file(Path(args.replace).expanduser()) if args.replace else None
        return imports.retry(args.id, replacement)
    if command == "draft":
        raw = sys.stdin.read() if args.file == "-" else Path(args.file).expanduser().read_text(encoding="utf-8")
        return Drafts(db).from_agent(json.loads(raw))
    if command == "inbox":
        return {"inbox": str(imports.inbox())} if args.path is None else imports.set_inbox(args.path)
    return backup(db, args.file)


def main():
    args = parser().parse_args()
    try:
        result = run(args, Database(args.db))
        if result is not None:
            print(dumps(result))
    except (AppError, OSError, ValueError, sqlite3.Error) as error:
        details = {"status": error.status, **error.details} if isinstance(error, AppError) else {}
        print(dumps({"error": str(error), **details}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
