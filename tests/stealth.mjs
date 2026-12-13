// Can a page tell Raincoat is there?   node tests/stealth.mjs <scratch folder>
//
// Runs one fingerprint probe in a clean Firefox with no Raincoat (the reference), then with
// Raincoat installed but off, then on, then on after it has blocked a popup. Every difference
// from the reference is something a site could use to spot Raincoat and refuse to work.
import path from 'node:path';
import { launchFirefox } from './firefox.mjs';
import { startServer } from './server.mjs';

const scratch = process.argv[2];
if (!scratch) throw new Error('usage: node tests/stealth.mjs <scratch folder>');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PAGE = 'http://streamy.test:8777/open-click.html';

// Runs in the page. Everything a careful anti-adblock script might look at.
const PROBE = `(() => {
  const out = {};
  const fns = {
    'window.open': [window, 'open'],
    'HTMLElement.click': [HTMLElement.prototype, 'click'],
    'EventTarget.dispatchEvent': [EventTarget.prototype, 'dispatchEvent'],
    'Node.appendChild': [Node.prototype, 'appendChild'],
    'Element.append': [Element.prototype, 'append'],
    'HTMLFormElement.submit': [HTMLFormElement.prototype, 'submit'],
    'Notification.requestPermission': [Notification, 'requestPermission'],
    'Document.execCommand': [Document.prototype, 'execCommand'],
    'Function.toString': [Function.prototype, 'toString'],
  };
  if (window.Clipboard) fns['Clipboard.writeText'] = [Clipboard.prototype, 'writeText'];
  const describe = fn => fn ? [Function.prototype.toString.call(fn), fn.name, fn.length, 'prototype' in fn,
    Object.getOwnPropertyNames(fn).sort().join(',')].join(' | ') : 'none';
  for (const [label, [owner, name]] of Object.entries(fns)) {
    const d = Object.getOwnPropertyDescriptor(owner, name) || {};
    out[label] = describe(owner[name]) + ' | ' + ['writable', 'enumerable', 'configurable'].map(k => k + '=' + d[k]).join(' ');
  }
  for (const name of ['contentWindow', 'contentDocument']) {
    const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, name);
    out['get ' + name] = describe(d.get) + ' | set=' + typeof d.set + ' enumerable=' + d.enumerable + ' configurable=' + d.configurable;
  }
  out['toString of toString'] = Function.prototype.toString.toString();
  // Our code on the call stack shows up in error stacks.
  const button = document.createElement('button');
  let stack = '';
  button.onclick = () => { stack = new Error().stack; };
  button.click();
  out['stack inside a guarded call'] = /moz-extension/.test(stack) ? 'shows moz-extension' : 'clean';
  let openStack = '';
  // The address throws when read, so nothing actually opens.
  try { window.open({ toString() { openStack = new Error().stack; throw new Error('stop'); } }); } catch {}
  out['stack inside window.open'] = /moz-extension/.test(openStack) ? 'shows moz-extension' : 'clean';
  // What's on the page.
  const tags = new Set(), attrs = new Set();
  for (const el of document.querySelectorAll('*')) {
    tags.add(el.tagName.toLowerCase());
    for (const a of el.attributes) attrs.add(a.name);
  }
  out.tags = [...tags].sort().join(',');
  out.attributes = [...attrs].sort().join(',');
  out.styleSheets = document.styleSheets.length;
  out.globals = Object.getOwnPropertyNames(window).filter(k => /raincoat/i.test(k)).join(',') || 'none';
  out.htmlMentionsRaincoat = /raincoat/i.test(document.documentElement.outerHTML);
  out['Notification.permission'] = Notification.permission;
  return JSON.stringify(out);
})()`;

// The window a popup hands back, read the way anti-blocker scripts read it: right after
// window.open, and again once the other site would have loaded. Run as if after a click, so the
// clean Firefox really opens one. (Its count of readable properties is left out: a real fresh
// popup has 231, Raincoat's has none. Known limit.)
const POPUP = `(() => {
  const read = f => { try { const v = f(); return v === null ? 'null' : typeof v === 'object' ? 'object' : String(v); } catch (e) { return 'throws ' + e.name + ': ' + e.message; } };
  const w = window.__probeWindow;
  if (!w) return '{"popup":"none"}';
  const checks = { closed: () => w.closed, document: () => w.document, href: () => w.location.href, location: () => w.location,
    name: () => w.name, self: () => w.self === w, top: () => w.top === w, opener: () => w.opener === window, length: () => w.length,
    tag: () => Object.prototype.toString.call(w), focus: () => typeof w.focus, addEventListener: () => typeof w.addEventListener, innerWidth: () => typeof w.innerWidth };
  const out = {};
  for (const [name, f] of Object.entries(checks)) out['popup ' + name] = read(f);
  return JSON.stringify(out);
})()`;

