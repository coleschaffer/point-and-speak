"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";

export interface LiveVoiceDockProps {
  /** Local bridge URL (defaults to http://127.0.0.1:4747) */
  bridgeUrl?: string;
  /** Override dev-host check; by default only mounts on localhost / 127.0.0.1 */
  enabled?: boolean;
  /** Auto-send pause delay in milliseconds (default: 1900) */
  autoSendMs?: number;
  /** BCP-47 speech recognition language (default: en-US) */
  lang?: string;
  /** Corner position (default: bottom-right) */
  position?: "bottom-right" | "bottom-left";
  /** Optional: auto-pause mic when switching away from the tab (default: false) */
  pauseOnHidden?: boolean;
}

type SpeechRec = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((ev: SpeechRecEvent) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

type SpeechRecEvent = {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0?: { transcript?: string };
  }>;
};

type ElementInfo = {
  id: string;
  tag: string;
  selector: string;
  path: string;
  label: string;
  text: string;
  section: string;
  rect: { x: number; y: number; w: number; h: number };
  ts: number;
};

type SelectionInfo = {
  selectedText: string;
  selector: string;
  path: string;
  section: string;
  ts: number;
};

type SpeechChunk = {
  text: string;
  ts: number;
  elements: ElementInfo[];
  selections: SelectionInfo[];
};

type BridgeStatus = {
  state: string;
  message: string;
  listenerActive?: boolean;
};

const PREFS_KEY = "point_and_speak_react_prefs_v2";
const RESTORE_KEY = "point_and_speak_react_listening";

function isOwnDock(el: EventTarget | null): boolean {
  if (!el || !(el instanceof Element)) return true;
  return Boolean(el.closest("[data-point-and-speak='true']"));
}

