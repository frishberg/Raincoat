'use strict';
// Raincoat background.
//
// Protection is per TAB, not per site, because sketchy sites change domains constantly.
// While a tab is protected, the background enforces the rules a page script can't get around:
//   1. the tab can't spawn new tabs or windows (they are closed the moment they appear)
//   2. the tab can't be sent to another site unless you clicked a real link to it
//   3. risky downloads (.exe, .apk, .zip...) coming from the tab are cancelled
// The content script handles what lives inside the page (popup calls, clipboard, overlays).
//
// Raincoat makes no network requests of its own. Everything here stays in the browser.

const KINDS = ['tab', 'redirect', 'trap', 'overlay', 'download', 'clipboard', 'clickfix', 'notification'];

// tabId -> { site, counts, screening }
// `screening` is what goes on the card after a movie: { startedAt, watched, title, counts }.
const protectedTabs = new Map();
// Sites the user asked to always protect.
let alwaysSites = new Set();
// How the page in each tab looks (looks.js). Memory only, never stored: the training crawl reads it.
const pageLooks = new Map();
// Which sites each tab's page has contacted since it last loaded, for the same model. Memory
// only, at most 300 per page. Sketchy pages call out to dozens of throwaway ad domains.
const contacted = new Map();
// Sites where you said "not on this site" to the sketchy-vibe card.
let vibeDismissed = new Set();

// Things the content script told us the user really did, with a timestamp.
const intents = new Map();      // tabId -> [{ url, newTab, at }]
const expecting = new Map();    // tabId -> time the user started a ctrl/middle click
// One-shot permissions from the "open it anyway" buttons.
const passes = new Map();       // tabId -> Set of urls
const passDownloads = new Set();
// Navigations we let through, so their redirects are let through too.
const allowedRequests = new Set();

const ready = loadState();

async function loadState() {
  const session = await browser.storage.session.get('tabs');
  for (const [id, value] of Object.entries(session.tabs || {})) {
    protectedTabs.set(Number(id), value);
  }
  const local = await browser.storage.local.get(['alwaysSites', 'minWatchSeconds', 'vibeDismissed']);
  alwaysSites = new Set(local.alwaysSites || []);
  vibeDismissed = new Set(local.vibeDismissed || []);
  if (local.minWatchSeconds) minWatchSeconds = local.minWatchSeconds;
}

function saveTabs() {
  browser.storage.session.set({ tabs: Object.fromEntries(protectedTabs) });
}

// The last few decisions, for the test suite and for debugging. Never leaves the browser.
const traceLog = [];
function trace(...parts) {
  traceLog.push(new Date().toISOString().slice(11, 23) + ' ' + parts.join(' '));
  if (traceLog.length > 100) traceLog.shift();
}

// ---------------------------------------------------------------- turning it on and off

async function setProtected(tabId, on, url) {
  await ready;
  if (on) {
    const existing = protectedTabs.get(tabId);
    protectedTabs.set(tabId, {
      site: siteOf(url),
      lastUrl: url || '',
      counts: existing ? existing.counts : {},
      screening: existing ? existing.screening : newScreening(),
    });
    markWornToday();
    await makeSureContentScriptIsThere(tabId);
  } else {
    protectedTabs.delete(tabId);
  }
  saveTabs();
  updateButton(tabId);
  syncTabRules(tabId);
  // Every frame in the tab hears about it.
  browser.tabs.sendMessage(tabId, { type: 'state', on }).catch(() => {});
}

async function toggle(tab) {
  if (!tab || tab.id < 0) return;
  await ready;
  const on = !protectedTabs.has(tab.id);
  // Turning it off after a movie ends the screening, and you get its card instead of a toast.
  const card = on ? null : await endScreening(tab.id, 'off');
  await setProtected(tab.id, on, tab.url || tab.pendingUrl);
  if (!card) toast(tab.id, { kind: on ? 'on' : 'off' });
}

// Tabs that were open before Raincoat was installed don't have the content script yet.
async function makeSureContentScriptIsThere(tabId) {
  try {
    await browser.tabs.sendMessage(tabId, { type: 'ping' }, { frameId: 0 });
  } catch {
    if (IS_CHROMIUM) {
      await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        files: ['main-world.js'],
      }).catch(() => {});
    }
    await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['compat.js', 'site.js', 'looks.js', 'content.js'],
    }).catch(() => {});
  }
}

