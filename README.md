<p align="left">
  <img src="./extension/icons/icon-128.png" width="52" height="52" alt="Point & Speak logo" />
</p>

# Point & Speak

**Point, highlight text, and talk at your live UI to edit it in real time with any AI coding agent.**

Zero API keys. Zero visual clutter. 100% local on `127.0.0.1`.

![Point & Speak live demo](./assets/demo.gif)

---

## Why This Exists

Iterating on a live UI with an AI coding agent usually means breaking flow: taking a screenshot, cropping it, describing *"the second card on the right below the chart"*, typing out a prompt, waiting, and switching windows back and forth.

With fast coding models, **talking while pointing at your real app** feels completely different:

- **Silent DOM + Text Tracking** — No distracting blue hover boxes or heavy annotation overlays. Point & Speak silently records the elements you click, the text you highlight (`window.getSelection()`), and what you hover while you speak.
- **Ultra-Minimal Dark-Glass Pill** — A tiny floating pill in the corner (`Voice ⌥Space`) with live streaming captions, **Auto-send** on natural pause (~1.9s), **Pin** mode for longer notes, and a live agent status dot pushed over SSE.
- **Zero-Dependency Local Bridge** — Uses the browser's native Web Speech API and a single-file Python stdlib HTTP/SSE bridge (`127.0.0.1:4747`) with a long-poll `/api/feedback/wait` endpoint so **Claude Code, Codex, Cursor, Gemini CLI, or any shell-capable agent** wakes up the instant you finish speaking.
- **Built for Continuous Flow** — Automatically recovers from Chrome's Web Speech API 60s session timeouts, keeps listening across tab switches by default (with an opt-in pause-on-tab-switch toggle), and supports voice triggers like *"send it"* or *"ship it"*.

---

## 30-Second Quick Start

### 1. Start the local bridge (or try the bundled demo immediately)

```bash
git clone https://github.com/coleschaffer/point-and-speak.git
cd point-and-speak

# Option A: Try the bundled Pulseboard dashboard demo with live CSS hot-swap
python3 bridge/server.py --serve demo

# Option B: Run bridge-only for your own localhost app (Next.js, Vite, Rails, etc.)
python3 bridge/server.py
```

Open `http://127.0.0.1:4747` (for Option A) or your own localhost dev server (Option B).

### 2. Add the floating pill to your browser

Pick whichever option fits your workflow:

- **Chrome Extension (Recommended — works on any `localhost` app automatically)**
  1. Open `chrome://extensions` and enable **Developer mode**.
  2. Click **Load unpacked** and select the `extension/` folder.
  3. Visit any `localhost` / `127.0.0.1` page — the floating `Voice` pill appears automatically (Shadow DOM isolated, zero CSS conflicts). Click the extension icon to configure the bridge URL, pause delay, or inject onto any other tab.
- **React / Next.js Drop-In**
  Copy [`packages/react/LiveVoiceDock.tsx`](./packages/react/LiveVoiceDock.tsx) into your app and mount `<LiveVoiceDock />` in your root layout (mounts on `localhost` only by default, zero dependencies).
- **Single-File Vanilla Script**
  Drop [`packages/vanilla/live-voice.js`](./packages/vanilla/live-voice.js) onto any page:
  ```html
  <script src="live-voice.js" data-bridge="http://127.0.0.1:4747"></script>
  ```

### 3. Connect any AI coding agent

Tell Claude Code, Codex, Cursor, or any coding agent to run:

```bash
python3 bridge/wait.py wait --format prompt --timeout 300
```

As soon as you press **`⌥ Space`**, point/highlight on the page, and speak an edit, the long-poll wakes up with your exact transcript + DOM selectors + highlighted text. Your agent edits your code, HMR / live reload updates the browser, and the agent pushes a status update right back to your pill:

```bash
python3 bridge/wait.py status updated "Updated ✓"
```

See [`agents/SKILL.md`](./agents/SKILL.md) and [`agents/PROMPTS.md`](./agents/PROMPTS.md) for copy-paste agent setups.

---

## How It Works

