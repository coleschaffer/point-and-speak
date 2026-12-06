/* ==================== Point & Speak — Drop-in Vanilla JS Script (Zero Dependencies) ====================
 * Usage:
 *   <script src="live-voice.js"></script>
 *   <script src="live-voice.js" data-bridge="http://127.0.0.1:4747" data-autosend-ms="1900"></script>
 */
(() => {
  if (window.__POINT_AND_SPEAK_VANILLA__) return;
  window.__POINT_AND_SPEAK_VANILLA__ = true;

  const currentScript = document.currentScript;
  const BRIDGE_BASE = (
    currentScript?.getAttribute("data-bridge") ||
    window.__POINT_AND_SPEAK_BRIDGE__ ||
    (/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) ? window.location.origin : "http://127.0.0.1:4747")
  ).replace(/\/+$/, "");

  const PREFS_KEY = "point_and_speak_prefs_v1";
  const RESTORE_KEY = "point_and_speak_reload_v1";
  const SpeechRecognitionCtor =
    window.SpeechRecognition || window.webkitSpeechRecognition || null;

  let prefs = {
    autoSend: true,
    autoSendMs: Number(currentScript?.getAttribute("data-autosend-ms") || 1900),
    lang: currentScript?.getAttribute("data-lang") || "en-US",
    pauseOnHidden: currentScript?.getAttribute("data-pause-on-hidden") === "true",
  };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
    if (saved) prefs = { ...prefs, ...saved };
  } catch {}
  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }

  let listening = false;
  let recognition = null;
  let panelExpanded = false;
  let pinned = false;
  let sseStatus = { state: "connecting", message: "Connecting…", listenerActive: false };
  let finalChunks = [];
  let interimText = "";
  let recentClicks = [];
  let recentSelections = [];
  let currentHover = null;
  let hoverStartTs = 0;
  let autoSendTimer = null;
  let autoSendEndTs = 0;
  let autoSendRaf = null;
  let restartTimer = null;
  let sending = false;
  let speechError = "";
  let hostEl = null;
  let shadowRoot = null;
  let dockEl = null;

  function isOwnUi(node) {
    if (!node) return true;
    if (node === hostEl) return true;
    if (node instanceof Element) {
      return Boolean(node.closest("#pas-vanilla-host") || node.getRootNode() === shadowRoot);
    }
    return false;
  }

  function buildShortSelector(el) {
    if (!el || !el.tagName) return "unknown";
    const tag = el.tagName.toLowerCase();
    if (el.id) return `${tag}#${el.id}`;
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-component");
    if (testId) return `${tag}[data-testid="${testId}"]`;
    const classes =
      typeof el.className === "string"
        ? el.className
            .trim()
            .split(/\s+/)
            .filter((c) => c && !c.startsWith("hover:") && !c.startsWith("focus:") && c.length < 28)
            .slice(0, 2)
        : [];
    return classes.length ? `${tag}.${classes.join(".")}` : tag;
  }

  function buildDomPath(el, depth = 4) {
    const parts = [];
    let cur = el;
    while (cur && cur instanceof Element && cur !== document.body && parts.length < depth) {
      parts.unshift(buildShortSelector(cur));
      if (cur.id || cur.getAttribute("data-testid")) break;
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function findSectionContext(el) {
    if (!el || !(el instanceof Element)) return "Page";
    const dialog = el.closest("[role='dialog'], dialog[open]");
    if (dialog) {
      const h = dialog.querySelector("h1, h2, h3");
      return `Modal: ${h?.textContent?.trim() || "Dialog"}`;
    }
    const sec = el.closest("section[aria-label], section[id], header, nav, aside, main");
    if (sec) return sec.getAttribute("aria-label") || sec.id || sec.tagName.toLowerCase();
    return document.title?.slice(0, 48) || "Page";
  }

  function describeElement(el) {
    if (!el || !(el instanceof Element)) return null;
    const target =
      el.closest("button, a, input, select, [role='tab'], [data-testid], article, section, tr") || el;
    const rawText = (
      target.getAttribute("aria-label") ||
      target.getAttribute("title") ||
      target.innerText ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const shortText = rawText.slice(0, 96);
    const selector = buildShortSelector(target);
    const label = shortText
      ? `${shortText.slice(0, 38)}${shortText.length > 38 ? "…" : ""}`
      : selector;
    const rect = target.getBoundingClientRect();
    return {
      id: `${selector}::${shortText.slice(0, 24)}`,
      tag: target.tagName.toLowerCase(),
      selector,
      path: buildDomPath(target),
      label,
      text: shortText,
      section: findSectionContext(target),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
      ts: Date.now(),
    };
  }

  // Silent background tracking — zero visual overlays
  let hoverTimer = 0;
  document.addEventListener(
    "mousemove",
    (e) => {
      if (!listening && !panelExpanded) return;
      if (isOwnUi(e.target) || hoverTimer) return;
      hoverTimer = window.setTimeout(() => {
        hoverTimer = 0;
        const info = describeElement(e.target);
        if (info && (!currentHover || currentHover.id !== info.id)) {
          currentHover = info;
          hoverStartTs = Date.now();
        }
      }, 90);
    },
    { passive: true }
  );

  document.addEventListener(
    "click",
    (e) => {
      if (isOwnUi(e.target)) return;
      const info = describeElement(e.target);
      if (!info) return;
      recentClicks.push(info);
      const cutoff = Date.now() - 20000;
      recentClicks = recentClicks.filter((c) => c.ts >= cutoff).slice(-12);
    },
    true
  );

  let selTimer = 0;
  function captureTextSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    const node = sel.anchorNode;
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el || isOwnUi(el)) return;
    const info = describeElement(el);
    const entry = {
      selectedText: text.slice(0, 240),
      selector: info?.selector || buildShortSelector(el),
      path: info?.path || buildDomPath(el),
      section: info?.section || findSectionContext(el),
      rect: info?.rect || null,
      ts: Date.now(),
    };
    const last = recentSelections[recentSelections.length - 1];
    if (last && last.selectedText === entry.selectedText && last.selector === entry.selector) {
      last.ts = entry.ts;
    } else {
      recentSelections.push(entry);
    }
    const cutoff = Date.now() - 25000;
    recentSelections = recentSelections.filter((s) => s.ts >= cutoff).slice(-8);
  }

  document.addEventListener("mouseup", () => window.setTimeout(captureTextSelection, 20));
  document.addEventListener("selectionchange", () => {
    window.clearTimeout(selTimer);
    selTimer = window.setTimeout(captureTextSelection, 260);
  });

  function clearAutoSend() {
    if (autoSendTimer) {
      window.clearTimeout(autoSendTimer);
      autoSendTimer = null;
    }
    if (autoSendRaf) {
      cancelAnimationFrame(autoSendRaf);
      autoSendRaf = null;
    }
    autoSendEndTs = 0;
    const bar = shadowRoot?.getElementById("pas-autosend-bar");
    if (bar) bar.style.width = "0%";
  }

  function hasPayloadToSend() {
    const manualInput = shadowRoot?.getElementById("pas-text-input")?.value?.trim() || "";
    const spoken = finalChunks.map((c) => c.text).join(" ").trim();
    return Boolean(spoken || interimText.trim() || manualInput);
  }

  function scheduleAutoSend() {
    clearAutoSend();
    if (!prefs.autoSend || pinned || !hasPayloadToSend() || sending) return;
    const duration = Math.max(600, Number(prefs.autoSendMs) || 1900);
    autoSendEndTs = Date.now() + duration;
    const tick = () => {
      const rem = autoSendEndTs - Date.now();
      const bar = shadowRoot?.getElementById("pas-autosend-bar");
      if (bar) {
        const pct = Math.max(0, Math.min(100, ((duration - rem) / duration) * 100));
        bar.style.width = `${pct}%`;
      }
      if (rem > 0) autoSendRaf = requestAnimationFrame(tick);
    };
    autoSendRaf = requestAnimationFrame(tick);
    autoSendTimer = window.setTimeout(() => {
      clearAutoSend();
      void sendFeedbackNow();
    }, duration);
  }

  function stopListening(reasonStatus) {
    const wasListening = listening;
    listening = false;
    if (restartTimer) {
      window.clearTimeout(restartTimer);
      restartTimer = null;
    }
    clearAutoSend();
    if (recognition) {
      try {
        recognition.onend = null;
        recognition.onerror = null;
        recognition.stop();
      } catch {}
      recognition = null;
    }
    if (wasListening && reasonStatus) {
      sseStatus = { ...sseStatus, state: "paused", message: reasonStatus };
    }
    renderDock();
  }

  // Optional opt-in safeguard (off by default so mic keeps running across tab switches)
  document.addEventListener("visibilitychange", () => {
    if (prefs.pauseOnHidden && document.hidden && listening) {
      interimText = "";
      stopListening("Paused (tab hidden)");
    }
  });

  function scheduleRecognitionRestart(delayMs = 250) {
    if (restartTimer) window.clearTimeout(restartTimer);
    restartTimer = window.setTimeout(() => {
      restartTimer = null;
      if (!listening) return;
      if (prefs.pauseOnHidden && document.hidden) return;
      spawnRecognition();
    }, delayMs);
  }

  function spawnRecognition() {
    if (!SpeechRecognitionCtor || !listening) return;
    if (recognition) {
      try {
        recognition.onend = null;
        recognition.onerror = null;
        recognition.stop();
      } catch {}
      recognition = null;
    }
    try {
      const rec = new SpeechRecognitionCtor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = prefs.lang || "en-US";
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        speechError = "";
        if (sseStatus.state === "paused") {
          sseStatus = {
            ...sseStatus,
            state: sseStatus.listenerActive ? "ready" : "idle",
            message: sseStatus.listenerActive ? "Live · Agent ready" : "Agent paused",
          };
        }
        renderDock();
      };

      rec.onresult = (event) => {
        if (prefs.pauseOnHidden && document.hidden) {
          stopListening("Paused (tab hidden)");
          return;
        }
        clearAutoSend();
        let nextInterim = "";
        let triggerSend = false;

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const text = (res?.[0]?.transcript || "").trim();
          if (!text) continue;
          if (res.isFinal) {
            const now = Date.now();
            captureTextSelection();
            const matchedSelections = recentSelections.filter((s) => now - s.ts <= 8000);
            const matchedElements = [];
            recentClicks
              .filter((c) => now - c.ts <= 6000)
              .forEach((c) => {
                if (!matchedElements.some((m) => m.id === c.id)) matchedElements.push(c);
              });
            if (!matchedElements.length && !matchedSelections.length && currentHover && now - hoverStartTs >= 120) {
              matchedElements.push(currentHover);
            }
            const cleaned = text
              .replace(/\b(send it|apply that|go ahead and apply|ship it)\s*[.!?]*$/i, () => {
                triggerSend = true;
                return "";
              })
              .trim();
            if (cleaned) {
              finalChunks.push({ text: cleaned, ts: now, elements: matchedElements, selections: matchedSelections });
            }
          } else {
            nextInterim += (nextInterim ? " " : "") + text;
          }
        }

        interimText = nextInterim;
        renderDock();

        if (triggerSend && hasPayloadToSend()) {
          void sendFeedbackNow();
        } else if (!interimText && finalChunks.length && prefs.autoSend && !pinned) {
          scheduleAutoSend();
        }
      };

      rec.onerror = (ev) => {
        if (ev.error === "no-speech" || ev.error === "aborted" || ev.error === "network") {
          if (listening) scheduleRecognitionRestart(300);
          return;
        }
        speechError =
          ev.error === "not-allowed" || ev.error === "service-not-allowed"
            ? `Allow microphone for ${window.location.host}`
            : `Mic: ${ev.error}`;
        listening = false;
        panelExpanded = true;
        renderDock();
      };

      rec.onend = () => {
        recognition = null;
        if (listening && !(prefs.pauseOnHidden && document.hidden)) {
          scheduleRecognitionRestart(250);
        }
      };

      recognition = rec;
      rec.start();
    } catch {
      if (listening) scheduleRecognitionRestart(350);
    }
  }

  function startListening() {
    if (listening) return;
    speechError = "";
    if (!SpeechRecognitionCtor) {
      speechError = "Web Speech unavailable — expand to type a note";
      panelExpanded = true;
      renderDock();
      return;
    }
    listening = true;
    renderDock();
    spawnRecognition();
  }

  async function sendFeedbackNow() {
    clearAutoSend();
    captureTextSelection();
    const inputEl = shadowRoot?.getElementById("pas-text-input");
    const manualText = inputEl?.value?.trim() || "";
    const spoken = [...finalChunks.map((c) => c.text), interimText.trim(), manualText]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (!spoken) return;

    sending = true;
    const now = Date.now();
    const payload = {
      source: "point-and-speak-vanilla",
      url: window.location.href,
      pathname: window.location.pathname,
      title: document.title,
      transcript: spoken,
      segments: finalChunks,
      highlightedTexts: recentSelections.filter((s) => now - s.ts <= 15000),
      clickedElements: recentClicks.filter((c) => now - c.ts <= 12000),
      hoverElement: currentHover,
      uiContext: {
        scrollY: Math.round(window.scrollY),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      },
    };

    finalChunks = [];
    interimText = "";
    recentClicks = [];
    recentSelections = [];
    if (inputEl) inputEl.value = "";
    sseStatus = { ...sseStatus, state: "sending", message: "Sending…" };
    renderDock();

    try {
      const res = await fetch(`${BRIDGE_BASE}/api/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      sseStatus = {
        ...sseStatus,
        state: "received",
        message: sseStatus.listenerActive ? "Working…" : "Queued for agent",
      };
    } catch {
      sseStatus = { state: "error", message: "Bridge offline", listenerActive: false };
    } finally {
      sending = false;
      renderDock();
    }
  }

  // Optional CSS hot-swap & state-preserving reload when served by bridge/server.py --serve
  let flashTimer = 0;
  function flashStatus(message, ms = 1800) {
    window.clearTimeout(flashTimer);
    sseStatus = { ...sseStatus, state: "updated", message };
    renderDock();
    flashTimer = window.setTimeout(() => {
      sseStatus = {
        ...sseStatus,
        state: sseStatus.listenerActive ? "ready" : "idle",
        message: sseStatus.listenerActive ? "Live · Agent ready" : "Agent paused",
      };
      renderDock();
    }, ms);
  }

  function hotSwapCss(ts) {
    const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
    links.forEach((link) => {
      const href = link.getAttribute("href") || "";
      if (!href || /^https?:/i.test(href)) return;
      const baseHref = href.split("?")[0];
      const next = document.createElement("link");
      next.rel = "stylesheet";
      next.href = `${baseHref}?v=${ts}`;
      next.onload = () => {
        link.remove();
        flashStatus("Updated ✓");
      };
      link.insertAdjacentElement("afterend", next);
    });
  }

  function connectSse() {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(`${BRIDGE_BASE}/api/events`);
    es.addEventListener("status", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data?.message) {
          sseStatus = data;
          renderDock();
        }
      } catch {}
    });
    es.addEventListener("reload", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.kind === "css") {
          hotSwapCss(data.ts || Date.now());
        } else {
          sessionStorage.setItem(
            RESTORE_KEY,
            JSON.stringify({ scrollY: window.scrollY, wasListening: listening, savedAt: Date.now() })
          );
          window.location.reload();
        }
      } catch {
        window.location.reload();
      }
    });
    es.onerror = () => {
      sseStatus = { state: "error", message: "Bridge offline", listenerActive: false };
      renderDock();
    };
  }

  const STYLES = `
    :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483646; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    .pas-dock { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; color: #f4f4f5; font-size: 12px; -webkit-font-smoothing: antialiased; }
    .pas-panel { width: 360px; max-width: calc(100vw - 32px); overflow: hidden; border-radius: 14px; border: 1px solid rgba(255,255,255,0.14); background: rgba(13,15,20,0.94); box-shadow: 0 20px 50px rgba(0,0,0,0.55); backdrop-filter: blur(16px); }
    .pas-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 12px; border-bottom: 1px solid rgba(255,255,255,0.08); }
    .pas-status-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .pas-status-text { color: #d4d4d8; font-size: 11.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pas-head-actions { display: flex; align-items: center; gap: 5px; }
    .pas-chip-btn { appearance: none; border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05); color: #a1a1aa; border-radius: 7px; padding: 3px 8px; font-size: 10.5px; font-weight: 600; cursor: pointer; }
    .pas-chip-btn.active { border-color: rgba(16,185,129,0.45); background: rgba(16,185,129,0.14); color: #6ee7b7; }
    .pas-chip-btn.pinned { border-color: rgba(99,102,241,0.5); background: rgba(99,102,241,0.18); color: #c7d2fe; }
    .pas-icon-btn { appearance: none; border: none; background: transparent; color: #a1a1aa; width: 22px; height: 22px; border-radius: 6px; font-size: 15px; cursor: pointer; }
    .pas-error { padding: 8px 12px 0; color: #fda4af; font-size: 11px; }
    .pas-input-row { display: flex; align-items: center; gap: 6px; padding: 10px; }
    .pas-text-input { flex: 1; min-width: 0; height: 31px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05); color: #f4f4f5; padding: 0 10px; font-size: 12px; outline: none; }
    .pas-send-btn { appearance: none; border: none; height: 31px; padding: 0 12px; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }
    .pas-bar { position: relative; display: inline-flex; align-items: center; gap: 6px; max-width: 540px; padding: 5px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.14); background: rgba(13,15,20,0.94); box-shadow: 0 14px 40px rgba(0,0,0,0.55); backdrop-filter: blur(16px); overflow: hidden; }
    .pas-mic-btn { appearance: none; border: none; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; border-radius: 999px; background: rgba(255,255,255,0.1); color: #f4f4f5; font-size: 12px; font-weight: 600; cursor: pointer; }
    .pas-mic-btn.is-live { background: #ef4444; color: #fff; box-shadow: 0 0 0 3px rgba(239,68,68,0.28); }
    .pas-live-dot { width: 6px; height: 6px; border-radius: 999px; background: #fff; }
    .pas-kbd { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; padding: 2px 6px; border-radius: 5px; background: rgba(0,0,0,0.35); color: rgba(255,255,255,0.72); }
    .pas-bar-status { appearance: none; border: none; background: transparent; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border-radius: 999px; color: #a1a1aa; font-size: 11.5px; font-weight: 500; white-space: nowrap; cursor: pointer; }
    .pas-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }
    .pas-inline-caption { max-width: 310px; padding: 0 10px 0 4px; color: #e4e4e7; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pas-pill-send { appearance: none; border: none; height: 26px; padding: 0 11px; margin-right: 4px; border-radius: 999px; background: #3b82f6; color: #fff; font-size: 11px; font-weight: 600; cursor: pointer; }
    .pas-bar-progress { position: absolute; left: 14px; right: 14px; bottom: 0; height: 2px; pointer-events: none; }
    .pas-autosend-bar { height: 100%; width: 0%; background: linear-gradient(90deg, #3b82f6, #10b981); }
  `;

  function escapeHtml(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function getDotColor() {
    if (listening) return "#ef4444";
    if (["received", "sending", "working"].includes(sseStatus.state)) return "#3b82f6";
    if (["ready", "updated"].includes(sseStatus.state)) return "#10b981";
    if (sseStatus.state === "paused") return "#a855f7";
    return "#f59e0b";
  }

  function ensureHost() {
    if (hostEl) return;
    hostEl = document.createElement("div");
    hostEl.id = "pas-vanilla-host";
    shadowRoot = hostEl.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLES;
    shadowRoot.appendChild(style);
    dockEl = document.createElement("div");
    dockEl.className = "pas-dock";
    shadowRoot.appendChild(dockEl);
    document.body.appendChild(hostEl);
  }

  function renderDock() {
    ensureHost();
    const spoken = [finalChunks.map((c) => c.text).join(" ").trim(), interimText.trim()].filter(Boolean).join(" ").trim();
    const prevVal = shadowRoot.getElementById("pas-text-input")?.value || "";
    const hadFocus = shadowRoot.activeElement?.id === "pas-text-input";
    const dotColor = getDotColor();
    const isAuto = prefs.autoSend && !pinned;

    dockEl.innerHTML = `
      ${panelExpanded || pinned ? `
        <div class="pas-panel">
          <div class="pas-panel-head">
            <div class="pas-status-wrap">
              <span class="pas-dot" style="background:${dotColor}"></span>
              <span class="pas-status-text">${escapeHtml(sseStatus.message)}</span>
            </div>
            <div class="pas-head-actions">
              <button type="button" class="pas-chip-btn ${isAuto ? "active" : ""}" id="pas-auto-btn">Auto</button>
              <button type="button" class="pas-chip-btn ${pinned ? "pinned" : ""}" id="pas-pin-btn">Pin</button>
              <button type="button" class="pas-icon-btn" id="pas-collapse-btn">×</button>
            </div>
          </div>
          ${speechError ? `<div class="pas-error">${escapeHtml(speechError)}</div>` : ""}
          <div class="pas-input-row">
            <input type="text" id="pas-text-input" class="pas-text-input" placeholder="Type a note (clicks & highlights attach silently)…" value="${escapeHtml(prevVal)}" />
            <button type="button" class="pas-send-btn" id="pas-send-btn" ${sending ? "disabled" : ""}>Send</button>
          </div>
        </div>
      ` : ""}
      <div class="pas-bar">
        <button type="button" class="pas-mic-btn ${listening ? "is-live" : ""}" id="pas-mic-btn" title="Toggle Point & Speak (⌥ Space)">
          ${listening ? `<span class="pas-live-dot"></span>` : ""}
          <svg viewBox="0 0 16 16" fill="none" width="13" height="13" aria-hidden="true">
            <rect x="5.5" y="2" width="5" height="8" rx="2.5" stroke="currentColor" stroke-width="1.4" />
            <path d="M3.25 7.75C3.25 10.37 5.38 12.5 8 12.5C10.62 12.5 12.75 10.37 12.75 7.75M8 12.5V14.5M5.75 14.5H10.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
          </svg>
          <span>${listening ? "Listening" : "Voice"}</span>
          ${!listening ? `<kbd class="pas-kbd">⌥Space</kbd>` : ""}
        </button>
        ${spoken ? `<span class="pas-inline-caption" title="${escapeHtml(spoken)}">${escapeHtml(spoken)}</span>` : `
          <button type="button" class="pas-bar-status" id="pas-expand-btn">
            <span class="pas-dot" style="background:${dotColor}"></span>
            <span>${escapeHtml(sseStatus.message)}</span>
          </button>
        `}
        ${spoken && !isAuto ? `<button type="button" class="pas-pill-send" id="pas-pill-send-btn">Send</button>` : ""}
        <div class="pas-bar-progress"><div class="pas-autosend-bar" id="pas-autosend-bar"></div></div>
      </div>
    `;

    shadowRoot.getElementById("pas-mic-btn")?.addEventListener("click", () => (listening ? stopListening() : startListening()));
    shadowRoot.getElementById("pas-expand-btn")?.addEventListener("click", () => {
      panelExpanded = !panelExpanded;
      if (!panelExpanded) pinned = false;
      renderDock();
    });
    shadowRoot.getElementById("pas-collapse-btn")?.addEventListener("click", () => {
      panelExpanded = false;
      pinned = false;
      renderDock();
    });
    shadowRoot.getElementById("pas-auto-btn")?.addEventListener("click", () => {
      prefs.autoSend = !prefs.autoSend;
      if (prefs.autoSend) pinned = false;
      if (!prefs.autoSend) clearAutoSend();
      savePrefs();
      renderDock();
    });
    shadowRoot.getElementById("pas-pin-btn")?.addEventListener("click", () => {
      pinned = !pinned;
      if (pinned) {
        panelExpanded = true;
        clearAutoSend();
      }
      renderDock();
    });
    shadowRoot.getElementById("pas-send-btn")?.addEventListener("click", () => void sendFeedbackNow());
    shadowRoot.getElementById("pas-pill-send-btn")?.addEventListener("click", () => void sendFeedbackNow());

    const inputEl = shadowRoot.getElementById("pas-text-input");
    if (inputEl) {
      if (hadFocus) {
        inputEl.focus();
        inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
      }
      inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          void sendFeedbackNow();
        }
      });
    }
  }

  document.addEventListener("keydown", (e) => {
    if (e.altKey && e.code === "Space") {
      e.preventDefault();
      if (listening) stopListening();
      else startListening();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && (listening || panelExpanded)) {
      e.preventDefault();
      void sendFeedbackNow();
      return;
    }
    if (e.key === "Escape" && autoSendTimer) {
      e.stopPropagation();
      clearAutoSend();
    }
  });

  function restoreAfterReload() {
    try {
      const snap = JSON.parse(sessionStorage.getItem(RESTORE_KEY) || "null");
      sessionStorage.removeItem(RESTORE_KEY);
      if (!snap || Date.now() - (snap.savedAt || 0) > 10000) return;
      requestAnimationFrame(() => {
        if (typeof snap.scrollY === "number" && snap.scrollY > 0) {
          window.scrollTo({ top: snap.scrollY, behavior: "instant" });
        }
        flashStatus("Updated ✓", 2000);
        if (snap.wasListening && !document.hidden) {
          setTimeout(() => startListening(), 120);
        }
      });
    } catch {}
  }

  function init() {
    renderDock();
    connectSse();
    restoreAfterReload();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(init, 20));
  } else {
    setTimeout(init, 20);
  }
})();
