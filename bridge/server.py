#!/usr/bin/env python3
"""
Point & Speak — Zero-dependency local bridge server (Python 3 stdlib only).

Receives paired voice transcripts + silent DOM click/hover/selection context
from the browser and wakes up any waiting AI coding agent over HTTP long-poll,
while pushing real-time agent status updates back to the floating browser pill
via Server-Sent Events (SSE).

Usage:
  python3 bridge/server.py                      # Bridge-only on 127.0.0.1:4747
  python3 bridge/server.py --serve demo         # Bridge + live-reloading static demo
  python3 bridge/server.py --port 4848 --verbose
"""

from __future__ import annotations

import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import threading
import time
import urllib.parse

WATCH_EXTS = {".html", ".css", ".js", ".svg"}
IGNORE_PREFIXES = (".", "_v", "feedback-queue", "server.py")


class BridgeState:
    def __init__(self, serve_dir: Path | None, queue_file: Path | None, verbose: bool):
        self.serve_dir = serve_dir
        self.queue_file = queue_file
        self.verbose = verbose

        self.sse_lock = threading.Lock()
        self.sse_clients: set[queue.Queue[bytes]] = set()

        self.fb_cond = threading.Condition()
        self.fb_seq = 0
        self.fb_items: list[dict] = []
        self.active_waiters = 0
        self.agent_state: dict = {
            "state": "idle",
            "message": "Agent paused",
            "listenerActive": False,
            "updatedAt": time.time(),
        }

    def broadcast_sse(self, event_type: str, payload: dict) -> None:
        msg = f"event: {event_type}\ndata: {json.dumps(payload)}\n\n".encode("utf-8")
        dead: list[queue.Queue[bytes]] = []
        with self.sse_lock:
            for q in list(self.sse_clients):
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self.sse_clients.discard(q)

    def push_feedback(self, data: dict) -> int:
        with self.fb_cond:
            self.fb_seq += 1
            packet = {
                "seq": self.fb_seq,
                "receivedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                **data,
            }
            self.fb_items.append(packet)
            if len(self.fb_items) > 200:
                del self.fb_items[:-200]
            if self.queue_file is not None:
                try:
                    with self.queue_file.open("a", encoding="utf-8") as f:
                        f.write(json.dumps(packet) + "\n")
                except OSError:
                    pass
            self.agent_state.update(
                {
                    "state": "received",
                    "message": "Sent · Agent working…" if self.active_waiters > 0 else "Queued · Waiting for agent",
                    "listenerActive": self.active_waiters > 0,
                    "updatedAt": time.time(),
                }
            )
            seq = self.fb_seq
            self.fb_cond.notify_all()
        self.broadcast_sse("status", self.agent_state)
        return seq

    def update_status(self, state_name: str, message: str) -> dict:
        with self.fb_cond:
            self.agent_state.update(
                {
                    "state": state_name,
                    "message": message,
                    "listenerActive": self.active_waiters > 0,
                    "updatedAt": time.time(),
                }
            )
            snap = dict(self.agent_state)
        self.broadcast_sse("status", snap)
        return snap

    def wait_for_feedback(self, since: int, timeout: float) -> dict:
        deadline = time.time() + timeout
        with self.fb_cond:
            self.active_waiters += 1
            self.agent_state.update(
                {
                    "state": "ready",
                    "message": "Live · Agent ready",
                    "listenerActive": True,
                    "updatedAt": time.time(),
                }
            )
            snap = dict(self.agent_state)
        self.broadcast_sse("status", snap)

        try:
            with self.fb_cond:
                while self.fb_seq <= since:
                    remaining = deadline - time.time()
                    if remaining <= 0:
                        return {"timeout": True, "seq": self.fb_seq, "items": []}
                    self.fb_cond.wait(timeout=min(remaining, 2.0))
                new_items = [it for it in self.fb_items if it["seq"] > since]
                return {"timeout": False, "seq": self.fb_seq, "items": new_items}
        finally:
            should_broadcast = False
            with self.fb_cond:
                self.active_waiters = max(0, self.active_waiters - 1)
                if self.active_waiters == 0 and self.agent_state.get("state") == "ready":
                    self.agent_state.update(
                        {
                            "state": "idle",
                            "message": "Agent paused",
                            "listenerActive": False,
                            "updatedAt": time.time(),
                        }
                    )
                    snap = dict(self.agent_state)
                    should_broadcast = True
            if should_broadcast:
                self.broadcast_sse("status", snap)


def snapshot_mtimes(root: Path) -> dict[str, tuple[int, int]]:
    out: dict[str, tuple[int, int]] = {}
    if not root.exists():
        return out
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        if p.suffix not in WATCH_EXTS:
            continue
        if any(part.startswith(IGNORE_PREFIXES) for part in p.relative_to(root).parts):
            continue
        try:
            st = p.stat()
            out[str(p.relative_to(root))] = (st.st_mtime_ns, st.st_size)
        except OSError:
            pass
    return out


def watcher_loop(state: BridgeState) -> None:
    assert state.serve_dir is not None
    prev = snapshot_mtimes(state.serve_dir)
    while True:
        time.sleep(0.12)
        curr = snapshot_mtimes(state.serve_dir)
        changed = [name for name, sig in curr.items() if prev.get(name) != sig]
        if changed:
            prev = curr
            css_only = all(name.endswith(".css") for name in changed)
            state.broadcast_sse(
                "reload",
                {
                    "files": changed,
                    "kind": "css" if css_only else "full",
                    "ts": int(time.time() * 1000),
                },
            )