browser.action.onClicked.addListener(tab => toggle(tab));

browser.commands?.onCommand.addListener(async command => {
  if (command !== 'toggle') return;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  toggle(tab);
});

browser.tabs.onRemoved.addListener(async tabId => {
  await ready;
  // Closing the tab still files the screening on the dashboard's shelf.
  await endScreening(tabId, 'closed');
  protectedTabs.delete(tabId);
  syncTabRules(tabId);
  pageLooks.delete(tabId);
  contacted.delete(tabId);
  intents.delete(tabId);
  passes.delete(tabId);
  expecting.delete(tabId);
  saveTabs();
});

// ---------------------------------------------------------------- screenings (the after-movie card)

// Watch at least this long before a movie gets a card.
let minWatchSeconds = 600;

function newScreening() {
  return { startedAt: Date.now(), watched: 0, title: '', counts: {} };
}

// The content script reports seconds of a big video actually playing, from whichever frame the
// player is in. The tab's title is grabbed while it plays: that's when it names the movie.
async function noteWatching(tabId, seconds) {
  const tab = protectedTabs.get(tabId);
  if (!tab || !tab.screening) return;
  // Never more watching than time has passed (two frames could both report the same minute).
  const elapsed = (Date.now() - tab.screening.startedAt) / 1000;
  tab.screening.watched = Math.min(elapsed, tab.screening.watched + Math.max(0, Math.min(Number(seconds) || 0, 60)));
  const info = await browser.tabs.get(tabId).catch(() => null);
  if (info && info.title) tab.screening.title = cleanTitle(info.title, siteOf(info.url));
  saveTabs();
}

// Files the screening on the shelf and shows its card. Returns the card, or null when there
// wasn't really a movie (or anything blocked) to tell you about.
async function endScreening(tabId, why) {
  const tab = protectedTabs.get(tabId);
  if (!tab || !tab.screening) return null;

  // Ask every frame for the last few seconds of watching it hasn't reported yet.
  if (why !== 'closed') {
    browser.tabs.sendMessage(tabId, { type: 'flush-watch' }).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 250));
  }

  const screening = tab.screening;
  const blocked = Object.values(screening.counts).reduce((a, b) => a + b, 0);
  const watchedEnough = screening.watched >= minWatchSeconds;
  if (!watchedEnough && !(why !== 'ended' && blocked >= 3)) return null;

  const info = why === 'closed' ? null : await browser.tabs.get(tabId).catch(() => null);
  const card = {
    title: screening.title || cleanTitle(info?.title, tab.site),
    site: tab.site,
    watched: Math.round(screening.watched),
    protectedFor: Math.round((Date.now() - screening.startedAt) / 1000),
    counts: { ...screening.counts },
    endedAt: Date.now(),
    why,
  };
  tab.screening = newScreening();
  saveTabs();

  writeQueue = writeQueue.then(async () => {
    const { screenings = [] } = await browser.storage.local.get('screenings');
    screenings.unshift(card);
    await browser.storage.local.set({ screenings: screenings.slice(0, 60) });
  }).catch(() => {});

  if (why !== 'closed') {
    browser.tabs.sendMessage(tabId, { type: 'card', card }, { frameId: 0 }).catch(() => {});
  }
  trace('screening', why, card.title, card.watched + 's', JSON.stringify(card.counts));
  return card;
}

// ---------------------------------------------------------------- the toolbar button

function totalFor(tabId) {
  const tab = protectedTabs.get(tabId);
  if (!tab) return 0;
  return Object.values(tab.counts).reduce((a, b) => a + b, 0);
}

