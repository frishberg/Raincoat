#!/usr/bin/env node
// Comprehensive end-to-end test suite for the Chromium MV3 build (Chrome & Edge).
// Launches real Google Chrome with --load-extension=dist/chrome, connects over CDP,
// and verifies every Raincoat defense + stealth + local aura model against live test pages.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_DIR = path.join(ROOT, 'dist', 'chrome');
const PORT = 19222;
const CHROME = '/home/ubuntu/.local/bin/google-chrome';

if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
  console.error('dist/chrome missing — run `node build.mjs` first');
  process.exit(1);
}

// Local multi-host test server (*.test mapped to 127.0.0.1 via --host-resolver-rules).
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/download-attach') {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="FakePlayer.exe"',
    });
    res.end('not-really-an-exe');
    return;
  }
  if (url.pathname === '/same-site') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Same Site OK</title><h1>Same Site OK</h1>');
    return;
  }
  if (url.pathname === '/legit-dest') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Legit Dest</title><h1>Legit Dest</h1>');
    return;
  }
  if (url.pathname === '/trap') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html>
      <style>
        body { margin: 0; background: #111; }
        #player { position: relative; width: 640px; height: 360px; margin: 40px auto; background: #222; }
        #play { position: absolute; left: 260px; top: 140px; width: 120px; height: 80px; font-size: 20px; }
        #trap { position: fixed; inset: 0; z-index: 99999; opacity: 0.01; cursor: pointer; }
      </style>
      <div id="player"><button id="play" onclick="window.__played = (window.__played||0)+1">Play</button></div>
      <div id="trap" onclick="window.__trapped = (window.__trapped||0)+1; window.open('http://ad.test:${server.address().port}/');"></div>
    `);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html>
    <title>Watch Free Movies HD Stream Online - Sketchy</title>
    <h1>Sketchy Test Page</h1>
    <a id="legit-link" href="http://other.test:${server.address().port}/legit-dest">Legit external link</a>
    <a id="same-link" href="/same-site">Same site link</a>
    <a id="dl-link" href="data:application/octet-stream,abc" download="codec.exe">DL</a>
    <form id="pop-form" action="http://ad.test:${server.address().port}/" target="_blank"><button type="submit">Go</button></form>
  `);
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const srvPort = server.address().port;
const SKETCHY = `http://sketchy.test:${srvPort}`;
const EVIL = `http://evil.test:${srvPort}`;
const OTHER = `http://other.test:${srvPort}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'raincoat-chrome-test-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  `--disable-extensions-except=${EXT_DIR}`,
  `--load-extension=${EXT_DIR}`,
  `--host-resolver-rules=MAP *.test 127.0.0.1`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-popup-blocking', // let Raincoat do the blocking, not Chrome's built-in blocker!
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

async function waitForCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Chrome CDP did not start');
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++nextId;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { ws.close(); },
    }), { once: true });
    ws.addEventListener('error', reject, { once: true });
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err: err.message });
    console.error(`  FAIL  ${name}: ${err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

let swClient, pageClient;
try {
  await waitForCdp();
  // Wait for extension service worker target
  let swTarget, extId;
  for (let i = 0; i < 50; i++) {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    swTarget = list.find(t => t.type === 'service_worker' && t.url.endsWith('/sw.js'));
    if (swTarget) {
      extId = new URL(swTarget.url).hostname;
      break;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  assert(swTarget, 'Raincoat service worker did not register in Chrome');
  console.log(`Loaded Raincoat Chromium MV3 extension: ${extId}`);

  swClient = await cdpConnect(swTarget.webSocketDebuggerUrl);
  const swEval = async expr => {
    const r = await swClient.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  // Open a fresh test tab via chrome.tabs.create so we have its exact tabId
  const tabId = await swEval(`(async () => {
    const t = await chrome.tabs.create({ url: ${JSON.stringify(SKETCHY + '/')}, active: true });
    return t.id;
  })()`);

  await new Promise(r => setTimeout(r, 800));
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const pageTarget = targets.find(t => t.type === 'page' && t.url.startsWith(SKETCHY));
  assert(pageTarget, 'Could not find sketchy.test tab');
  pageClient = await cdpConnect(pageTarget.webSocketDebuggerUrl);
  const pageEval = async expr => {
    const r = await pageClient.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const counts = () => swEval(`(async () => {
    const tab = protectedTabs.get(${tabId});
    return tab ? tab.counts : {};
  })()`);

  await test('Dashboard page opens and renders without errors', async () => {
    const dashId = await swEval(`(async () => {
      const t = await chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html'), active: false });
      return t.id;
    })()`);
    await new Promise(r => setTimeout(r, 500));
    const tlist = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const dt = tlist.find(t => t.url.includes('dashboard.html'));
    assert(dt, 'dashboard.html target missing');
    await swEval(`chrome.tabs.remove(${dashId})`);
  });

  await test('Toggle coat ON sets protected state, badge, and DNR rules', async () => {
    await swEval(`(async () => { const t = await chrome.tabs.get(${tabId}); await toggle(t); })()`);
    await new Promise(r => setTimeout(r, 400));
    const st = await swEval(`(async () => ({ on: protectedTabs.has(${tabId}), rules: (await chrome.declarativeNetRequest.getSessionRules()).map(r => r.id) }))()`);
    assert(st.on === true, 'tab not protected');
    assert(st.rules.length >= 2, 'expected >=2 DNR session rules, got ' + JSON.stringify(st.rules));
  });

  await test('Stealth: Function.prototype.toString untouched & no globals leaked & nonce tamper-proof', async () => {
    const res = await pageEval(`(() => {
      const nativeTs = Function.prototype.toString.toString().includes('[native code]');
      const noLeak = !('raincoatLoaded' in window);
      // Try to hijack the handshake from page script after load:
      let stolen = null;
      document.addEventListener('__rc_boot', e => { stolen = e.detail; }, true);
      document.dispatchEvent(new CustomEvent('__rc_hello'));
      return { nativeTs, noLeak, stolen };
    })()`);
    assert(res.nativeTs, 'Function.prototype.toString was modified');
    assert(res.noLeak, 'raincoatLoaded leaked into MAIN world');
    assert(res.stolen === null, 'page script stole nonce: ' + res.stolen);
  });

  await test('Rule 1: window.open popup blocked with realistic fakeWindow (400ms SecurityError)', async () => {
    const r = await pageEval(`(async () => {
      const w = window.open(${JSON.stringify(EVIL + '/pop')}, '_blank');
      const openNow = !!w && w.closed === false && w.location.href === 'about:blank';
      await new Promise(r => setTimeout(r, 450));
      let threwSec = false;
      try { void w.location.href; } catch (e) { threwSec = e.name === 'SecurityError'; }
      w.close();
      return { openNow, threwSec, closedAfter: w.closed };
    })()`);
    assert(r.openNow, 'fakeWindow did not look open initially');
    assert(r.threwSec, 'fakeWindow did not throw SecurityError after 400ms');
    assert(r.closedAfter, 'fakeWindow.close() did not set closed=true');
    await new Promise(r => setTimeout(r, 200));
    const c = await counts();
    assert((c.tab || 0) >= 1, 'tab block not counted: ' + JSON.stringify(c));
  });

  await test('Rule 1: blank iframe contentWindow.open popunder escape blocked', async () => {
    const before = (await counts()).tab || 0;
    await pageEval(`(() => {
      const f = document.createElement('iframe');
      document.body.appendChild(f);
      f.contentWindow.open(${JSON.stringify(EVIL + '/frame-pop')}, '_blank');
    })()`);
    await new Promise(r => setTimeout(r, 200));
    const after = (await counts()).tab || 0;
    assert(after > before, `iframe popunder not blocked (${before} -> ${after})`);
  });

  await test('Rule 1: script-clicked <a target="_blank"> and <form target="_blank"> blocked', async () => {
    const before = (await counts()).tab || 0;
    await pageEval(`(() => {
      const a = document.createElement('a');
      a.href = ${JSON.stringify(EVIL + '/fake-a')};
      a.target = '_blank';
      a.click();
      document.getElementById('pop-form').submit();
    })()`);
    await new Promise(r => setTimeout(r, 200));
    const after = (await counts()).tab || 0;
    assert(after >= before + 2, `expected +2 tab blocks (${before} -> ${after})`);
  });

  await test('Rule 3: <a download> script click blocked', async () => {
    const before = (await counts()).download || 0;
    await pageEval(`document.getElementById('dl-link').click()`);
    await new Promise(r => setTimeout(r, 200));
    const after = (await counts()).download || 0;
    assert(after > before, `download link not blocked (${before} -> ${after})`);
  });

  await test('Rule 5: Notification permission denied & requestPermission blocked', async () => {
    const before = (await counts()).notification || 0;
    const r = await pageEval(`(async () => {
      const perm = Notification.permission;
      const res = await Notification.requestPermission();
      return { perm, res };
    })()`);
    assert(r.perm === 'denied' && r.res === 'denied', 'Notification not denied: ' + JSON.stringify(r));
    await new Promise(r => setTimeout(r, 200));
    const after = (await counts()).notification || 0;
    assert(after > before, 'notification block not counted');
  });

  await test('Rule 6: ClickFix clipboard hijack (execCommand copy) blocked & classified as clickfix', async () => {
    const before = (await counts()).clickfix || 0;
    const ok = await pageEval(`(() => {
      const ta = document.createElement('textarea');
      ta.value = 'powershell -enc SQBFAFgA';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const res = document.execCommand('copy');
      ta.remove();
      return res;
    })()`);
    assert(ok === false, 'execCommand copy was not blocked');
    await new Promise(r => setTimeout(r, 250));
    const after = (await counts()).clickfix || 0;
    assert(after > before, `clickfix not recorded (${before} -> ${after})`);
  });

  await test('Rule 6b: ClickFix navigator.clipboard.writeText blocked on secure origin (localhost)', async () => {
    const locTabId = await swEval(`(async () => {
      const t = await chrome.tabs.create({ url: 'http://localhost:${srvPort}/', active: false });
      return t.id;
    })()`);
    await new Promise(r => setTimeout(r, 500));
    await swEval(`(async () => { const t = await chrome.tabs.get(${locTabId}); await toggle(t); })()`);
    await new Promise(r => setTimeout(r, 300));
    const tlist = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const lt = tlist.find(t => t.type === 'page' && t.url.startsWith(`http://localhost:${srvPort}`));
    const lc = await cdpConnect(lt.webSocketDebuggerUrl);
    await lc.send('Runtime.evaluate', { expression: "navigator.clipboard.writeText('powershell -enc SQBFAFgA')", awaitPromise: true });
    await new Promise(r => setTimeout(r, 250));
    const c = await swEval(`protectedTabs.get(${locTabId})?.counts || {}`);
    lc.close();
    await swEval(`chrome.tabs.remove(${locTabId})`);
    assert((c.clickfix || 0) >= 1, 'clipboard.writeText clickfix not recorded: ' + JSON.stringify(c));
  });

  await test('Rule 3b: Content-Disposition attachment download blocked at network layer by DNR', async () => {
    await pageEval(`(() => { const f = document.createElement('iframe'); f.src = '/download-attach'; document.body.appendChild(f); })()`);
    await new Promise(r => setTimeout(r, 500));
    const dls = await swEval(`chrome.downloads.search({})`);
    const bad = (dls || []).filter(d => d.url.includes('/download-attach') && d.state !== 'interrupted');
    assert(bad.length === 0, 'Attachment download was not blocked: ' + JSON.stringify(bad));
  });

  await test('Rule 2: Cross-site JS redirect blocked by per-tab DNR session rule', async () => {
    const before = (await counts()).redirect || 0;
    await pageEval(`location.href = ${JSON.stringify(EVIL + '/scam')}`);
    await new Promise(r => setTimeout(r, 600));
    const urlNow = await swEval(`(async () => (await chrome.tabs.get(${tabId})).url)()`);
    const after = (await counts()).redirect || 0;
    assert(!urlNow.startsWith(EVIL), 'Tab navigated to evil.test! url=' + urlNow);
    assert(after > before, `redirect block not recorded (${before} -> ${after})`);
  });

  await test('Rule 2b: Same-site navigation still works while protected', async () => {
    await pageEval(`location.href = '/same-site'`);
    await new Promise(r => setTimeout(r, 500));
    const urlNow = await swEval(`(async () => (await chrome.tabs.get(${tabId})).url)()`);
    assert(urlNow.includes('/same-site'), 'Same-site navigation failed: ' + urlNow);
  });

  await test('Rule 2c: Real user click on a cross-site link is ALLOWED', async () => {
    await swEval(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(SKETCHY + '/')} })`);
    await new Promise(r => setTimeout(r, 600));
    const box = await pageEval(`(() => {
      const b = document.getElementById('legit-link').getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    })()`);
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 120));
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 600));
    const urlNow = await swEval(`(async () => (await chrome.tabs.get(${tabId})).url)()`);
    assert(urlNow.startsWith(OTHER), 'Real external link click was blocked! url=' + urlNow);
  });

  await test('Rule 2d: <meta http-equiv="refresh"> cross-site redirect blocked by DNR backstop', async () => {
    const before = (await counts()).redirect || 0;
    await pageEval(`(() => {
      const m = document.createElement('meta');
      m.httpEquiv = 'refresh';
      m.content = '0;url=' + ${JSON.stringify(EVIL + '/meta-scam')};
      document.head.appendChild(m);
    })()`);
    await new Promise(r => setTimeout(r, 800));
    const urlNow = await swEval(`(async () => (await chrome.tabs.get(${tabId})).url)()`);
    const after = (await counts()).redirect || 0;
    assert(!urlNow.startsWith(EVIL), 'Meta refresh escaped to evil.test! url=' + urlNow);
    assert(after > before, `meta redirect block not recorded (${before} -> ${after})`);
  });

  await test('Rule 4: Typed URL allowed & invisible click trap disarmed so click reaches Play button', async () => {
    // Reconnect CDP to the current target on other.test, then navigate via Page.navigate (address-bar typed, no initiator)
    pageClient.close();
    const beforeList = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const curTarget = beforeList.find(t => t.type === 'page' && t.url.startsWith(OTHER));
    assert(curTarget, 'Could not find other.test target');
    pageClient = await cdpConnect(curTarget.webSocketDebuggerUrl);
    await pageClient.send('Page.navigate', { url: SKETCHY + '/trap' });
    await new Promise(r => setTimeout(r, 700));
    const urlNow = await swEval(`(async () => (await chrome.tabs.get(${tabId})).url)()`);
    assert(urlNow.includes('/trap'), 'Typed URL navigation to /trap was blocked: ' + urlNow);
    pageClient.close();
    const tlist = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const trapTarget = tlist.find(t => t.type === 'page' && t.url.includes('/trap'));
    assert(trapTarget, 'Could not find /trap target');
    pageClient = await cdpConnect(trapTarget.webSocketDebuggerUrl);
    const box = await pageEval(`(() => {
      const b = document.getElementById('play').getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    })()`);
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await new Promise(r => setTimeout(r, 150));
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 300));
    const r = await pageEval(`({ played: window.__played || 0, trapped: window.__trapped || 0 })`);
    assert(r.played >= 1 && r.trapped === 0, 'Click trap was not disarmed cleanly: ' + JSON.stringify(r));
  });

  await test('Rule 9: Session state persists in chrome.storage.session for service worker restarts', async () => {
    const saved = await swEval(`(async () => (await chrome.storage.session.get('tabs')).tabs)()`);
    assert(saved && saved[String(tabId)] && saved[String(tabId)].site, 'protectedTabs not persisted to storage.session: ' + JSON.stringify(saved));
  });

  await test('Rule 8: Local aura model scores locally in Chromium service worker', async () => {
    const score = await swEval(`vibeOf({ address: 1, titleFreeWatch: 1, popunderNetwork: 1 }, ['t:watch', 't:free', 't:movies'])`);
    assert(typeof score === 'number' && score > 0.5 && score <= 1, 'Unexpected local model score: ' + score);
  });

  await test('Toggle coat OFF removes per-tab DNR rules cleanly', async () => {
    await swEval(`(async () => { const t = await chrome.tabs.get(${tabId}); await toggle(t); })()`);
    await new Promise(r => setTimeout(r, 300));
    const st = await swEval(`(async () => ({ on: protectedTabs.has(${tabId}), rules: (await chrome.declarativeNetRequest.getSessionRules()).length }))()`);
    assert(st.on === false && st.rules === 0, 'Rules not cleaned up: ' + JSON.stringify(st));
  });
} finally {
  try { pageClient?.close(); } catch {}
  try { swClient?.close(); } catch {}
  try { chrome.kill('SIGKILL'); } catch {}
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

const passed = results.filter(r => r.ok).length;
console.log(`\nChrome MV3 E2E: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
