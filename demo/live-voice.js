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
    (/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname)
      ? window.location.origin
      : "http://127.0.0.1:4747")
  ).replace(/\/+$/, "");

  const PREFS_KEY = "point_and_speak_prefs_v2";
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

  // Live waveform & timer state
  let listenStartedAt = 0;
  let elapsedSec = 0;
  let timerInterval = null;
  let audioStream = null;
  let audioCtx = null;
  let audioRaf = null;
  let micBars = [0.22, 0.36, 0.28, 0.2];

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
    if (el.id) return `#${el.id}`;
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
    const explicitLabel = target.getAttribute("data-label") || target.getAttribute("aria-label") || target.getAttribute("title");
    const heading = target.querySelector?.("h1, h2, h3, .kpi-label")?.textContent?.trim();
    const rawText = (explicitLabel || heading || target.innerText || "").replace(/\s+/g, " ").trim();
    const shortText = rawText.slice(0, 96);
    const selector = buildShortSelector(target);
    const label = shortText
      ? `${shortText.slice(0, 26)}${shortText.length > 26 ? "…" : ""}`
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

  function formatTargetSummary() {
    const now = Date.now();
    const clicks = recentClicks.filter((c) => now - c.ts <= 20000);
    const sels = recentSelections.filter((s) => now - s.ts <= 25000);
    if (sels.length && clicks.length) {
      return `${clicks.length} pinned · ${sels.length} highlight`;
    }
    if (sels.length) {
      const s = sels[sels.length - 1];
      const snippet = s.selectedText.length > 22 ? `${s.selectedText.slice(0, 22)}…` : s.selectedText;
      return `"${snippet}" · ${s.selector}`;
    }
    if (clicks.length > 1) {
      return `${clicks.length} elements pinned`;
    }
    if (clicks.length === 1) {
      const c = clicks[0];
      return c.label !== c.selector ? `${c.label} · ${c.selector}` : c.selector;
    }
    if (currentHover) {
      return currentHover.label !== currentHover.selector
        ? `${currentHover.label} · ${currentHover.selector}`
        : currentHover.selector;
    }
    return "Point or highlight as you talk";
  }

  function updateTargetPillLive() {
    const el = shadowRoot?.getElementById("pas-target-text");
    if (el) {
      const text = formatTargetSummary();
      el.textContent = text;
      const pill = shadowRoot?.getElementById("pas-target-pill");
      if (pill) {
        const active = text !== "Point or highlight as you talk";
        pill.classList.toggle("is-active", active);
      }
    }
  }

  // Silent background tracking — zero intrusive overlays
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
          updateTargetPillLive();
        }
      }, 75);
    },
    { passive: true }
  );

  document.addEventListener(
    "click",
    (e) => {
      if (isOwnUi(e.target)) return;
      const info = describeElement(e.target);
      if (!info) return;
      if (!recentClicks.some((c) => c.id === info.id && Date.now() - c.ts < 8000)) {
        recentClicks.push(info);
      }
      const cutoff = Date.now() - 20000;
      recentClicks = recentClicks.filter((c) => c.ts >= cutoff).slice(-12);
      updateTargetPillLive();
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
    updateTargetPillLive();
  }

  document.addEventListener("mouseup", () => window.setTimeout(captureTextSelection, 20));
  document.addEventListener("selectionchange", () => {
    window.clearTimeout(selTimer);
    selTimer = window.setTimeout(captureTextSelection, 220);
  });

  // Live waveform + elapsed timer
  function formatTimer(sec) {
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function paintWaveform() {
    if (!shadowRoot) return;
    for (let i = 0; i < 4; i++) {
      const bar = shadowRoot.getElementById(`pas-bar-${i}`);
      if (bar) {
        bar.style.height = `${Math.round(4 + (micBars[i] || 0.2) * 11)}px`;
      }
    }
  }

  function startAmbientWaveform() {
    let last = 0;
    const tick = (now) => {
      if (!listening) return;
      if (now - last >= 75) {
        last = now;
        const speakingBoost = interimText ? 0.42 : 0.12;
        const t = now / 180;
        micBars = [
          Math.min(1, Math.max(0.18, 0.24 + speakingBoost * Math.abs(Math.sin(t * 1.1)))),
          Math.min(1, Math.max(0.22, 0.34 + speakingBoost * Math.abs(Math.sin(t * 1.5 + 1.1)))),
          Math.min(1, Math.max(0.2, 0.3 + speakingBoost * Math.abs(Math.sin(t * 1.3 + 2.3)))),
          Math.min(1, Math.max(0.16, 0.2 + speakingBoost * Math.abs(Math.sin(t * 1.7 + 3.4)))),
        ];
        paintWaveform();
      }
      audioRaf = requestAnimationFrame(tick);
    };
    audioRaf = requestAnimationFrame(tick);
  }

  function stopMicMeter() {
    if (audioRaf) {
      cancelAnimationFrame(audioRaf);
      audioRaf = null;
    }
    if (timerInterval) {
      window.clearInterval(timerInterval);
      timerInterval = null;
    }
    elapsedSec = 0;
    if (audioStream) {
      audioStream.getTracks().forEach((t) => t.stop());
      audioStream = null;
    }
    if (audioCtx) {
      try {
        void audioCtx.close();
      } catch {}
      audioCtx = null;
    }
    micBars = [0.22, 0.36, 0.28, 0.2];
  }

  function startMicMeter() {
    stopMicMeter();
    listenStartedAt = Date.now();
    elapsedSec = 0;
    timerInterval = window.setInterval(() => {
      elapsedSec = Math.floor((Date.now() - listenStartedAt) / 1000);
      const label = formatTimer(elapsedSec);
      const t1 = shadowRoot?.getElementById("pas-timer-pill");
      const t2 = shadowRoot?.getElementById("pas-timer-card");
      if (t1) t1.textContent = label;
      if (t2) t2.textContent = label;
    }, 500);

    if (!navigator.mediaDevices?.getUserMedia) {
      startAmbientWaveform();
      return;
    }

    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (!listening) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        audioStream = stream;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
          startAmbientWaveform();
          return;
        }
        const ctx = new AudioCtx();
        audioCtx = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.65;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let last = 0;
        const tick = (now) => {
          if (!listening) return;
          if (now - last >= 55) {
            last = now;
            analyser.getByteFrequencyData(data);
            const band = (a, b) => {
              let sum = 0;
              for (let i = a; i < b && i < data.length; i++) sum += data[i] || 0;
              return Math.min(1, Math.max(0.18, sum / Math.max(1, b - a) / 140));
            };
            micBars = [band(1, 4), band(4, 9), band(9, 15), band(15, 22)];
            paintWaveform();
          }
          audioRaf = requestAnimationFrame(tick);
        };
        audioRaf = requestAnimationFrame(tick);
      })
      .catch(() => {
        if (listening) startAmbientWaveform();
      });
  }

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
    stopMicMeter();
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

  function discardListening() {
    stopListening();
    finalChunks = [];
    interimText = "";
    recentClicks = [];
    recentSelections = [];
    sseStatus = {
      ...sseStatus,
      state: sseStatus.listenerActive ? "ready" : "idle",
      message: "Discarded · Ready",
    };
    renderDock();
  }

  function stopAndSend() {
    const hasSpoken = hasPayloadToSend();
    stopListening();
    if (hasSpoken) {
      void sendFeedbackNow();
    }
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
            message: sseStatus.listenerActive ? "Ready" : "Agent paused",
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
            if (!matchedElements.length && !matchedSelections.length && currentHover && now - hoverStartTs >= 100) {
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
        stopMicMeter();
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
    startMicMeter();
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
    sseStatus = { ...sseStatus, state: "sending", message: "Sent → Editing…" };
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
        message: sseStatus.listenerActive ? "Sent → Editing…" : "Queued for agent",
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
  function flashStatus(message, ms = 2000) {
    window.clearTimeout(flashTimer);
    sseStatus = { ...sseStatus, state: "updated", message };
    renderDock();
    flashTimer = window.setTimeout(() => {
      sseStatus = {
        ...sseStatus,
        state: sseStatus.listenerActive ? "ready" : "idle",
        message: sseStatus.listenerActive ? "Ready" : "Agent paused",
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
    :host {
      all: initial;
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 2147483646;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    .pas-dock {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      color: #f4f4f5;
      font-size: 12px;
      line-height: 1.4;
      -webkit-font-smoothing: antialiased;
    }
    .pas-card {
      width: 380px;
      max-width: calc(100vw - 32px);
      overflow: hidden;
      border-radius: 16px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(15, 17, 21, 0.95);
      box-shadow: 0 22px 54px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .pas-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 13px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .pas-live-meta {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .pas-pulse-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #10b981;
      box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.22);
      animation: pas-pulse 1.2s ease-in-out infinite;
      flex-shrink: 0;
    }
    @keyframes pas-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.84); }
    }
    .pas-card-title {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: #e4e4e7;
      white-space: nowrap;
    }
    .pas-timer {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: #a1a1aa;
    }
    .pas-transcript-body {
      max-height: 118px;
      min-height: 48px;
      overflow-y: auto;
      padding: 11px 14px;
      font-size: 13px;
      line-height: 1.52;
      color: #f4f4f5;
      word-break: break-word;
    }
    .pas-transcript-interim {
      color: #a1a1aa;
      font-style: italic;
    }
    .pas-transcript-empty {
      color: #71717a;
    }
    .pas-card-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 12px;
      border-top: 1px solid rgba(255, 255, 255, 0.07);
      background: rgba(255, 255, 255, 0.02);
    }
    .pas-target-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      max-width: 242px;
      padding: 2.5px 8px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.09);
      background: rgba(255, 255, 255, 0.04);
      color: #9ca3af;
      font-size: 10.5px;
      font-weight: 500;
      transition: all 150ms ease;
    }
    .pas-target-pill.is-active {
      border-color: rgba(16, 185, 129, 0.34);
      background: rgba(16, 185, 129, 0.11);
      color: #a7f3d0;
    }
    .pas-target-dot {
      width: 5px;
      height: 5px;
      border-radius: 999px;
      background: currentColor;
      flex-shrink: 0;
    }
    .pas-target-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
    }
    .pas-panel {
      width: 360px;
      max-width: calc(100vw - 32px);
      overflow: hidden;
      border-radius: 14px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(15, 17, 21, 0.95);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .pas-panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    .pas-status-wrap { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .pas-status-text { color: #d4d4d8; font-size: 11.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pas-head-actions { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
    .pas-chip-btn {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.13);
      background: rgba(255, 255, 255, 0.05);
      color: #a1a1aa;
      border-radius: 6px;
      padding: 2.5px 7px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all 140ms ease;
    }
    .pas-chip-btn:hover { color: #fff; background: rgba(255, 255, 255, 0.1); }
    .pas-chip-btn.active { border-color: rgba(16, 185, 129, 0.45); background: rgba(16, 185, 129, 0.15); color: #6ee7b7; }
    .pas-chip-btn.pinned { border-color: rgba(99, 102, 241, 0.5); background: rgba(99, 102, 241, 0.18); color: #c7d2fe; }
    .pas-icon-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: #a1a1aa;
      width: 22px;
      height: 22px;
      border-radius: 6px;
      font-size: 15px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .pas-icon-btn:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
    .pas-error { padding: 8px 12px 0; color: #fda4af; font-size: 11px; }
    .pas-input-row { display: flex; align-items: center; gap: 6px; padding: 10px; }
    .pas-text-input {
      flex: 1;
      min-width: 0;
      height: 31px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.05);
      color: #f4f4f5;
      padding: 0 10px;
      font-size: 12px;
      outline: none;
    }
    .pas-text-input:focus { border-color: rgba(16, 185, 129, 0.65); }
    .pas-send-btn {
      appearance: none;
      border: none;
      height: 31px;
      padding: 0 12px;
      border-radius: 8px;
      background: #10b981;
      color: #052e16;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    .pas-send-btn:hover { background: #34d399; }
    .pas-bar {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 540px;
      padding: 5px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(15, 17, 21, 0.95);
      box-shadow: 0 16px 44px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.09);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      overflow: hidden;
    }
    .pas-mic-btn {
      appearance: none;
      border: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 12px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.1);
      color: #f4f4f5;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background 140ms ease;
    }
    .pas-mic-btn:hover { background: rgba(255, 255, 255, 0.16); }
    .pas-wave-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 32px;
      padding: 0 12px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.34);
      color: #a7f3d0;
    }
    .pas-wave-bars {
      display: inline-flex;
      align-items: center;
      gap: 2.5px;
      height: 15px;
    }
    .pas-wave-bar {
      width: 2.5px;
      border-radius: 999px;
      background: #34d399;
      transition: height 75ms ease;
    }
    .pas-stop-send-btn {
      appearance: none;
      border: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 14px;
      border-radius: 999px;
      background: #10b981;
      color: #052e16;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: background 140ms ease;
    }
    .pas-stop-send-btn:hover { background: #34d399; }
    .pas-stop-send-btn:disabled { opacity: 0.5; cursor: default; }
    .pas-discard-btn {
      appearance: none;
      border: none;
      width: 32px;
      height: 32px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      color: #a1a1aa;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 140ms ease;
    }
    .pas-discard-btn:hover { background: rgba(244, 63, 94, 0.2); color: #fda4af; }
    .pas-kbd {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      padding: 2px 6px;
      border-radius: 5px;
      background: rgba(0, 0, 0, 0.38);
      color: rgba(255, 255, 255, 0.72);
    }
    .pas-bar-status {
      appearance: none;
      border: none;
      background: transparent;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 10px;
      border-radius: 999px;
      color: #a1a1aa;
      font-size: 11.5px;
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
      transition: background 140ms ease, color 140ms ease;
    }
    .pas-bar-status:hover { background: rgba(255, 255, 255, 0.08); color: #f4f4f5; }
    .pas-dot { width: 6.5px; height: 6.5px; border-radius: 999px; flex-shrink: 0; }
    .pas-bar-progress {
      position: absolute;
      left: 14px;
      right: 14px;
      bottom: 0;
      height: 2px;
      pointer-events: none;
    }
    .pas-autosend-bar {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #3b82f6, #10b981);
      border-radius: 2px;
    }
  `;

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getDotColor() {
    if (listening) return "#10b981";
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
    const finalStr = finalChunks.map((c) => c.text).join(" ").trim();
    const interimStr = interimText.trim();
    const hasTranscript = Boolean(finalStr || interimStr);
    const prevVal = shadowRoot.getElementById("pas-text-input")?.value || "";
    const hadFocus = shadowRoot.activeElement?.id === "pas-text-input";
    const dotColor = getDotColor();
    const isAuto = prefs.autoSend && !pinned;
    const targetSummary = formatTargetSummary();
    const targetActive = targetSummary !== "Point or highlight as you talk";
    const timerLabel = formatTimer(elapsedSec);

    dockEl.innerHTML = `
      ${
        listening || hasTranscript
          ? `
        <div class="pas-card" id="pas-transcript-card">
          <div class="pas-card-head">
            <div class="pas-live-meta">
              <span class="pas-pulse-dot" style="${listening ? "" : "animation:none;background:#10b981;box-shadow:none;"}"></span>
              <span class="pas-card-title">${listening ? "Transcribing live" : "Ready to send"}</span>
              ${listening ? `<span class="pas-timer" id="pas-timer-card">${timerLabel}</span>` : ""}
            </div>
            <div class="pas-head-actions">
              <button type="button" class="pas-chip-btn ${isAuto ? "active" : ""}" id="pas-card-auto-btn" title="Auto-send after natural pause">Auto</button>
              <button type="button" class="pas-chip-btn ${pinned ? "pinned" : ""}" id="pas-card-pin-btn" title="Pin & hold manual send">Pin</button>
            </div>
          </div>
          <div class="pas-transcript-body" id="pas-transcript-body">
            ${
              hasTranscript
                ? `<span>${escapeHtml(finalStr)}</span>${finalStr && interimStr ? " " : ""}${
                    interimStr ? `<span class="pas-transcript-interim">${escapeHtml(interimStr)}</span>` : ""
                  }`
                : `<span class="pas-transcript-empty">Listening… point at any element and speak.</span>`
            }
          </div>
          <div class="pas-card-foot">
            <div class="pas-target-pill ${targetActive ? "is-active" : ""}" id="pas-target-pill" title="${escapeHtml(targetSummary)}">
              <span class="pas-target-dot"></span>
              <span class="pas-target-text" id="pas-target-text">${escapeHtml(targetSummary)}</span>
            </div>
            <span class="pas-timer" style="font-size:10px;color:#71717a;">${isAuto ? "Auto-send" : "Manual"}</span>
          </div>
        </div>
      `
          : ""
      }

      ${
        panelExpanded || (pinned && !listening)
          ? `
        <div class="pas-panel">
          <div class="pas-panel-head">
            <div class="pas-status-wrap">
              <span class="pas-dot" style="background:${dotColor}"></span>
              <span class="pas-status-text">${escapeHtml(sseStatus.message)}</span>
            </div>
            <div class="pas-head-actions">
              <button type="button" class="pas-chip-btn ${isAuto ? "active" : ""}" id="pas-auto-btn">Auto</button>
              <button type="button" class="pas-chip-btn ${pinned ? "pinned" : ""}" id="pas-pin-btn">Pin</button>
              <button type="button" class="pas-icon-btn" id="pas-collapse-btn" aria-label="Minimize">×</button>
            </div>
          </div>
          ${speechError ? `<div class="pas-error">${escapeHtml(speechError)}</div>` : ""}
          <div class="pas-input-row">
            <input type="text" id="pas-text-input" class="pas-text-input" placeholder="Type a note (clicks & highlights attach silently)…" value="${escapeHtml(prevVal)}" />
            <button type="button" class="pas-send-btn" id="pas-send-btn" ${sending ? "disabled" : ""}>Send</button>
          </div>
        </div>
      `
          : ""
      }

      <div class="pas-bar">
        ${
          listening
            ? `
          <div class="pas-wave-badge" title="Mic is live and capturing audio">
            <span class="pas-wave-bars" aria-hidden="true">
              ${micBars
                .map(
                  (lvl, idx) =>
                    `<span class="pas-wave-bar" id="pas-bar-${idx}" style="height:${Math.round(4 + lvl * 11)}px"></span>`
                )
                .join("")}
            </span>
            <span class="pas-timer" id="pas-timer-pill" style="color:#a7f3d0;font-weight:600;">${timerLabel}</span>
          </div>
          <button type="button" class="pas-stop-send-btn" id="pas-stop-send-btn" ${sending ? "disabled" : ""} title="${hasTranscript ? "Stop & send (⌥ Space)" : "Stop listening (⌥ Space)"}">
            <svg viewBox="0 0 16 16" fill="none" width="12" height="12" aria-hidden="true">
              <path d="M2.5 8.5L13.5 2.5L10 13.5L7.6 9.4L2.5 8.5Z" fill="currentColor" />
            </svg>
            <span>${hasTranscript ? "Stop & Send" : "Stop"}</span>
          </button>
          <button type="button" class="pas-discard-btn" id="pas-discard-btn" title="Discard (Esc)" aria-label="Discard recording">
            <svg viewBox="0 0 16 16" fill="none" width="13" height="13" aria-hidden="true">
              <path d="M3 4.5H13M6 4.5V3.25C6 2.84 6.34 2.5 6.75 2.5H9.25C9.66 2.5 10 2.84 10 3.25V4.5M5 4.5L5.6 12.6C5.64 13.1 6.06 13.5 6.56 13.5H9.44C9.94 13.5 10.36 13.1 10.4 12.6L11 4.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        `
            : `
          <button type="button" class="pas-mic-btn" id="pas-mic-btn" title="Start Point & Speak (⌥ Space)">
            <svg viewBox="0 0 16 16" fill="none" width="13" height="13" aria-hidden="true">
              <rect x="5.5" y="2" width="5" height="8" rx="2.5" stroke="currentColor" stroke-width="1.4" />
              <path d="M3.25 7.75C3.25 10.37 5.38 12.5 8 12.5C10.62 12.5 12.75 10.37 12.75 7.75M8 12.5V14.5M5.75 14.5H10.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
            </svg>
            <span>Voice</span>
            <kbd class="pas-kbd">⌥Space</kbd>
          </button>
          ${
            hasTranscript
              ? `
            <button type="button" class="pas-stop-send-btn" id="pas-pill-send-btn" ${sending ? "disabled" : ""}>Send</button>
            <button type="button" class="pas-discard-btn" id="pas-discard-btn" aria-label="Discard">×</button>
          `
              : `
            <button type="button" class="pas-bar-status" id="pas-expand-btn" title="Expand note box & Auto/Pin controls">
              <span class="pas-dot" style="background:${dotColor}"></span>
              <span>${escapeHtml(sseStatus.message)}</span>
            </button>
          `
          }
        `
        }
        <div class="pas-bar-progress"><div class="pas-autosend-bar" id="pas-autosend-bar"></div></div>
      </div>
    `;

    const bodyEl = shadowRoot.getElementById("pas-transcript-body");
    if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;

    shadowRoot.getElementById("pas-mic-btn")?.addEventListener("click", startListening);
    shadowRoot.getElementById("pas-stop-send-btn")?.addEventListener("click", stopAndSend);
    shadowRoot.getElementById("pas-discard-btn")?.addEventListener("click", discardListening);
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

    const toggleAuto = () => {
      prefs.autoSend = !prefs.autoSend;
      if (prefs.autoSend) pinned = false;
      if (!prefs.autoSend) clearAutoSend();
      savePrefs();
      renderDock();
    };
    const togglePin = () => {
      pinned = !pinned;
      if (pinned) clearAutoSend();
      renderDock();
    };

    shadowRoot.getElementById("pas-auto-btn")?.addEventListener("click", toggleAuto);
    shadowRoot.getElementById("pas-card-auto-btn")?.addEventListener("click", toggleAuto);
    shadowRoot.getElementById("pas-pin-btn")?.addEventListener("click", togglePin);
    shadowRoot.getElementById("pas-card-pin-btn")?.addEventListener("click", togglePin);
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
      if (listening) stopAndSend();
      else startListening();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && (listening || panelExpanded)) {
      e.preventDefault();
      stopAndSend();
      return;
    }
    if (e.key === "Escape") {
      if (autoSendTimer) {
        e.stopPropagation();
        clearAutoSend();
      } else if (listening) {
        e.preventDefault();
        discardListening();
      }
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
