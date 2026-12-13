// Try Raincoat on a real site, in the same throwaway headless Firefox the tests use.
//
//   node tests/live.mjs <scratch folder> <url> [off]
//
// Opens the page, turns Raincoat on (unless "off"), waits, screenshots, then clicks the middle of
// the biggest video or iframe three times the way a person would, screenshotting after each.
// Prints every tab that opened and everything Raincoat blocked.
import fs from 'node:fs';
import path from 'node:path';
import { launchFirefox } from './firefox.mjs';

const [scratch, url, mode] = process.argv.slice(2);
const protect = mode !== 'off';
const shots = path.join(scratch, 'live');
fs.mkdirSync(shots, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const ff = await launchFirefox(path.join(scratch, 'firefox'));
try {
  await ff.send('webExtension.install', { extensionData: { type: 'path', path: path.resolve(import.meta.dirname, '..', 'extension') } });
  await sleep(1500);
  const dashboard = (await ff.tabs()).find(tab => tab.url.startsWith('moz-extension://')).context;
  const ext = expression => ff.eval(dashboard, expression);
  const trace = () => ext(`browser.runtime.sendMessage({ type: 'trace' }).then(t => JSON.stringify(t))`).then(JSON.parse).catch(() => []);

  await ff.hideAutomation();
  const context = await ff.newTab();
  if (protect) {
    // Protect the tab before the site loads, the way "always protect" would.
    const host = new URL(url).hostname;
    await ext(`browser.runtime.sendMessage({ type: 'always-sites', sites: [${JSON.stringify(host.split('.').slice(-2).join('.'))}] })`);
  }
  await ff.go(context, url).catch(error => console.log('load:', error.message));
  await sleep(6000);
  const label = protect ? 'on' : 'off';
  await ff.screenshot(context, path.join(shots, `${label}-0-loaded.png`)).catch(() => console.log('(screenshot timed out)'));

  const tabsAtStart = (await ff.tabs()).length;
  for (let i = 1; i <= 3; i++) {
    // The biggest video or iframe on the page, or the middle of the screen.
    const target = await ff.eval(context, `(() => {
      let best = null, area = 0;
      for (const el of document.querySelectorAll('video, iframe')) {
        const r = el.getBoundingClientRect();
        if (r.width * r.height > area && r.top >= 0 && r.top < innerHeight) { best = r; area = r.width * r.height; }
      }
      const r = best || { left: innerWidth / 2 - 1, top: innerHeight / 2 - 1, width: 2, height: 2 };
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, what: best ? 'player' : 'middle' });
    })()`).then(JSON.parse).catch(() => ({ x: 640, y: 360, what: 'middle' }));
    await ff.move(context, target.x, target.y);
    await sleep(200);
    await ff.clickThrough(context, target.x, target.y).catch(error => console.log('click:', error.message));
    await sleep(3000);
    const tabs = await ff.tabs();
    console.log(`click ${i} on the ${target.what} at ${Math.round(target.x)},${Math.round(target.y)}: ${tabs.length - tabsAtStart} extra tab(s) open; this tab at ${(await ff.tree(context).catch(() => ({ url: '?' }))).url}`);
    await ff.screenshot(context, path.join(shots, `${label}-${i}-click.png`)).catch(() => {});
  }

  console.log('\ntabs now:');
  for (const tab of await ff.tabs()) console.log('  ' + tab.url.slice(0, 120));
  if (protect) {
    const id = await ext(`browser.tabs.query({}).then(tabs => (tabs.find(t => t.url.includes(${JSON.stringify(new URL(url).hostname)})) || {}).id ?? null)`);
    console.log('\nblocked:', await ext(`browser.runtime.sendMessage({ type: 'tab-state', tabId: ${id} }).then(s => JSON.stringify(s.counts))`));
  }
  console.log('\ntrace:');
  for (const line of await trace()) console.log('  ' + line.slice(0, 200));
} finally {
  await ff.close();
}