function updateButton(tabId) {
  const on = protectedTabs.has(tabId);
  const total = totalFor(tabId);
  const path = IS_CHROMIUM
    ? (on ? { 32: 'icons/on-32.png', 64: 'icons/on-64.png' } : { 32: 'icons/off-32.png', 64: 'icons/off-64.png' })
    : (on ? 'icons/on.svg' : 'icons/off.svg');
  browser.action.setIcon({ tabId, path }).catch(() => {});
  browser.action.setBadgeText({ tabId, text: on ? (total ? String(total) : 'ON') : '' }).catch(() => {});
  browser.action.setBadgeBackgroundColor({ tabId, color: '#1b1a17' }).catch(() => {});
  browser.action.setBadgeTextColor({ tabId, color: '#ffd23f' }).catch(() => {});
  const title = on
    ? `Raincoat is on for this tab${total ? ` and has blocked ${total} thing${total === 1 ? '' : 's'}` : ''}. Click to turn off.`
    : 'Raincoat is off. Click to protect this tab.';
  browser.action.setTitle({ tabId, title }).catch(() => {});
}

// Firefox resets per-tab button state when a tab navigates, so put it back.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' || change.url) updateButton(tabId);
});

// ---------------------------------------------------------------- keeping score

let writeQueue = Promise.resolve();

// A day the coat was on counts as an outing, even if nothing tried anything (that's a clear day).
// Days it was never on aren't stored at all, so the dashboard never shows them as zeros.
function markWornToday() {
  writeQueue = writeQueue.then(async () => {
    const { days = {} } = await browser.storage.local.get('days');
    const today = dayKey(Date.now());
    if (days[today]) return;
    days[today] = {};
    await browser.storage.local.set({ days: keepNewest(days, 400) });
  }).catch(() => {});
}

// The newest days only (keys sort as dates).
function keepNewest(days, count) {
  return Object.fromEntries(Object.entries(days).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, count));
}

// The most recently active sites only.
function keepBusiest(sites, count) {
  return Object.fromEntries(Object.entries(sites).sort((a, b) => b[1].last - a[1].last).slice(0, count));
}

function record(tabId, kind, detail) {
  const tab = protectedTabs.get(tabId);
  trace('blocked', kind, tabId, String(detail).slice(0, 120), tab ? '' : '(tab not protected, ignored)');
  if (!tab) return;
  tab.counts[kind] = (tab.counts[kind] || 0) + 1;
  if (tab.screening) tab.screening.counts[kind] = (tab.screening.counts[kind] || 0) + 1;
  saveTabs();
  updateButton(tabId);

  // For the dashboard: lifetime totals, a count per day, a count per site, and a short log.
  // Only site names and hosts are kept, never full URLs.
  writeQueue = writeQueue.then(async () => {
    const stored = await browser.storage.local.get(['totals', 'days', 'siteTotals', 'log']);
    const totals = stored.totals || {};
    const days = stored.days || {};
    const siteTotals = stored.siteTotals || {};
    const log = stored.log || [];
    const now = Date.now();
    totals[kind] = (totals[kind] || 0) + 1;

    const today = dayKey(now);
    days[today] = days[today] || {};
    days[today][kind] = (days[today][kind] || 0) + 1;

    const site = tab.site || 'unknown site';
    siteTotals[site] = siteTotals[site] || { counts: {}, last: 0 };
    siteTotals[site].counts[kind] = (siteTotals[site].counts[kind] || 0) + 1;
    siteTotals[site].last = now;

    // Some details are "label url" (downloads, traps); the url is always the last part.
    const where = String(detail).split(' ').pop();
    log.unshift({ kind, site, host: kind === 'clickfix' || kind === 'clipboard' ? '' : hostOf(where), at: now });
    await browser.storage.local.set({
      totals,
      days: keepNewest(days, 400),
      siteTotals: keepBusiest(siteTotals, 300),
      log: log.slice(0, 200),
    });
  }).catch(() => {});

  if (kind === 'clickfix') {
    browser.tabs.sendMessage(tabId, { type: 'alarm', text: detail }, { frameId: 0 }).catch(() => {});
  } else {
    toast(tabId, { kind, url: detail });
  }
}

function toast(tabId, message) {
  browser.tabs.sendMessage(tabId, { type: 'toast', ...message }, { frameId: 0 }).catch(() => {});
}

// ---------------------------------------------------------------- what the user really did

function sameUrl(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.href === y.href;
  } catch {
    return a === b;
  }
}

