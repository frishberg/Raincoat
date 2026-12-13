// Collect training data for the "suspicious aura" model.
//
//   node tests/collect.mjs <scratch folder> <sites.txt> <data folder> [port]
//
// sites.txt has one "label url [source]" per line (label 1 = sketchy-list, 0 = normal; source is
// which list it came from, kept on the row). Raincoat-Parent/training/queue.txt is one. Each site loads in
// the same muted, headless Firefox the tests use, with Raincoat already on for it (so popups, new
// tabs and downloads are blocked, and no ad page ever loads), then gets one click in the middle.
//
// Everything is kept, so no site ever needs a second visit:
//   <data>/data-<port>.jsonl     one line per site: what looks.js read live, the tokens, what
//                                Raincoat blocked. These are the training rows.
//   <data>/pages/<host>.html.gz  the page's HTML after its scripts ran. tests/replay.mjs re-reads
//                                these with a newer looks.js, so a new input never needs a re-crawl.
//   <data>/pages/<host>.json     the row above plus every request the page made (full URLs)
// Sites already in any data*.jsonl are skipped, so crashed or parallel runs never repeat a site.
// Several can run at once, each on its own port: the crawl mostly waits on the network, so five
// browsers side by side are about five times as fast.
//
// The label that counts isn't the list's, it's the site's own behaviour: train.mjs keeps a
// piracy-list site as sketchy only if Raincoat had to block something on it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';
import { launchFirefox } from './firefox.mjs';

