#!/usr/bin/env node
// Builds Raincoat for Firefox MV3 and Chromium MV3 (Chrome, Edge, Brave, Opera, Arc, Vivaldi)
// from the single shared codebase in extension/.
//
//   node build.mjs
//
// Outputs:
//   dist/firefox/                unpacked Firefox MV3 extension
//   dist/chrome/                 unpacked Chromium MV3 extension (Chrome + Edge)
//   dist/raincoat-firefox.zip    ready for addons.mozilla.org
//   dist/raincoat-chrome-edge.zip ready for Chrome Web Store & Microsoft Edge Add-ons
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = import.meta.dirname;
const SRC = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');
const FF_OUT = path.join(DIST, 'firefox');
const CH_OUT = path.join(DIST, 'chrome');

const CHROME_ONLY = new Set(['sw.js', 'main-world.js']);

function copyDir(src, dst, skip = new Set()) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function makeChromeManifest(ff) {
  const m = structuredClone(ff);
  delete m.browser_specific_settings;
  m.minimum_chrome_version = '128';
  m.permissions = [
    'tabs',
    'webNavigation',
    'webRequest',
    'declarativeNetRequest',
    'downloads',
    'scripting',
    'storage',
    'contextMenus',
  ];
  m.background = { service_worker: 'sw.js' };
  m.action = {
    default_icon: {
      '32': 'icons/off-32.png',
      '64': 'icons/off-64.png',
    },
    default_title: ff.action.default_title,
  };
  m.content_scripts = [
    {
      matches: ['<all_urls>'],
      js: ['main-world.js'],
      run_at: 'document_start',
      all_frames: true,
      match_about_blank: true,
      world: 'MAIN',
    },
    {
      matches: ['<all_urls>'],
      js: ['compat.js', 'site.js', 'looks.js', 'content.js'],
      run_at: 'document_start',
      all_frames: true,
      match_about_blank: true,
    },
  ];
  return m;
}

function zipDir(dir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: dir });
}

fs.rmSync(DIST, { recursive: true, force: true });
const ffManifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));

copyDir(SRC, FF_OUT, CHROME_ONLY);
copyDir(SRC, CH_OUT);
fs.writeFileSync(path.join(CH_OUT, 'manifest.json'), JSON.stringify(makeChromeManifest(ffManifest), null, 2) + '\n');

zipDir(FF_OUT, path.join(DIST, 'raincoat-firefox.zip'));
zipDir(CH_OUT, path.join(DIST, 'raincoat-chrome-edge.zip'));

const kb = p => (fs.statSync(p).size / 1024).toFixed(1) + ' KB';
console.log(`Built Firefox:       dist/firefox/ (${kb(path.join(DIST, 'raincoat-firefox.zip'))})`);
console.log(`Built Chrome / Edge: dist/chrome/  (${kb(path.join(DIST, 'raincoat-chrome-edge.zip'))})`);
