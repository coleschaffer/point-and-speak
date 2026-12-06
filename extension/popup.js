const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:4747",
  autoSend: true,
  autoSendMs: 1900,
  lang: "en-US",
  pauseOnHidden: false,
  disabledOrigins: [],
};

const bridgeDot = document.getElementById("bridge-dot");
const bridgeLabel = document.getElementById("bridge-label");
const originLabel = document.getElementById("origin-label");
const siteToggle = document.getElementById("site-toggle");
const injectBtn = document.getElementById("inject-btn");
const bridgeUrlInput = document.getElementById("bridge-url");
const autoSendToggle = document.getElementById("autosend-toggle");
const delayRange = document.getElementById("delay-range");
const delayValue = document.getElementById("delay-value");
const langSelect = document.getElementById("lang-select");
const pauseHiddenToggle = document.getElementById("pause-hidden-toggle");

let currentOrigin = "";
let currentTabId = null;
let settings = { ...DEFAULT_SETTINGS };

async function checkBridge(url) {
  const clean = (url || DEFAULT_SETTINGS.bridgeUrl).replace(/\/+$/, "");
  bridgeDot.className = "dot";
  bridgeLabel.textContent = "Checking…";
  try {
    const res = await fetch(`${clean}/api/status`, { cache: "no-store" });
    if (!res.ok) throw new Error("bad status");
    const data = await res.json();
    bridgeDot.className = "dot ok";
    bridgeLabel.textContent = data.listenerActive ? "Agent live" : "Bridge ready";
  } catch {
    bridgeDot.className = "dot err";
    bridgeLabel.textContent = "Offline";
  }
}

async function init() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  settings = { ...DEFAULT_SETTINGS, ...stored };

  bridgeUrlInput.value = settings.bridgeUrl;
  autoSendToggle.checked = Boolean(settings.autoSend);
  delayRange.value = String(settings.autoSendMs);
  delayValue.textContent = `${(Number(settings.autoSendMs) / 1000).toFixed(1)}s`;
  langSelect.value = settings.lang || "en-US";
  pauseHiddenToggle.checked = Boolean(settings.pauseOnHidden);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url) {
    try {
      const u = new URL(tab.url);
      currentOrigin = u.origin;
      currentTabId = tab.id;
      originLabel.textContent = u.host || u.origin;
      const isLocal = /^(localhost|127\.0\.0\.1)$/i.test(u.hostname);
      const disabled = Array.isArray(settings.disabledOrigins) ? settings.disabledOrigins : [];
      siteToggle.checked = !disabled.includes(currentOrigin);
      if (!isLocal && /^https?:$/i.test(u.protocol)) {
        injectBtn.classList.remove("hidden");
      }
    } catch {
      originLabel.textContent = "Unsupported page";
      siteToggle.disabled = true;
    }
  }

  void checkBridge(settings.bridgeUrl);
}

siteToggle.addEventListener("change", async () => {
  if (!currentOrigin) return;
  const set = new Set(settings.disabledOrigins || []);
  if (siteToggle.checked) set.delete(currentOrigin);
  else set.add(currentOrigin);
  settings.disabledOrigins = Array.from(set);
  await chrome.storage.local.set({ disabledOrigins: settings.disabledOrigins });
});

injectBtn.addEventListener("click", async () => {
  if (!currentTabId) return;
  injectBtn.textContent = "Injecting…";
  const res = await chrome.runtime.sendMessage({
    type: "PAS_INJECT_ACTIVE_TAB",
    tabId: currentTabId,
  });
  injectBtn.textContent = res?.ok ? "Active on this tab ✓" : "Unable to inject here";
});

let urlDebounce = 0;
bridgeUrlInput.addEventListener("input", () => {
  window.clearTimeout(urlDebounce);
  urlDebounce = window.setTimeout(async () => {
    const val = bridgeUrlInput.value.trim() || DEFAULT_SETTINGS.bridgeUrl;
    settings.bridgeUrl = val;
    await chrome.storage.local.set({ bridgeUrl: val });
    void checkBridge(val);
  }, 350);
});

autoSendToggle.addEventListener("change", async () => {
  settings.autoSend = autoSendToggle.checked;
  await chrome.storage.local.set({ autoSend: settings.autoSend });
});

delayRange.addEventListener("input", () => {
  const ms = Number(delayRange.value);
  delayValue.textContent = `${(ms / 1000).toFixed(1)}s`;
});

delayRange.addEventListener("change", async () => {
  settings.autoSendMs = Number(delayRange.value);
  await chrome.storage.local.set({ autoSendMs: settings.autoSendMs });
});

langSelect.addEventListener("change", async () => {
  settings.lang = langSelect.value;
  await chrome.storage.local.set({ lang: settings.lang });
});

pauseHiddenToggle.addEventListener("change", async () => {
  settings.pauseOnHidden = pauseHiddenToggle.checked;
  await chrome.storage.local.set({ pauseOnHidden: settings.pauseOnHidden });
});

void init();
