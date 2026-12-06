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

const PREFS_KEY = "point_and_speak_react_prefs_v1";

function isOwnDock(el: EventTarget | null): boolean {
  if (!el || !(el instanceof Element)) return true;
  return Boolean(el.closest("[data-point-and-speak='true']"));
}

function buildShortSelector(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id) return `${tag}#${el.id}`;
  const testId = el.getAttribute("data-testid");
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
  const rawText = (
    target.getAttribute("aria-label") ||
    target.getAttribute("title") ||
    (target as HTMLElement).innerText ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim();
  const shortText = rawText.slice(0, 96);
  const selector = buildShortSelector(target);
  const label = shortText
    ? `${shortText.slice(0, 38)}${shortText.length > 38 ? "…" : ""}`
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
  const [caption, setCaption] = useState("");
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
  }, []);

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
      setCaption("");
      setManualNote("");
      setStatus((prev) => ({ ...prev, state: "sending", message: "Sending…" }));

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
          message: prev.listenerActive ? "Working…" : "Queued for agent",
        }));
      } catch {
        setStatus({ state: "error", message: "Bridge offline", listenerActive: false });
      } finally {
        setSending(false);
      }
    },
    [captureSelection, cleanBridge, clearAutoSend]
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
      if (restartTimerRef.current) {
        window.clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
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
    [clearAutoSend]
  );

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
                message: prev.listenerActive ? "Live · Agent ready" : "Agent paused",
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
            if (!matchedElements.length && !matchedSelections.length && hoverRef.current && now - hoverTsRef.current >= 120) {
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
        const combined = [...chunksRef.current.map((c) => c.text), nextInterim].filter(Boolean).join(" ").trim();
        setCaption(combined);

        if (triggerSend && combined) {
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
  }, [captureSelection, clearAutoSend, lang, scheduleAutoSend, sendFeedbackNow, stopListening]);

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
    spawnRecognition();
  }, [spawnRecognition]);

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
        }
      }, 90);
    };

    const onClick = (e: MouseEvent) => {
      if (isOwnDock(e.target)) return;
      const info = describeElement(e.target);
      if (!info) return;
      clicksRef.current.push(info);
      const cutoff = Date.now() - 20000;
      clicksRef.current = clicksRef.current.filter((c) => c.ts >= cutoff).slice(-12);
    };

    let selTimer = 0;
    const onMouseUp = () => window.setTimeout(captureSelection, 20);
    const onSelChange = () => {
      window.clearTimeout(selTimer);
      selTimer = window.setTimeout(captureSelection, 260);
    };

    const onVisibilityChange = () => {
      if (pauseOnHiddenRef.current && document.hidden && listeningRef.current) {
        interimRef.current = "";
        setCaption(chunksRef.current.map((c) => c.text).join(" ").trim());
        stopListening("Paused (tab hidden)");
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.code === "Space") {
        e.preventDefault();
        if (listeningRef.current) stopListening();
        else startListening();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && (listeningRef.current || expandedRef.current)) {
        e.preventDefault();
        void sendFeedbackNow();
        return;
      }
      if (e.key === "Escape" && autoTimerRef.current) {
        clearAutoSend();
      }
    };

    document.addEventListener("mousemove", onMouseMove, { passive: true });
    document.addEventListener("click", onClick, true);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("selectionchange", onSelChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("keydown", onKeyDown);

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
  }, [mounted, shouldMount, cleanBridge, captureSelection, clearAutoSend, sendFeedbackNow, startListening, stopListening]);

  if (!mounted || !shouldMount) return null;

  const dotColor = listening
    ? "#ef4444"
    : ["received", "sending", "working"].includes(status.state)
      ? "#3b82f6"
      : ["ready", "updated"].includes(status.state)
        ? "#10b981"
        : status.state === "paused"
          ? "#a855f7"
          : "#f59e0b";

  const isAuto = autoSend && !pinned;
  const dockStyle: React.CSSProperties = {
    position: "fixed",
    bottom: 16,
    [position === "bottom-left" ? "left" : "right"]: 16,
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
      {expanded || pinned ? (
        <div
          style={{
            width: 360,
            maxWidth: "calc(100vw - 32px)",
            overflow: "hidden",
            borderRadius: 14,
            border: "1px solid rgba(255,255,255,0.14)",
            background: "rgba(13,15,20,0.94)",
            boxShadow: "0 20px 50px rgba(0,0,0,0.55)",
            backdropFilter: "blur(16px)",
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
              <span style={{ width: 7, height: 7, borderRadius: 999, background: dotColor, flexShrink: 0 }} />
              <span style={{ fontSize: 11.5, fontWeight: 500, color: "#d4d4d8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {status.message}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <button
                type="button"
                onClick={() => {
                  const next = !autoSend;
                  setAutoSend(next);
                  if (next) setPinned(false);
                  if (!next) clearAutoSend();
                  try {
                    localStorage.setItem(PREFS_KEY, JSON.stringify({ autoSend: next }));
                  } catch {}
                }}
                style={{
                  borderRadius: 7,
                  border: isAuto ? "1px solid rgba(16,185,129,0.45)" : "1px solid rgba(255,255,255,0.14)",
                  background: isAuto ? "rgba(16,185,129,0.14)" : "rgba(255,255,255,0.05)",
                  color: isAuto ? "#6ee7b7" : "#a1a1aa",
                  padding: "3px 8px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Auto
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !pinned;
                  setPinned(next);
                  if (next) {
                    setExpanded(true);
                    clearAutoSend();
                  }
                }}
                style={{
                  borderRadius: 7,
                  border: pinned ? "1px solid rgba(99,102,241,0.5)" : "1px solid rgba(255,255,255,0.14)",
                  background: pinned ? "rgba(99,102,241,0.18)" : "rgba(255,255,255,0.05)",
                  color: pinned ? "#c7d2fe" : "#a1a1aa",
                  padding: "3px 8px",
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
                background: "#3b82f6",
                color: "#fff",
                fontSize: 12,
                fontWeight: 600,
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
          background: "rgba(13,15,20,0.94)",
          boxShadow: "0 14px 40px rgba(0,0,0,0.55)",
          backdropFilter: "blur(16px)",
          overflow: "hidden",
        }}
      >
        <button
          type="button"
          onClick={() => (listening ? stopListening() : startListening())}
          title="Toggle Point & Speak (⌥ Space)"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            height: 32,
            padding: "0 12px",
            borderRadius: 999,
            border: "none",
            background: listening ? "#ef4444" : "rgba(255,255,255,0.1)",
            color: "#fff",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
            boxShadow: listening ? "0 0 0 3px rgba(239,68,68,0.28)" : "none",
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
          <span>{listening ? "Listening" : "Voice"}</span>
          {!listening ? (
            <kbd
              style={{
                borderRadius: 5,
                background: "rgba(0,0,0,0.35)",
                padding: "2px 6px",
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 10,
                color: "rgba(255,255,255,0.72)",
              }}
            >
              ⌥Space
            </kbd>
          ) : null}
        </button>

        {caption ? (
          <span
            title={caption}
            style={{
              maxWidth: 310,
              padding: "0 10px 0 4px",
              fontSize: 12,
              color: "#e4e4e7",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {caption}
          </span>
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
            <span style={{ width: 7, height: 7, borderRadius: 999, background: dotColor, flexShrink: 0 }} />
            <span>{status.message}</span>
          </button>
        )}

        {caption && !isAuto ? (
          <button
            type="button"
            onClick={() => void sendFeedbackNow()}
            style={{
              marginRight: 4,
              height: 26,
              padding: "0 11px",
              borderRadius: 999,
              border: "none",
              background: "#3b82f6",
              color: "#fff",
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Send
          </button>
        ) : null}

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