```mermaid
flowchart LR
    U["You: Point, Highlight & Speak<br/>(⌥ Space)"] --> B["Browser Pill<br/>Web Speech API + Silent DOM Tracker"]
    B -- "POST /api/feedback<br/>(transcript + clicks + selection)" --> S["Local Bridge<br/>127.0.0.1:4747 (Python stdlib)"]
    S -- "GET /api/feedback/wait<br/>(instant long-poll wakeup)" --> A["Any AI Coding Agent<br/>Claude Code · Codex · Cursor · CLI"]
    A -- "Edits codebase" --> H["Live App / HMR<br/>Updates in real time"]
    A -- "POST /api/status" --> S
    S -- "SSE /api/events<br/>(Ready · Working · Updated ✓)" --> B
```

### Sample Payload Delivered to Your Agent

```json
{
  "seq": 4,
  "receivedAt": "2026-12-06T10:25:14Z",
  "url": "http://127.0.0.1:4747/",
  "transcript": "Make these metric cards darker, swap the two charts, and change this CTA button to emerald green.",
  "highlightedTexts": [
    {
      "selectedText": "Create Report",
      "selector": "button#primary-cta",
      "path": "header#dashboard-header > div.topbar-actions > button#primary-cta",
      "section": "dashboard-header"
    }
  ],
  "clickedElements": [
    {
      "tag": "article",
      "selector": "article[data-testid=\"kpi-mrr\"]",
      "label": "Net New MRR $48,920 +18.4% vs prior…",
      "section": "Key Metrics",
      "rect": { "x": 264, "y": 112, "w": 236, "h": 116 }
    }
  ],
  "hoverElement": {
    "selector": "article#revenue-chart-card",
    "label": "Revenue Velocity Daily recurring…",
    "section": "Analytics Charts"
  }
}
```

---

## Hotkeys & Modes

| Control | Action |
| --- | --- |
| **`⌥ Space`** (`Alt + Space`) | Toggle live voice listening on / off |
| **`⌘ Enter` / `Ctrl Enter`** | Send immediately (skips auto-send countdown) |
| **`Esc`** | Cancel an active auto-send countdown |
| **Auto mode** *(default)* | Automatically sends ~1.9s after you finish speaking (configurable) |
| **Pin mode** | Keeps the note panel open and holds manual send for longer multi-part instructions |
| **Voice triggers** | End a sentence with *"send it"*, *"apply that"*, or *"ship it"* to send instantly |

---

## Repository Structure

```text
point-and-speak/
├── bridge/
│   ├── server.py          # Zero-dependency local HTTP + SSE bridge (optional --serve live reload)
│   └── wait.py            # CLI helper for agents (wait / status / recent)
├── extension/             # Chrome Extension (Manifest V3, Shadow DOM isolated)
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   ├── popup.html / .css / .js
│   └── icons/
├── packages/
│   ├── vanilla/live-voice.js     # Single-file zero-dependency drop-in script
│   └── react/LiveVoiceDock.tsx   # Standalone React / Next.js component
├── agents/
│   ├── SKILL.md           # Drop-in skill for Claude Code, Codex, Cursor, etc.
│   └── PROMPTS.md         # Copy-paste prompts & pure curl loop
└── demo/                  # Bundled Pulseboard dark-mode dashboard demo
```

---

## Privacy & Security

- **100% Local Bridge** — Binds exclusively to `127.0.0.1` by default. No cloud relay, no accounts, no analytics, no telemetry.
- **Minimal Extension Permissions** — Automatically activates only on `localhost` and `127.0.0.1`. On-demand injection for any other tab requires an explicit click in the popup.
- **Native Browser Speech API** — Uses your browser's built-in `SpeechRecognition` engine (no third-party voice API keys required).
- **Opt-In Tab-Switch Auto-Pause** — By default, the mic keeps listening across tab switches so you can reference Figma or your terminal while speaking. Enable *"Pause mic on tab switch"* in the extension popup (or `pauseOnHidden={true}`) if you prefer auto-pause on background tabs.

---

## License

[MIT](./LICENSE)