async function popupProbe(context) {
  await ff.eval(context, `(window.__probeWindow = window.open('http://adnet.test:8777/ad.html?t=stealth'), 1)`, true);
  const first = JSON.parse(await ff.eval(context, POPUP));
  await sleep(1500);
  const later = JSON.parse(await ff.eval(context, POPUP));
  await ff.eval(context, `(window.__probeWindow && window.__probeWindow.close(), 1)`);
  await sleep(300);
  const closed = await ff.eval(context, `String(!!(window.__probeWindow && window.__probeWindow.closed))`);
  const result = { 'popup after close() closed': closed };
  for (const [key, value] of Object.entries(first)) result[key + ' (at once)'] = value;
  for (const [key, value] of Object.entries(later)) result[key + ' (loaded)'] = value;
  for (const tab of (await ff.tabs()).filter(tab => tab.url.includes('t=stealth'))) await ff.send('browsingContext.close', { context: tab.context }).catch(() => {});
  return result;
}

const server = await startServer();
const ff = await launchFirefox(path.join(scratch, 'firefox'));
let differences = 0;
try {
  const context = await ff.newTab();
  const probe = async () => JSON.parse(await ff.eval(context, PROBE));

  await ff.go(context, PAGE);
  await sleep(500);
  const reference = await probe();
  Object.assign(reference, await popupProbe(context));

  await ff.send('webExtension.install', { extensionData: { type: 'path', path: process.env.RAINCOAT_EXT || path.resolve(import.meta.dirname, '..', 'extension') } });
  await sleep(1500);
  const dashboard = (await ff.tabs()).find(tab => tab.url.startsWith('moz-extension://')).context;
  const ext = expression => ff.eval(dashboard, expression);

  await ff.go(context, PAGE);
  await sleep(500);
  const off = await probe();

  const id = await ext(`browser.tabs.query({}).then(tabs => tabs.find(t => t.url.includes('open-click')).id)`);
  await ext(`browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
  await sleep(5000); // the "Raincoat on" toast comes and goes
  const on = await probe();
  Object.assign(on, await popupProbe(context));

  await ff.clickSelector(context, '#go');
  await sleep(500);
  const whileToast = await probe();
  await sleep(15500); // the card settles into the chip, then the chip leaves
  const after = await probe();

  const compare = (label, state, allowed = []) => {
    for (const key of Object.keys(reference)) {
      if (allowed.includes(key)) continue;
      if (key.startsWith('popup') && !(key in state)) continue; // the popup probe runs in some states only
      if (JSON.stringify(state[key]) !== JSON.stringify(reference[key])) {
        differences++;
        console.log(`DIFF  [${label}] ${key}\n        clean:    ${reference[key]}\n        raincoat: ${state[key]}`);
      }
    }
  };
  compare('installed, off', off);
  // On, notifications read "denied": what a browser says after you've refused them, which is
  // what Raincoat did. (Leaving it at "default" while refusing every request would be the tell.)
  compare('on', on, ['Notification.permission']);
  // While a toast is showing, its holder is on the page (under a random name, in a closed shadow root).
  compare('on, toast showing', whileToast, ['tags', 'attributes', 'Notification.permission']);
  console.log(`  info  while a toast shows the page sees: tags +[${diffList(reference.tags, whileToast.tags)}] attributes +[${diffList(reference.attributes, whileToast.attributes)}]`);
  compare('on, after blocking a popup', after, ['Notification.permission']);
  console.log(differences ? `\n${differences} difference(s) a page could notice` : '\nno differences: the page sees the same thing with or without Raincoat');
} finally {
  await ff.close();
  server.close();
}
process.exit(differences ? 1 : 0);

function diffList(a, b) {
  const before = new Set(String(a).split(','));
  return String(b).split(',').filter(x => !before.has(x)).join(',');
}
