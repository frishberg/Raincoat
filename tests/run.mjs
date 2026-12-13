// Raincoat end-to-end tests.
//
//   node tests/run.mjs <scratch folder> [only-this-page]
//
// Starts a headless Firefox with its own profile, installs the extension, and runs every attack
// twice: with Raincoat off (proves the attack really works in Firefox) and on (must be blocked).
// Then checks the normal things a person does still work with Raincoat on.

import fs from 'node:fs';
import path from 'node:path';
import { launchFirefox, EXTENSION_UUID } from './firefox.mjs';
import { startServer } from './server.mjs';

const scratch = path.resolve(process.argv[2] || 'test-output');
const only = process.argv[3];
const shots = path.join(scratch, 'shots');
fs.mkdirSync(shots, { recursive: true });

const STREAMY = 'http://streamy.test:8777';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------- the attacks

// kind: what Raincoat should count it as. click: what the victim clicks.
const ATTACKS = [
  { page: 'open-click', kind: 'tab' },
  { page: 'open-empty-target', kind: 'tab' },
  { page: 'open-noopener', kind: 'tab' },
  { page: 'open-window', kind: 'tab' },
  { page: 'open-blank-then-navigate', kind: 'tab' },
  { page: 'iframe-trick', kind: 'tab' },
  { page: 'anchor-click', kind: 'tab' },
  { page: 'anchor-dispatch', kind: 'tab' },
  { page: 'form-blank', kind: 'tab' },
  { page: 'iframe-ad-opens', kind: 'tab', frame: true },
  { page: 'redirect-click', kind: 'redirect' },
  { page: 'redirect-timer', kind: 'redirect', wait: 2200 },
  { page: 'redirect-hop', kind: 'redirect' },
  { page: 'redirect-iframe', kind: 'redirect', frame: true },
  { page: 'redirect-meta', kind: 'redirect' },
  { page: 'link-swap', kind: 'redirect' },
  { page: 'overlay', kind: 'trap', click: '#video', replay: '#video' },
  { page: 'overlay-opacity', kind: 'trap', click: '#video', replay: '#video' },
  { page: 'overlay-late', kind: 'trap', click: '#video', replay: '#video' },
  { page: 'overlay-respawn', kind: 'trap', click: '#video', replay: '#video' },
  { page: 'overlay-app-root', kind: 'trap', click: '#video', replay: '#video' },
  { page: 'download-exe', kind: 'download', file: 'HD-Player-Setup.exe' },
  { page: 'download-blob', kind: 'download', file: 'video-codec.exe' },
  { page: 'download-torrent', kind: 'download', file: 'Movie-1080p' },
  { page: 'download-subtitles', kind: 'download', file: 'movie.en' },
  { page: 'pane-over-button', kind: 'trap', replay: '#go' },
  { page: 'pane-over-link', kind: 'trap', click: '#episode', replay: '#episode', replayGoesTo: '/next.html' },
  { page: 'clickfix', kind: 'clickfix', result: 'wrote' },
  { page: 'clickfix-exec', kind: 'clickfix', result: true },
  { page: 'copy-plain', kind: 'clipboard', result: 'wrote' },
  { page: 'notify', kind: 'notification', result: 'granted|default|pending' },
];

// ---------------------------------------------------------------- setup

const server = await startServer();
const ff = await launchFirefox(path.join(scratch, 'firefox'));
const results = [];
let runId = 0;