// `urls` is one url or a list of them; any match counts.
function takeIntent(tabId, urls, newTab) {
  const wanted = [].concat(urls);
  const list = (intents.get(tabId) || []).filter(i => Date.now() - i.at < 3000);
  const index = list.findIndex(i => i.newTab === newTab && wanted.some(url => sameUrl(i.url, url)));
  if (index >= 0) list.splice(index, 1);
  intents.set(tabId, list);
  return index >= 0;
}

function takePass(tabId, url) {
  const set = passes.get(tabId);
  if (!set) return false;
  for (const allowed of set) {
    if (sameUrl(allowed, url)) {
      set.delete(allowed);
      return true;
    }
  }
  return false;
}

// The click message from the page can arrive a hair after the browser starts acting on it.
async function waitForIntent(tabId, urls, newTab, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (takeIntent(tabId, urls, newTab)) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return takeIntent(tabId, urls, newTab);
}

// ---------------------------------------------------------------- rule 1: no new tabs

browser.webNavigation.onCreatedNavigationTarget.addListener(async details => {
  await ready;
  const sourceTabId = details.sourceTabId;
  if (!protectedTabs.has(sourceTabId)) return;
  // A real tab exists now. Even if it's closed below, you saw it flash; the page should have stopped it.
  trace('spawned tab', details.url);

  // Only wait for a click message if the user actually started a ctrl or middle click.
  const userMightWantIt = Date.now() - (expecting.get(sourceTabId) || 0) < 2000;
  const allowed = takePass(sourceTabId, details.url) ||
    (userMightWantIt && await waitForIntent(sourceTabId, details.url, true, 400));

  if (allowed) {
    // The new tab gets a raincoat too.
    setProtected(details.tabId, true, details.url);
    return;
  }

  browser.tabs.remove(details.tabId).catch(() => {});
  browser.tabs.update(sourceTabId, { active: true }).catch(() => {});
  record(sourceTabId, 'tab', details.url);
});

// ---------------------------------------------------------------- rule 2: no hijacked navigation

function startedByBrowser(originUrl) {
  // Typed in the address bar, a bookmark, or Raincoat's own "go anyway".
  return !originUrl || /^(about|moz-extension|chrome|resource):/.test(originUrl);
}

async function checkNavigation(details) {
  await ready;
  const tabId = details.tabId;

  // A redirect keeps the requestId, so remember where the navigation started.
  const firstUrl = rememberStart(details);

  if (!protectedTabs.has(tabId)) {
    if (alwaysSites.has(siteOf(details.url))) setProtected(tabId, true, details.url);
    return {};
  }

  const tab = protectedTabs.get(tabId);
  if (allowedRequests.has(details.requestId)) return {};
  if (takePass(tabId, details.url)) {
    allowRequest(details.requestId);
    return {};
  }
  // You typed the address (or used a bookmark). Its server may move you on, but only within the
  // same name: vipbox.lc -> vipbox.gd is the site moving house. fmovies24.to -> survey-twist.com
  // is a scam bounce, and on a first visit that's exactly what these servers do.
  if (startedByBrowser(details.originUrl)) {
    if (brandOf(details.url) === brandOf(firstUrl)) return {};
    trace('typed address bounced elsewhere', details.url, 'first', firstUrl);
    record(tabId, 'redirect', details.url);
    return { cancel: true };
  }

  // If the user clicked a link to the first URL, everything it redirects to is theirs too.
  const urls = [details.url, firstUrl];

  if (takeIntent(tabId, urls, false)) {
    allowRequest(details.requestId);
    return {};
  }
  // Moving around inside the same site is always fine.
  if (siteOf(details.url) === tab.site) return {};
  // Leaving the site needs a real click on a real link.
  if (await waitForIntent(tabId, urls, false, 400)) {
    allowRequest(details.requestId);
    return {};
  }

  trace('navigation refused', details.url, 'from', details.originUrl, 'first', firstUrl);
  record(tabId, 'redirect', details.url);
  return { cancel: true };
}

const firstUrls = new Map(); // requestId -> url the navigation started at

function rememberStart(details) {
  if (!firstUrls.has(details.requestId)) {
    firstUrls.set(details.requestId, details.url);
    setTimeout(() => firstUrls.delete(details.requestId), 60000);
  }
  return firstUrls.get(details.requestId);
}

