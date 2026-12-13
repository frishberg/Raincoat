'use strict';
// Raincoat content script.
//
// Loaded into every frame before the page's own scripts run. It installs its guards right away
// but keeps them asleep: until the background says this tab is protected, every guarded function
// behaves exactly like the original.
//
// Firefox lets a content script replace page functions with its own (exportFunction). The
// replacements run in here, out of reach of the page, so the page can't flip the switch.

(() => {
  if (window.raincoatLoaded) return;
  window.raincoatLoaded = true;

  const page = window.wrappedJSObject;
  const isTop = window === window.top;
  let on = false;
  let mainNonce = null;

  function syncMainWorld() {
    if (!mainNonce) return;
    try {
      document.dispatchEvent(new CustomEvent('__rc_state_' + mainNonce, { detail: { on } }));
    } catch {}
  }

  if (!page) {
    // Chromium MV3: pair once with main-world.js over a secret nonce before page scripts run.
    const attachMain = e => {
      if (mainNonce || !e || typeof e.detail !== 'string') return;
      mainNonce = e.detail;
      document.removeEventListener('__rc_boot', attachMain, true);
      document.addEventListener('__rc_report_' + mainNonce, ev => {
        const d = ev && ev.detail;
        if (!d) return;
        if (d.type === 'blocked') report(d.kind, d.detail);
        else if (d.type === 'vibe-signal') noticeWhileOff(d.kind);
        else if (d.type === 'click-blocked') noteBlockedDuringClick();
      }, true);
      syncMainWorld();
    };
    document.addEventListener('__rc_boot', attachMain, true);
    document.dispatchEvent(new CustomEvent('__rc_hello'));
  }

  // ------------------------------------------------------------ talking to the background

  function send(message) {
    return browser.runtime.sendMessage(message).catch(() => null);
  }

  function report(kind, detail) {
    send({ type: 'blocked', kind, detail: String(detail ?? '').slice(0, 2000) });
  }

  send({ type: 'hello' }).then(reply => {
    if (!reply) return;
    quiet = !!reply.quiet;
    if (reply.vibe) Object.assign(vibe, reply.vibe);
    setOn(reply.on);
    startVibeCheck();
    if (isTop) readLooksSoon();
  });

  addMessageListener(message => {
    if (message.type === 'ping') return Promise.resolve('pong');
    if (message.type === 'state') setOn(message.on);
    if (message.type === 'toast' && isTop) showToast(message);
    if (message.type === 'alarm' && isTop) showAlarm(message.text);
    if (message.type === 'card' && isTop) showCard(message.card);
    if (message.type === 'forward-click' && on) forwardClick(message.x, message.y);
    if (message.type === 'disarm-frame' && on) disarmFrame(message.frameId, message.x, message.y, message.hide, message.frameUrl);
    if (message.type === 'vibe-signal' && isTop) addSignal(message.kind);
    if (message.type === 'flush-watch') {
      sampleVideos();
      flushWatch();
    }
  });

  function setOn(value) {
    on = !!value;
    syncMainWorld();
    if (on) {
      everOn = true;
      hideVibe();
      startTrapSweeps();
      startWatchClock();
    } else {
      stopTrapSweeps();
      stopWatchClock();
    }
  }

  // ------------------------------------------------------------ how long the movie played

  // Every 2 seconds, look for a big video that's actually moving and count that time. Small
  // autoplaying ad videos don't count. Reported to the background every 10 seconds.
  let lastPosition = new WeakMap();
  let unreported = 0;
  let watchTimer = null;
  let ticks = 0;

  function isBig(video) {
    const box = video.getBoundingClientRect();
    return box.width >= 300 && box.height >= 160;
  }

  function sampleVideos() {
    let moved = 0;
    for (const video of document.querySelectorAll('video')) {
      const now = video.currentTime;
      const before = lastPosition.get(video);
      lastPosition.set(video, now);
      if (before === undefined || video.paused || video.ended || !isBig(video)) continue;
      // Playing at normal speed moves about 2 seconds per sample; ignore seeks.
      if (now > before && now - before < 6) moved = Math.max(moved, now - before);
    }
    unreported += moved;
    if (++ticks % 5 === 0) flushWatch();
  }

  function flushWatch() {
    if (unreported < 0.5) return;
    send({ type: 'watch', seconds: unreported });
    unreported = 0;
  }

  function startWatchClock() {
    if (watchTimer) return;
    lastPosition = new WeakMap(); // time spent while off doesn't count
    watchTimer = setInterval(sampleVideos, 2000);
  }

  // Closing the tab: get the last seconds out before the page goes.
  window.addEventListener('pagehide', () => {
    if (on) flushWatch();
  });

  function stopWatchClock() {
    flushWatch();
    clearInterval(watchTimer);
    watchTimer = null;
  }

  // Media events don't bubble, but they still pass through window on the way down.
  window.addEventListener('ended', event => {
    if (!on || event.target.tagName !== 'VIDEO' || !isBig(event.target)) return;
    sampleVideos();
    flushWatch();
    send({ type: 'video-ended' });
  }, true);

  // ------------------------------------------------------------ small helpers

  function absolute(url) {
    try {
      return new URL(String(url ?? ''), location.href).href;
    } catch {
      return String(url ?? '');
    }
  }

  // window.open targets and link targets that mean "somewhere other than this tab".
  function opensNewTab(target) {
    const name = String(target ?? '').trim().toLowerCase();
    return name !== '' && name !== '_self' && name !== '_top' && name !== '_parent';
  }

  function linkFrom(node) {
    return node && node.closest ? node.closest('a[href], area[href]') : null;
  }

  // ------------------------------------------------------------ guarding page functions

  // Replace owner[name] with a guard. The guard gets the original call as a function so it can
  // let it through. If anything in the guard goes wrong, the original runs; never break the page.
  // `pg` is the page-side window the guard is for: this frame's, or a blank child frame's.
  function guard(pg, owner, name, decide) {
    if (!owner) return;
    const original = owner[name];
    if (typeof original !== 'function') return;
    const replacement = exportNamed(pg, name, function (...args) {
      const callOriginal = () => Reflect.apply(original, this, args);
      if (!on) {
        // Off, it lets everything through, but a popup that really opened is worth noticing.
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
    });
    copyNameAndLength(pg, replacement, original.name, original.length);
    Object.defineProperty(owner, name, { value: replacement, writable: true, configurable: true, enumerable: true });
  }

  // Same idea for a property getter (`iframe.contentWindow`). `after` sees what was returned;
  // if it returns something, the page gets that instead.
  function guardGetter(pg, owner, name, after) {
    const found = owner && Object.getOwnPropertyDescriptor(owner, name);
    if (!found || !found.get) return;
    const getter = found.get;
    const replacement = exportNamed(pg, name, function () {
      const value = Reflect.apply(getter, this, []);
      if (on) {
        try {
          const changed = after(value);
          if (changed !== undefined) return changed;
        } catch {}
      }
      return value;
    });
    copyNameAndLength(pg, replacement, getter.name, 0);
    Object.defineProperty(owner, name, { get: replacement, set: found.set, configurable: true, enumerable: found.enumerable });
  }

  // A page-side function that runs `fn` and prints exactly like a browser built-in. Exported
  // functions print as "function NAME() { [native code] }", and `defineAs` is what sets NAME.
  // (This used to be done by replacing Function.prototype.toString for the whole page. YouTube
  // stringifies functions constantly, including its multi-megabyte player, and every call went
  // through Raincoat: it froze YouTube for up to 45 seconds, even with Raincoat off.)
  function exportNamed(pg, name, fn) {
    const holder = cloneInto({}, pg);
    exportFunction(fn, holder, { defineAs: name });
    return holder.wrappedJSObject[name];
  }

  // `name` and `length` as the page reads them (get contentWindow, 0), set through the page's
  // own Object so the page actually sees them.
  function copyNameAndLength(pg, fn, name, length) {
    try {
      pg.Object.defineProperty(fn, 'name', cloneInto({ value: name, configurable: true }, pg));
      pg.Object.defineProperty(fn, 'length', cloneInto({ value: length, configurable: true }, pg));
    } catch {}
  }

  // What window.open hands back instead of a real window. Some sites check that their popup
  // "opened" (`if (!w || w.closed)`) and refuse to play the video until it does, so give them
  // something that looks open and goes nowhere. Anti-blocker scripts probe the window too, so it
  // acts like a real one, measured against Firefox:
  //   - at first a new popup is a blank page from this site: its document and address
  //     ("about:blank") can be read, and it calls itself a Window
  //   - once the other site has "loaded" (400ms), reading anything but closed, location (to
  //     redirect it), focus, blur, close or postMessage throws a SecurityError
  //   - close() really closes it
  // Its document is a blank one of our own: whatever an ad writes into it goes nowhere.
  function fakeWindow(pg, url) {
    const target = url && url !== 'about:blank' ? absolute(url) : 'about:blank';
    const leaves = target !== 'about:blank' && !target.startsWith(location.origin + '/');
    const born = Date.now();
    const away = () => leaves && Date.now() - born > 400;
    let closed = false;
    const blankDocument = pg.document.implementation.createHTMLDocument('');
    const nothing = () => undefined;
    const denied = (verb, name) => new pg.DOMException(`Permission denied to ${verb} property "${name}" on cross-origin object`, 'SecurityError');

    const fake = cloneInto({}, pg);
    const define = (owner, key, get) => {
      const descriptor = new pg.Object();
      descriptor.get = exportNamed(pg, typeof key === 'string' ? key : 'get', get);
      descriptor.configurable = true;
      pg.Object.defineProperty(owner, key, descriptor);
    };
    // Readable only while it's still the blank page.
    const whileBlank = (name, value) => define(fake, name, () => {
      if (away()) throw denied('access', name);
      return value();
    });
    const method = (owner, name, fn) => define(owner, name, () => exportNamed(pg, name, fn));

    const fakeLocation = cloneInto({}, pg);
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
    whileBlank('addEventListener', () => exportNamed(pg, 'addEventListener', nothing));
    whileBlank('removeEventListener', () => exportNamed(pg, 'removeEventListener', nothing));
    method(fake, 'close', () => { closed = true; });
    for (const name of ['focus', 'blur', 'postMessage']) method(fake, name, nothing);
    return fake;
  }

  // `<a download="codec.exe" href="blob:...">`. Protected tabs don't download anything.
  function isDownloadLink(link) {
    return !!link && link.hasAttribute('download');
  }

  function downloadName(link) {
    return link.getAttribute('download') || link.pathname.split('/').pop() || link.href;
  }

  // The clipboard. This is how "ClickFix" works: a fake CAPTCHA puts a command on your clipboard
  // and tells you to press Win+R and paste it.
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

  // All the guards, for one window. Run for this frame right away, and for any blank frame the
  // page makes: a fresh `<iframe>` has its own untouched `window.open`, and popunder scripts
  // borrow it (`iframe.contentWindow.open(ad)`) because nothing is guarding it yet.
  function installGuards(pg) {
    // Popups and popunders.
    guard(pg, pg, 'open', function ([url, target], callOriginal) {
      // No target, or an empty one, means a new tab.
      if (!opensNewTab(target || '_blank')) return callOriginal();
      const where = absolute(url);
      report('tab', where);
      noteBlockedDuringClick();
      return fakeWindow(pg, where);
    });

    // Fake link clicks made by scripts: `a.target = '_blank'; a.click()`. And the same thing done
    // with a made-up click event, often on a link that was never even put on the page.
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

    // Forms submitted into a new tab by script.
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

    // Blank child frames get the same guards the moment the page touches them.
    for (const kind of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
      const proto = pg[kind] && pg[kind].prototype;
      guardGetter(pg, proto, 'contentWindow', guardChildWindow);
      guardGetter(pg, proto, 'contentDocument', doc => guardChildWindow(doc && doc.defaultView));
    }
    // `window[0].open(...)` never touches contentWindow, so also guard frames as they're added.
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

    // Notification spam. The page just hears "no".
    if (pg.Notification) {
      // Once Raincoat has said no, the permission reads "denied", as it would after a real no.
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
      // The browser's own words for a refused permission, so nothing names Raincoat.
      return pg.Promise.reject(new pg.DOMException('The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.', 'NotAllowedError'));
    };
    // Push needs the permission refused above, so this only catches pages that try anyway.
    // Service workers themselves are left alone: normal sites use them for offline pages and
    // caching, and without notification permission one can't spam you.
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

  // Child windows we've already guarded. Only same-origin ones (blank frames) can be reached;
  // a frame from another site gets its own copy of this script anyway.
  const guardedWindows = new WeakSet();

  function guardChildWindow(win) {
    if (!win) return;
    const pg = win.wrappedJSObject || win;
    if (pg === page || guardedWindows.has(pg)) return;
    try {
      void pg.document.documentElement; // throws for other sites' frames
    } catch {
      return;
    }
    guardedWindows.add(pg);
    installGuards(pg);
  }

  // Runs on every element a page inserts, so the common case (no frame anywhere) is kept cheap.
  function guardFramesIn(node) {
    if (!node || node.nodeType !== 1) return;
    if (FRAMES.has(node.tagName)) {
      guardChildWindow(node.contentWindow);
      return;
    }
    if (!node.firstElementChild) return;
    const frames = node.getElementsByTagName('iframe');
    for (let i = 0; i < frames.length; i++) guardChildWindow(frames[i].contentWindow);
  }

  if (page) installGuards(page);

  // Our listeners are added before any page script runs, so they go first. Stopping the event
  // here means the page's own copy handlers (which swap what you copied) never run.
  window.addEventListener('copy', event => {
    if (on) event.stopImmediatePropagation();
  }, true);
  window.addEventListener('cut', event => {
    if (on) event.stopImmediatePropagation();
  }, true);

  // "Are you sure you want to leave?" traps.
  window.addEventListener('beforeunload', event => {
    if (on) event.stopImmediatePropagation();
  }, true);

  // ------------------------------------------------------------ what the user really clicked

  // A link counts as real if you can see it and it isn't the size of the whole page.
  function looksReal(link) {
    const box = link.getBoundingClientRect();
    if (box.width * box.height > 0.5 * innerWidth * innerHeight) return false;
    if (effectiveOpacity(link) < 0.3) return false;
    const hasText = (link.innerText || link.textContent || '').trim().length > 0;
    const hasPicture = !!link.querySelector('img, svg, picture, canvas, video');
    return hasText || hasPicture || link.tagName === 'AREA';
  }

  // Some scripts swap a link's address between the press and the release.
  const hrefAtPress = new WeakMap();

  window.addEventListener('pointerdown', event => {
    if (!on || !event.isTrusted) return;
    const link = linkFrom(event.composedPath()[0]);
    if (link) {
      hrefAtPress.set(link, link.href);
      // Chromium DNR rules update asynchronously; pre-allow real visible links on press.
      if (IS_CHROMIUM) recordIntent(event, event.button === 1);
    }
    // Tell the background a new tab might be coming, so it waits for the click before deciding.
    if (event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || (link && opensNewTab(link.target))) {
      send({ type: 'expect' });
    }
  }, true);

  function recordIntent(event, middle) {
    const link = linkFrom(event.composedPath()[0]);
    if (!link || !link.href || !looksReal(link)) return;
    if (hrefAtPress.has(link) && hrefAtPress.get(link) !== link.href) return;
    const newTab = middle || event.ctrlKey || event.metaKey || event.shiftKey || opensNewTab(link.target);
    send({ type: 'intent', url: link.href, newTab });
  }

  // A search box or login form you submitted yourself. For GET forms the browser puts the
  // fields in the address, so build that same address.
  window.addEventListener('submit', event => {
    if (!on || !event.isTrusted) return;
    const form = event.target;
    const button = event.submitter;
    // button.formAction falls back to the page's own address, not the form's, so check the attribute.
    const url = new URL(absolute(button && button.hasAttribute('formaction') ? button.formAction : form.action));
    const method = ((button && button.getAttribute('formmethod')) || form.method || 'get').toLowerCase();
    if (method === 'get') {
      url.search = new URLSearchParams(new FormData(form, button || undefined)).toString();
    }
    const target = (button && button.getAttribute('formtarget')) || form.target;
    if (opensNewTab(target)) send({ type: 'expect' });
    send({ type: 'intent', url: url.href, newTab: opensNewTab(target) });
  }, true);

  // ------------------------------------------------------------ invisible traps

  // Streaming sites lay a see-through layer over the video so your first click opens an ad.
  // When you press on one, Raincoat removes it and swallows that click. Click again and it works.

  function effectiveOpacity(element) {
    let opacity = 1;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      opacity *= parseFloat(getComputedStyle(node).opacity) || 0;
      if (opacity < 0.01) break;
    }
    return opacity;
  }

  function isPositioned(element) {
    for (let node = element; node && node !== document.body && node.nodeType === 1; node = node.parentElement) {
      const position = getComputedStyle(node).position;
      if (position === 'fixed' || position === 'absolute' || position === 'sticky') return true;
    }
    return false;
  }

  function backgroundAlpha(style) {
    const alpha = style.backgroundColor.match(/rgba?\(([^)]+)\)/);
    if (!alpha) return 0;
    const parts = alpha[1].split(/[,/]/);
    return parts[3] === undefined ? 1 : parseFloat(parts[3]);
  }

  function noBackground(element) {
    const style = getComputedStyle(element);
    return backgroundAlpha(style) <= 0.05 && (style.backgroundImage === 'none' || onlySpacers(style.backgroundImage));
  }

  function looksEmpty(element) {
    if (!noBackground(element)) return false;
    if ((element.innerText || '').trim()) return false;
    for (const child of element.querySelectorAll('img, svg, canvas, video, iframe, picture')) {
      const box = child.getBoundingClientRect();
      if (box.width > 4 && box.height > 4) return false;
    }
    return true;
  }

  // Ad layers put a tiny transparent image in their background so they don't look empty. A
  // picture small enough to fit in a short data: address can't be showing anything real.
  function onlySpacers(backgroundImage) {
    const images = backgroundImage.match(/url\("[^"]*"\)|[a-z-]+gradient\(/g) || [];
    return images.length > 0 && images.every(image => image.startsWith('url("data:') && image.length < 400);
  }

  function overlapArea(a, b) {
    const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return width > 0 && height > 0 ? width * height : 0;
  }

  // A real link to a page of this site (even this one: ESPN links a story's own page from it),
  // not a "#" or "javascript:" stand-in for a script.
  function realLinkHere(link) {
    if (!link || leavesSite(link)) return false;
    const raw = (link.getAttribute('href') || '').trim();
    return raw !== '' && !raw.startsWith('#') && !/^javascript:/i.test(raw);
  }

  function leavesSite(link) {
    return !!link && siteOf(link.href) !== siteOf(location.href);
  }

  // Things a person means to click.
  const CLICKABLE = 'a[href], button, input, select, textarea, label, summary, [role="button"], [role="link"], [onclick], video, iframe, embed, object, canvas';

  function clickableFrom(element) {
    if (!element || element.nodeType !== 1) return null;
    const found = element.closest(CLICKABLE);
    if (found) return found;
    return getComputedStyle(element).cursor === 'pointer' ? element : null;
  }

  // Are these two part of the same widget? A site's own player has a clear click-catcher right
  // next to its video, and a card can have a clear link stretched over it. Those sit within a few
  // levels of each other. An ad layer is bolted on from far away (usually straight onto <body>).
  function closeRelatives(a, b) {
    let node = a.parentElement;
    for (let up = 0; node && up < 3; up++, node = node.parentElement) {
      if (node === document.body || node === document.documentElement) return false;
      if (!node.contains(b)) continue;
      let depth = 0;
      for (let n = b; n && n !== node; n = n.parentElement) depth++;
      return depth <= 3;
    }
    return false;
  }

  function commonAncestor(a, b) {
    for (let node = a.parentElement; node; node = node.parentElement) {
      if (node.contains(b)) return node;
    }
    return null;
  }

  // Is `pane` part of the same widget as `target`? Either a close relative (a card's stretched
  // link), or they share a container that hugs the target, the way a player's box hugs its
  // video however deep the player nests its layers. An ad layer only shares the whole page with
  // it. Inside an embedded player (a frame), the page itself is the player box.
  function sameWidget(pane, target) {
    if (closeRelatives(pane, target)) return true;
    const common = commonAncestor(pane, target);
    if (!common || common === document.documentElement) return false;
    if (common === document.body && isTop) return false;
    if (common === document.body && pinnedOverEverything(pane)) return false;
    const box = common.getBoundingClientRect();
    const targetBox = target.getBoundingClientRect();
    return box.width * box.height <= 1.6 * targetBox.width * targetBox.height;
  }

  // Pinned to the window, straight on the page, above everything. That's how ad scripts lay
  // their click layers over an embedded player (Adcash's #dontfoid on 123movies' player, put
  // back after every click). A player keeps its own layers inside its own box.
  function pinnedOverEverything(pane) {
    const style = getComputedStyle(pane);
    return pane.parentElement === document.body && style.position === 'fixed' && Number(style.zIndex) >= 10000;
  }

  function isInvisible(element) {
    if (effectiveOpacity(element) < 0.1) return true;
    if (['IFRAME', 'EMBED', 'OBJECT', 'CANVAS', 'VIDEO', 'IMG'].includes(element.tagName)) return false;
    return looksEmpty(element);
  }

  // `stack` is everything under one point on screen, top first.
  // `pressing`: you're pressing right now. Then anything you can't see counts. Ahead of time
  // (sweeps, new elements, hover) a layer with real content inside that's see-through only
  // because it's faded out is left alone: it's usually fading in (a sign-in box, a menu).
  function isTrap(stack, pressing = false) {
    const pane = stack[0];
    if (!pane || pane === document.body || pane === document.documentElement) return false;
    if (pane === host || pane.tagName === 'VIDEO' || pane.tagName === 'IMG') return false;
    if (!isPositioned(pane) || !isInvisible(pane)) return false;
    if (!pressing && !looksEmpty(pane)) return false;
    // A layer inside a button or link is that control's own (a ripple, a hit area), unless the
    // "control" is a link the size of the page.
    const control = pane.parentElement && pane.parentElement.closest('a[href], button, [role="button"], summary, label');
    if (control) {
      const controlBox = control.getBoundingClientRect();
      if (controlBox.width * controlBox.height < 0.5 * innerWidth * innerHeight) return false;
    }

    const box = pane.getBoundingClientRect();
    const offsiteLink = leavesSite(linkFrom(pane));

    // A see-through, card-sized link to a page of this same site isn't a trap: news sites
    // stretch clear story links over their cards, even over a video (ESPN). The worst it can do
    // is open a page here, and one that bounces you elsewhere is still caught as a redirect.
    // Traps link off-site, cover the screen, or "link" to # / javascript: while a script opens
    // the ad.
    if (realLinkHere(linkFrom(pane)) && box.width * box.height < 0.5 * innerWidth * innerHeight) return false;

    if (!(document.fullscreenElement && document.fullscreenElement.contains(pane))) {
      // Only player-sized frames: small ones (a "Sign in with Google" button) have their own
      // clear hover layers, and those go through the normal same-widget check below.
      // A layer laid over the frame, not the frame's own wrapper (Google's sign-in box sits in a
      // clear wrapper, and disarming that would make it unclickable).
      const frame = stack.find(el => el !== pane && FRAMES.has(el.tagName) && !pane.contains(el));
      const frameBox = frame && frame.getBoundingClientRect();
      if (frame && frameBox.width >= 300 && frameBox.height >= 160 &&
          overlapArea(box, frameBox) >= 0.5 * frameBox.width * frameBox.height) return true;
    }

    // A player's own layers, including in fullscreen, are never traps (unless they're a link
    // off to another site).
    const media = stack.find(el => el !== pane && MEDIA.has(el.tagName));
    if (!offsiteLink && media && sameWidget(pane, media)) return false;
    if (!offsiteLink && document.fullscreenElement && document.fullscreenElement.contains(pane)) return false;

    // Rule A: a see-through layer pinned over most of the screen. Nothing legitimate does that
    // (a real modal backdrop is tinted, so it isn't invisible).
    if (getComputedStyle(pane).position === 'fixed' && box.width * box.height >= 0.5 * innerWidth * innerHeight) {
      return true;
    }

    // Rule B: a see-through layer sitting on top of something you'd click.
    const under = stack.find(el => el !== pane && !el.contains(pane) && !pane.contains(el));
    const target = clickableFrom(under);
    if (!target) return false;
    const targetBox = target.getBoundingClientRect();
    const covered = overlapArea(box, targetBox) >= 0.5 * targetBox.width * targetBox.height;
    if (!covered) return false;
    if (!offsiteLink && sameWidget(pane, target)) return false;
    return true;
  }

  const MEDIA = new Set(['VIDEO', 'IFRAME', 'EMBED', 'OBJECT', 'CANVAS']);
  const FRAMES = new Set(['IFRAME', 'FRAME', 'EMBED', 'OBJECT']);

  // Leave the trap where it is but make clicks fall straight through it. If it vanished, the ad
  // script would notice and plant a new one; this way it thinks its trap is still working.
  let lastDisarmed = null;
  const disarmed = new Set();

  function disarm(element) {
    lastDisarmed = element;
    disarmed.add(element);
    keepStyle(element, 'pointer-events', 'none');
  }

  // Disarmed only while it stays invisible. Plenty of real things fade in from fully see-through
  // (a "Sign in with Google" box, a menu); once you can see it, it gets its clicks back. A real
  // trap stays invisible, so it stays disarmed.
  function releaseVisible() {
    for (const element of disarmed) {
      if (!element.isConnected) {
        disarmed.delete(element);
      } else if (!isInvisible(element)) {
        disarmed.delete(element);
        const kept = keptStyles.get(element);
        if (kept) delete kept['pointer-events'];
        element.style.removeProperty('pointer-events');
      }
    }
  }

  function hide(element) {
    keepStyle(element, 'display', 'none');
  }

  // Set a style on a page element and keep it set: some ad scripts rewrite their layer's whole
  // style every few hundred milliseconds. Which elements we changed is remembered in here, not
  // written on the page, so the page has nothing to find (no marker attribute, no stylesheet).
  const keptStyles = new WeakMap(); // element -> { property: value }
  const styleKeeper = new MutationObserver(records => {
    for (const record of records) {
      const kept = keptStyles.get(record.target);
      if (!kept) continue;
      for (const [property, value] of Object.entries(kept)) {
        const style = record.target.style;
        if (style.getPropertyValue(property) !== value || style.getPropertyPriority(property) !== 'important') {
          style.setProperty(property, value, 'important');
        }
      }
    }
  });

  function keepStyle(element, property, value) {
    const kept = keptStyles.get(element) || {};
    if (!keptStyles.has(element)) {
      keptStyles.set(element, kept);
      styleKeeper.observe(element, { attributes: true, attributeFilter: ['style'] });
    }
    kept[property] = value;
    element.style.setProperty(property, value, 'important');
  }

  function isHidden(element) {
    return keptStyles.get(element)?.display === 'none';
  }

  // One toast per trap-laying page every 10 seconds, not one per trap.
  let lastTrapReport = 0;
  function reportTrap() {
    if (Date.now() - lastTrapReport < 10000) return;
    lastTrapReport = Date.now();
    // Which element it was goes in the debug trace (the address stays last, for the log).
    report('trap', describe(lastDisarmed) + ' ' + location.href);
  }

  function describe(element) {
    if (!element || element.nodeType !== 1) return '?';
    const box = element.getBoundingClientRect();
    const name = element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') +
      (typeof element.className === 'string' && element.className.trim() ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
    return `${name}[${Math.round(box.width)}x${Math.round(box.height)}]`;
  }

  function removeTrapsAt(x, y, pressing = false) {
    let removed = 0;
    for (let i = 0; i < 6; i++) {
      const stack = document.elementsFromPoint(x, y);
      if (!isTrap(stack, pressing)) break;
      disarm(stack[0]);
      removed++;
    }
    return removed;
  }

  // Hand a click to whatever is really at (x, y): the same events a real click makes, in order.
  // The press was a real one, so the page is allowed to start the video from it.
  function forwardClick(x, y) {
    removeTrapsAt(x, y, true); // a trap that put itself straight back
    const real = document.elementFromPoint(x, y);
    if (!real) return;
    // A made-up click on an <iframe> never reaches the page inside it (the player, usually).
    // So the background hands it to that frame's copy of Raincoat, which clicks from in there.
    if (FRAMES.has(real.tagName)) {
      const inside = pointInside(real, x, y);
      const frameId = frameIdOf(real);
      if (frameId !== null) send({ type: 'forward-into-frame', frameId, x: inside.x, y: inside.y });
      else if (real.src) send({ type: 'forward-into-frame', frameUrl: absolute(real.src), x: inside.x, y: inside.y });
      return;
    }
    const link = linkFrom(real);
    if (link && looksReal(link)) send({ type: 'intent', url: link.href, newTab: opensNewTab(link.target) });
    if (link && opensNewTab(link.target)) send({ type: 'expect' });
    const mouse = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 };
    const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    real.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    real.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons: 1 }));
    real.dispatchEvent(new PointerEvent('pointerup', pointer));
    real.dispatchEvent(new MouseEvent('mouseup', mouse));
    real.dispatchEvent(new MouseEvent('click', mouse));
  }

  function frameIdOf(frame) {
    try {
      return browser.runtime.getFrameId(frame);
    } catch {
      return null;
    }
  }

  // Where a point on this page lands inside a frame's own page.
  function pointInside(frame, x, y) {
    const box = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    return {
      x: x - box.left - frame.clientLeft - parseFloat(style.paddingLeft || 0),
      y: y - box.top - frame.clientTop - parseFloat(style.paddingTop || 0),
    };
  }

  // A child frame said "I'm a see-through ad frame and I just ate a click at (x, y)".
  // With `hide`, the frame was a popup that's been emptied: remove it from view entirely.
  function disarmFrame(frameId, x, y, hideFrame, frameUrl) {
    for (const frame of document.querySelectorAll('iframe, frame')) {
      const fid = frameIdOf(frame);
      const match = fid !== null ? fid === frameId : (frameUrl && frame.src && absolute(frame.src) === frameUrl);
      if (!match) continue;
      if (hideFrame) {
        hide(frame);
        return;
      }
      disarm(frame);
      reportTrap();
      const box = frame.getBoundingClientRect();
      forwardClick(box.left + frame.clientLeft + x, box.top + frame.clientTop + y);
      return;
    }
  }

  // Traps are disarmed as the pointer moves over them, before you press. Then the press is a
  // real one that goes straight to the player, which also lets it start with sound.
  let hoverQueued = false;
  let hoverAt = [0, 0];
  window.addEventListener('pointermove', event => {
    if (!on || !event.isTrusted || event.buttons) return;
    hoverAt = [event.clientX, event.clientY];
    if (hoverQueued) return;
    hoverQueued = true;
    requestAnimationFrame(() => {
      hoverQueued = false;
      if (removeTrapsAt(...hoverAt) > 0) reportTrap();
    });
  }, true);

  // When a press lands on a trap, the trap is disarmed and the rest of that press is kept away
  // from it, then handed to what you were actually clicking. One click, no "click again".
  let swallowing = false;
  let swallowTimer = null;
  let pendingForward = null;

  function finishForward() {
    if (!pendingForward) return;
    const { x, y } = pendingForward;
    pendingForward = null;
    forwardClick(x, y);
  }

  window.addEventListener('pointerdown', event => {
    if (event.isTrusted) swallowing = false;
  }, true);

  // These go first, so a swallowed press never reaches the page.
  for (const type of ['pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu']) {
    window.addEventListener(type, event => {
      if (!swallowing || !event.isTrusted) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (type === 'click') finishForward();
      // If the browser never sends a click (the press started on the trap), forward anyway.
      if (type === 'pointerup') setTimeout(finishForward, 40);
    }, true);
  }

  window.addEventListener('pointerdown', event => {
    if (!on || !event.isTrusted || event.button !== 0) return;
    if (removeTrapsAt(event.clientX, event.clientY, true) > 0) {
      swallowing = true;
      pendingForward = { x: event.clientX, y: event.clientY };
      clearTimeout(swallowTimer);
      swallowTimer = setTimeout(() => { swallowing = false; }, 1000);
      event.preventDefault();
      event.stopImmediatePropagation();
      reportTrap();
    }
  }, true);

  // ------------------------------------------------------------ clicks a popunder hijacked

  // Popunder scripts listen for your click, open their ad, and often cancel your click so the
  // link or button you pressed does nothing. Raincoat already blocked the ad; this notices
  // the cancelled click and finishes it for you.
  let currentClick = null;

  function noteBlockedDuringClick() {
    if (currentClick) currentClick.popupBlocked = true;
  }

  window.addEventListener('click', event => {
    if (!on || !event.isTrusted || event.button !== 0) return;
    const target = event.composedPath()[0];
    if (!target || target.nodeType !== 1) return;
    // Judged now, because ad layers often delete themselves in their own click handler.
    const pane = target !== document.body && target !== document.documentElement &&
      isPositioned(target) && isInvisible(target);
    const x = event.clientX;
    const y = event.clientY;
    const click = {
      popupBlocked: false, reached: false, target, pane, x, y, href: location.href,
      // In a frame: is this whole frame see-through where you clicked? (An ad frame over the page.)
      seeThrough: !isTop && seeThroughAt(x, y),
      // A visible box over the page (a fake play button, a fake "verify" popup)?
      cover: overlayAround(target, x, y),
    };
    currentClick = click;
    // Added during the event, so it runs if the click gets as far as the thing you pressed.
    target.addEventListener('click', () => { click.reached = true; }, { once: true });
    setTimeout(() => {
      if (currentClick === click) currentClick = null;
      recoverClick(click, event);
    }, 0);
  }, true);

  function recoverClick(click, event) {
    if (!click.popupBlocked || !on) return;
    const { target, x, y } = click;

    // The thing you clicked was itself a clear ad layer: disarm it, click what's under it.
    if (click.pane) {
      if (target.isConnected) disarm(target);
      reportTrap();
      forwardClick(x, y);
      return;
    }
    // This whole frame is a see-through ad laid over the page. Only the page around it can move
    // it out of the way, so ask it to (through the background).
    if (click.seeThrough) {
      send({ type: 'frame-trap', x, y });
      return;
    }
    // A visible box that only opened an ad. A fake "verify you're human" popup just goes away.
    // A fake play button goes away and your click goes to the real player under it.
    if (click.cover) {
      const { root, beneath } = click.cover;
      if (isBait(root)) {
        hideOverlay(root);
        return;
      }
      if (looksLikeFakeButton(root) && clickableFrom(beneath)) {
        hideOverlay(root);
        forwardClick(x, y);
        return;
      }
    }
    // A real link whose click the ad script cancelled (before it got there or after): follow the
    // link yourself. Not by clicking it again: Firefox won't open a new tab from a made-up click,
    // so a download link that opens in a new tab would just do nothing (igg-games.com).
    const link = linkFrom(target);
    if (link) {
      if (event.defaultPrevented && looksReal(link) && !isDownloadLink(link)) followLink(link, click.href);
      return;
    }
    // The ad script stopped your click before it reached the button: click it again for you.
    if (!click.reached) {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 }));
    }
  }

  function followLink(link, hrefAtClick) {
    setTimeout(() => {
      if (location.href !== hrefAtClick) return; // the site navigated on its own after all
      if (opensNewTab(link.target)) {
        send({ type: 'allow', kind: 'tab', url: link.href });
      } else {
        send({ type: 'intent', url: link.href, newTab: false });
        location.assign(link.href);
      }
    }, 60);
  }

  // A link click you can't have meant: stopped right here, before the browser makes a tab.
  // (The background would close that tab too, but only after you'd seen it flash open.)
  function stopUnwantedLink(event, link, middle) {
    if (!link || !link.href) return false;
    const newTab = middle || event.ctrlKey || event.metaKey || event.shiftKey || opensNewTab(link.target);
    // The page swapped the address while you were pressing: go where the link said it went.
    const before = hrefAtPress.get(link);
    if (before && before !== link.href && leavesSite(link) && siteOf(link.href) !== siteOf(before)) {
      event.preventDefault();
      report(newTab ? 'tab' : 'redirect', link.href);
      if (newTab) {
        send({ type: 'allow', kind: 'tab', url: before });
      } else {
        send({ type: 'intent', url: before, newTab: false });
        location.assign(before);
      }
      return true;
    }
    // A new-tab link the size of the page, or one you can't see: a trap, not a link.
    if (newTab && !looksReal(link)) {
      event.preventDefault();
      report('tab', link.href);
      noteBlockedDuringClick();
      return true;
    }
    return false;
  }

  // Registered after the swallowers on purpose: a swallowed click is not an intent.
  window.addEventListener('click', event => {
    if (!on || !event.isTrusted) return;
    const link = linkFrom(event.composedPath()[0]);
    if (isDownloadLink(link)) {
      event.preventDefault();
      report('download', downloadName(link));
      return;
    }
    if (event.button === 0 && !stopUnwantedLink(event, link, false)) recordIntent(event, false);
  }, true);
  window.addEventListener('auxclick', event => {
    if (!on || !event.isTrusted || event.button !== 1) return;
    if (!stopUnwantedLink(event, linkFrom(event.composedPath()[0]), true)) recordIntent(event, true);
  }, true);

  // Also look for traps on our own: over the middle of the screen, every video, and every
  // button or link you can see. Cheap, and a trap is often gone before you ever click.
  let sweepTimer = null;

  // The middle of the screen, every video, and every button or link you can see.
  function sweepPoints() {
    const points = [[innerWidth / 2, innerHeight / 2]];
    for (const thing of document.querySelectorAll('video, iframe, a[href], button, [role="button"], input[type="submit"]')) {
      if (points.length >= 40) break;
      const box = thing.getBoundingClientRect();
      if (box.width < 8 || box.height < 8) continue;
      if (box.bottom < 0 || box.top > innerHeight || box.right < 0 || box.left > innerWidth) continue;
      points.push([box.left + box.width / 2, box.top + box.height / 2]);
    }
    return points;
  }

  function sweep() {
    if (!on || document.hidden || !document.body) return;
    releaseVisible();
    const points = sweepPoints();
    let removed = 0;
    for (const [x, y] of points) {
      removed += removeTrapsAt(x, y);
      huntBait(document.elementFromPoint(x, y));
    }
    if (removed > 0) reportTrap();
  }

  // Ad scripts often put the trap straight back after it's removed. So also check every new
  // element as it's added: if it lands on top of the page as a trap, it's gone before you can click.
  const added = new Set();
  let checkQueued = false;

  const watcher = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node.nodeType === 1) added.add(node);
    }
    if (!checkQueued && added.size) {
      checkQueued = true;
      requestAnimationFrame(checkAdded);
    }
  });

  function checkAdded() {
    checkQueued = false;
    const nodes = [...added].slice(0, 40);
    added.clear();
    if (!on) return;
    let removed = 0;
    for (const node of nodes) {
      if (!node.isConnected) continue;
      const box = node.getBoundingClientRect();
      if (box.width < 20 || box.height < 20) continue;
      const x = Math.min(innerWidth - 1, Math.max(0, box.left + box.width / 2));
      const y = Math.min(innerHeight - 1, Math.max(0, box.top + box.height / 2));
      const top = document.elementFromPoint(x, y);
      if (top && (top === node || node.contains(top))) {
        removed += removeTrapsAt(x, y);
        huntBait(top);
      }
    }
    if (removed > 0) reportTrap();
  }

  function startTrapSweeps() {
    if (sweepTimer) return;
    sweep();
    sweepTimer = setInterval(sweep, 1200);
    watcher.observe(document.documentElement, { childList: true, subtree: true });
  }

  function stopTrapSweeps() {
    clearInterval(sweepTimer);
    sweepTimer = null;
    watcher.disconnect();
  }

  // Inside a frame: is everything at this point see-through, page background included?
  function seeThroughAt(x, y) {
    const stack = document.elementsFromPoint(x, y);
    return stack.length > 0 && stack.every(el =>
      el === document.body || el === document.documentElement ? noBackground(el) : isInvisible(el));
  }

  // ------------------------------------------------------------ fake popups

  // "Confirm you are not a robot", "Press Allow to continue", fake "I'm not a robot" boxes. On
  // these sites they're always bait: Allow means notification spam, the checkbox means ClickFix.
  const BAIT = /not an? (ro)?bot|are you (a )?(human|robot)|prove (that )?you('| a)re (a )?human|(verify|confirm) (that )?you('| a)re (a )?(human|not)|(click|press|tap|hit) (the )?["“'«]?allow|allow ["“']?(notifications|to (continue|watch|play|download))|i'?m not a robot|install .{1,40} to (unlock|continue|watch|play|stream|view|access|download)|(unlock|access) (the|this) (content|video|movie|stream)|(update|install) (your|the|a) (browser|video player|player|flash|codec)|your browser is (out ?of ?date|outdated)/i;

  // A fake browser dialog: a box titled with just this site's address (the way Firefox titles
  // its own alerts) with an OK button. Ad networks draw these ("0123movies.email: Please
  // install Opera GX to unlock the content. CANCEL / OK"); real sites title their own boxes.
  function looksLikeFakeDialog(text) {
    const host = location.hostname.replace(/^www\./, '');
    const firstLine = text.split('\n')[0].trim().toLowerCase().replace(/^www\./, '').replace(/ says:?$/, '');
    return !!host && firstLine === host && /\b(ok|okay|allow|continue|yes)\b/i.test(text);
  }
  // Real CAPTCHA widgets are frames from these. A real one is never hidden.
  const REAL_CAPTCHA = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|geetest/i;

  // A blank frame's words live in its own document; we can read those when it's same-origin.
  // innerText makes the browser lay out the page first, and the sweeps ask about whole apps
  // (YouTube's main box is "positioned") many times a second. A popup has little in it, so anything
  // with lots of raw text is answered from textContent, which needs no layout. It's far over every
  // limit the callers check (600 words of bait, 40 on a fake button), so they all say "not a popup".
  function textOf(element) {
    let box = element;
    if (FRAMES.has(element.tagName)) {
      try {
        box = element.contentDocument.body;
      } catch {
        return '';
      }
      if (!box) return '';
    }
    const raw = box.textContent || '';
    if (raw.length > 5000) return raw.slice(0, 5000);
    return (box.innerText || '').trim();
  }

  function framesIn(root) {
    const frames = [...root.querySelectorAll('iframe')];
    if (root.tagName === 'IFRAME') {
      frames.push(root);
      try { frames.push(...root.contentDocument.querySelectorAll('iframe')); } catch {}
    }
    return frames;
  }

  // Does `element` hold a big video or frame? Then it's the page or the player, not a popup.
  function holdsPlayer(element) {
    for (const media of element.querySelectorAll('video, iframe, embed, object')) {
      const box = media.getBoundingClientRect();
      if (box.width >= 300 && box.height >= 160) return true;
    }
    return false;
  }

  function isBait(root) {
    if (root === host || holdsPlayer(root)) return false;
    const text = textOf(root);
    if (text.length === 0 || text.length > 600 || !(BAIT.test(text) || looksLikeFakeDialog(text))) return false;
    // A real form (sign-in, search) is not bait. A lone checkbox is the fake CAPTCHA itself.
    if (root.querySelector('input:not([type="checkbox"]):not([type="hidden"]), select, textarea')) return false;
    for (const frame of framesIn(root)) if (REAL_CAPTCHA.test(frame.src)) return false;
    return true;
  }

  // A big picture of a play button: almost no words, one thing to press at most, no form.
  function looksLikeFakeButton(root) {
    if (root === host || holdsPlayer(root)) return false;
    if (textOf(root).length > 40) return false;
    if (root.querySelectorAll('a[href], button, input, select, textarea').length > 1) return false;
    return true;
  }

  // The outermost box around `target` that is laid over something else on the page (and isn't
  // part of the same widget as it). Returns { root, beneath } or null.
  function overlayAround(target, x, y) {
    const boxes = [];
    for (let node = target; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const position = getComputedStyle(node).position;
      if (position === 'fixed' || position === 'absolute') boxes.unshift(node);
    }
    if (!boxes.length) return null;
    const stack = document.elementsFromPoint(x, y);
    for (const root of boxes) {
      const beneath = stack.find(el => !root.contains(el) && !el.contains(root));
      if (!beneath) continue;
      if (!FRAMES.has(beneath.tagName) && sameWidget(root, beneath)) continue;
      return { root, beneath };
    }
    return null;
  }

  // An ad dropped onto the page as a box (the "In-Page Push" kind, often NSFW): pinned over the
  // page, a picture, little text, and every link in it going to some other site. Real boxes link
  // to the site itself (cookie notices, sign-in, newsletters) or have no picture.
  function isAdBox(root) {
    if (root === host || holdsPlayer(root) || getComputedStyle(root).position !== 'fixed') return false;
    const box = root.getBoundingClientRect();
    if (box.width * box.height < 100 * 80) return false;
    if (!root.querySelector('img, picture, video, canvas')) return false;
    if (root.querySelector('input:not([type="checkbox"]):not([type="hidden"]), select, textarea')) return false;
    if (textOf(root).length > 300) return false;
    let offsite = 0;
    for (const link of root.querySelectorAll('a[href]')) {
      // "#" and javascript: links (a close button, usually) don't go anywhere.
      if (/^(javascript:|#)/i.test(link.getAttribute('href') || '')) continue;
      if (!leavesSite(link)) return false;
      offsite++;
    }
    return offsite > 0;
  }

  // The popup box itself, from anything inside it: its outermost pinned or floating container.
  function popupRoot(element) {
    let root = null;
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const position = getComputedStyle(node).position;
      if ((position === 'fixed' || position === 'absolute') && !holdsPlayer(node)) root = node;
    }
    return root;
  }

  // A tinted, empty layer over the whole screen: the dark backdrop a popup sits on.
  function isDimmer(element) {
    if (!element || element === document.body || element === document.documentElement) return false;
    if (element === host || getComputedStyle(element).position !== 'fixed') return false;
    const box = element.getBoundingClientRect();
    if (box.width * box.height < 0.8 * innerWidth * innerHeight) return false;
    if (textOf(element) || holdsPlayer(element)) return false;
    const style = getComputedStyle(element);
    const tint = backgroundAlpha(style);
    const opacity = parseFloat(style.opacity);
    return (tint >= 0.15 && tint <= 0.95) || (opacity > 0.1 && opacity < 0.95);
  }

  let lastOverlayReport = 0;
  function hideOverlay(root) {
    if (!root.isConnected || isHidden(root)) return;
    hide(root);
    // Its backdrop goes too, or the page stays dark and unclickable.
    for (let i = 0; i < 3; i++) {
      const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      if (!isDimmer(top)) break;
      hide(top);
    }
    // One toast for a popup that keeps coming back, not one every second.
    if (Date.now() - lastOverlayReport > 3000) {
      lastOverlayReport = Date.now();
      report('overlay', location.href);
    }
    // Popups often come in their own frame. With the popup gone, that frame is an empty
    // see-through box still covering the page and eating clicks, so the page should drop it.
    if (!isTop && seeThroughAt(innerWidth / 2, innerHeight / 2)) send({ type: 'frame-trap', hide: true });
  }

  // An ad curtain: a pinned layer over half the screen or more, with no player in it, that is
  // either one big link off the site (click anywhere, get the ad) or a blank frame the ad
  // script drew itself into. A real site's modal has its own words and buttons, not this.
  function isAdCurtain(element) {
    if (!element || element === host || element === document.body || element === document.documentElement) return false;
    if (getComputedStyle(element).position !== 'fixed') return false;
    const box = element.getBoundingClientRect();
    if (box.width * box.height < 0.5 * innerWidth * innerHeight) return false;
    if (FRAMES.has(element.tagName)) return isBlankAdFrame(element);
    if (holdsPlayer(element)) return false;
    const link = linkFrom(element) || element.querySelector('a[href]');
    if (!link || !leavesSite(link)) return false;
    const linkBox = link.getBoundingClientRect();
    return linkBox.width * linkBox.height >= 0.5 * box.width * box.height;
  }

  // A frame we can see into (same origin, usually about:blank) with no video and no form.
  function isBlankAdFrame(frame) {
    let doc;
    try {
      doc = frame.contentDocument;
    } catch {
      return false;
    }
    if (!doc || !doc.body) return false;
    if (doc.querySelector('video, input:not([type="checkbox"]):not([type="hidden"]), select, textarea')) return false;
    for (const inner of framesIn(frame)) if (inner !== frame && REAL_CAPTCHA.test(inner.src)) return false;
    return true;
  }

  // Look for bait popups and ad curtains wherever the sweep looks. Removed before you ever have
  // to read them.
  function huntBait(element) {
    if (!element) return false;
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      if (isAdCurtain(node)) {
        hideOverlay(node);
        return true;
      }
    }
    const root = popupRoot(element);
    if (root && (isBait(root) || isAdBox(root))) {
      hideOverlay(root);
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------ "put your raincoat on here?"

  // While Raincoat is off, notice when a page behaves like a pirate-streaming site, and offer to
  // turn it on. Signals: how the page looks (looks.js, scored by vibe-model.js), popup attempts,
  // invisible traps, bait popups. Shown once per page, top left, never on a site you said "not here" to.
  let quiet = false;   // the site is on the "not here" or always-protect list
  let everOn = false;  // you've had it on in this page; you know where the button is
  // The card never says why: it's a feeling, not a verdict. The reasons only go in the debug
  // trace, so the rules can be checked and tuned.
  // score/bar/maybe come from the background, which holds the model (vibe-model.js), so it isn't
  // loaded into every frame.
  const NORMAL_LOOKS = 0.02; // below this the model is sure the page is a normal site (train.mjs)
  const vibe = { looks: null, tokens: null, score: 0, scored: false, read: false, bar: 2, maybe: 2, popups: 0, trap: false, bait: false, notify: false, clipboard: false, shown: false };

  function noticeWhileOff(kind) {
    if (on) return;
    // Frames tell the top of the tab, which is where the card goes.
    if (isTop) addSignal(kind);
    else send({ type: 'vibe-signal', kind });
  }

  function addSignal(kind) {
    if (kind === 'popup') vibe.popups++;
    if (kind === 'trap') vibe.trap = true;
    if (kind === 'bait') vibe.bait = true;
    if (kind === 'notify') vibe.notify = true;
    if (kind === 'clipboard') vibe.clipboard = true;
    if (isTop && !vibe.shown && !looksStarted && !on && !quiet && !everOn && behaviourScore() >= 2) {
      Promise.resolve().then(readLooksNow).catch(() => {});
    }
    maybeOfferRaincoat();
  }

  // What the page has done: popups, traps, fake popups, notification begging, clipboard grabs.
  function behaviourScore() {
    return 2 * Math.min(vibe.popups, 2) + (vibe.trap ? 2 : 0) + (vibe.bait ? 3 : 0) +
      (vibe.notify ? 2 : 0) + (vibe.clipboard ? 3 : 0);
  }

  // How the page looks, by the model, once looks.js has read it.
  function looksScore() {
    return vibe.score;
  }

  // Three ways to the card. A card on a normal site is worse than none on a sketchy one, so the
  // model's own bar lets in about 1 in 500 normal sites. Its lower "maybe" bar (1 in 100) needs the
  // page to have done something clearly sketchy too: a fake "prove you're human" box, a clipboard
  // grab, or two things (one trap is too often a menu backdrop). Behaviour alone needs two kinds of sketchy thing (or
  // two popups): one fake popup is too often a newsletter box. And it waits for the looks: on a page
  // the model is sure is normal (news sites with a sign-in box and a new-tab link), it stays quiet.
  function feelsSketchy() {
    const looks = looksScore(), acts = behaviourScore();
    const lookedNormal = vibe.scored && looks < NORMAL_LOOKS;
    return looks >= vibe.bar || (looks >= vibe.maybe && acts >= 3) || (acts >= 4 && vibe.read && !lookedNormal);
  }

  function maybeOfferRaincoat() {
    if (!isTop || on || quiet || everOn || vibe.shown || !feelsSketchy()) return;
    vibe.shown = true;
    const why = ['looks ' + looksScore().toFixed(2), 'acts ' + behaviourScore()];
    if (vibe.popups) why.push(vibe.popups + ' popup(s)');
    for (const kind of ['trap', 'bait', 'notify', 'clipboard']) if (vibe[kind]) why.push(kind);
    send({ type: 'vibe-offered', why: why.join(', ') });
    showVibe();
  }

  // Look around a couple of times while off, the way the sweep would, without touching anything.
  function lookAround() {
    if (on || !document.body) return;
    for (const [x, y] of sweepPoints()) {
      const stack = document.elementsFromPoint(x, y);
      if (!vibe.trap && isTrap(stack)) noticeWhileOff('trap');
      const root = stack[0] && popupRoot(stack[0]);
      if (!vibe.bait && root && isBait(root)) noticeWhileOff('bait');
    }
  }

  function startVibeCheck() {
    if (on || quiet) return;
    if (isTop) setTimeout(maybeOfferRaincoat, 1500);
    setTimeout(lookAround, 2500);
    setTimeout(lookAround, 7000);
  }

  // How the page looks (looks.js), read once the page has settled. Each half takes a few
  // milliseconds, so each gets its own idle slot, and only a slot with room to spare: the browser
  // hands out idle time only when no frame is due, so this never costs a frame. The background
  // only keeps the result in memory, for the tab, so the training crawl can read it.
  function whenIdle(work) {
    requestIdleCallback(function slot(deadline) {
      if (deadline.timeRemaining() < 15 && !deadline.didTimeout) return requestIdleCallback(slot, { timeout: 10000 });
      Promise.resolve().then(work).catch(() => {});
    }, { timeout: 10000 });
  }

  let looksStarted = false;

  // The background scores the looks with the model and answers with the score.
  async function finishLooks() {
    try {
      const tokens = readTokens();
      addNetwork(vibe.looks, tokens, (await send({ type: 'contacted' })) || []);
      vibe.tokens = tokens;
      const reply = await send({ type: 'looks', looks: vibe.looks, tokens });
      if (reply && typeof reply.score === 'number') { vibe.score = reply.score; vibe.scored = true; }
    } finally {
      vibe.read = true;
      maybeOfferRaincoat();
    }
  }

  async function readLooksNow() {
    if (looksStarted) return;
    looksStarted = true;
    try { vibe.looks = readLooks(); } catch { vibe.looks = {}; }
    await finishLooks();
  }

  function readLooksSoon() {
    setTimeout(() => whenIdle(() => {
      if (looksStarted) return;
      looksStarted = true;
      vibe.looks = readLooks();
      whenIdle(finishLooks);
    }), 4000);
  }

  let vibeCard = null;

  function showVibe() {
    const root = ui();
    const card = el('div', 'toast vibe');
    const drop = el('div', 'drop');
    const coat = el('img', 'coat');
    coat.src = browser.runtime.getURL('icons/off.svg');
    coat.alt = '';
    // It's raining on you: three drops keep falling past the bare coat.
    drop.append(coat, el('span', 'rain r1'), el('span', 'rain r2'), el('span', 'rain r3'));
    const text = el('div', 'text');
    text.append(el('div', 'title', 'Suspicious aura'), el('div', 'line', 'This site gives me a suspicious aura. Want your raincoat on?'));
    const buttons = el('div', 'vibe-buttons');
    const wear = el('button', 'action', 'Put on raincoat');
    wear.addEventListener('click', event => {
      if (!event.isTrusted) return;
      send({ type: 'wear' });
      hideVibe();
    });
    const notHere = el('button', 'action quiet', 'Not on this site');
    notHere.addEventListener('click', event => {
      if (!event.isTrusted) return;
      quiet = true;
      send({ type: 'vibe-dismiss' });
      hideVibe();
    });
    buttons.append(wear, notHere);
    text.append(buttons);
    const close = el('button', 'close', '×');
    close.title = 'Not now';
    close.addEventListener('click', hideVibe);
    card.append(drop, text, close);
    root.querySelector('.vibe-spot').append(card);
    vibeCard = card;
    card.timer = setTimeout(hideVibe, 25000);
    card.addEventListener('mouseenter', () => clearTimeout(card.timer));
  }

  function hideVibe() {
    if (!vibeCard) return;
    dismiss(vibeCard);
    vibeCard = null;
  }

  // ------------------------------------------------------------ toasts (top frame only)

  const WORDS = {
    on: ['Raincoat on', "This tab can't open new tabs, redirect you, download files, or touch your clipboard."],
    off: ['Raincoat off', 'This tab is on its own now.'],
    tab: ['Blocked a new tab', null, 'Open it'],
    redirect: ['Stopped a redirect', null, 'Go anyway'],
    trap: ['Disarmed an invisible trap', 'A see-through ad layer was over the page. Your clicks go through now.'],
    overlay: ['Removed a popup ad', 'It was covering the page. The real page is right under it.'],
    download: ['Blocked a download', null, 'Download anyway'],
    clipboard: ['Kept your clipboard clean', 'This page tried to copy something onto it.'],
    notification: ['Said no to notifications', null],
  };

  let shadow = null;
  let host = null;

  // The UI's holder on the page: a made-up tag name (different every page load, so there's no
  // name to look for), in the browser's top layer (above anything, whatever its z-index), and
  // taken off the page again whenever nothing is showing.
  const HOST_TAG = 'x-' + Math.random().toString(36).slice(2, 9).replace(/^\d/, 'a');
  const HOST_STYLE = 'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;' +
    'border:0;background:transparent;overflow:visible;pointer-events:none;color-scheme:normal;display:block;opacity:1;visibility:visible';

  function raiseUi() {
    // Re-showing puts it back on top (say a fullscreen video came after it).
    try {
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
    } catch {}
  }

  function tidyUi() {
    if (host && shadow && !shadow.querySelector('.toast, .ticket, .alarm')) host.remove();
  }

  function ui() {
    if (!host) {
      host = document.createElement(HOST_TAG);
      host.setAttribute('popover', 'manual');
      host.style.cssText = HOST_STYLE.split(';').map(rule => rule + ' !important').join(';');
      shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = browser.runtime.getURL('toast.css');
      shadow.append(style);
      const stack = document.createElement('div');
      stack.className = 'stack';
      const spot = document.createElement('div');
      spot.className = 'vibe-spot';
      shadow.append(stack, spot);
    }
    if (!host.isConnected) (document.body || document.documentElement).append(host);
    raiseUi();
    return shadow;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // The gauge: one thing in the corner, not a pile of toasts. A movie site can trip Raincoat every
  // few seconds, and a stack of cards over the film is its own kind of ad. So:
  //   - something new (first of its kind on this page, a program, on/off) gets the full card
  //   - after that, repeats just tick the count on a small coat chip, with a raindrop
  //   - hover the chip for the recent list, each with its own "Open it" / "Go anyway"
  //   - idle, it fades away; in fullscreen it stays silent (it all still counts for the card)
  const recentEvents = []; // newest first
  const seenKinds = new Set();
  let blockedHere = 0;
  let gauge = null;
  let gaugeTimer = null;
  let openCard = null; // the event the gauge is showing in full, if any

  function describeEvent({ kind, url }) {
    const [title, fixedLine, action] = WORDS[kind];
    // Downloads arrive as "name url" (or just a name, for files a page made up itself).
    const [fileName, fileUrl] = kind === 'download' ? splitDownload(url) : [];
    if (kind === 'download') url = fileUrl;
    const risky = kind === 'download' && isRiskyFile(fileName);
    return {
      kind,
      url,
      risky,
      title: risky ? 'Blocked a program' : title,
      line: fixedLine || (kind === 'download' ? fileName : url ? hostOf(url) : ''),
      times: 1,
      // For programs, the way around is a quiet link, not a big friendly button.
      action: action && url ? (risky ? 'get it anyway' : action) : null,
    };
  }

  function showToast(message) {
    if (!WORDS[message.kind]) return;
    const event = describeEvent(message);
    const status = event.kind === 'on' || event.kind === 'off';
    if (!status) {
      blockedHere++;
      // Same thing from the same site again: one row that says ×4, not four rows.
      const same = recentEvents.findIndex(old => old.title === event.title && old.line === event.line);
      if (same >= 0) event.times = recentEvents.splice(same, 1)[0].times + 1;
      recentEvents.unshift(event);
      recentEvents.length = Math.min(recentEvents.length, 6);
    }
    // Never pop up over a fullscreen movie. It's all still counted for the after-movie card.
    if (document.fullscreenElement) return;
    const loud = status || event.risky || !seenKinds.has(event.kind);
    seenKinds.add(event.kind);
    // A repeat while a card is open just ticks the tally; the card keeps its time.
    if (!loud && openCard) {
      const tally = gauge && gauge.querySelector('.tally');
      if (tally) tally.textContent = String(blockedHere);
      else renderGauge(openCard, false, true);
      return;
    }
    renderGauge(loud ? event : null, status);
  }

  function actionButton(event, className) {
    const button = el('button', className + (event.risky ? ' quiet' : ''), event.action);
    button.addEventListener('click', clickEvent => {
      if (!clickEvent.isTrusted) return;
      send({ type: 'allow', kind: event.kind, url: event.url });
      button.disabled = true;
      button.textContent = 'Opened';
    });
    return button;
  }

  // `card`: the event to show in full, or null to just tick the chip.
  // `keepTime`: redraw without restarting the countdown.
  function renderGauge(card, status, keepTime = false) {
    openCard = card;
    const root = ui();
    if (!gauge || !gauge.isConnected) {
      gauge = el('div', 'toast gauge');
      gauge.addEventListener('mouseenter', () => {
        clearTimeout(gaugeTimer);
        if (recentEvents.length) gauge.classList.add('listing');
      });
      gauge.addEventListener('mouseleave', () => {
        gauge.classList.remove('listing');
        settleGauge(2500);
      });
      root.querySelector('.stack').append(gauge);
    }
    gauge.replaceChildren();
    gauge.className = 'toast gauge ' + (card ? 'open ' + card.kind + (card.risky ? ' risky' : '') : 'chip');

    // The coat, with a raindrop that hits it and splashes off. Rebuilt each time so it replays.
    const drop = el('div', 'drop');
    const coat = el('img', 'coat');
    coat.src = browser.runtime.getURL('icons/on.svg');
    coat.alt = '';
    drop.append(coat, el('span', 'bead'), el('span', 'splash'));
    gauge.append(drop);

    if (card) {
      const text = el('div', 'text');
      text.append(el('div', 'title', card.title));
      if (card.line) text.append(el('div', 'line', card.line));
      gauge.append(text);
      if (card.action) gauge.append(actionButton(card, 'action'));
    }
    // The count rides on the coat; the chip says it in words.
    if (card && blockedHere > 1) drop.append(el('span', 'tally', String(blockedHere)));
    if (!card) gauge.append(el('div', 'chip-words', blockedHere + ' blocked here'));

    const list = el('ul', 'recent');
    for (const event of recentEvents) {
      const item = el('li', event.risky ? 'risky' : '');
      const words = el('span', 'what', event.title);
      if (event.times > 1) words.append(el('b', 'times', ' ×' + event.times));
      if (event.line) words.append(el('small', null, event.line));
      item.append(words);
      if (event.action) item.append(actionButton(event, 'action small'));
      list.append(item);
    }
    gauge.append(list);

    const close = el('button', 'close', '×');
    close.title = 'Hide';
    close.addEventListener('click', () => removeGauge());
    gauge.append(close);

    // On/off with nothing blocked yet goes away entirely; everything else settles into the chip.
    if (!keepTime) settleGauge(card ? (status ? 3200 : 4500) : 0, status && blockedHere === 0);
  }

  // After `delay`, a full card shrinks to the chip; an idle chip fades out after a while.
  function settleGauge(delay, goAway = false) {
    clearTimeout(gaugeTimer);
    gaugeTimer = setTimeout(() => {
      if (!gauge || gauge.matches(':hover')) return;
      if (goAway || gauge.classList.contains('chip')) {
        removeGauge();
        return;
      }
      renderGauge(null, false);
    }, delay || 9000);
  }

  function removeGauge() {
    clearTimeout(gaugeTimer);
    if (!gauge) return;
    const leaving = gauge;
    gauge = null;
    openCard = null;
    dismiss(leaving);
  }

  function dismiss(card) {
    clearTimeout(card.timer);
    card.classList.add('leaving');
    setTimeout(() => {
      card.remove();
      tidyUi();
    }, 260);
  }

  function splitDownload(detail) {
    const text = String(detail || '');
    const space = text.lastIndexOf(' ');
    if (space > 0 && /^(https?|blob|data):/.test(text.slice(space + 1))) {
      return [text.slice(0, space).split(/[\\/]/).pop(), text.slice(space + 1)];
    }
    return [text.split(/[\\/]/).pop(), ''];
  }

  // ------------------------------------------------------------ the after-movie card

  const CARD_WORDS = {
    tab: ['popup closed', 'popups closed'],
    redirect: ['redirect stopped', 'redirects stopped'],
    trap: ['invisible trap disarmed', 'invisible traps disarmed'],
    overlay: ['popup ad removed', 'popup ads removed'],
    download: ['fake download blocked', 'fake downloads blocked'],
    clickfix: ['hack attempt stopped', 'hack attempts stopped'],
    clipboard: ['clipboard grab blocked', 'clipboard grabs blocked'],
    notification: ['notification ask refused', 'notification asks refused'],
  };

  // Short words for the copied line: "41 popups, 3 fake downloads".
  const SHORT_WORDS = {
    tab: ['popup', 'popups'], redirect: ['redirect', 'redirects'], trap: ['trap', 'traps'],
    overlay: ['popup ad', 'popup ads'],
    download: ['fake download', 'fake downloads'], clickfix: ['hack attempt', 'hack attempts'],
    clipboard: ['clipboard grab', 'clipboard grabs'], notification: ['notification ask', 'notification asks'],
  };

  function countUp(node, target, delay) {
    setTimeout(() => {
      const began = performance.now();
      const step = now => {
        const t = Math.min(1, (now - began) / 650);
        node.textContent = Math.round(target * (1 - Math.pow(1 - t, 3)));
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, delay);
  }

  function showCard(card) {
    const root = ui();
    const old = root.querySelector('.ticket');
    if (old) old.remove();

    const watchedLine = card.watched >= 60
      ? `${formatDuration(card.watched)} watched`
      : `protected for ${formatDuration(card.protectedFor)}`;
    const blocked = Object.entries(card.counts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);

    const ticket = el('div', 'ticket');
    const stub = el('div', 'stub');
    stub.append(el('span', 'stub-text', 'RAINCOAT · ADMIT ONE'));

    const main = el('div', 'ticket-main');
    main.append(
      el('div', 'kicker', card.why === 'ended' ? "That's a wrap" : 'Session over'),
      el('div', 'movie', card.title),
      el('div', 'runtime', `${watchedLine} · ${card.site}`),
    );

    const list = el('ul', 'stats');
    blocked.forEach(([kind, n], i) => {
      const item = el('li');
      item.style.animationDelay = `${500 + i * 180}ms`;
      const number = el('b', null, '0');
      const [one, many] = CARD_WORDS[kind] || [kind, kind];
      item.append(number, el('span', null, ' ' + (n === 1 ? one : many)));
      list.append(item);
      countUp(number, n, 500 + i * 180);
    });
    if (!blocked.length) list.append(el('li', 'quiet', 'Nothing even tried. A quiet one.'));
    main.append(list);

    const stamp = el('div', 'stamp', 'STAYED DRY');
    stamp.style.animationDelay = `${700 + blocked.length * 180}ms`;
    main.append(stamp);

    const buttons = el('div', 'ticket-buttons');
    const copy = el('button', 'ticket-copy', 'Copy');
    copy.addEventListener('click', async event => {
      if (!event.isTrusted) return;
      const summary = blocked.slice(0, 3)
        .map(([kind, n]) => `${n} ${(SHORT_WORDS[kind] || [kind, kind])[n === 1 ? 0 : 1]}`).join(', ');
      const line = `Watched ${card.title} (${formatDuration(card.watched || card.protectedFor)}) in a raincoat` +
        (summary ? `: ${summary}. Nothing got through.` : '.');
      try {
        await navigator.clipboard.writeText(line);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = "Couldn't copy";
      }
    });
    const nice = el('button', 'ticket-close', 'Nice');
    nice.addEventListener('click', () => {
      ticket.classList.add('leaving');
      setTimeout(() => { ticket.remove(); tidyUi(); }, 300);
    });
    buttons.append(copy, nice);
    main.append(buttons);
    if (card.why === 'off') main.append(el('div', 'ticket-note', 'Raincoat is off for this tab now.'));

    ticket.append(stub, main);
    root.append(ticket);
  }

  // The ClickFix alarm. Loud on purpose: this is the one that actually hacks people.
  function showAlarm(text) {
    const root = ui();
    if (root.querySelector('.alarm')) return;
    const alarm = el('div', 'alarm');
    const box = el('div', 'alarm-box');
    box.append(
      el('div', 'alarm-kicker', 'Raincoat stopped this'),
      el('h1', null, 'This page just tried to hack your computer.'),
      el('p', null, 'It tried to put a command on your clipboard so you would paste it into your computer ' +
        '(the Run box on Windows, Terminal on a Mac). Raincoat blocked it, and your clipboard is clean.'),
      el('p', 'alarm-rule', 'No real website ever asks you to press Win + R, open Terminal, or paste anything to prove you are human.'),
    );
    if (text) {
      const code = el('pre', 'alarm-code');
      code.textContent = text.slice(0, 400);
      box.append(el('div', 'alarm-label', 'What it tried to sneak in:'), code);
    }
    const button = el('button', 'alarm-ok', "Got it. I won't paste anything");
    button.addEventListener('click', () => {
      alarm.classList.add('leaving');
      setTimeout(() => { alarm.remove(); tidyUi(); }, 300);
    });
    box.append(button);
    alarm.append(box);
    root.append(alarm);
  }
})();