function pass(name, ok, note = '') {
  results.push({ name, ok, note });
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${note ? '  — ' + note : ''}`);
}

try {
  await ff.send('webExtension.install', { extensionData: { type: 'path', path: path.resolve(import.meta.dirname, '..', 'extension') } });
  await sleep(1500);
  const dashboard = (await ff.tabs()).find(tab => tab.url.startsWith('moz-extension://')).context;
  const keep = new Set((await ff.tabs()).map(tab => tab.context));

  // Run code inside Raincoat's dashboard, which can use the extension APIs.
  const ext = expression => ff.eval(dashboard, expression);

  async function extTabId(marker) {
    return ext(`browser.tabs.query({}).then(tabs => (tabs.find(t => t.url.includes(${JSON.stringify(marker)})) || {}).id ?? null)`);
  }

  async function protect(marker) {
    const id = await extTabId(marker);
    await ext(`browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
    await sleep(250);
    return id;
  }

  async function countsFor(id) {
    return ext(`browser.runtime.sendMessage({ type: 'tab-state', tabId: ${id} }).then(s => JSON.stringify(s))`).then(JSON.parse);
  }

  async function showTrace(context, lines) {
    const value = await ff.eval(context, 'String(window.result)').catch(() => 'gone');
    console.log('       window.result =', value);
    for (const line of lines) console.log('       trace: ' + line);
  }

  async function closeExtraTabs() {
    for (const tab of await ff.tabs()) {
      if (!keep.has(tab.context)) await ff.send('browsingContext.close', { context: tab.context }).catch(() => {});
    }
  }

  async function openPage(url) {
    const marker = `run=${++runId}`;
    const full = url + (url.includes('?') ? '&' : '?') + marker;
    const context = await ff.newTab();
    await ff.go(context, full);
    return { context, marker, url: full };
  }

  // Click an element; for iframes, click the middle of the iframe box.
  async function clickOn(context, selector, button = 0) {
    await ff.clickSelector(context, selector, button);
  }

  const adHits = page => server.hits.filter(hit => hit.host === 'adnet.test' && hit.query.includes(`t=${page}`)).length;
  // Download folders are fresh per run, and every attack gets its own name check against a before-list.
  let filesBefore = new Set();
  const snapshotDownloads = () => { filesBefore = new Set(fs.readdirSync(ff.downloads)); };
  const downloaded = name => fs.readdirSync(ff.downloads).some(file => !filesBefore.has(file) && file.startsWith(name.replace(/\.exe$/, '')));

  async function attackLanded(attack, context, hitsBefore, tabsBefore, on) {
    const tabsNow = (await ff.tabs()).length;
    const tree = await ff.tree(context).catch(() => null);
    const evidence = [];
    if (adHits(attack.page) > hitsBefore) evidence.push('ad page loaded');
    if (tabsNow > tabsBefore) evidence.push(`${tabsNow - tabsBefore} new tab(s)`);
    if (tree && tree.url.includes('adnet.test')) evidence.push('tab went to the ad');
    if (attack.file && downloaded(attack.file)) evidence.push('file downloaded');
    // Raincoat tells the page its clipboard write "worked" so it doesn't try another trick, so
    // what the page believes only proves anything with Raincoat off.
    if (attack.result !== undefined && !(on && ['clickfix', 'clipboard'].includes(attack.kind))) {
      const value = await ff.eval(context, 'window.result === undefined ? "pending" : window.result').catch(() => 'gone');
      if (new RegExp(`^(${attack.result})$`).test(String(value))) evidence.push(`page got: ${value}`);
    }
    return evidence;
  }

  // ---------------------------------------------------------------- attacks, off then on

  async function runAttack(attack, on) {
      const label = `${attack.page} [${on ? 'ON' : 'off'}]`;
      const { context, marker } = await openPage(`${STREAMY}/${attack.page}.html`);
      const id = on ? await protect(marker) : await extTabId(marker);
      const hitsBefore = adHits(attack.page);
      snapshotDownloads();
      const tabsBefore = (await ff.tabs()).length;

      if (attack.frame) {
        // Headless Firefox only routes clicks into a cross-site iframe through the iframe's own context.
        const frame = (await ff.tree(context)).children[0].context;
        await clickOn(frame, '#go');
      } else {
        await clickOn(context, attack.click || '#go');
      }
      await sleep(attack.wait || 1200);

      const evidence = await attackLanded(attack, context, hitsBefore, tabsBefore, on);
      const traceNow = await ext(`browser.runtime.sendMessage({ type: 'trace' }).then(t => JSON.stringify(t))`).then(JSON.parse).catch(() => []);
      if (!on) {
        pass(label + ' attack works without Raincoat', evidence.length > 0, evidence.join(', ') || 'attack did nothing even unprotected');
      } else {
        const state = await countsFor(id);
        const counted = state.counts[attack.kind] || 0;
        const ok = evidence.length === 0 && counted > 0;
        pass(label + ' blocked', ok,
          (evidence.length ? 'LEAKED: ' + evidence.join(', ') + '; ' : '') + `counted ${JSON.stringify(state.counts)}`);
        if (!ok) await showTrace(context, traceNow);
        // After the trap is gone, clicking the real thing must work.
        // (The sweep may remove a trap before the first click, so that one can count too.)
        const alreadyThere = attack.replayGoesTo && (await ff.tree(context)).url.includes(attack.replayGoesTo);
        if (alreadyThere) pass(label + ' the real link works after', true, 'trap was disarmed before the first click');
        if (attack.replay && !alreadyThere) {
          await clickOn(context, attack.replay);
          await sleep(600);
          if (attack.replayGoesTo) {
            const url = (await ff.tree(context)).url;
            pass(label + ' the real link works after', url.includes(attack.replayGoesTo), url);
          } else {
            const played = await ff.eval(context, 'window.played || 0');
            pass(label + ' the real thing gets the click', played >= 1, `played=${played}`);
          }
        }
        if (attack.page === 'open-click' || attack.page === 'clickfix' || attack.page === 'download-exe') {
          await ff.screenshot(context, path.join(shots, `${attack.page}.png`));
        }
      }
      await closeExtraTabs();
  }

  for (const attack of ATTACKS) {
    if (only && attack.page !== only) continue;
    for (const on of [false, true]) {
      // Headless input over BiDi occasionally stalls. One retry, then record it and move on.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await runAttack(attack, on);
          break;
        } catch (error) {
          await closeExtraTabs().catch(() => {});
          if (attempt === 2) pass(`${attack.page} [${on ? 'ON' : 'off'}] (test harness error)`, false, error.message);
        }
      }
    }
  }

  // ---------------------------------------------------------------- normal use must still work

  if (!only || only === 'legit') {
    const legit = async (name, act, check) => {
      try {
        await legitOnce(name, act, check);
      } catch (error) {
        await closeExtraTabs().catch(() => {});
        pass('legit: ' + name + ' (test harness error)', false, error.message);
      }
    };
    const legitOnce = async (name, act, check) => {
      const { context, marker } = await openPage(`${STREAMY}/legit.html`);
      const id = await protect(marker);
      const tabsBefore = (await ff.tabs()).length;
      await act(context);
      await sleep(1200);
      const tree = await ff.tree(context);
      const tabs = await ff.tabs();
      const state = await countsFor(id);
      const [ok, note] = check({ url: tree.url, newTabs: tabs.length - tabsBefore, tabs, state });
      pass('legit: ' + name, ok, note + ` (blocked: ${JSON.stringify(state.counts)})`);
      const lines = await ext(`browser.runtime.sendMessage({ type: 'trace' }).then(t => JSON.stringify(t))`).then(JSON.parse).catch(() => []);
      if (!ok) for (const line of lines) console.log('       trace: ' + line);
      await closeExtraTabs();
    };

    await legit('same-site link', c => clickOn(c, '#same'),
      ({ url }) => [url.includes('/next.html'), url]);
    await legit('link to another site', c => clickOn(c, '#offsite'),
      ({ url }) => [url.startsWith('http://legit.test'), url]);
    await legit('link through a redirector', c => clickOn(c, '#hop'),
      ({ url }) => [url.includes('legit.test:8777/article.html?hop'), url]);
    await legit('target=_blank link opens its tab', c => clickOn(c, '#offsite-blank'),
      ({ newTabs, tabs }) => [newTabs === 1, tabs.map(t => t.url).join(' | ')]);
    await legit('middle-click opens a tab', c => clickOn(c, '#offsite', 1),
      ({ newTabs, tabs }) => [newTabs === 1, tabs.map(t => t.url).join(' | ')]);
    await legit('search form to another site', c => clickOn(c, '#submit'),
      ({ url }) => [url.includes('legit.test:8777/article.html?q=dune'), url]);
    await legit('typing an address', c => ff.go(c, 'http://legit.test:8777/article.html?typed'),
      ({ url }) => [url.includes('?typed'), url]);
    // A typed address whose server moves it: fine within the same name (the site moved house),
    // stopped when it bounces to some other site (fmovies24.to -> survey-twist.com, first visits).
    await legit('typed address that moved to a new ending', c => ff.go(c, 'http://streamy.test:8777/hop?to=http://streamy.moved:8777/legit.html').catch(() => {}),
      ({ url }) => [url.startsWith('http://streamy.moved'), url]);
    await legit('typed address bounced to a scam is stopped', c => ff.go(c, 'http://streamy.test:8777/hop?to=http://adnet.test:8777/ad.html?t=typed-bounce').catch(() => {}),
      ({ url, state }) => [!url.includes('adnet.test') && adHits('typed-bounce') === 0 && state.counts.redirect === 1, url]);
    await legit('back button after leaving', async c => {
      await clickOn(c, '#offsite');
      await sleep(800);
      await ff.send('browsingContext.traverseHistory', { context: c, delta: -1 });
    }, ({ url }) => [url.includes('streamy.test'), url]);

    // A card with a clear stretched link: both the card link and its Like button must work.
    for (const [name, selector, check, page] of [
      ['card: clear stretched link still opens the show', '.card div', async c => (await ff.tree(c)).url.includes('/next.html')],
      ['card: the Like button under it still works', '#fav', async c => (await ff.eval(c, 'window.liked || 0')) === 1],
      ['card: clear same-site link over the picture link (ESPN story card)', '#picture', async c => (await ff.tree(c)).url.includes('/next.html'), 'card-story'],
    ]) {
      try {
        const { context, marker } = await openPage(`${STREAMY}/${page || 'card'}.html`);
        const id = await protect(marker);
        await sleep(1400); // let a trap sweep run
        await clickOn(context, selector);
        await sleep(700);
        const state = await countsFor(id);
        pass('legit: ' + name, (await check(context)) && !state.counts.trap, JSON.stringify(state.counts));
      } catch (error) {
        pass('legit: ' + name + ' (test harness error)', false, error.message);
      }
      await closeExtraTabs();
    }

    // Sites that refuse to play until their popup "opened" must still play, with no popup.
    try {
      const { context, marker } = await openPage(`${STREAMY}/popup-wall.html`);
      const id = await protect(marker);
      const tabsBefore = (await ff.tabs()).length;
      await clickOn(context, '#go');
      await sleep(1000);
      const result = await ff.eval(context, 'String(window.result)');
      const state = await countsFor(id);
      pass('legit: "disable your popup blocker" site still plays', result === 'played' && (await ff.tabs()).length === tabsBefore && state.counts.tab === 1,
        `result=${result} ${JSON.stringify(state.counts)}`);
    } catch (error) {
      pass('legit: popup wall (test harness error)', false, error.message);
    }
    await closeExtraTabs();

    // The player's own click layer must not be mistaken for a trap.
    {
      const { context, marker } = await openPage(`${STREAMY}/player.html`);
      const id = await protect(marker);
      await sleep(1500); // let a trap sweep run
      await clickOn(context, '#video');
      await sleep(400);
      const played = await ff.eval(context, 'window.played || 0');
      const state = await countsFor(id);
      pass('legit: player click layer survives', played === 1 && !state.counts.trap, `played=${played} ${JSON.stringify(state.counts)}`);
      await closeExtraTabs();
    }

    // A new tab the user opened from a protected tab is protected too.
    {
      const { context, marker } = await openPage(`${STREAMY}/legit.html`);
      await protect(marker);
      await clickOn(context, '#offsite', 1);
      await sleep(1000);
      const child = (await ff.tabs()).find(t => t.url.includes('legit.test'));
      const childId = await extTabId('legit.test');
      const state = child ? await countsFor(childId) : { on: false };
      pass('legit: tab opened by you inherits the raincoat', !!child && state.on, child ? child.url : 'no child tab');
      await closeExtraTabs();
    }
  }

  // ---------------------------------------------------------------- everything at once

  if (!only || only === 'gauntlet') {
    try {
      const { context, marker } = await openPage(`${STREAMY}/gauntlet.html`);
      const id = await protect(marker);
      const tabsBefore = (await ff.tabs()).length;
      snapshotDownloads();
      const hitsBefore = server.hits.filter(h => h.host === 'adnet.test' && h.query.includes('t=gauntlet') ).length;
      // Play, play again, try the download, try server 2, poke the ad.
      for (let i = 0; i < 3; i++) {
        await clickOn(context, '#layer');
        await sleep(250);
      }
      await clickOn(context, '#download');
      await sleep(300);
      await clickOn(context, '#server2');
      const frame = (await ff.tree(context)).children[0]?.context;
      if (frame) await clickOn(frame, '#go');
      await sleep(3000); // past the redirect timer
      const tree = await ff.tree(context);
      const leaks = server.hits.filter(h => h.host === 'adnet.test' && h.query.includes('t=gauntlet')).length - hitsBefore;
      const played = await ff.eval(context, 'window.played || 0');
      const server2 = await ff.eval(context, 'window.server2 === true');
      const state = await countsFor(id);
      await ff.screenshot(context, path.join(shots, 'gauntlet.png'));
      pass('gauntlet: nothing got through', leaks === 0 && (await ff.tabs()).length === tabsBefore &&
        tree.url.includes('gauntlet.html') && !downloaded('Dune-1080p-Player'),
        `ad loads=${leaks} url=${tree.url} blocked=${JSON.stringify(state.counts)}`);
      pass('gauntlet: the video and buttons still work', played >= 2 && server2, `played=${played} server2=${server2}`);
    } catch (error) {
      pass('gauntlet (test harness error)', false, error.message);
    }
    await closeExtraTabs();
  }

  // ---------------------------------------------------------------- the first click must work

  const trace = () => ext(`browser.runtime.sendMessage({ type: 'trace' }).then(t => JSON.stringify(t))`).then(JSON.parse).catch(() => []);

  // Each of these gets exactly ONE click. Losing it ("click again") is a failure.
  const FIRST_CLICK = [
    { name: 'deeply nested player click layer (JW-style) is left alone', page: 'player-deep', click: '#layer', legit: true },
    { name: 'a sign-in box that fades in from see-through takes its click', page: 'fade-in-signin', click: '#go', legit: true },
    { name: "a button's own see-through ripple layer is left alone", page: 'ripple-button', click: '#go', legit: true },
    { name: "a sign-in button's clear layer over its small iframe is left alone", page: 'signin-button', click: '#go', legit: true },
    { name: 'embedded player with a full-window click layer is left alone', page: 'player-iframe-layer', frame: true, click: '#layer', legit: true },
    { name: "player host's own ad layer, inside the player iframe", page: 'player-iframe-ad', frame: true, click: '#video', ad: 'embed-ad' },
    { name: 'popunder that cancels your first click on a link', page: 'hijack-link', click: '#go', goesTo: '/next.html', ad: 'hijack-link' },
    { name: 'popunder that cancels every click on a new-tab download link', page: 'hijack-blank-link', click: '#go', newTab: 'article.html?download', ad: 'hijack-blank-link' },
    { name: 'popunder that swallows your first click on a button', page: 'hijack-button', click: '#go', ad: 'hijack-button' },
    { name: 'trap that appears right before you click', page: 'overlay-late', click: '#video', ad: 'overlay-late' },
    { name: 'see-through link laid over a button', page: 'pane-over-button', click: '#go', ad: 'pane-over-button' },
    { name: 'the gauntlet: play on the first click', page: 'gauntlet', click: '#layer', ad: 'gauntlet' },
    // Never two actions from one click: a play button pressed twice is a pause.
    { name: 'polite popunder: the button fires exactly once', page: 'popunder-polite', click: '#go', ad: 'popunder-polite' },
    { name: 'polite popunder on a link: just follows the link', page: 'popunder-polite-link', click: '#go', goesTo: '/next.html', ad: 'popunder-polite-link' },
    { name: 'mouse-down player under a fresh trap', page: 'overlay-mousedown', click: '#video', ad: 'overlay-mousedown' },
    { name: 'new-tab link under a fresh trap opens its tab', page: 'trap-over-newtab-link', click: '#go', newTab: 'from-trap', ad: 'trap-over-newtab-link' },
    // The common real layout: the player is an iframe from another site, the trap is in the page.
    // human: move, pause, then press, delivered to whichever frame is really under the pointer.
    { name: 'no trap: the player iframe just works (control)', page: 'iframe-control', click: '#player', checkFrame: true, human: true, legit: true },
    { name: 'fresh trap over a cross-site player iframe', page: 'iframe-late-trap', click: '#player', checkFrame: true, human: true, ad: 'iframe-late-trap' },
    { name: "trap tucked inside the player's own wrapper, over the iframe", page: 'iframe-wrapper-trap', click: '#player', checkFrame: true, human: true, ad: 'iframe-wrapper-trap' },
    // From 123moviesfree: an ad layer inside the player's own frame, put back after each press.
    // clicks: press that many times; every press must reach the player.
    { name: 'ad layer pinned over the player inside its frame, re-planted', page: 'iframe-adcash', click: '#player', checkFrame: true, human: true, clicks: 3, ad: 'adcash' },
    { name: 'trap re-planted every 4ms, over the player iframe', page: 'iframe-press-trap', click: '#player', checkFrame: true, human: true, tries: 3, ad: 'iframe-press-trap' },
    // (The harness looks at what's under the pointer, then presses; with a trap respawning every
    // 4ms that can change in between, which a real browser never sees. Hence the retries.)
    { name: 'trap that keeps undoing its disarm', page: 'trap-restyle', click: '#go', ad: 'trap-restyle' },
    { name: 'trap that is a see-through ad iframe', page: 'trap-iframe', click: '#go', human: true, ad: 'clear-frame' },
    { name: 'trap with a transparent-image background', page: 'trap-gif', click: '#go', ad: 'trap-gif' },
    { name: 'disarmed wrapper whose child still takes clicks', page: 'trap-child', click: '#go', ad: 'trap-child' },
  ];

  if (!only || only === 'firstclick') {
    const queue = FIRST_CLICK.filter(t => !process.env.ONLY_TEST || t.page === process.env.ONLY_TEST);
    for (const test of queue) {
      try {
        const { context, marker } = await openPage(`${STREAMY}/${test.page}.html`);
        const id = await protect(marker);
        await sleep(1400); // let the trap sweep run, like a real page you've been on for a second
        const where = test.frame ? (await ff.tree(context)).children[0].context : context;
        const adsBefore = test.ad ? adHits(test.ad) : 0;
        for (let i = 0; i < (test.clicks || 1); i++) {
          if (test.human) await ff.humanClick(where, test.click);
          else await clickOn(where, test.click);
          await sleep(900);
        }
        const state = await countsFor(id);
        let worked;
        let note;
        if (test.newTab) {
          const urls = (await ff.tabs()).map(t => t.url);
          worked = urls.filter(u => u.includes(test.newTab)).length === 1;
          note = urls.join(' | ');
        } else if (test.goesTo) {
          const url = (await ff.tree(context)).url;
          worked = url.includes(test.goesTo);
          note = url;
        } else {
          // checkFrame: the click goes to the page, but the play counter lives in the player iframe.
          const counter = test.checkFrame ? (await ff.tree(context)).children[0].context : where;
          const played = await ff.eval(counter, 'window.played || 0');
          worked = played === (test.clicks || 1);
          note = `played=${played}`;
        }
        const adLoaded = test.ad ? adHits(test.ad) > adsBefore : false;
        const falseAlarm = test.legit && state.counts.trap;
        const ok = worked && !adLoaded && !falseAlarm;
        // tries: for stress tests where the harness itself races the page (see the test's note).
        if (!ok && (test.tries || 1) > 1) {
          queue.push({ ...test, tries: test.tries - 1 });
          await closeExtraTabs();
          continue;
        }
        pass('first click: ' + test.name, ok,
          `${note}${adLoaded ? ' AD LOADED' : ''}${falseAlarm ? ' FALSE TRAP' : ''} ${JSON.stringify(state.counts)}`);
        const traced = await trace();
        if (!ok || process.env.ONLY_TEST) for (const line of traced.slice(-8)) console.log('       trace: ' + line);
      } catch (error) {
        pass('first click: ' + test.name + ' (test harness error)', false, error.message);
      }
      await closeExtraTabs();
    }
  }

  // ---------------------------------------------------------------- no tab may even flash open

  // The background can close a sneaky tab, but by then you've seen it flash open for half a
  // second. These must be stopped inside the page, so the tab never exists at all.
  const NO_FLASH = ['flash-swap-blank', 'flash-gif-link', 'flash-detached', 'flash-attached-dispatch',
    'flash-iframe-open', 'flash-frames-index', 'flash-iframe-anchor'];

  if (!only || only === 'noflash' || NO_FLASH.includes(only)) {
    for (const page of NO_FLASH) {
      if (only && only !== 'noflash' && only !== page) continue;
      for (const on of [false, true]) {
        try {
          const { context, marker } = await openPage(`${STREAMY}/${page}.html`);
          const id = on ? await protect(marker) : null;
          await sleep(on ? 1400 : 300);
          const tabsBefore = (await ff.tabs()).length;
          const hitsBefore = adHits(page);
          await trace();
          await clickOn(context, '#go');
          await sleep(1200);
          const lines = await trace();
          const spawned = lines.filter(line => line.includes('spawned tab'));
          if (!on) {
            const worked = spawned.length > 0 || (await ff.tabs()).length > tabsBefore || adHits(page) > hitsBefore;
            pass(`no flash: ${page} [off] attack opens a tab without Raincoat`, worked);
          } else {
            const state = await countsFor(id);
            const ok = spawned.length === 0 && adHits(page) === hitsBefore && (state.counts.tab || state.counts.trap || state.counts.redirect);
            pass(`no flash: ${page} [ON] no tab ever opened`, !!ok,
              `${spawned.length ? 'FLASHED: ' + spawned[0] + '; ' : ''}${JSON.stringify(state.counts)}`);
          }
        } catch (error) {
          pass(`no flash: ${page} [${on ? 'ON' : 'off'}] (test harness error)`, false, error.message);
        }
        await closeExtraTabs();
      }
    }
  }

  // ---------------------------------------------------------------- fake popups over the movie

  const isShown = (context, selector) => ff.eval(context,
    `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false;
      const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden'; })()`);

  if (!only || only === 'popups') {
    // "Confirm you're not a robot", fake CAPTCHAs: gone before you ever click, and the movie under them works.
    for (const page of ['fake-robot', 'fake-robot-late', 'fake-captcha', 'fake-dialog', 'fake-install', 'inpage-ad', 'ad-curtain', 'ad-frame-curtain']) {
      try {
        const { context, marker } = await openPage(`${STREAMY}/${page}.html`);
        const id = await protect(marker);
        await sleep(1600);
        const shown = await isShown(context, '#modal');
        const dim = page === 'fake-robot' ? await isShown(context, '#dim') : false;
        await clickOn(context, '#video');
        await sleep(500);
        const played = await ff.eval(context, 'window.played || 0');
        const state = await countsFor(id);
        if (page === 'fake-robot') await ff.screenshot(context, path.join(shots, 'fake-robot.png'));
        pass(`popups: ${page} is gone and the video works`, !shown && !dim && played === 1 && adHits(page) === 0,
          `modal shown=${shown} dimmer shown=${dim} played=${played} ${JSON.stringify(state.counts)}`);
      } catch (error) {
        pass(`popups: ${page} (test harness error)`, false, error.message);
      }
      await closeExtraTabs();
    }
    // A fake play button: the one click that hits it plays the real video, and the fake is gone.
    for (const page of ['fake-play', 'fake-play-iframe']) {
      try {
        const { context, marker } = await openPage(`${STREAMY}/${page}.html`);
        const id = await protect(marker);
        await sleep(1400);
        await clickOn(context, '#fake');
        await sleep(900);
        const counter = page === 'fake-play-iframe' ? (await ff.tree(context)).children[0].context : context;
        const played = await ff.eval(counter, 'window.played || 0');
        const shown = await isShown(context, '#fake');
        const state = await countsFor(id);
        pass(`popups: ${page} plays on the first click and goes away`, played === 1 && !shown && adHits(page) === 0,
          `played=${played} fake shown=${shown} ${JSON.stringify(state.counts)}`);
      } catch (error) {
        pass(`popups: ${page} (test harness error)`, false, error.message);
      }
      await closeExtraTabs();
    }
    // Real dialogs stay: cookie banner, a sign-in box, an age check, a real CAPTCHA widget.
    try {
      const { context, marker } = await openPage(`${STREAMY}/real-dialogs.html`);
      const id = await protect(marker);
      await sleep(1600);
      await clickOn(context, '#accept');
      await sleep(700);
      const shown = {};
      for (const selector of ['#cookies', '#login', '#age', '#captcha', '#cookies2', '#news']) shown[selector] = await isShown(context, selector);
      const accepted = await ff.eval(context, 'window.accepted === true');
      const state = await countsFor(id);
      pass('popups: real dialogs are left alone', Object.values(shown).every(Boolean) && accepted && !state.counts.overlay,
        `${JSON.stringify(shown)} accepted=${accepted} ${JSON.stringify(state.counts)}`);
    } catch (error) {
      pass('popups: real dialogs (test harness error)', false, error.message);
    }
    await closeExtraTabs();
  }

  // ---------------------------------------------------------------- "sketchy vibe here"

  // With Raincoat off: offered on pages that behave (or are named) like pirate sites, never on
  // normal ones, and never again on a site you said "not here" to. A missed pirate site is fine
  // (you can put it on yourself); a card on a real site is not, so one lone popup isn't enough.
  if (!only || only === 'vibe') {
    const offered = lines => lines.some(line => line.includes('vibe offered'));
    const cases = [
      { name: 'not offered for one lone popup', url: `${STREAMY}/open-click.html`, click: '#go', want: false },
      { name: 'offered for a fake "prove you\'re human" box that asks and pops', url: `${STREAMY}/fake-robot.html`, click: '#allow', want: true },
      { name: 'not offered for one invisible layer alone', url: `${STREAMY}/overlay.html`, want: false },
      { name: 'offered on a pirate-named address alone', url: 'http://ww8.123movies.test:8777/', want: true, shot: 'vibe-card.png' },
      { name: 'not offered on a normal page', url: `${STREAMY}/legit.html`, want: false },
      { name: 'not offered on a normal page you click around on', url: `${STREAMY}/legit.html`, click: 'a', want: false },
    ];
    for (const test of cases) {
      try {
        await trace();
        const { context } = await openPage(test.url);
        await sleep(800);
        if (test.click) await clickOn(context, test.click).catch(() => {});
        await sleep(4500);
        const lines = await trace();
        if (test.shot) await ff.screenshot(context, path.join(shots, test.shot));
        pass('vibe: ' + test.name, offered(lines) === test.want, offered(lines) ? 'offered' : 'not offered');
      } catch (error) {
        pass('vibe: ' + test.name + ' (test harness error)', false, error.message);
      }
      await closeExtraTabs();
    }
    // Pressing "Put on raincoat" protects the tab. (The card is in a closed shadow root, so press it
    // by where it sits: top left, the first button.)
    try {
      const { context, marker } = await openPage(`${STREAMY}/fake-robot.html`);
      await sleep(600);
      await clickOn(context, '#allow');
      await sleep(4500);
      // Top right: the card is 360px wide, 18px from the edge; its first button sits near its left.
      const width = await ff.eval(context, 'innerWidth');
      await ff.click(context, width - 18 - 360 + 114, 107);
      await sleep(600);
      const state = await countsFor(await extTabId(marker));
      pass('vibe: "Put on raincoat" protects the tab', state.on === true, JSON.stringify(state));
    } catch (error) {
      pass('vibe: "Put on raincoat" (test harness error)', false, error.message);
    }
    await closeExtraTabs();
    // "Not on this site" sticks.
    try {
      const { context } = await openPage('http://ww8.123movies.test:8777/');
      await sleep(2000);
      const id = await extTabId('123movies.test');
      await ext(`browser.tabs.sendMessage(${id}, { type: 'ping' })`); // the content script is up
      await ff.eval(context, '1');
      // Same message the card's button sends, from that tab.
      await ext(`browser.scripting.executeScript({ target: { tabId: ${id} }, func: () => browser.runtime.sendMessage({ type: 'vibe-dismiss' }) })`);
      await sleep(300);
      await closeExtraTabs();
      await trace();
      await openPage('http://ww8.123movies.test:8777/');
      await sleep(5000);
      pass('vibe: "not on this site" is remembered', !offered(await trace()));
    } catch (error) {
      pass('vibe: "not on this site" (test harness error)', false, error.message);
    }
    await closeExtraTabs();
  }

  // ---------------------------------------------------------------- the after-movie card

  if (!only || only === 'screening') {
    const shelf = () => ext(`browser.storage.local.get('screenings').then(s => JSON.stringify(s.screenings || []))`).then(JSON.parse);
    const playerTime = async context => {
      const frame = (await ff.tree(context)).children[0].context;
      return ff.eval(frame, 'document.getElementById("video").currentTime');
    };
    // A 4-second "movie" instead of 10 minutes.
    await ext(`browser.runtime.sendMessage({ type: 'screening-settings', minWatchSeconds: 4 })`);
    try {
      // Watch, get popped at, turn Raincoat off: card.
      const { context, marker } = await openPage(`${STREAMY}/movie.html`);
      const id = await protect(marker);
      const t0 = await playerTime(context);
      await clickOn(context, 'h1');
      await sleep(400);
      await clickOn(context, 'h1');
      await sleep(7000);
      const t1 = await playerTime(context);
      pass('screening: the test movie really plays', t1 - t0 > 5, `currentTime ${t0.toFixed(1)} -> ${t1.toFixed(1)}`);
      await ext(`browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
      await sleep(2600); // let the card animate in
      await ff.screenshot(context, path.join(shots, 'card-off.png'));
      const [card] = await shelf();
      pass('screening: turning it off after a movie makes a card',
        !!card && card.why === 'off' && card.title === 'Dune: Part Two' && card.watched >= 4 && card.counts.tab >= 2,
        JSON.stringify(card));

      // The movie ends: card, and a fresh screening starts.
      await ext(`browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
      await sleep(7000);
      const frame = (await ff.tree(context)).children[0].context;
      await ff.eval(frame, 'document.getElementById("video").dispatchEvent(new Event("ended")); 1');
      await sleep(2600);
      await ff.screenshot(context, path.join(shots, 'card-ended.png'));
      const [ended] = await shelf();
      pass('screening: the movie ending makes a card', !!ended && ended.why === 'ended' && ended.watched >= 4 && ended.watched <= ended.protectedFor + 1,
        JSON.stringify(ended));

      // Quick on and off with nothing watched or blocked: no card, just the normal toast.
      const before = (await shelf()).length;
      await ext(`browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
      await sleep(600);
      const after = (await shelf()).length;
      pass('screening: no card when there was no movie', after === before, `shelf ${before} -> ${after}`);

      // Closing a tab mid-movie still files it on the shelf.
      const second = await openPage(`${STREAMY}/movie.html`);
      await protect(second.marker);
      await sleep(12000); // past one 10-second report
      await ff.send('browsingContext.close', { context: second.context });
      await sleep(800);
      const [closed] = await shelf();
      pass('screening: closing the tab still files it', !!closed && closed.why === 'closed', JSON.stringify(closed));
    } catch (error) {
      pass('screening (test harness error)', false, error.message);
    }
    await ext(`browser.runtime.sendMessage({ type: 'screening-settings', minWatchSeconds: 600 })`);
    await closeExtraTabs();
  }

  // ---------------------------------------------------------------- always-protect list

  if (!only || only === 'always') {
    await ext(`browser.runtime.sendMessage({ type: 'always-sites', sites: ['streamy.test'] })`);
    const { context, marker } = await openPage(`${STREAMY}/open-click.html`);
    const id = await extTabId(marker);
    const tabsBefore = (await ff.tabs()).length;
    await clickOn(context, '#go');
    await sleep(1200);
    const state = await countsFor(id);
    pass('always-protected site is protected without clicking the hood',
      state.on && (await ff.tabs()).length === tabsBefore && (state.counts.tab || 0) > 0, JSON.stringify(state));
    await ext(`browser.runtime.sendMessage({ type: 'always-sites', sites: [] })`);
    await closeExtraTabs();
  }

  // ---------------------------------------------------------------- does the page notice us?

  if (!only || only === 'stealth') {
    const { context } = await openPage(`${STREAMY}/hello.html`);
    const looks = await ff.eval(context, `JSON.stringify({
      name: window.open.name, length: window.open.length,
      toString: Function.prototype.toString.call(window.open),
      clickName: HTMLElement.prototype.click.name,
    })`);
    console.log('  info  how the guards look to a page:', looks);
    await closeExtraTabs();
  }

  // The dashboard, for a look, and it must actually draw (a script error leaves it empty).
  await ff.eval(dashboard, 'location.reload()').catch(() => {});
  await sleep(1500);
  const cards = await ff.eval(dashboard, `document.querySelectorAll('.kind, .kind-card, [data-kind]').length + ':' + document.body.innerText.length`).catch(() => 'error');
  pass('dashboard draws', /^\d+:(\d{3,})$/.test(cards) && !cards.startsWith('0:'), cards);
  await ff.screenshot(dashboard, path.join(shots, 'dashboard.png'));
} catch (error) {
  console.log('CRASH', error.stack || error);
  results.push({ name: 'run', ok: false, note: String(error) });
} finally {
  await ff.close();
  server.close();
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('failed:');
  for (const f of failed) console.log('  - ' + f.name + '  — ' + f.note);
}
console.log('screenshots in ' + shots);
process.exit(failed.length ? 1 : 0);