function buildShortSelector(el: Element): string {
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

function buildDomPath(el: Element, depth = 4): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== document.body && parts.length < depth) {
    parts.unshift(buildShortSelector(cur));
    if (cur.id || cur.getAttribute("data-testid")) break;
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

function findSection(el: Element): string {
  const dialog = el.closest("[role='dialog'], dialog[open]");
  if (dialog) {
    const h = dialog.querySelector("h1, h2, h3");
    return `Modal: ${h?.textContent?.trim() || "Dialog"}`;
  }
  const sec = el.closest("section[aria-label], section[id], header, nav, aside, main");
  if (sec) {
    return sec.getAttribute("aria-label") || sec.id || sec.tagName.toLowerCase();
  }
  return document.title?.slice(0, 48) || "Page";
}

function describeElement(el: EventTarget | null): ElementInfo | null {
  if (!el || !(el instanceof Element)) return null;
  const target =
    el.closest("button, a, input, select, [role='tab'], [data-testid], article, section, tr") || el;
  const explicitLabel =
    target.getAttribute("data-label") ||
    target.getAttribute("aria-label") ||
    target.getAttribute("title");
  const heading = target.querySelector("h1, h2, h3, .kpi-label")?.textContent?.trim();
  const rawText = (explicitLabel || heading || (target as HTMLElement).innerText || "")
    .replace(/\s+/g, " ")
    .trim();
  const shortText = rawText.slice(0, 96);
  const selector = buildShortSelector(target);
  const label = shortText
    ? `${shortText.slice(0, 26)}${shortText.length > 26 ? "…" : ""}`
    : selector;
  const r = target.getBoundingClientRect();
  return {
    id: `${selector}::${shortText.slice(0, 24)}`,
    tag: target.tagName.toLowerCase(),
    selector,
    path: buildDomPath(target),
    label,
    text: shortText,
    section: findSection(target),
    rect: {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
    },
    ts: Date.now(),
  };
}

export default function LiveVoiceDock({
  bridgeUrl = "http://127.0.0.1:4747",
  enabled,
  autoSendMs = 1900,
  lang = "en-US",
  position = "bottom-right",
  pauseOnHidden = false,
}: LiveVoiceDockProps) {
  const isLocalHost =
    typeof window !== "undefined" &&
    /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
  const shouldMount = enabled !== undefined ? enabled : isLocalHost;
  const cleanBridge = bridgeUrl.replace(/\/+$/, "");

  const [mounted, setMounted] = useState(false);
  const [listening, setListening] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [autoSend, setAutoSend] = useState(true);
  const [sending, setSending] = useState(false);
  const [finalText, setFinalText] = useState("");
  const [interimText, setInterimText] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [micBars, setMicBars] = useState<[number, number, number, number]>([0.22, 0.36, 0.28, 0.2]);
  const [targetSummary, setTargetSummary] = useState("Point or highlight as you talk");
  const [manualNote, setManualNote] = useState("");
  const [speechError, setSpeechError] = useState("");
  const [progressPct, setProgressPct] = useState(0);
  const [status, setStatus] = useState<BridgeStatus>({
    state: "connecting",
    message: "Connecting…",
    listenerActive: false,
  });

  const recRef = useRef<SpeechRec | null>(null);
  const listeningRef = useRef(false);
  const autoSendRef = useRef(true);
  const pinnedRef = useRef(false);
  const expandedRef = useRef(false);
  const manualNoteRef = useRef("");
  const pauseOnHiddenRef = useRef(pauseOnHidden);
  const chunksRef = useRef<SpeechChunk[]>([]);
  const interimRef = useRef("");
  const clicksRef = useRef<ElementInfo[]>([]);
  const selectionsRef = useRef<SelectionInfo[]>([]);
  const hoverRef = useRef<ElementInfo | null>(null);
  const hoverTsRef = useRef(0);
  const autoTimerRef = useRef<number | null>(null);
  const autoRafRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioRafRef = useRef<number | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);

  const refreshTargetSummary = useCallback(() => {
    const now = Date.now();
    const clicks = clicksRef.current.filter((c) => now - c.ts <= 20000);
    const sels = selectionsRef.current.filter((s) => now - s.ts <= 25000);
    if (sels.length && clicks.length) {
      setTargetSummary(`${clicks.length} pinned · ${sels.length} highlight`);
      return;
    }
    if (sels.length) {
      const s = sels[sels.length - 1];
      const snippet = s.selectedText.length > 22 ? `${s.selectedText.slice(0, 22)}…` : s.selectedText;
      setTargetSummary(`"${snippet}" · ${s.selector}`);
      return;
    }
    if (clicks.length > 1) {
      setTargetSummary(`${clicks.length} elements pinned`);
      return;
    }
    if (clicks.length === 1) {
      const c = clicks[0];
      setTargetSummary(c.label !== c.selector ? `${c.label} · ${c.selector}` : c.selector);
      return;
    }
    if (hoverRef.current) {
      const h = hoverRef.current;
      setTargetSummary(h.label !== h.selector ? `${h.label} · ${h.selector}` : h.selector);
      return;
    }
    setTargetSummary("Point or highlight as you talk");
  }, []);

  useEffect(() => {
    if (!listening) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [listening]);

  useEffect(() => {
    if (transcriptBoxRef.current) {
      transcriptBoxRef.current.scrollTop = transcriptBoxRef.current.scrollHeight;
    }
  }, [finalText, interimText]);

  useEffect(() => {
    autoSendRef.current = autoSend;
  }, [autoSend]);

  useEffect(() => {
    pinnedRef.current = pinned;
  }, [pinned]);

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => {
    manualNoteRef.current = manualNote;
  }, [manualNote]);

  useEffect(() => {
    pauseOnHiddenRef.current = pauseOnHidden;
  }, [pauseOnHidden]);

  useEffect(() => {
    setMounted(true);
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
      if (saved && typeof saved.autoSend === "boolean") {
        setAutoSend(saved.autoSend);
      }
    } catch {}
  }, []);

  const clearAutoSend = useCallback(() => {
    if (autoTimerRef.current) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    if (autoRafRef.current) {
      cancelAnimationFrame(autoRafRef.current);
      autoRafRef.current = null;
    }
    setProgressPct(0);
  }, []);

  const stopMicMeter = useCallback(() => {
    if (audioRafRef.current) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = null;
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((t) => t.stop());
      audioStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      try {
        void audioCtxRef.current.close();
      } catch {}
      audioCtxRef.current = null;
    }
    setMicBars([0.22, 0.36, 0.28, 0.2]);
  }, []);

  const startMicMeter = useCallback(() => {
    const startAmbient = () => {
      let last = 0;
      const tick = (now: number) => {
        if (!listeningRef.current) return;
        if (now - last >= 75) {
          last = now;
          const boost = interimRef.current ? 0.42 : 0.12;
          const t = now / 180;
          setMicBars([
            Math.min(1, Math.max(0.18, 0.24 + boost * Math.abs(Math.sin(t * 1.1)))),
            Math.min(1, Math.max(0.22, 0.34 + boost * Math.abs(Math.sin(t * 1.5 + 1.1)))),
            Math.min(1, Math.max(0.2, 0.3 + boost * Math.abs(Math.sin(t * 1.3 + 2.3)))),
            Math.min(1, Math.max(0.16, 0.2 + boost * Math.abs(Math.sin(t * 1.7 + 3.4)))),
          ]);
        }
        audioRafRef.current = requestAnimationFrame(tick);
      };
      audioRafRef.current = requestAnimationFrame(tick);
    };

    if (audioStreamRef.current || !navigator.mediaDevices?.getUserMedia) {
      startAmbient();
      return;
    }
    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (!listeningRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        audioStreamRef.current = stream;
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          startAmbient();
          return;
        }
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.65;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let last = 0;
        const tick = (now: number) => {
          if (!listeningRef.current) return;
          if (now - last >= 55) {
            last = now;
            analyser.getByteFrequencyData(data);
            const band = (a: number, b: number) => {
              let sum = 0;
              for (let i = a; i < b && i < data.length; i++) sum += data[i] || 0;
              return Math.min(1, Math.max(0.18, sum / Math.max(1, b - a) / 140));
            };
            setMicBars([band(1, 4), band(4, 9), band(9, 15), band(15, 22)]);
          }
          audioRafRef.current = requestAnimationFrame(tick);
        };
        audioRafRef.current = requestAnimationFrame(tick);
      })
      .catch(() => {
        if (listeningRef.current) startAmbient();
      });
  }, []);

  const captureSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    const node = sel.anchorNode;
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el || isOwnDock(el)) return;
    const info = describeElement(el);
    const entry: SelectionInfo = {
      selectedText: text.slice(0, 240),
      selector: info?.selector || buildShortSelector(el),
      path: info?.path || buildDomPath(el),
      section: info?.section || findSection(el),
      ts: Date.now(),
    };
    const arr = selectionsRef.current;
    const last = arr[arr.length - 1];
    if (last && last.selectedText === entry.selectedText && last.selector === entry.selector) {
      last.ts = entry.ts;
    } else {
      arr.push(entry);
    }
    const cutoff = Date.now() - 25000;
    selectionsRef.current = arr.filter((s) => s.ts >= cutoff).slice(-8);
    refreshTargetSummary();
  }, [refreshTargetSummary]);

  const sendFeedbackNow = useCallback(
    async (explicitNote?: string) => {
      clearAutoSend();
      captureSelection();
      const spoken = [
        ...chunksRef.current.map((c) => c.text),
        interimRef.current.trim(),
        (explicitNote ?? manualNoteRef.current).trim(),
      ]
        .filter(Boolean)
        .join(" ")
        .trim();
      if (!spoken) return;

      setSending(true);
      const now = Date.now();
      const payload = {
        source: "point-and-speak-react",
        url: window.location.href,
        pathname: window.location.pathname,
        title: document.title,
        transcript: spoken,
        segments: chunksRef.current,
        highlightedTexts: selectionsRef.current.filter((s) => now - s.ts <= 15000),
        clickedElements: clicksRef.current.filter((c) => now - c.ts <= 12000),
        hoverElement: hoverRef.current,
        uiContext: {
          scrollY: Math.round(window.scrollY),
          viewport: { width: window.innerWidth, height: window.innerHeight },
        },
      };

      chunksRef.current = [];
      interimRef.current = "";
      clicksRef.current = [];
      selectionsRef.current = [];
      setFinalText("");
      setInterimText("");
      setManualNote("");
      refreshTargetSummary();
      setStatus((prev) => ({ ...prev, state: "sending", message: "Sent → Editing…" }));

      try {
        const res = await fetch(`${cleanBridge}/api/feedback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setStatus((prev) => ({
          ...prev,
          state: "received",
          message: prev.listenerActive ? "Sent → Editing…" : "Queued for agent",
        }));
      } catch {
        setStatus({ state: "error", message: "Bridge offline", listenerActive: false });
      } finally {
        setSending(false);
      }
    },
    [captureSelection, cleanBridge, clearAutoSend, refreshTargetSummary]
  );

  const scheduleAutoSend = useCallback(() => {
    clearAutoSend();
    if (!autoSendRef.current || pinnedRef.current) return;
    const duration = Math.max(600, autoSendMs);
    const endTs = Date.now() + duration;
    const tick = () => {
      const rem = endTs - Date.now();
      setProgressPct(Math.max(0, Math.min(100, ((duration - rem) / duration) * 100)));
      if (rem > 0) autoRafRef.current = requestAnimationFrame(tick);
    };
    autoRafRef.current = requestAnimationFrame(tick);
    autoTimerRef.current = window.setTimeout(() => {
      clearAutoSend();
      void sendFeedbackNow();
    }, duration);
  }, [autoSendMs, clearAutoSend, sendFeedbackNow]);

  const stopListening = useCallback(
    (reasonStatus?: string) => {
      const wasListening = listeningRef.current;
      listeningRef.current = false;
      setListening(false);
      try {
        sessionStorage.removeItem(RESTORE_KEY);
      } catch {}
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      stopMicMeter();
      clearAutoSend();
      if (recRef.current) {
        try {
          recRef.current.onend = null;
          recRef.current.onerror = null;
          recRef.current.stop();
        } catch {}
        recRef.current = null;
      }
      if (wasListening && reasonStatus) {
        setStatus((prev) => ({ ...prev, state: "paused", message: reasonStatus }));
      }
    },
    [clearAutoSend, stopMicMeter]
  );

  const discardListening = useCallback(() => {
    stopListening();
    chunksRef.current = [];
    interimRef.current = "";
    clicksRef.current = [];
    selectionsRef.current = [];
    setFinalText("");
    setInterimText("");
    refreshTargetSummary();
    setStatus((prev) => ({ ...prev, state: "ready", message: "Discarded · Ready" }));
  }, [refreshTargetSummary, stopListening]);

  const stopAndSend = useCallback(() => {
    const hasSpoken = Boolean(
      chunksRef.current.length || interimRef.current.trim() || manualNoteRef.current.trim()
    );
    stopListening();
    if (hasSpoken) void sendFeedbackNow();
  }, [sendFeedbackNow, stopListening]);

  const spawnRecognition = useCallback(() => {
    if (!listeningRef.current) return;
    const Ctor =
      (window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => SpeechRec }).webkitSpeechRecognition;
    if (!Ctor) return;

    if (recRef.current) {
      try {
        recRef.current.onend = null;
        recRef.current.onerror = null;
        recRef.current.stop();
      } catch {}
      recRef.current = null;
    }

    const scheduleRestart = (delayMs = 250) => {
      if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = null;
        if (!listeningRef.current) return;
        if (pauseOnHiddenRef.current && document.hidden) return;
        spawnRecognition();
      }, delayMs);
    };

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = lang;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        setSpeechError("");
        setStatus((prev) =>
          prev.state === "paused"
            ? {
                ...prev,
                state: prev.listenerActive ? "ready" : "idle",
                message: prev.listenerActive ? "Ready" : "Agent paused",
              }
            : prev
        );
      };

      rec.onresult = (event) => {
        if (pauseOnHiddenRef.current && document.hidden) {
          interimRef.current = "";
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
          if (res?.isFinal) {
            const now = Date.now();
            captureSelection();
            const matchedSelections = selectionsRef.current.filter((s) => now - s.ts <= 8000);
            const matchedElements: ElementInfo[] = [];
            clicksRef.current
              .filter((c) => now - c.ts <= 6000)
              .forEach((c) => {
                if (!matchedElements.some((m) => m.id === c.id)) matchedElements.push(c);
              });
            if (!matchedElements.length && !matchedSelections.length && hoverRef.current && now - hoverTsRef.current >= 100) {
              matchedElements.push(hoverRef.current);
            }
            const cleaned = text
              .replace(/\b(send it|apply that|go ahead and apply|ship it)\s*[.!?]*$/i, () => {
                triggerSend = true;
                return "";
              })
              .trim();
            if (cleaned) {
              chunksRef.current.push({
                text: cleaned,
                ts: now,
                elements: matchedElements,
                selections: matchedSelections,
              });
            }
          } else {
            nextInterim += (nextInterim ? " " : "") + text;
          }
        }

        interimRef.current = nextInterim;
        const finals = chunksRef.current.map((c) => c.text).join(" ").trim();
        setFinalText(finals);
        setInterimText(nextInterim);

        if (triggerSend && (finals || nextInterim)) {
          void sendFeedbackNow();
        } else if (!nextInterim && chunksRef.current.length && autoSendRef.current && !pinnedRef.current) {
          scheduleAutoSend();
        }
      };

      rec.onerror = (ev) => {
        if (ev.error === "no-speech" || ev.error === "aborted" || ev.error === "network") {
          if (listeningRef.current) scheduleRestart(300);
          return;
        }
        setSpeechError(
          ev.error === "not-allowed" || ev.error === "service-not-allowed"
            ? `Allow mic for ${window.location.host}`
            : `Mic: ${ev.error}`
        );
        listeningRef.current = false;
        setListening(false);
        stopMicMeter();
        setExpanded(true);
      };

      rec.onend = () => {
        recRef.current = null;
        if (listeningRef.current && !(pauseOnHiddenRef.current && document.hidden)) {
          scheduleRestart(250);
        }
      };

      recRef.current = rec;
      rec.start();
    } catch {
      if (listeningRef.current) scheduleRestart(350);
    }
  }, [captureSelection, clearAutoSend, lang, scheduleAutoSend, sendFeedbackNow, stopListening, stopMicMeter]);

  const startListening = useCallback(() => {
    if (listeningRef.current) return;
    setSpeechError("");
    const Ctor =
      (window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => SpeechRec }).webkitSpeechRecognition;

    if (!Ctor) {
      setSpeechError("Web Speech unavailable — expand to type a note");
      setExpanded(true);
      return;
    }
    listeningRef.current = true;
    setListening(true);
    startMicMeter();
    try {
      sessionStorage.setItem(RESTORE_KEY, "1");
    } catch {}
    spawnRecognition();
  }, [spawnRecognition, startMicMeter]);

  // Silent DOM trackers, hotkeys, optional tab-visibility guard & SSE status stream
  useEffect(() => {
    if (!mounted || !shouldMount) return;

    let hoverTimer = 0;
    const onMouseMove = (e: MouseEvent) => {
      if (!listeningRef.current || isOwnDock(e.target) || hoverTimer) return;
      hoverTimer = window.setTimeout(() => {
        hoverTimer = 0;
        const info = describeElement(e.target);
        if (info && (!hoverRef.current || hoverRef.current.id !== info.id)) {
          hoverRef.current = info;
          hoverTsRef.current = Date.now();
          refreshTargetSummary();
        }
      }, 75);
    };

    const onClick = (e: MouseEvent) => {
      if (isOwnDock(e.target)) return;
      const info = describeElement(e.target);
      if (!info) return;
      if (!clicksRef.current.some((c) => c.id === info.id && Date.now() - c.ts < 8000)) {
        clicksRef.current.push(info);
      }
      const cutoff = Date.now() - 20000;
      clicksRef.current = clicksRef.current.filter((c) => c.ts >= cutoff).slice(-12);
      refreshTargetSummary();
    };

    let selTimer = 0;
    const onMouseUp = () => window.setTimeout(captureSelection, 20);
    const onSelChange = () => {
      window.clearTimeout(selTimer);
      selTimer = window.setTimeout(captureSelection, 220);
    };

    const onVisibilityChange = () => {
      if (pauseOnHiddenRef.current && document.hidden && listeningRef.current) {
        interimRef.current = "";
        setInterimText("");
        stopListening("Paused (tab hidden)");
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.code === "Space") {
        e.preventDefault();
        if (listeningRef.current) stopAndSend();
        else startListening();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && (listeningRef.current || expandedRef.current)) {
        e.preventDefault();
        stopAndSend();
        return;
      }
      if (e.key === "Escape") {
        if (autoTimerRef.current) {
          clearAutoSend();
        } else if (listeningRef.current) {
          e.preventDefault();
          discardListening();
        }
      }
    };

    document.addEventListener("mousemove", onMouseMove, { passive: true });
    document.addEventListener("click", onClick, true);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("keydown", onKeyDown);

    try {
      if (sessionStorage.getItem(RESTORE_KEY) === "1" && !listeningRef.current) {
        startListening();
      }
    } catch {}

    const es = new EventSource(`${cleanBridge}/api/events`);
    es.addEventListener("status", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as BridgeStatus;
        if (data?.message) setStatus(data);
      } catch {}
    });
    es.onerror = () => {
      setStatus({ state: "error", message: "Bridge offline", listenerActive: false });
    };

    return () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("selectionchange", onSelChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("keydown", onKeyDown);
      es.close();
      window.clearTimeout(hoverTimer);
      window.clearTimeout(selTimer);
      if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
      clearAutoSend();
    };
  }, [
    mounted,
    shouldMount,
    cleanBridge,
    captureSelection,
    clearAutoSend,
    discardListening,
    refreshTargetSummary,
    startListening,
    stopAndSend,
    stopListening,
  ]);

  if (!mounted || !shouldMount) return null;

  const dotColor = listening
    ? "#10b981"
    : ["received", "sending", "working"].includes(status.state)
      ? "#3b82f6"
      : ["ready", "updated"].includes(status.state)
        ? "#10b981"
        : status.state === "paused"
          ? "#a855f7"
          : "#f59e0b";

  const isAuto = autoSend && !pinned;
  const hasTranscript = Boolean(finalText || interimText);
  const timerLabel = `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, "0")}`;
  const targetActive = targetSummary !== "Point or highlight as you talk";

  const toggleAuto = () => {
    const next = !autoSend;
    setAutoSend(next);
    if (next) setPinned(false);
    if (!next) clearAutoSend();
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ autoSend: next }));
    } catch {}
  };

  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    if (next) clearAutoSend();
  };

  const dockStyle: React.CSSProperties = {
    position: "fixed",
    bottom: 18,
    [position === "bottom-left" ? "left" : "right"]: 18,
    zIndex: 99999,
    display: "flex",
    flexDirection: "column",
    alignItems: position === "bottom-left" ? "flex-start" : "flex-end",
    gap: 8,
    fontFamily: '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif',
    color: "#f4f4f5",
  };

  return (
    <div data-point-and-speak="true" style={dockStyle}>
      {listening || hasTranscript ? (
        <div
          style={{
            width: 380,
            maxWidth: "calc(100vw - 32px)",
            overflow: "hidden",
            borderRadius: 16,
            border: "1px solid rgba(255,255,255,0.14)",
            background: "rgba(15,17,21,0.95)",
            boxShadow: "0 22px 54px rgba(0,0,0,0.58), inset 0 1px 0 rgba(255,255,255,0.08)",
            backdropFilter: "blur(18px)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "9px 13px",
              borderBottom: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  background: "#10b981",
                  boxShadow: listening ? "0 0 0 3px rgba(16,185,129,0.22)" : "none",
                }}
              />
              <span style={{ fontSize: 11, fontWeight: 600, color: "#e4e4e7" }}>
                {listening ? "Transcribing live" : "Ready to send"}
              </span>
              {listening ? (
                <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, color: "#a1a1aa" }}>
                  {timerLabel}
                </span>
              ) : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <button
                type="button"
                onClick={toggleAuto}
                style={{
                  borderRadius: 6,
                  border: isAuto ? "1px solid rgba(16,185,129,0.45)" : "1px solid rgba(255,255,255,0.13)",
                  background: isAuto ? "rgba(16,185,129,0.15)" : "rgba(255,255,255,0.05)",
                  color: isAuto ? "#6ee7b7" : "#a1a1aa",
                  padding: "2.5px 7px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Auto
              </button>
              <button
                type="button"
                onClick={togglePin}
                style={{
                  borderRadius: 6,
                  border: pinned ? "1px solid rgba(99,102,241,0.5)" : "1px solid rgba(255,255,255,0.13)",
                  background: pinned ? "rgba(99,102,241,0.18)" : "rgba(255,255,255,0.05)",
                  color: pinned ? "#c7d2fe" : "#a1a1aa",
                  padding: "2.5px 7px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Pin
              </button>
            </div>
          </div>

          <div
            ref={transcriptBoxRef}
            style={{
              maxHeight: 118,
              minHeight: 48,
              overflowY: "auto",
              padding: "11px 14px",
              fontSize: 13,
              lineHeight: 1.52,
            }}
          >
            {hasTranscript ? (
              <p style={{ margin: 0, wordBreak: "break-word" }}>
                {finalText ? <span style={{ color: "#f4f4f5" }}>{finalText}</span> : null}
                {finalText && interimText ? " " : null}
                {interimText ? <span style={{ color: "#a1a1aa", fontStyle: "italic" }}>{interimText}</span> : null}
              </p>
            ) : (
              <p style={{ margin: 0, color: "#71717a" }}>Listening… point at any element and speak.</p>
            )}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "7px 12px",
              borderTop: "1px solid rgba(255,255,255,0.07)",
              background: "rgba(255,255,255,0.02)",
            }}
          >
            <div
              title={targetSummary}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                maxWidth: 242,
                padding: "2.5px 8px",
                borderRadius: 999,
                border: targetActive ? "1px solid rgba(16,185,129,0.34)" : "1px solid rgba(255,255,255,0.09)",
                background: targetActive ? "rgba(16,185,129,0.11)" : "rgba(255,255,255,0.04)",
                color: targetActive ? "#a7f3d0" : "#9ca3af",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 10,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              <span style={{ width: 5, height: 5, borderRadius: 999, background: "currentColor", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{targetSummary}</span>
            </div>
            <span style={{ fontSize: 10, color: "#71717a", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>
              {isAuto ? "Auto-send" : "Manual"}
            </span>
          </div>
        </div>
      ) : null}

      {expanded || (pinned && !listening) ? (
        <div
          style={{
            width: 360,
            maxWidth: "calc(100vw - 32px)",
            overflow: "hidden",
            borderRadius: 14,
            border: "1px solid rgba(255,255,255,0.14)",
            background: "rgba(15,17,21,0.95)",
            boxShadow: "0 20px 50px rgba(0,0,0,0.55)",
            backdropFilter: "blur(18px)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "9px 12px",
              borderBottom: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              <span style={{ width: 6.5, height: 6.5, borderRadius: 999, background: dotColor, flexShrink: 0 }} />
              <span style={{ fontSize: 11.5, fontWeight: 500, color: "#d4d4d8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {status.message}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <button
                type="button"
                onClick={toggleAuto}
                style={{
                  borderRadius: 6,
                  border: isAuto ? "1px solid rgba(16,185,129,0.45)" : "1px solid rgba(255,255,255,0.13)",
                  background: isAuto ? "rgba(16,185,129,0.15)" : "rgba(255,255,255,0.05)",
                  color: isAuto ? "#6ee7b7" : "#a1a1aa",
                  padding: "2.5px 7px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Auto
              </button>
              <button
                type="button"
                onClick={togglePin}
                style={{
                  borderRadius: 6,
                  border: pinned ? "1px solid rgba(99,102,241,0.5)" : "1px solid rgba(255,255,255,0.13)",
                  background: pinned ? "rgba(99,102,241,0.18)" : "rgba(255,255,255,0.05)",
                  color: pinned ? "#c7d2fe" : "#a1a1aa",
                  padding: "2.5px 7px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Pin
              </button>
              <button
                type="button"
                onClick={() => {
                  setExpanded(false);
                  setPinned(false);
                }}
                aria-label="Minimize"
                style={{
                  width: 22,
                  height: 22,
                  border: "none",
                  background: "transparent",
                  color: "#a1a1aa",
                  fontSize: 15,
                  cursor: "pointer",
                }}
              >
                ×
              </button>
            </div>
          </div>

          {speechError ? (
            <div style={{ padding: "8px 12px 0", fontSize: 11, color: "#fda4af" }}>{speechError}</div>
          ) : null}

          <div style={{ display: "flex", alignItems: "center", gap: 6, padding: 10 }}>
            <input
              type="text"
              value={manualNote}
              onChange={(e) => setManualNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendFeedbackNow(manualNote);
                }
              }}
              placeholder="Type a note (clicks & highlights attach silently)…"
              style={{
                flex: 1,
                minWidth: 0,
                height: 31,
                borderRadius: 8,
                border: "1px solid rgba(255,255,255,0.14)",
                background: "rgba(255,255,255,0.05)",
                color: "#f4f4f5",
                padding: "0 10px",
                fontSize: 12,
                outline: "none",
              }}
            />
            <button
              type="button"
              disabled={sending}
              onClick={() => void sendFeedbackNow(manualNote)}
              style={{
                height: 31,
                padding: "0 12px",
                borderRadius: 8,
                border: "none",
                background: "#10b981",
                color: "#052e16",
                fontSize: 12,
                fontWeight: 700,
                cursor: "pointer",
                opacity: sending ? 0.5 : 1,
              }}
            >
              Send
            </button>
          </div>
        </div>
      ) : null}

      <div
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          maxWidth: 540,
          padding: 5,
          borderRadius: 999,
          border: "1px solid rgba(255,255,255,0.14)",
          background: "rgba(15,17,21,0.95)",
          boxShadow: "0 16px 44px rgba(0,0,0,0.58), inset 0 1px 0 rgba(255,255,255,0.09)",
          backdropFilter: "blur(18px)",
          overflow: "hidden",
        }}
      >
        {listening ? (
          <>
            <div
              title="Mic is live and capturing audio"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                height: 32,
                padding: "0 12px",
                borderRadius: 999,
                background: "rgba(16,185,129,0.14)",
                border: "1px solid rgba(16,185,129,0.34)",
                color: "#a7f3d0",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 2.5, height: 15 }} aria-hidden="true">
                {micBars.map((lvl, idx) => (
                  <span
                    key={idx}
                    style={{
                      width: 2.5,
                      borderRadius: 999,
                      background: "#34d399",
                      height: `${Math.round(4 + lvl * 11)}px`,
                      transition: "height 75ms ease",
                    }}
                  />
                ))}
              </span>
              <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, fontWeight: 600 }}>
                {timerLabel}
              </span>
            </div>

            <button
              type="button"
              disabled={sending}
              onClick={stopAndSend}
              title={hasTranscript ? "Stop & send (⌥ Space)" : "Stop listening (⌥ Space)"}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 32,
                padding: "0 14px",
                borderRadius: 999,
                border: "none",
                background: "#10b981",
                color: "#052e16",
                fontSize: 12,
                fontWeight: 700,
                cursor: "pointer",
                opacity: sending ? 0.5 : 1,
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" width="12" height="12" aria-hidden="true">
                <path d="M2.5 8.5L13.5 2.5L10 13.5L7.6 9.4L2.5 8.5Z" fill="currentColor" />
              </svg>
              <span>{hasTranscript ? "Stop & Send" : "Stop"}</span>
            </button>

            <button
              type="button"
              onClick={discardListening}
              title="Discard (Esc)"
              aria-label="Discard recording"
              style={{
                width: 32,
                height: 32,
                borderRadius: 999,
                border: "none",
                background: "rgba(255,255,255,0.08)",
                color: "#a1a1aa",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" width="13" height="13" aria-hidden="true">
                <path
                  d="M3 4.5H13M6 4.5V3.25C6 2.84 6.34 2.5 6.75 2.5H9.25C9.66 2.5 10 2.84 10 3.25V4.5M5 4.5L5.6 12.6C5.64 13.1 6.06 13.5 6.56 13.5H9.44C9.94 13.5 10.36 13.1 10.4 12.6L11 4.5"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={startListening}
              title="Start Point & Speak (⌥ Space)"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 32,
                padding: "0 12px",
                borderRadius: 999,
                border: "none",
                background: "rgba(255,255,255,0.1)",
                color: "#f4f4f5",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" width="13" height="13" aria-hidden="true">
                <rect x="5.5" y="2" width="5" height="8" rx="2.5" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d="M3.25 7.75C3.25 10.37 5.38 12.5 8 12.5C10.62 12.5 12.75 10.37 12.75 7.75M8 12.5V14.5M5.75 14.5H10.25"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
              </svg>
              <span>Voice</span>
              <kbd
                style={{
                  borderRadius: 5,
                  background: "rgba(0,0,0,0.38)",
                  padding: "2px 6px",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 10,
                  color: "rgba(255,255,255,0.72)",
                }}
              >
                ⌥Space
              </kbd>
            </button>

            {hasTranscript ? (
              <>
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void sendFeedbackNow()}
                  style={{
                    height: 32,
                    padding: "0 13px",
                    borderRadius: 999,
                    border: "none",
                    background: "#10b981",
                    color: "#052e16",
                    fontSize: 12,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  Send
                </button>
                <button
                  type="button"
                  onClick={discardListening}
                  aria-label="Discard"
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 999,
                    border: "none",
                    background: "rgba(255,255,255,0.08)",
                    color: "#a1a1aa",
                    cursor: "pointer",
                  }}
                >
                  ×
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 32,
                  padding: "0 10px",
                  borderRadius: 999,
                  border: "none",
                  background: "transparent",
                  color: "#a1a1aa",
                  fontSize: 11.5,
                  fontWeight: 500,
                  whiteSpace: "nowrap",
                  cursor: "pointer",
                }}
              >
                <span style={{ width: 6.5, height: 6.5, borderRadius: 999, background: dotColor, flexShrink: 0 }} />
                <span>{status.message}</span>
              </button>
            )}
          </>
        )}

        {progressPct > 0 ? (
          <div style={{ pointerEvents: "none", position: "absolute", left: 14, right: 14, bottom: 0, height: 2 }}>
            <div
              style={{
                height: "100%",
                width: `${progressPct}%`,
                background: "linear-gradient(90deg, #3b82f6, #10b981)",
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