// The name a site goes by, without its ending: vipbox.lc and vipbox.gd are both "vipbox".
function brandOf(url) {
  return siteOf(url).split('.')[0];
}

function allowRequest(requestId) {
  allowedRequests.add(requestId);
  setTimeout(() => allowedRequests.delete(requestId), 60000);
}

// Just listening (not blocking), so it never holds up a request.
browser.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId < 0) return;
  if (details.type === 'main_frame') {
    contacted.set(details.tabId, new Set());
    return;
  }
  const sites = contacted.get(details.tabId);
  if (sites && sites.size < 300) sites.add(siteOf(details.url));
}, { urls: ['<all_urls>'] });

if (!IS_CHROMIUM) {
  browser.webRequest.onBeforeRequest.addListener(
    checkNavigation,
    { urls: ['<all_urls>'], types: ['main_frame'] },
    ['blocking'],
  );
}

// Chromium MV3: per-tab declarativeNetRequest session rules replace webRequestBlocking.
// Rule IDs per tab: redirect block = 10000 + slot, attachment download block = 30000 + slot,
// temporary allow (real link click / "Go anyway" / "Download anyway") = 50000..99999.
let nextAllowRuleId = 50000;
const tabAllowRules = new Map();
function dnrSlot(tabId) {
  return ((tabId % 19000) + 19000) % 19000;
}

async function syncTabRules(tabId) {
  if (!IS_CHROMIUM || !browser.declarativeNetRequest) return;
  const navId = 10000 + dnrSlot(tabId);
  const dlId = 30000 + dnrSlot(tabId);
  const tab = protectedTabs.get(tabId);
  if (!tab) {
    const extra = [...(tabAllowRules.get(tabId) || [])];
    tabAllowRules.delete(tabId);
    await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [navId, dlId, ...extra] }).catch(() => {});
    return;
  }
  const addRules = [
    {
      id: navId,
      priority: 1,
      action: { type: 'block' },
      condition: {
        tabIds: [tabId],
        resourceTypes: ['main_frame'],
        ...(tab.site ? { initiatorDomains: [tab.site], excludedRequestDomains: [tab.site] } : {}),
      },
    },
    {
      id: dlId,
      priority: 1,
      action: { type: 'block' },
      condition: {
        tabIds: [tabId],
        resourceTypes: ['main_frame', 'sub_frame', 'other'],
        responseHeaders: [{ header: 'content-disposition', values: ['attachment*'] }],
      },
    },
  ];
  await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [navId, dlId], addRules }).catch(() => {});
}

async function allowUrlTemporarily(tabId, url, ms = 6000) {
  if (!IS_CHROMIUM || !browser.declarativeNetRequest || !url) return;
  const id = nextAllowRuleId++;
  if (nextAllowRuleId > 99000) nextAllowRuleId = 50000;
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  const condition = {
    tabIds: [tabId],
    resourceTypes: ['main_frame', 'sub_frame', 'other'],
    ...(host ? { requestDomains: [host] } : { urlFilter: url }),
  };
  if (!tabAllowRules.has(tabId)) tabAllowRules.set(tabId, new Set());
  tabAllowRules.get(tabId).add(id);
  await browser.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{ id, priority: 2, action: { type: 'allow' }, condition }],
  }).catch(() => {});
  setTimeout(() => {
    tabAllowRules.get(tabId)?.delete(id);
    browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
  }, ms);
}

if (IS_CHROMIUM) {
  // Record redirects blocked by our per-tab DNR rule and restore the protected page.
  browser.webNavigation.onErrorOccurred.addListener(async details => {
    await ready;
    if (details.frameId !== 0 || !protectedTabs.has(details.tabId)) return;
    if (details.error !== 'net::ERR_BLOCKED_BY_CLIENT') return;
    const tab = protectedTabs.get(details.tabId);
    if (!tab || !details.url || siteOf(details.url) === tab.site) return;
    trace('dnr navigation refused', details.url);
    record(details.tabId, 'redirect', details.url);
    if (tab.lastUrl && siteOf(tab.lastUrl) === tab.site) {
      browser.tabs.update(details.tabId, { url: tab.lastUrl }).catch(() => {});
    } else {
      browser.tabs.goBack(details.tabId).catch(() => {});
    }
  });

  // Always-protect sites: turn on as soon as a navigation starts on Chrome/Edge.
  browser.webNavigation.onBeforeNavigate.addListener(async details => {
    await ready;
    if (details.frameId !== 0 || protectedTabs.has(details.tabId)) return;
    if (alwaysSites.has(siteOf(details.url))) setProtected(details.tabId, true, details.url);
  });
}

