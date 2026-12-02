"""Single-workspace durable Notion webhook relay (stdlib, behind HTTPS proxy).
No Notion API token or page content is stored here. Run with python -m relay.server.
"""
from contextlib import closing
import hashlib
import hmac
import json
import os
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs
from uuid import UUID

MAX_BODY = 1024 * 1024
TYPES = frozenset(("page.created", "page.properties_updated", "page.content_updated",
                   "page.moved", "page.deleted", "page.undeleted",
                   "data_source.schema_updated", "data_source.deleted",
                   "data_source.moved", "data_source.undeleted"))
def uuid(value):
    if not isinstance(value, str):
        raise ValueError("invalid UUID")
    return str(UUID(value))

def signed(secret, raw, supplied):
    expected = "sha256=" + hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, supplied or "")

class Inbox:
    def __init__(self, path):
        self.path = path
        self.changed = threading.Condition()
        with closing(self.connect()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS events(
                seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
                entity_id TEXT NOT NULL, type TEXT NOT NULL, received INTEGER NOT NULL)""")
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.execute("PRAGMA busy_timeout=10000")
        db.execute("PRAGMA synchronous=FULL")
        return db
    def add(self, event_id, entity_id, kind):
        with closing(self.connect()) as db, db:
            cur = db.execute("INSERT OR IGNORE INTO events(event_id,entity_id,type,received) VALUES(?,?,?,?)",
                             (event_id, entity_id, kind, int(time.time())))
            inserted = cur.rowcount == 1
        if inserted:
            with self.changed:
                self.changed.notify_all()
        return inserted
    def after(self, cursor, limit=100):
        with closing(self.connect()) as db, db:
            rows = db.execute("SELECT seq,event_id,entity_id,type FROM events WHERE seq>? ORDER BY seq LIMIT ?",
                              (cursor, limit)).fetchall()
        return [dict(zip(("seq","id","entity_id","type"), row)) for row in rows]
    def wait(self, cursor, timeout=20):
        deadline = time.monotonic() + timeout
        with self.changed:
            while True:
                rows = self.after(cursor)
                if rows:
                    return rows
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return []
                self.changed.wait(remaining)

class Relay:
    def __init__(self, inbox, secret, client_token, workspace, integration, subscription):
        if not secret or len(client_token) < 32:
            raise ValueError("set webhook secret and a separate strong client token")
        self.inbox, self.secret, self.client_token = inbox, secret, client_token
        self.workspace, self.integration, self.subscription = map(uuid, (workspace,integration,subscription))
    def accept(self, raw, signature):
        if not signed(self.secret, raw, signature):
            return 401
        try:
            e = json.loads(raw)
            if not isinstance(e, dict):
                return 400
            if (uuid(e["workspace_id"]),uuid(e["integration_id"]),uuid(e["subscription_id"])) != (
                self.workspace,self.integration,self.subscription):
                return 403
            event_id = uuid(e["id"])
            kind = e["type"]
            if not isinstance(kind, str):
                return 400
            if kind not in TYPES:
                return 204
            entity = uuid(e["entity"]["id"])
            self.inbox.add(event_id, entity, kind)
            return 204
        except (ValueError, TypeError, KeyError, AttributeError):
            return 400

def handler(relay):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def setup(self):
            super().setup()
            self.connection.settimeout(30)
        def log_message(self, *_args):
            # Do not log authorization, URLs, tokens or event contents.
            pass
        def reply(self, code, obj=None):
            body = b"" if obj is None else json.dumps(obj,separators=(",",":")).encode()
            self.send_response(code)
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)
        def do_POST(self):
            if urlsplit(self.path).path != "/notion/webhook":
                self.reply(404); return
            try:
                length = int(self.headers.get("Content-Length",""))
                if length < 1 or length > MAX_BODY:
                    self.close_connection=True
                    self.reply(413); return
                raw = self.rfile.read(length)
                if len(raw) != length:
                    self.reply(400); return
                self.reply(relay.accept(raw,self.headers.get("X-Notion-Signature")))
            except (ValueError, TimeoutError):
                self.close_connection=True
                self.reply(400)
            except sqlite3.Error:
                self.reply(503) # Notion can retry; never acknowledge before durable write.
        def do_GET(self):
            u = urlsplit(self.path)
            if u.path != "/events":
                self.reply(404); return
            if not hmac.compare_digest(self.headers.get("Authorization",""), "Bearer "+relay.client_token):
                self.reply(401); return
            try:
                raw = parse_qs(u.query).get("after",["0"])[0]
                if not re.fullmatch(r"[0-9]{1,18}",raw):
                    raise ValueError()
                cursor = int(raw)
            except ValueError:
                self.reply(400); return
            # Long-poll transport: no repeated Notion queries; only compact signals.
            # Cursor is per client and advances only after successful reconciliation.
            try:
                rows = relay.inbox.wait(cursor)
                self.reply(200,{"events":rows})
            except (BrokenPipeError,ConnectionResetError):
                pass
            except sqlite3.Error:
                self.reply(503)
    return Handler

def main():
    os.umask(0o077)
    config = os.environ
    relay = Relay(Inbox(config.get("ALF_INBOX_DB","alf-inbox.sqlite3")),
                  config["NOTION_WEBHOOK_SECRET"],config["ALF_CLIENT_TOKEN"],
                  config["NOTION_WORKSPACE_ID"],config["NOTION_INTEGRATION_ID"],
                  config["NOTION_SUBSCRIPTION_ID"])
    # Deliberately bind only on loopback. Existing TLS reverse proxy is required.
    server = ThreadingHTTPServer(("127.0.0.1",int(config.get("ALF_RELAY_PORT","8765"))),handler(relay))
    server.serve_forever()

if __name__ == "__main__":
    main()
