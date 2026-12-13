'use strict';
// Chromium MV3 MAIN-world guard script (Chrome, Edge, Brave, Opera, Arc, Vivaldi).
// Runs at document_start before page scripts, mirroring the page-function guards that
// content.js installs via wrappedJSObject/exportFunction on Firefox.
// Never wraps Function.prototype.toString and never exposes globals on window.
(() => {
  if (typeof window.wrappedJSObject !== 'undefined') return; // Firefox handles guards in content.js

  const NONCE = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const STATE_EVT = '__rc_state_' + NONCE;
  const REPORT_EVT = '__rc_report_' + NONCE;

  let on = false;
  let claimed = false;

  // One-time handshake with the isolated content.js before page scripts execute.
  function announce() {
    document.dispatchEvent(new CustomEvent('__rc_boot', { detail: NONCE }));
  }
  const onHello = () => {
    if (claimed) return;
    claimed = true;
    document.removeEventListener('__rc_hello', onHello, true);
    announce();
  };
  document.addEventListener('__rc_hello', onHello, true);

  document.addEventListener(STATE_EVT, e => {
    claimed = true;
    document.removeEventListener('__rc_hello', onHello, true);
    if (e && e.detail && typeof e.detail.on === 'boolean') on = e.detail.on;
  }, true);

  function emit(detail) {
    try {
      document.dispatchEvent(new CustomEvent(REPORT_EVT, { detail }));
    } catch {}
  }

  function report(kind, detail) {
    emit({ type: 'blocked', kind, detail: String(detail || '') });
  }

  function noticeWhileOff(kind) {
    emit({ type: 'vibe-signal', kind });
  }

  function noteBlockedDuringClick() {
    emit({ type: 'click-blocked' });
  }

  function absolute(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url || '');
    }
  }

  function opensNewTab(target) {
    if (!target) return false;
    const t = String(target).toLowerCase();
    return t !== '_self' && t !== '_parent' && t !== '_top';
  }

  function linkFrom(node) {
    return node && node.closest ? node.closest('a[href], area[href]') : null;
  }

  function isDownloadLink(link) {
    return !!link && link.hasAttribute('download');
  }

  function downloadName(link) {
    return link.getAttribute('download') || link.pathname.split('/').pop() || link.href;
  }

  const ATTACK_COMMAND = /powershell|pwsh|mshta|cmd(\.exe)?\s*\/[ck]|rundll32|regsvr32|certutil|bitsadmin|wscript|cscript|msiexec|invoke-(expression|webrequest|restmethod)|\biex\b|\birm\b|\biwr\b|downloadstring|frombase64string|-enc(odedcommand)?\s|curl\s.*\|\s*(ba|z)?sh|wget\s.*\|\s*(ba|z)?sh|osascript|base64\s+(-d|--decode)|\/dev\/tcp\//i;

  function clipboardBlocked(text) {
    report(ATTACK_COMMAND.test(text) ? 'clickfix' : 'clipboard', text);
  }

  function selectedText() {
    const field = document.activeElement;
    if (field && typeof field.value === 'string' && field.selectionEnd > field.selectionStart) {
      return field.value.slice(field.selectionStart, field.selectionEnd);
    }
    return String(document.getSelection() || '');
  }

  function copyNameAndLength(pg, fn, name, length) {
    try {
      pg.Object.defineProperty(fn, 'name', { value: name, configurable: true });
      pg.Object.defineProperty(fn, 'length', { value: length, configurable: true });
    } catch {}
  }

  function guard(pg, owner, name, decide) {
    if (!owner) return;
    const original = owner[name];
    if (typeof original !== 'function') return;
    const replacement = function (...args) {
      const callOriginal = () => Reflect.apply(original, this, args);
      if (!on) {
        const result = callOriginal();
        if (name === 'open' && result) noticeWhileOff('popup');
        if (name === 'requestPermission') noticeWhileOff('notify');
        if (name === 'writeText' || name === 'write') noticeWhileOff('clipboard');
        return result;
      }
      try {
        return decide.call(this, args, callOriginal);
      } catch {
        return callOriginal();
      }
    };
    copyNameAndLength(pg, replacement, original.name, original.length);
    try {
      Object.defineProperty(owner, name, { value: replacement, writable: true, configurable: true, enumerable: true });
    } catch {}
  }

  function guardGetter(pg, owner, name, after) {
    const found = owner && Object.getOwnPropertyDescriptor(owner, name);
    if (!found || !found.get) return;
    const getter = found.get;
    const replacement = function () {
      const value = Reflect.apply(getter, this, []);
      if (on) {
        try {
          const changed = after(value);
          if (changed !== undefined) return changed;
        } catch {}
      }
      return value;
    };
    copyNameAndLength(pg, replacement, getter.name, 0);
    try {
      Object.defineProperty(owner, name, { get: replacement, set: found.set, configurable: true, enumerable: found.enumerable });
    } catch {}
  }

  function fakeWindow(pg, url) {
    const target = url && url !== 'about:blank' ? absolute(url) : 'about:blank';
    const leaves = target !== 'about:blank' && !target.startsWith(location.origin + '/');
    const born = Date.now();
    const away = () => leaves && Date.now() - born > 400;
    let closed = false;
    const blankDocument = pg.document.implementation.createHTMLDocument('');
    const nothing = () => undefined;
    const denied = (verb, name) => new pg.DOMException(`Permission denied to ${verb} property "${name}" on cross-origin object`, 'SecurityError');

    const fake = new pg.Object();
    const define = (owner, key, get) => {
      const descriptor = new pg.Object();
      descriptor.get = get;
      descriptor.configurable = true;
      pg.Object.defineProperty(owner, key, descriptor);
    };
    const whileBlank = (name, value) => define(fake, name, () => {
      if (away()) throw denied('access', name);
      return value();
    });
    const method = (owner, name, fn) => {
      copyNameAndLength(pg, fn, name, 0);
      define(owner, name, () => fn);
    };

    const fakeLocation = new pg.Object();
    define(fakeLocation, 'href', () => {
      if (away()) throw denied('get', 'href');
      return leaves ? 'about:blank' : target;
    });
    for (const name of ['replace', 'assign', 'reload']) method(fakeLocation, name, nothing);

    define(fake, 'closed', () => closed);
    define(fake, 'location', () => fakeLocation);
    for (const name of ['window', 'self', 'top', 'parent', 'frames']) define(fake, name, () => fake);
    define(fake, 'opener', () => pg);
    define(fake, 'length', () => 0);
    define(fake, pg.Symbol.toStringTag, () => (away() ? undefined : 'Window'));
    whileBlank('document', () => blankDocument);
    whileBlank('name', () => '');
    whileBlank('innerWidth', () => innerWidth);
    whileBlank('innerHeight', () => innerHeight);
    whileBlank('addEventListener', () => nothing);
    whileBlank('removeEventListener', () => nothing);
    method(fake, 'close', () => { closed = true; });
    for (const name of ['focus', 'blur', 'postMessage']) method(fake, name, nothing);
    return fake;
  }

  const guardedWindows = new WeakSet();

  function guardChildWindow(win) {
    if (!win || win === window || guardedWindows.has(win)) return;
    try {
      void win.document.documentElement;
    } catch {
      return;
    }
    guardedWindows.add(win);
    installGuards(win);
  }

  function guardFramesIn(node) {
    if (!node || node.nodeType !== 1) return;
    if (/^(IFRAME|FRAME|OBJECT)$/.test(node.tagName)) {
      guardChildWindow(node.contentWindow);
      return;
    }
    if (node.querySelectorAll) {
      for (const frame of node.querySelectorAll('iframe, frame, object')) {
        guardChildWindow(frame.contentWindow);
      }
    }
  }

  function installGuards(pg) {
    guard(pg, pg, 'open', function ([url, target], callOriginal) {
      if (!opensNewTab(target || '_blank')) return callOriginal();
      const where = absolute(url);
      report('tab', where);
      noteBlockedDuringClick();
      return fakeWindow(pg, where);
    });

    function fakeLinkClick(link) {
      if (isDownloadLink(link)) {
        report('download', downloadName(link));
        return true;
      }
      if (link && opensNewTab(link.target)) {
        report('tab', link.href);
        noteBlockedDuringClick();
        return true;
      }
      return false;
    }

    guard(pg, pg.HTMLElement && pg.HTMLElement.prototype, 'click', function (args, callOriginal) {
      return fakeLinkClick(linkFrom(this)) ? undefined : callOriginal();
    });
    guard(pg, pg.EventTarget && pg.EventTarget.prototype, 'dispatchEvent', function ([event], callOriginal) {
      const isClick = event && (event.type === 'click' || event.type === 'auxclick');
      if (isClick && this && this.nodeType === 1 && fakeLinkClick(linkFrom(this))) return true;
      return callOriginal();
    });

    for (const name of ['submit', 'requestSubmit']) {
      guard(pg, pg.HTMLFormElement && pg.HTMLFormElement.prototype, name, function (args, callOriginal) {
        if (opensNewTab(this.target)) {
          report('tab', this.action);
          noteBlockedDuringClick();
          return undefined;
        }
        return callOriginal();
      });
    }

    for (const kind of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
      const proto = pg[kind] && pg[kind].prototype;
      guardGetter(pg, proto, 'contentWindow', guardChildWindow);
      guardGetter(pg, proto, 'contentDocument', doc => guardChildWindow(doc && doc.defaultView));
    }

    for (const [owner, names] of [[pg.Node && pg.Node.prototype, ['appendChild', 'insertBefore']],
                                  [pg.Element && pg.Element.prototype, ['append', 'prepend', 'after', 'before']]]) {
      for (const name of names) {
        guard(pg, owner, name, function (args, callOriginal) {
          const result = callOriginal();
          for (const node of args) guardFramesIn(node);
          return result;
        });
      }
    }

    if (pg.Notification) {
      guardGetter(pg, pg.Notification, 'permission', value => value === 'default' ? 'denied' : undefined);
      guard(pg, pg.Notification, 'requestPermission', function ([callback]) {
        report('notification', location.href);
        if (typeof callback === 'function') {
          try { callback('denied'); } catch {}
        }
        return pg.Promise.resolve('denied');
      });
    }

    const refuse = function () {
      report('notification', location.href);
      return pg.Promise.reject(new pg.DOMException('The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.', 'NotAllowedError'));
    };
    guard(pg, pg.PushManager && pg.PushManager.prototype, 'subscribe', refuse);

    if (pg.Clipboard) {
      guard(pg, pg.Clipboard.prototype, 'writeText', function ([text]) {
        clipboardBlocked(String(text ?? ''));
        return pg.Promise.resolve();
      });
      guard(pg, pg.Clipboard.prototype, 'write', function () {
        clipboardBlocked('');
        return pg.Promise.resolve();
      });
    }

    guard(pg, pg.Document && pg.Document.prototype, 'execCommand', function ([command], callOriginal) {
      if (!/^(copy|cut)$/i.test(String(command))) return callOriginal();
      clipboardBlocked(selectedText());
      return false;
    });
  }

  guardedWindows.add(window);
  installGuards(window);

  // Chromium Navigation API (Chrome 102+ / Edge 102+): cancels JS-driven cross-site redirects
  // (location.href / assign / replace) synchronously in-place without reloading the video or
  // flashing Chrome's ERR_BLOCKED_BY_CLIENT page. Per-tab DNR rules remain as network backstop.
  if (window === window.top && window.navigation && typeof window.navigation.addEventListener === 'function') {
    const hostSite = u => {
      try {
        const h = new URL(u, location.href).hostname.replace(/^www\./, '');
        const p = h.split('.');
        return p.length > 2 ? p.slice(-2).join('.') : h;
      } catch {
        return '';
      }
    };
    window.navigation.addEventListener('navigate', event => {
      if (!on || !event.cancelable) return;
      if (event.hashChange || event.downloadRequest) return;
      const dest = event.destination && event.destination.url;
      if (!dest || !/^https?:/i.test(dest)) return;
      if (hostSite(dest) === hostSite(location.href)) return;
      // Allow real user-initiated clicks on genuine links/forms (and back/forward traversals).
      if (event.navigationType === 'traverse') return;
      if (event.userInitiated && event.sourceElement) {
        const el = event.sourceElement;
        const link = el.closest ? el.closest('a[href], area[href]') : null;
        if (link && link.getBoundingClientRect().width > 0 && link.getBoundingClientRect().height > 0) return;
        if (el.tagName === 'FORM') return;
      }
      event.preventDefault();
      report('redirect', dest);
    });
  }

  announce();
})();
