/* Point & Speak — MV3 Service Worker */

const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:4747",
  autoSend: true,
  autoSendMs: 1900,
  lang: "en-US",
  pauseOnHidden: false,
  disabledOrigins: [],
};

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...existing };
  await chrome.storage.local.set(merged);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "PAS_INJECT_ACTIVE_TAB") {
    const tabId = message.tabId;
    if (!tabId) {
      sendResponse({ ok: false, error: "No active tab" });
      return false;
    }
    chrome.scripting
      .executeScript({
        target: { tabId },
        files: ["content.js"],
      })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});