// Remember which site the tab is on now.
browser.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0) return;
  const tab = protectedTabs.get(details.tabId);
  if (!tab) return;
  const site = siteOf(details.url);
  tab.lastUrl = details.url;
  if (site && site !== tab.site) {
    tab.site = site;
    saveTabs();
    syncTabRules(details.tabId);
  }
  updateButton(details.tabId);
});

// ---------------------------------------------------------------- rule 3: no downloads

// A protected tab doesn't get to put files on your computer. Not just .exe files: fake players
// also hand out .zip, .apk, .iso and "subtitles". The toast has a "Download anyway" button.

function headerValue(headers, name) {
  const found = (headers || []).find(h => h.name.toLowerCase() === name);
  return found ? found.value || '' : '';
}

function fileNameFrom(details) {
  const disposition = headerValue(details.responseHeaders, 'content-disposition');
  const star = disposition.match(/filename\*\s*=\s*[^']*'[^']*'([^;]+)/i);
  if (star) return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
  const plain = disposition.match(/filename\s*=\s*("?)([^";]+)\1/i);
  if (plain) return plain[2].trim();
  try {
    return decodeURIComponent(new URL(details.url).pathname.split('/').pop());
  } catch {
    return '';
  }
}

// Types Firefox shows in the tab instead of saving. Anything else in a page or frame is a download.
function browserShows(type) {
  if (!type) return true;
  if (/^(text|image|audio|video)\//.test(type)) return true;
  return /^application\/(json|xml|xhtml\+xml|pdf|javascript|ecmascript|x-javascript|rss\+xml|atom\+xml|wasm|manifest\+json)$/.test(type) ||
    type === 'multipart/x-mixed-replace';
}

async function checkDownload(details) {
  await ready;
  if (!protectedTabs.has(details.tabId)) return {};
  if (passDownloads.has(details.url)) return {};

  const type = headerValue(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  const attachment = headerValue(details.responseHeaders, 'content-disposition').trim().toLowerCase().startsWith('attachment');
  const isFrame = details.type === 'main_frame' || details.type === 'sub_frame';
  const isDownload = attachment || (isFrame && !browserShows(type));
  if (!isDownload) return {};

  trace('download blocked at the door', details.type, fileNameFrom(details));
  record(details.tabId, 'download', fileNameFrom(details) + ' ' + details.url);
  return { cancel: true };
}

if (!IS_CHROMIUM) {
  browser.webRequest.onHeadersReceived.addListener(
    checkDownload,
    { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'object', 'other'] },
    ['blocking', 'responseHeaders'],
  );
}

// Downloads made by page scripts (blob: and data: links) never hit the network, so catch them here.
browser.downloads.onCreated.addListener(async item => {
  await ready;
  trace('download created', item.filename, item.url.slice(0, 80), 'referrer', item.referrer);
  if (passDownloads.delete(item.url)) return;

  const fromSite = siteOf(item.referrer || item.url.replace(/^blob:/, ''));
  const tabId = [...protectedTabs].find(([, tab]) => tab.site && tab.site === fromSite)?.[0];
  if (tabId === undefined) return;

  // Small files can finish before the cancel lands. Then take the file back off the disk:
  // the page pushed it at you, you didn't choose to keep it.
  await browser.downloads.cancel(item.id).catch(() => {});
  await browser.downloads.removeFile(item.id).catch(() => {});
  trace('download stopped late', item.filename);
  record(tabId, 'download', item.filename + ' ' + item.url);
});

// ---------------------------------------------------------------- messages

const fromExtensionPage = sender => !sender.tab || sender.url?.startsWith(browser.runtime.getURL(''));

addMessageListener(async (message, sender) => {
  await ready;
  const tabId = sender.tab?.id;

  switch (message.type) {
    case 'hello': {
      // A frame just started. If this site is on the always list, protect the tab right away.
      if (tabId !== undefined && !protectedTabs.has(tabId) && sender.frameId === 0 &&
          alwaysSites.has(siteOf(sender.url))) {
        await setProtected(tabId, true, sender.url);
      }
      const site = siteOf(sender.url);
      const vibe = sender.frameId === 0 ? { bar: VIBE_MODEL.bar, maybe: VIBE_MODEL.maybe } : null;
      return { on: protectedTabs.has(tabId), quiet: alwaysSites.has(site) || vibeDismissed.has(site), vibe };
    }
    case 'vibe-signal':
      // A frame saw something sketchy; the card lives in the top of the tab.
      if (tabId !== undefined) browser.tabs.sendMessage(tabId, { type: 'vibe-signal', kind: message.kind }, { frameId: 0 }).catch(() => {});
      return;
    case 'contacted':
      // The sites this tab's page has called out to so far (looks.js folds them in).
      return [...(contacted.get(tabId) || [])];
    case 'looks': {
      if (tabId !== undefined && sender.frameId === 0) pageLooks.set(tabId, { url: sender.url, looks: message.looks, tokens: message.tokens });
      let score = 0;
      try { score = vibeOf(message.looks || {}, message.tokens || []); } catch {}
      return { score };
    }
    case 'looks-of':
      return pageLooks.get(message.tabId) || null;
    case 'vibe-offered':
      trace('vibe offered', sender.url, '|', String(message.why || '').slice(0, 200));
      return;
    case 'wear':
      // "Put on raincoat" on the sketchy-vibe card.
      if (sender.tab && !protectedTabs.has(tabId)) await toggle(sender.tab);
      return;
    case 'vibe-dismiss': {
      const site = siteOf(sender.tab?.url || sender.url);
      if (site) {
        vibeDismissed.add(site);
        await browser.storage.local.set({ vibeDismissed: [...vibeDismissed] });
      }
      return;
    }
    case 'blocked':
      if (KINDS.includes(message.kind)) record(tabId, message.kind, message.detail);
      return;
    case 'expect':
      expecting.set(tabId, Date.now());
      return;
    case 'intent': {
      trace('intent', message.newTab ? 'new tab' : 'same tab', message.url);
      const list = intents.get(tabId) || [];
      list.push({ url: message.url, newTab: !!message.newTab, at: Date.now() });
      intents.set(tabId, list.slice(-10));
      if (!message.newTab && protectedTabs.has(tabId)) await allowUrlTemporarily(tabId, message.url);
      return;
    }
    case 'allow':
      return allowAnyway(tabId, message.kind, message.url);
    case 'forward-into-frame': {
      // A click the page meant for a player iframe. Only that frame can click inside itself.
      if (!protectedTabs.has(tabId)) return;
      let targetFrameId = message.frameId;
      if (targetFrameId == null && message.frameUrl) {
        const frames = await browser.webNavigation.getAllFrames({ tabId }).catch(() => []);
        const match = (frames || []).find(f => f.url === message.frameUrl);
        if (match) targetFrameId = match.frameId;
      }
      if (targetFrameId == null) return;
      trace('forward into frame', targetFrameId, Math.round(message.x), Math.round(message.y));
      browser.tabs.sendMessage(tabId, { type: 'forward-click', x: message.x, y: message.y }, { frameId: targetFrameId }).catch(() => {});
      return;
    }
    case 'frame-trap': {
      // A see-through ad frame ate a click. The page around it moves it out of the way.
      trace('frame trap from frame', sender.frameId);
      if (!protectedTabs.has(tabId) || !sender.frameId) return;
      const frame = await browser.webNavigation.getFrame({ tabId, frameId: sender.frameId }).catch(() => null);
      if (!frame || frame.parentFrameId < 0) return;
      browser.tabs.sendMessage(tabId, { type: 'disarm-frame', frameId: sender.frameId, frameUrl: frame.url || sender.url, x: message.x, y: message.y, hide: !!message.hide },
        { frameId: frame.parentFrameId }).catch(() => {});
      return;
    }
    case 'watch':
      return noteWatching(tabId, message.seconds);
    case 'video-ended': {
      // The movie finished: card now, and the next episode starts a fresh screening.
      const card = await endScreening(tabId, 'ended');
      if (card && protectedTabs.has(tabId)) {
        protectedTabs.get(tabId).screening = newScreening();
        saveTabs();
      }
      return;
    }
  }

  if (!fromExtensionPage(sender)) return;
  // From the dashboard.
  switch (message.type) {
    case 'toggle-tab': {
      const tab = await browser.tabs.get(message.tabId);
      return toggle(tab);
    }
    case 'trace':
      return traceLog.splice(0);
    case 'tab-state':
      return { on: protectedTabs.has(message.tabId), counts: protectedTabs.get(message.tabId)?.counts || {} };
    case 'screening-settings':
      // Lets the test suite use a short movie instead of a 10-minute one.
      minWatchSeconds = message.minWatchSeconds;
      await browser.storage.local.set({ minWatchSeconds });
      return minWatchSeconds;
    case 'always-sites':
      alwaysSites = new Set(message.sites);
      await browser.storage.local.set({ alwaysSites: [...alwaysSites] });
      return [...alwaysSites];
  }
});

// The buttons on the toasts. They only come from Raincoat's own UI in the page.
async function allowAnyway(tabId, kind, url) {
  if (!url || !/^https?:/i.test(url)) return;
  if (kind === 'tab') {
    const child = await browser.tabs.create({ url, openerTabId: tabId, active: true });
    setProtected(child.id, true, url);
  } else if (kind === 'redirect') {
    if (!passes.has(tabId)) passes.set(tabId, new Set());
    passes.get(tabId).add(url);
    await allowUrlTemporarily(tabId, url);
    browser.tabs.update(tabId, { url });
  } else if (kind === 'download') {
    passDownloads.add(url);
    await allowUrlTemporarily(tabId, url);
    browser.downloads.download({ url }).catch(() => passDownloads.delete(url));
  }
}

// ---------------------------------------------------------------- right-click menu on the button

const menuApi = browser.menus || browser.contextMenus;
if (menuApi) {
  const syncMenuForUrl = url => {
    const site = siteOf(url);
    menuApi.update('always', {
      title: site ? `Always protect ${site}` : 'Always protect this site',
      checked: alwaysSites.has(site),
      enabled: !!site,
    }, () => void browser.runtime.lastError);
    if (menuApi.refresh) menuApi.refresh();
  };

  menuApi.create({ id: 'always', title: 'Always protect this site', contexts: ['action'], type: 'checkbox' }, () => void browser.runtime.lastError);
  menuApi.create({ id: 'dashboard', title: 'Open Raincoat dashboard', contexts: ['action'] }, () => void browser.runtime.lastError);

  if (menuApi.onShown) {
    menuApi.onShown.addListener(async (info, tab) => {
      await ready;
      syncMenuForUrl(tab?.url);
    });
  } else {
    browser.tabs.onActivated.addListener(async ({ tabId }) => {
      await ready;
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (tab) syncMenuForUrl(tab.url);
    });
    browser.tabs.onUpdated.addListener(async (tabId, change, tab) => {
      if (!change.url || !tab?.active) return;
      await ready;
      syncMenuForUrl(change.url);
    });
  }

  menuApi.onClicked.addListener(async (info, tab) => {
    await ready;
    if (info.menuItemId === 'dashboard') {
      browser.tabs.create({ url: 'dashboard.html' });
    }
    if (info.menuItemId === 'always') {
      const site = siteOf(tab?.url);
      if (!site) return;
      if (alwaysSites.has(site)) {
        alwaysSites.delete(site);
      } else {
        alwaysSites.add(site);
        if (!protectedTabs.has(tab.id)) toggle(tab);
      }
      browser.storage.local.set({ alwaysSites: [...alwaysSites] });
      syncMenuForUrl(tab?.url);
    }
  });
}

browser.runtime.onInstalled.addListener(async details => {
  // The dashboard counts "since" this day.
  const { installedAt } = await browser.storage.local.get('installedAt');
  if (!installedAt) await browser.storage.local.set({ installedAt: Date.now() });
  if (details.reason === 'install') browser.tabs.create({ url: 'dashboard.html?welcome' });
});