// The extension's own site key (example.co.uk for a.b.example.co.uk), so "always protect" matches.
const siteJs = { URL };
vm.createContext(siteJs);
vm.runInContext(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension', 'site.js'), 'utf8') + '\nthis.siteOf = siteOf;', siteJs);

const [scratch, listFile, dataDir, port = '9333'] = process.argv.slice(2);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const within = (ms, promise) => Promise.race([promise, sleep(ms).then(() => { throw new Error('timed out'); })]);
const pagesDir = path.join(dataDir, 'pages');
fs.mkdirSync(pagesDir, { recursive: true });
const outFile = path.join(dataDir, `data-${port}.jsonl`);
const fileName = url => new URL(url).hostname.replace(/[^a-z0-9.-]/gi, '_');

const done = new Set(fs.readdirSync(dataDir).filter(name => /^data.*\.jsonl$/.test(name))
  .flatMap(name => fs.readFileSync(path.join(dataDir, name), 'utf8').split('\n').filter(Boolean))
  .flatMap(line => { try { return [JSON.parse(line).url]; } catch { return []; } }));
const sites = fs.readFileSync(listFile, 'utf8').split('\n').map(line => line.trim()).filter(Boolean)
  .map(line => line.split(' '))
  .map(([label, url, source = '']) => ({ label: Number(label), url, source }))
  .filter(site => !done.has(site.url));
console.log(`${sites.length} sites to visit`);
if (!sites.length) process.exit(0);

const ff = await launchFirefox(path.join(scratch, 'firefox-' + port), Number(port));
try {
  await ff.send('webExtension.install', { extensionData: { type: 'path', path: path.resolve(import.meta.dirname, '..', 'extension') } });
  await sleep(1500);
  const dashboard = (await ff.tabs()).find(tab => tab.url.startsWith('moz-extension://')).context;
  const ext = expression => ff.eval(dashboard, expression);
  await ff.hideAutomation();

  // Every request any page makes. One site at a time per browser, so it all belongs to that site.
  let requests = [], visitStart = 0;
  await ff.send('session.subscribe', { events: ['network.beforeRequestSent'] });
  ff.on(message => {
    if (message.method !== 'network.beforeRequestSent' || requests.length >= 2000) return;
    const { request, initiator } = message.params;
    if (request.url.startsWith('moz-extension:')) return;
    requests.push({ url: request.url.slice(0, 400), by: (initiator && initiator.type) || '', type: request.destination || '', at: Date.now() - visitStart });
  });

  // Raincoat on for every site in the batch before any of them loads.
  const all = [...new Set(sites.map(site => siteJs.siteOf(site.url)))];
  await ext(`browser.runtime.sendMessage({ type: 'always-sites', sites: ${JSON.stringify(all)} })`);

  for (const site of sites) {
    const started = Date.now();
    requests = [];
    visitStart = started;
    const context = await ff.newTab();
    let row = { url: site.url, label: site.label, source: site.source, looks: null };
    let html = '';
    try {
      let navError = null;
      await within(15000, ff.go(context, site.url)).catch(err => { navError = err; });
      if (navError && navError.message !== 'timed out') {
        row.error = navError.message;
      } else {
        // looks.js reads the page about 4 seconds after it starts, in idle time. A busy page may
        // not give it an idle moment until the 10-second fallback, so wait up to 18 seconds
        // (shorter if navigation already used 15 seconds).
        const maxPolls = navError ? 8 : 24;
        for (let i = 0; i < maxPolls && !row.looks; i++) {
          await sleep(750);
          const ids = await ext(`browser.tabs.query({}).then(tabs => JSON.stringify(tabs.filter(t => !t.url.startsWith('moz-extension')).map(t => t.id)))`).then(JSON.parse);
          for (const id of ids) {
            const seen = await ext(`browser.runtime.sendMessage({ type: 'looks-of', tabId: ${id} }).then(r => JSON.stringify(r))`).then(JSON.parse);
            if (seen) row = { ...row, finalUrl: seen.url, looks: seen.looks, tokens: seen.tokens, tabId: id };
          }
        }
        if (row.looks) {
          // The page as it stands, before the click changes anything.
          html = await within(8000, ff.eval(context, 'document.documentElement.outerHTML.slice(0, 3000000)')).catch(() => '');
          // One click in the middle, like someone reaching for play. Raincoat is on, so whatever it
          // sets off is blocked; what was blocked is how we know the site attacks.
          row.clickAt = Date.now() - started;  // ms after the visit began; requests carry the same clock
          await within(5000, ff.clickThrough(context, 640, 360)).catch(() => {});
          await sleep(2500);
          // RAINCOAT_CLICKS=3 adds a click near the top of the player and one lower left, for
          // sites that only attack on a second click.
          for (const [x, y] of [[640, 300], [420, 520]].slice(0, Number(process.env.RAINCOAT_CLICKS || 1) - 1)) {
            await within(5000, ff.clickThrough(context, x, y)).catch(() => {});
            await sleep(2000);
          }
          if (row.tabId !== undefined) {
            row.blocked = await ext(`browser.runtime.sendMessage({ type: 'tab-state', tabId: ${row.tabId} }).then(s => JSON.stringify(s && s.counts))`).then(JSON.parse).catch(() => null);
          }
        }
      }
    } catch (error) {
      row.error = error.message;
    }
    row.crawledAt = new Date().toISOString();
    row.hasHtml = html.length > 0;
    const name = fileName(site.url);
    if (html) fs.writeFileSync(path.join(pagesDir, name + '.html.gz'), zlib.gzipSync(html));
    fs.writeFileSync(path.join(pagesDir, name + '.json'), JSON.stringify({ ...row, requests }));
    fs.appendFileSync(outFile, JSON.stringify(row) + '\n');
    console.log(`${row.looks ? 'ok  ' : 'dead'} ${site.label} ${site.url} (${((Date.now() - started) / 1000).toFixed(1)}s, ${requests.length} requests, ${(html.length / 1024).toFixed(0)} KB)`);
    // Close every page tab, including anything that slipped out.
    for (const tab of await ff.tabs()) {
      if (!tab.url.startsWith('moz-extension://')) await within(5000, ff.send('browsingContext.close', { context: tab.context })).catch(() => {});
    }
  }
} finally {
  await ff.close();
}
