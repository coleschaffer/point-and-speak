---
name: point-and-speak
description: Listen to live browser voice + silent click/highlight feedback over the local Point & Speak bridge and apply UI edits in real time.
---

# Point & Speak — Live UI Feedback Loop

When the user asks to start a live Point & Speak feedback session:

1. **Confirm the bridge is running** (`http://127.0.0.1:4747/health`).
   If it is not running yet, start it in the background:
   ```bash
   python3 bridge/server.py
   ```
   (Or `python3 bridge/server.py --serve demo` to try the bundled demo app.)

2. **Wait for the next feedback packet** using the zero-dependency helper:
   ```bash
   python3 bridge/wait.py wait --format prompt --timeout 300
   ```
   This long-polls `GET /api/feedback/wait` and automatically switches the browser pill status dot to **Live · Agent ready** (green).

3. **Apply the edit immediately** as soon as a packet arrives:
   - Push a live status update so the user sees progress in the floating pill:
     ```bash
     python3 bridge/wait.py status working "Applying your edit…"
     ```
   - Read the `transcript`, `highlightedTexts`, `clickedElements`, and `hoverElement` fields to locate the exact component, copy, or style rule in the codebase.
   - Make the minimal, clean code change so HMR / live reload updates the browser right away.

4. **Confirm & loop back to listening**:
   - Push the updated status badge:
     ```bash
     python3 bridge/wait.py status updated "Updated ✓"
     ```
   - Immediately start waiting for the next spoken edit (`python3 bridge/wait.py wait --format prompt`) until the user ends the session.
