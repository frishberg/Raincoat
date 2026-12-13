// Screenshot a page in the headless test Firefox, with Raincoat installed.
//
//   node tests/shoot.mjs <scratch folder> <out.png> <url> [width] [height] [--protect] [--click=selector]
//
// <url> can be a fake-site page (http://streamy.test:8777/...) or "dashboard".

import path from 'node:path';
import { launchFirefox, EXTENSION_UUID } from './firefox.mjs';
import { startServer } from './server.mjs';

const [scratch, out, target, width = '1366', height = '768', ...flags] = process.argv.slice(2);
const protect = flags.includes('--protect');
const click = flags.find(f => f.startsWith('--click='))?.slice(8);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const server = await startServer();
const ff = await launchFirefox(path.resolve(scratch));
try {
  await ff.send('webExtension.install', { extensionData: { type: 'path', path: path.resolve(import.meta.dirname, '..', 'extension') } });
  await sleep(1500);
  const dashboard = (await ff.tabs()).find(tab => tab.url.startsWith('moz-extension://')).context;
  let context = dashboard;
  if (target !== 'dashboard') {
    context = await ff.newTab();
    await ff.go(context, target);
  }
  // Extension pages can't be resized over BiDi; they get a full-page shot instead.
  if (target !== 'dashboard') {
    await ff.send('browsingContext.setViewport', { context, viewport: { width: Number(width), height: Number(height) } });
  }
  if (protect) {
    const id = await ff.eval(dashboard, `browser.tabs.query({}).then(tabs => tabs.find(t => t.url.startsWith(${JSON.stringify(target)})).id)`);
    await ff.eval(dashboard, `browser.runtime.sendMessage({ type: 'toggle-tab', tabId: ${id} })`);
    await sleep(400);
  }
  if (click) {
    await ff.clickSelector(context, click);
    await sleep(300);
  }
  await sleep(target === 'dashboard' ? 1200 : 700);
  await ff.screenshot(context, path.resolve(out), target === 'dashboard');
  console.log('saved', path.resolve(out));
} catch (error) {
  console.log('ERR', error.message);
} finally {
  await ff.close();
  server.close();
}
