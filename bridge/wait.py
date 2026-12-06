#!/usr/bin/env python3
"""
Point & Speak — Agent CLI helper (zero dependencies, Python 3 stdlib only).

Commands:
  wait      Block until the next voice + click/highlight feedback arrives
  status    Push a live status badge back to the floating browser pill
  recent    Fetch recent feedback packets without blocking

Examples:
  python3 bridge/wait.py wait
  python3 bridge/wait.py wait --format prompt
  python3 bridge/wait.py status working "Updating card spacing..."
  python3 bridge/wait.py status updated "Updated ✓"
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BRIDGE = os.environ.get("POINT_AND_SPEAK_URL", "http://127.0.0.1:4747")
DEFAULT_STATE_FILE = Path(tempfile.gettempdir()) / "point-and-speak.seq"


def http_json(url: str, payload: dict | None = None, timeout: float = 310.0) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def read_seq(state_file: Path) -> int:
    try:
        return int(state_file.read_text(encoding="utf-8").strip())
    except Exception:
        return 0


def write_seq(state_file: Path, seq: int) -> None:
    try:
        state_file.write_text(str(seq), encoding="utf-8")
    except OSError:
        pass


def format_prompt(items: list[dict]) -> str:
    lines: list[str] = []
    for item in items:
        lines.append(f"## Voice Feedback #{item.get('seq', '?')}")
        if item.get("url"):
            lines.append(f"- **Page**: `{item['url']}`")
        lines.append(f"- **Transcript**: \"{item.get('transcript', '')}\"")

        selections = item.get("highlightedTexts") or []
        if selections:
            lines.append("- **Highlighted Text**:")
            for sel in selections:
                lines.append(
                    f"  - `\"{sel.get('selectedText', '')}\"` in `{sel.get('selector', '')}` ({sel.get('section', 'Page')})"
                )

        clicks = item.get("clickedElements") or []
        if clicks:
            lines.append("- **Clicked Elements**:")
            for el in clicks:
                label = el.get("label") or el.get("selector") or "element"
                lines.append(
                    f"  - `{el.get('selector', '')}` — \"{label}\" (path: `{el.get('path', '')}`)"
                )

        hover = item.get("hoverElement")
        if hover and not clicks and not selections:
            lines.append(
                f"- **Hovered Element**: `{hover.get('selector', '')}` — \"{hover.get('label', '')}\""
            )

        ctx = item.get("uiContext") or {}
        if ctx:
            lines.append(f"- **UI Context**: `{json.dumps(ctx)}`")
        lines.append("")
    return "\n".join(lines).strip()


def cmd_wait(args: argparse.Namespace) -> int:
    bridge = args.bridge.rstrip("/")
    if args.since is not None:
        since = args.since
    elif args.state_file.exists():
        since = read_seq(args.state_file)
    else:
        try:
            st = http_json(f"{bridge}/api/status", timeout=5.0)
            since = int(st.get("seq", 0))
            write_seq(args.state_file, since)
        except Exception:
            since = 0

    query = urllib.parse.urlencode({"since": since, "timeout": args.timeout})
    try:
        res = http_json(f"{bridge}/api/feedback/wait?{query}", timeout=args.timeout + 15.0)
    except urllib.error.URLError as exc:
        print(f"Error: could not reach bridge at {bridge} ({exc.reason})", file=sys.stderr)
        return 1

    seq = int(res.get("seq", since))
    if seq > since:
        write_seq(args.state_file, seq)

    items = res.get("items") or []
    if args.format == "prompt":
        if not items:
            print("Timed out waiting for feedback (no new items).")
        else:
            print(format_prompt(items))
    else:
        print(json.dumps(res, indent=2))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    bridge = args.bridge.rstrip("/")
    try:
        res = http_json(
            f"{bridge}/api/status",
            payload={"state": args.state, "message": args.message},
            timeout=5.0,
        )
    except urllib.error.URLError as exc:
        print(f"Error: could not reach bridge at {bridge} ({exc.reason})", file=sys.stderr)
        return 1
    print(json.dumps(res))
    return 0


def cmd_recent(args: argparse.Namespace) -> int:
    bridge = args.bridge.rstrip("/")
    try:
        res = http_json(f"{bridge}/api/feedback/recent?limit={args.limit}", timeout=5.0)
    except urllib.error.URLError as exc:
        print(f"Error: could not reach bridge at {bridge} ({exc.reason})", file=sys.stderr)
        return 1
    if args.format == "prompt":
        print(format_prompt(res.get("items") or []))
    else:
        print(json.dumps(res, indent=2))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Point & Speak agent CLI helper.")
    parser.add_argument("--bridge", default=DEFAULT_BRIDGE, help="Bridge base URL")
    sub = parser.add_subparsers(dest="command", required=True)

    p_wait = sub.add_parser("wait", help="Long-poll until the next voice feedback packet arrives")
    p_wait.add_argument("--since", type=int, default=None, help="Override last seen sequence number")
    p_wait.add_argument("--timeout", type=float, default=300.0, help="Seconds to wait (default: 300)")
    p_wait.add_argument(
        "--state-file",
        type=Path,
        default=DEFAULT_STATE_FILE,
        help="File storing the last processed sequence number",
    )
    p_wait.add_argument("--format", choices=["json", "prompt"], default="json", help="Output format")
    p_wait.set_defaults(func=cmd_wait)

    p_status = sub.add_parser("status", help="Push a live status badge to the floating browser pill")
    p_status.add_argument(
        "state",
        choices=["ready", "working", "received", "updated", "idle", "error"],
        help="Pill status dot state",
    )
    p_status.add_argument("message", help="Short status text displayed in the browser pill")
    p_status.set_defaults(func=cmd_status)

    p_recent = sub.add_parser("recent", help="Read recent feedback packets")
    p_recent.add_argument("--limit", type=int, default=10, help="Number of recent items")
    p_recent.add_argument("--format", choices=["json", "prompt"], default="json", help="Output format")
    p_recent.set_defaults(func=cmd_recent)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
