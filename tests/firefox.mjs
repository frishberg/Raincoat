// Starts a private, headless Firefox and talks to it over WebDriver BiDi.
// Its own throwaway profile, no window, never touches the Firefox you have open.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Where Firefox usually lives. Set FIREFOX=/path/to/firefox to use another one.
const FIREFOX = process.env.FIREFOX || {
  win32: 'C:/Program Files/Mozilla Firefox/firefox.exe',
  darwin: '/Applications/Firefox.app/Contents/MacOS/firefox',
}[process.platform] || 'firefox';

export const FAKE_HOSTS = ['streamy.test', 'streamy.moved', 'adnet.test', 'player.test', 'legit.test', 'ww8.123movies.test'];
export const EXTENSION_UUID = '11111111-2222-3333-4444-555555555555';

function writePrefs(profile, downloads, extra = {}) {
  const prefs = {
    // Silent. Headless still plays sound through your speakers otherwise (real sites autoplay).
    'media.volume_scale': '0.0',
    // Pretend these hostnames exist; they all point at our local test server.
    'network.dns.localDomains': FAKE_HOSTS.join(','),
    // Treat the fake sites as https, so the clipboard API exists like it does on real sites.
    'dom.securecontext.allowlist': FAKE_HOSTS.join(','),
    // ...which would make Firefox warn about forms that submit to plain http. The fake sites are all http.
    'security.warn_submit_secure_to_insecure': false,
    'dom.security.https_first': false,
    'dom.security.https_first_pbm': false,
    'dom.security.https_only_mode': false,
    // A fixed address for the extension's pages, so tests can open the dashboard.
    'extensions.webextensions.uuids': JSON.stringify({ 'raincoat@aronfrishberg.com': EXTENSION_UUID }),
    // Downloads go straight into a folder we can check.
    'browser.download.dir': downloads,
    'browser.download.folderList': 2,
    'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false,
    'browser.download.alwaysOpenPanel': false,
    // Keep the test browser quiet and offline-ish.
    'browser.safebrowsing.malware.enabled': false,
    'browser.safebrowsing.phishing.enabled': false,
    'browser.safebrowsing.downloads.enabled': false,
    'browser.safebrowsing.downloads.remote.enabled': false,
    'browser.shell.checkDefaultBrowser': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.update.disabledForTesting': true,
    'network.captive-portal-service.enabled': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'extensions.update.enabled': false,
    ...extra,
  };
  const lines = Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`);
  fs.writeFileSync(path.join(profile, 'user.js'), lines.join('\n'));
}

export async function launchFirefox(scratch, port = 9333, { prefs = {} } = {}) {
  const profile = path.join(scratch, `profile-${Date.now()}`);
  const downloads = path.join(scratch, `downloads-${Date.now()}`);
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });
  writePrefs(profile, downloads, prefs);

  const child = spawn(FIREFOX, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', String(port)], {
    // System access lets the tests run code inside Raincoat's own dashboard page.
    env: { ...process.env, MOZ_NO_REMOTE: '1', MOZ_HEADLESS: '1', MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Firefox did not start:\n' + output)), 30000);
    const read = chunk => {
      output += chunk;
      const match = output.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', code => reject(new Error(`Firefox exited (${code}):\n${output}`)));
  });

  const bidi = await Bidi.connect(url + '/session');
  await bidi.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
  bidi.child = child;
  bidi.downloads = downloads;
  bidi.profile = profile;
  return bidi;
}

export class Bidi {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolve(new Bidi(socket));
      socket.onerror = error => reject(error);
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.waiting = new Map();
    this.listeners = [];
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.id && this.waiting.has(message.id)) {
        const { resolve, reject, method } = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.type === 'error') reject(new Error(`${method}: ${message.error}: ${message.message}`));
        else resolve(message.result);
      } else if (message.method) {
        for (const listener of this.listeners) listener(message);
      }
    };
  }

  // Every command gives up after 15 seconds, so one stuck step can't freeze the whole run.
  send(method, params = {}) {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${method}: no answer after 15s`));
      }, 15000);
      this.waiting.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
        method,
      });
    });
  }

  on(listener) {
    this.listeners.push(listener);
  }

  // ---- conveniences

  // For live-site tests only: hide navigator.webdriver, which ad networks check to spot robots
  // (and then serve them different ads, or none). It patches the page, so the regular and
  // stealth tests never use it.
  async hideAutomation() {
    await this.send('script.addPreloadScript', {
      functionDeclaration: `() => { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true }); }`,
    });
  }

  async tabs() {
    const { contexts } = await this.send('browsingContext.getTree', { maxDepth: 0 });
    return contexts;
  }

  async tree(context) {
    const { contexts } = await this.send('browsingContext.getTree', { root: context });
    return contexts[0];
  }

  async newTab() {
    const { context } = await this.send('browsingContext.create', { type: 'tab' });
    return context;
  }

  async go(context, url) {
    return this.send('browsingContext.navigate', { context, url, wait: 'complete' });
  }

  // `activate`: run it as if the user had just clicked (so a popup is allowed, like in real life).
  async eval(context, expression, activate = false) {
    const result = await this.send('script.evaluate', {
      expression,
      target: { context },
      awaitPromise: true,
      userActivation: activate,
      resultOwnership: 'none',
      serializationOptions: { maxObjectDepth: 6 },
    });
    if (result.type === 'exception') {
      throw new Error('page threw: ' + result.exceptionDetails.text);
    }
    return unwrap(result.result);
  }

  // Headless Firefox sometimes never answers a click that submits a form, even though the click
  // happened. So don't wait more than a few seconds for the answer.
  async click(context, x, y, button = 0) {
    const sent = this.send('input.performActions', {
      context,
      actions: [{
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' },
          { type: 'pointerDown', button },
          { type: 'pause', duration: 60 },
          { type: 'pointerUp', button },
        ],
      }],
    }).catch(() => {});
    await Promise.race([sent, new Promise(resolve => setTimeout(resolve, 4000))]);
    await Promise.race([this.send('input.releaseActions', { context }).catch(() => {}), new Promise(resolve => setTimeout(resolve, 2000))]);
  }

  async move(context, x, y) {
    await this.send('input.performActions', {
      context,
      actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' }] }],
    }).catch(() => {});
  }

  // Click like a person: move there, pause, press. And like real Firefox, the press goes to the
  // frame that is under the pointer at that moment. (Headless Firefox won't route a click into a
  // cross-site frame by itself; it only arrives if it's sent to that frame.)
  async humanClick(context, selector) {
    const { x, y } = await this.centerOf(context, selector);
    await this.move(context, x, y);
    await new Promise(resolve => setTimeout(resolve, 150));
    await this.clickThrough(context, x, y);
  }

  async clickThrough(context, x, y) {
    const hit = await this.eval(context, `(() => {
      const e = document.elementFromPoint(${x}, ${y});
      if (!e || !/^(IFRAME|FRAME)$/.test(e.tagName)) return null;
      const r = e.getBoundingClientRect();
      return JSON.stringify({ index: [...document.querySelectorAll('iframe, frame')].indexOf(e), src: e.src,
        x: ${x} - r.left - e.clientLeft, y: ${y} - r.top - e.clientTop });
    })()`);
    if (!hit) return this.click(context, x, y);
    const inner = JSON.parse(hit);
    // Find the frame by its address: BiDi doesn't always list frames in page order (real sites
    // add and remove hidden frames). Fall back to the position for blank frames.
    const children = (await this.tree(context)).children;
    const matches = children.filter(child => inner.src && child.url === inner.src);
    const child = (matches.length === 1 ? matches[0] : children[inner.index]).context;
    return this.clickThrough(child, inner.x, inner.y);
  }

  async centerOf(context, selector) {
    const box = await this.eval(context, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`);
    if (!box) throw new Error('no element ' + selector);
    return JSON.parse(box);
  }

  async clickSelector(context, selector, button = 0) {
    const box = await this.eval(context, `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`);
    if (!box) throw new Error('no element ' + selector);
    const { x, y } = JSON.parse(box);
    await this.click(context, x, y, button);
  }

  // full = the whole page, not just what fits on screen.
  async screenshot(context, file, full = false) {
    const { data } = await this.send('browsingContext.captureScreenshot', { context, origin: full ? 'document' : 'viewport' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  async close() {
    try {
      await Promise.race([this.send('browser.close'), new Promise(r => setTimeout(r, 3000))]);
    } catch {}
    try { this.socket.close(); } catch {}
    await new Promise(r => setTimeout(r, 500));
    if (this.child && this.child.exitCode === null) {
      // Only ever our own Firefox (and its child processes), by its process id. Never yours.
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore' });
      else this.child.kill('SIGKILL');
    }
    // The throwaway profile this launch made (launchFirefox makes a fresh one every time, so a
    // long crawl would otherwise leave gigabytes behind). Retries while Firefox lets go of it.
    if (this.profile) {
      await new Promise(r => setTimeout(r, 1000));
      try { fs.rmSync(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch {}
    }
  }
}

// BiDi hands values back wrapped; turn the simple ones into plain JS.
function unwrap(value) {
  if (!value) return value;
  switch (value.type) {
    case 'undefined': return undefined;
    case 'null': return null;
    case 'string': case 'number': case 'boolean': return value.value;
    case 'array': return value.value.map(unwrap);
    case 'object': return Object.fromEntries(value.value.map(([k, v]) => [typeof k === 'string' ? k : unwrap(k), unwrap(v)]));
    default: return value;
  }
}
