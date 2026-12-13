// Re-read every crawled page with the current looks.js, without visiting any site again.
//
//   node tests/replay.mjs <scratch folder> <data folder> [--check]
//
// For each <data>/pages/<host>.html.gz saved by tests/collect.mjs, parses the HTML into an inert
// document (no scripts run, nothing loads) inside a headless Firefox, with <base> set to the
// page's real address so links resolve the same, and runs readLooks / readTokens / addNetwork on
// it. The network part comes from the saved request list. Writes <data>/replayed.jsonl, the same
// shape as the crawl rows, so tests/train.mjs can train on it (point train.mjs at that file).
//
// --check compares replayed numbers with the ones read live during the crawl and prints how far
// apart they are, feature by feature. A saved page is a snapshot, so a few drift (text that a
// script swapped in later, frames that never got an src); big gaps mean looks.js reads something
// a snapshot doesn't keep.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { launchFirefox } from './firefox.mjs';

const [scratch, dataDir, flag] = process.argv.slice(2);
const pagesDir = path.join(dataDir, 'pages');
const extension = path.resolve(import.meta.dirname, '..', 'extension');
const code = ['site.js', 'looks.js'].map(file => fs.readFileSync(path.join(extension, file), 'utf8')).join('\n');

const ff = await launchFirefox(path.join(scratch, 'firefox-replay'), 9360);
const out = [];
try {
  const context = await ff.newTab();
  // A plain page to work in; the readers are defined on it once.
  await ff.go(context, 'about:blank');
  await ff.eval(context, `(0, eval)(${JSON.stringify(code.replace(/'use strict';/g, ''))}); 'ok'`);
  const names = fs.readdirSync(pagesDir).filter(name => name.endsWith('.json'));
  for (const name of names) {
    const meta = JSON.parse(fs.readFileSync(path.join(pagesDir, name), 'utf8'));
    const htmlFile = path.join(pagesDir, name.replace(/\.json$/, '.html.gz'));
    if (!fs.existsSync(htmlFile)) continue;
    const html = zlib.gunzipSync(fs.readFileSync(htmlFile)).toString('utf8');
    const url = meta.finalUrl && meta.finalUrl.startsWith('http') ? meta.finalUrl : meta.url;
    // What the page had contacted by the time it was read: requests from before the click.
    const before = (meta.requests || []).filter(r => meta.clickAt === undefined || r.at === undefined || r.at < meta.clickAt);
    const contacted = [...new Set(before.map(r => r.url).filter(u => /^https?:/.test(u)))];
    const result = await ff.eval(context, `(() => {
      const html = ${JSON.stringify(html)};
      const url = ${JSON.stringify(url)};
      const doc = new DOMParser().parseFromString('<base href="' + url.replace(/"/g, '%22') + '">' + html, 'text/html');
      const looks = readLooks(doc, url);
      const tokens = readTokens(doc, url);
      addNetwork(looks, tokens, [...new Set(${JSON.stringify(contacted)}.map(siteOf))], url);
      return JSON.stringify({ looks, tokens });
    })()`).then(JSON.parse).catch(error => ({ error: error.message }));
    if (result.error) {
      console.log('failed', meta.url, result.error.slice(0, 120));
      continue;
    }
    out.push({ url: meta.url, label: meta.label, source: meta.source, finalUrl: meta.finalUrl, blocked: meta.blocked, looks: result.looks, tokens: result.tokens, live: meta.looks });
  }
} finally {
  await ff.close();
}

fs.writeFileSync(path.join(dataDir, 'replayed.jsonl'), out.map(({ live, ...row }) => JSON.stringify(row)).join('\n') + '\n');
console.log(`replayed ${out.length} pages into ${path.join(dataDir, 'replayed.jsonl')}`);

if (flag === '--check') {
  const both = out.filter(row => row.live);
  console.log(`\nlive vs replayed, over ${both.length} pages (mean absolute gap, worst page):`);
  for (const name of Object.keys(both[0]?.looks || {})) {
    const gaps = both.map(row => Math.abs((row.looks[name] || 0) - (row.live[name] || 0)));
    const worst = gaps.indexOf(Math.max(...gaps));
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    console.log(`  ${name.padEnd(17)} ${mean.toFixed(3)}  ${gaps[worst] > 0.05 ? both[worst].url + ' ' + gaps[worst].toFixed(2) : ''}`);
  }
}
