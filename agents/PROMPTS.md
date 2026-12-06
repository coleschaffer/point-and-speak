# Plug-and-Play Agent Setup

Point & Speak works with **any AI coding agent** that can run shell commands or make HTTP requests to `http://127.0.0.1:4747`.

---

## Claude Code / Codex / Antigravity / Gemini CLI

Paste this prompt into your coding agent session once the bridge (`python3 bridge/server.py`) is running:

```text
Start a live Point & Speak UI feedback loop against http://127.0.0.1:4747.

1. Run `python3 bridge/wait.py wait --format prompt --timeout 300` to wait for my next spoken edit.
2. When feedback arrives, inspect the transcript plus any highlightedTexts, clickedElements, or hoverElement selectors.
3. Run `python3 bridge/wait.py status working "Updating…"` while editing, apply the exact UI change to this repo, then run `python3 bridge/wait.py status updated "Updated ✓"`.
4. Immediately resume waiting for my next voice edit until I tell you to stop.
```

---

## Cursor / Windsurf / IDE Agents

Add `agents/SKILL.md` to your workspace rules or skills folder, then ask your agent:

> "Listen to the Point & Speak bridge on `127.0.0.1:4747` and apply my live voice + click feedback as I review the page."

---

## Pure `curl` Loop (Zero Helpers Needed)

```bash
SEQ=0
while true; do
  RES=$(curl -s "http://127.0.0.1:4747/api/feedback/wait?since=${SEQ}&timeout=300")
  SEQ=$(echo "$RES" | python3 -c "import sys,json; print(json.load(sys.stdin)['seq'])")
  echo "$RES" | python3 -m json.tool
done
```

Push a status badge back to the floating pill anytime:

```bash
curl -s -X POST http://127.0.0.1:4747/api/status \
  -H "Content-Type: application/json" \
  -d '{"state":"updated","message":"Updated ✓"}'
```