def make_handler(state: BridgeState):
    serve_dir_str = str(state.serve_dir) if state.serve_dir is not None else None

    class PointAndSpeakHandler(SimpleHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def __init__(self, *args, **kwargs):
            if serve_dir_str is not None:
                super().__init__(*args, directory=serve_dir_str, **kwargs)
            else:
                super().__init__(*args, **kwargs)

        def log_message(self, fmt: str, *args) -> None:
            if state.verbose:
                super().log_message(fmt, *args)

        def end_headers(self) -> None:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            super().end_headers()

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def send_json(self, code: int, obj: dict) -> None:
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def read_json_body(self) -> dict:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            raw = self.rfile.read(min(length, 2_000_000))
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}

        def do_GET(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if path == "/health":
                self.send_json(
                    200,
                    {
                        "ok": True,
                        "seq": state.fb_seq,
                        "listenerActive": state.active_waiters > 0,
                    },
                )
                return

            if path == "/api/events":
                self.handle_sse()
                return

            if path == "/api/status":
                with state.fb_cond:
                    payload = {**state.agent_state, "seq": state.fb_seq}
                self.send_json(200, payload)
                return

            if path == "/api/feedback/recent":
                qs = urllib.parse.parse_qs(parsed.query)
                try:
                    limit = max(1, min(100, int((qs.get("limit") or ["20"])[0])))
                except ValueError:
                    limit = 20
                with state.fb_cond:
                    items = list(state.fb_items[-limit:])
                    seq = state.fb_seq
                self.send_json(200, {"seq": seq, "items": items})
                return

            if path == "/api/feedback/wait":
                qs = urllib.parse.parse_qs(parsed.query)
                try:
                    since = int((qs.get("since") or ["0"])[0])
                except ValueError:
                    since = 0
                try:
                    timeout = max(0.1, min(3600.0, float((qs.get("timeout") or ["300"])[0])))
                except ValueError:
                    timeout = 300.0
                result = state.wait_for_feedback(since=since, timeout=timeout)
                self.send_json(200, result)
                return

            if serve_dir_str is not None:
                super().do_GET()
                return

            if path == "/":
                self.send_json(
                    200,
                    {
                        "name": "point-and-speak-bridge",
                        "status": "running",
                        "endpoints": [
                            "POST /api/feedback",
                            "GET /api/feedback/wait?since=0&timeout=300",
                            "GET /api/feedback/recent",
                            "GET /api/status",
                            "POST /api/status",
                            "GET /api/events",
                            "GET /health",
                        ],
                    },
                )
                return

            self.send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if path == "/api/feedback":
                data = self.read_json_body()
                seq = state.push_feedback(data)
                if state.verbose:
                    transcript = str(data.get("transcript") or "")[:100]
                    print(f"[feedback #{seq}] {transcript}", flush=True)
                self.send_json(200, {"ok": True, "seq": seq})
                return

            if path == "/api/status":
                data = self.read_json_body()
                snap = state.update_status(
                    state_name=str(data.get("state") or "ready"),
                    message=str(data.get("message") or "Ready"),
                )
                self.send_json(200, {"ok": True, **snap})
                return

            self.send_json(404, {"error": "not_found"})

        def handle_sse(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            q: queue.Queue[bytes] = queue.Queue(maxsize=64)
            with state.sse_lock:
                state.sse_clients.add(q)
            try:
                with state.fb_cond:
                    init_snap = dict(state.agent_state)
                init_msg = f"event: status\ndata: {json.dumps(init_snap)}\n\n".encode("utf-8")
                self.wfile.write(init_msg)
                self.wfile.flush()
                while True:
                    try:
                        chunk = q.get(timeout=15.0)
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                with state.sse_lock:
                    state.sse_clients.discard(q)

    return PointAndSpeakHandler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Point & Speak local HTTP/SSE bridge for real-time voice + UI feedback."
    )
    parser.add_argument(
        "--host",
        default=os.environ.get("HOST", "127.0.0.1"),
        help="Host interface to bind (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("PORT", "4747")),
        help="Port to listen on (default: 4747)",
    )
    parser.add_argument(
        "--serve",
        type=Path,
        default=None,
        help="Optional directory to serve with live CSS hot-swap and reload",
    )
    parser.add_argument(
        "--queue-file",
        type=Path,
        default=Path(".point-and-speak-queue.jsonl"),
        help="Path to append JSONL feedback history (default: .point-and-speak-queue.jsonl)",
    )
    parser.add_argument(
        "--no-log",
        action="store_true",
        help="Disable writing feedback packets to disk",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print incoming HTTP requests and transcripts",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    serve_dir = args.serve.resolve() if args.serve else None
    if serve_dir is not None and not serve_dir.is_dir():
        raise SystemExit(f"Error: --serve directory does not exist: {serve_dir}")

    queue_file = None if args.no_log else args.queue_file.resolve()
    state = BridgeState(serve_dir=serve_dir, queue_file=queue_file, verbose=args.verbose)

    if serve_dir is not None:
        threading.Thread(target=watcher_loop, args=(state,), daemon=True).start()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    url = f"http://{args.host}:{args.port}"
    print(f"Point & Speak bridge listening on {url}", flush=True)
    if serve_dir is not None:
        print(f"Serving static files with live reload from {serve_dir}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBridge stopped.", flush=True)
        server.server_close()


if __name__ == "__main__":
    main()
