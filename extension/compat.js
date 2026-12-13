'use strict';
// Tiny compatibility shim so the same extension code runs on Firefox MV3 and Chromium MV3
// (Google Chrome, Microsoft Edge, Brave, Opera, Arc, Vivaldi).
if (typeof globalThis.browser === 'undefined' && typeof globalThis.chrome !== 'undefined') {
  globalThis.browser = globalThis.chrome;
}
// Chrome 146+ exposes globalThis.browser natively, so detect Firefox vs Chromium by extension URL scheme.
const IS_CHROMIUM = !(browser?.runtime?.getURL?.('').startsWith('moz-extension://'));

// Firefox accepts a returned Promise from runtime.onMessage listeners; Chromium requires
// calling sendResponse() and synchronously returning true.
function addMessageListener(handler) {
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    let out;
    try {
      out = handler(message, sender);
    } catch {
      return false;
    }
    if (out && typeof out.then === 'function') {
      out.then(
        value => { try { sendResponse(value); } catch {} },
        () => { try { sendResponse(undefined); } catch {} },
      );
      return true;
    }
    if (out !== undefined) {
      try { sendResponse(out); } catch {}
    }
    return false;
  });
}
