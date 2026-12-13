'use strict';
// The dashboard: today as a weather report on top, then every site as a row of drops.

const KINDS = ['tab', 'redirect', 'trap', 'overlay', 'download', 'clickfix', 'clipboard', 'notification'];
const LABEL = {
  tab: 'New tabs closed', redirect: 'Redirects stopped', trap: 'Invisible traps', overlay: 'Popup ads removed',
  download: 'Downloads blocked', clickfix: 'Hack attempts', clipboard: 'Clipboard writes', notification: 'Notification asks',
};
const SHORT = {
  tab: 'new tabs', redirect: 'redirects', trap: 'traps', overlay: 'popup ads',
  download: 'downloads', clickfix: 'hacks', clipboard: 'clipboard', notification: 'notifications',
};
const VERB = {
  tab: 'Closed a new tab on', redirect: 'Stopped a redirect on', trap: 'Disarmed a trap on', overlay: 'Removed a fake popup on',
  download: 'Blocked a download on', clickfix: 'Stopped a clipboard hack on', clipboard: 'Blocked a clipboard write on',
  notification: 'Refused notifications on',
};
const MIN = 60000, DAY = 864e5;

let data = {};          // everything from storage
let filter = 'all';     // which kind the site rows count
let firstDraw = true;

// ---------------------------------------------------------------- small helpers

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function sum(counts) { return Object.values(counts || {}).reduce((a, b) => a + b, 0); }
function plural(n, one, many) { return n === 1 ? one : many; }
function clock(at) { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function date(at, opts = { month: 'short', day: 'numeric' }) { return new Date(at).toLocaleDateString([], opts); }
// "9:20 PM" today, "Tue 9:20 PM" this week, "Nov 19" before that
function when(at) {
  if (new Date(at).toDateString() === new Date().toDateString()) return clock(at);
  if (Date.now() - at < 6 * 864e5) return date(at, { weekday: 'short' }) + ' ' + clock(at);
  return date(at);
}
function ago(at) {
  const m = Math.round((Date.now() - at) / MIN);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  const h = Math.round(m / 60);
  return h < 24 ? h + 'h ago' : Math.round(h / 24) + 'd ago';
}
// "17 new tabs, 7 traps": the biggest kinds in a set of counts
function biggest(counts, how) {
  return Object.entries(counts || {}).filter(([, n]) => n).sort((a, b) => b[1] - a[1]).slice(0, how);
}
const CALM = matchMedia('(prefers-reduced-motion: reduce)').matches;
function countUp(el, target) {
  if (!firstDraw || CALM) { el.textContent = target.toLocaleString(); return; }
  const began = performance.now();
  (function frame(t) {
    const k = Math.min(1, (t - began) / 1100);
    el.textContent = Math.round(target * (1 - Math.pow(1 - k, 3))).toLocaleString();
    if (k < 1) requestAnimationFrame(frame);
  })(began);
}

// One tooltip for everything with numbers behind it.
const tip = document.getElementById('tip');
// Puts our own markup (icons, tooltips) into an element without innerHTML. Site names are
// escaped before they get here.
// Inside an <svg>, the markup is SVG shapes; parsed as plain HTML they'd come out as HTML elements
// that draw nothing, so wrap them in an <svg> for the parser and take its children.
function setMarkup(el, html) {
  const body = new DOMParser().parseFromString(`<body>${el instanceof SVGElement ? `<svg>${html}</svg>` : html}</body>`, 'text/html').body;
  el.replaceChildren(...(el instanceof SVGElement ? body.firstChild : body).childNodes);
}
const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function hoverTip(el, html) {
  el.addEventListener('mouseenter', () => { setMarkup(tip, html()); tip.classList.add('show'); });
  el.addEventListener('mousemove', e => { tip.style.left = e.clientX + 14 + 'px'; tip.style.top = e.clientY + 16 + 'px'; });
  el.addEventListener('mouseleave', () => tip.classList.remove('show'));
}

// ---------------------------------------------------------------- the forecast

// A day's weather from how much was kept off that day.
function condition(n) { return n === 0 ? 'Clear' : n < 10 ? 'Light popups' : n < 40 ? 'Showers' : 'Storms'; }

// A quiet day shouldn't read as a row of zeros. It shows the day's temperature instead (a mild
// 64-79°, made up but picked by the date, so a reload shows the same one) and a sunny phrase
// instead of "Clear". The degree sign keeps it from ever reading as a count: the counts stay true.
const DRY_LINES = ['Sunny', 'Not a cloud', 'Bone dry', 'Blue skies', 'All clear', 'Calm skies', 'Fair weather'];
function seed(key, salt) {
  let h = salt;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}
function amount(n, key) { return n ? n.toLocaleString() : 64 + seed(key, 7) % 16 + '°'; }
function weather(n, key) { return n ? condition(n) : DRY_LINES[seed(key, 13) % DRY_LINES.length]; }

function smallIcon(n) {
  const cloud = '<path d="M14 32a10 10 0 0 1 2-20 14 14 0 0 1 26 2 9 9 0 0 1 3 18Z" fill="#fff" stroke="#1b1a17" stroke-width="2.5" stroke-linejoin="round"/>';
  if (n === 0) return '<circle cx="27" cy="22" r="11" fill="#ffd23f" stroke="#1b1a17" stroke-width="2.5"/><g stroke="#ffd23f" stroke-width="3" stroke-linecap="round"><path d="M27 3v4M27 37v4M8 22h4M42 22h4M13 8l3 3M38 33l3 3M41 8l-3 3M16 33l-3 3"/></g>';
  if (n < 10) return '<circle cx="36" cy="14" r="8" fill="#ffd23f" stroke="#1b1a17" stroke-width="2.5"/>' + cloud;
  if (n < 40) return cloud + '<g stroke="#4aa8ff" stroke-width="3" stroke-linecap="round"><path d="M18 36l-2 5M28 36l-2 5M38 36l-2 5"/></g>';
  return cloud + '<path d="M28 30l-6 9h6l-4 8 10-11h-6l4-6Z" fill="#ffd23f" stroke="#1b1a17" stroke-width="2" stroke-linejoin="round"/>';
}

function bigIcon(n) {
  const cloud = '<g class="cloud"><path d="M56 116a36 36 0 0 1 6-71 50 50 0 0 1 94 5 33 33 0 0 1 14 66Z" fill="#fff" stroke="#1b1a17" stroke-width="5" stroke-linejoin="round"/></g>';
  const drops = '<g fill="#4aa8ff"><path class="drop" d="M70 128l-5 12a5 5 0 0 0 10 0Z"/><path class="drop" style="animation-delay:.4s" d="M150 128l-5 12a5 5 0 0 0 10 0Z"/><path class="drop" style="animation-delay:.75s" d="M110 134l-5 12a5 5 0 0 0 10 0Z"/></g>';
  const bolt = '<path class="bolt" d="M110 104l-18 36h18l-11 32 32-45h-19l13-23Z" fill="#ffd23f" stroke="#1b1a17" stroke-width="4" stroke-linejoin="round"/>';
  const sun = '<g class="sun"><circle cx="105" cy="85" r="34" fill="#ffd23f" stroke="#1b1a17" stroke-width="5"/><g stroke="#ffd23f" stroke-width="7" stroke-linecap="round"><path d="M105 22v14M105 134v14M42 85h14M154 85h14M60 40l10 10M140 120l10 10M150 40l-10 10M70 120l-10 10"/></g></g>';
  if (n === 0) return sun;
  if (n < 10) return '<g transform="translate(40 -20) scale(.7)">' + sun + '</g>' + cloud;
  if (n < 40) return cloud + drops;
  return cloud + bolt + drops;
}

// The rain behind the forecast gets heavier with the day.
let rainFor = '';
function setSky(n) {
  const sky = n === 0 ? 'clear' : n < 40 ? 'rain' : 'storms';
  document.getElementById('studio').dataset.sky = sky;
  if (rainFor === sky) return;
  rainFor = sky;
  const rain = document.getElementById('rainfx');
  rain.replaceChildren();
  const streaks = { clear: 0, rain: n < 10 ? 14 : 40, storms: 80 }[sky];
  for (let i = 0; i < streaks; i++) {
    const streak = make('i');
    streak.style.left = Math.random() * 105 + '%';
    streak.style.animationDuration = 0.7 + Math.random() * 0.6 + 's';
    streak.style.animationDelay = -Math.random() * 2 + 's';
    rain.append(streak);
  }
}

// The last seven days the coat was on ("outings"), oldest first. Days it stayed off aren't
// stored, so a light user sees their real outings, not a week of zeros.
function lastOutings() {
  return Object.entries(data.days || {})
    .sort((x, y) => (x[0] < y[0] ? -1 : 1))
    .slice(-7)
    .map(([key, counts]) => ({ key, at: new Date(key + 'T12:00').getTime(), counts, n: sum(counts) }));
}

// "TODAY", "FRI" within the last week, "NOV 28" before that
function dayName(day) {
  if (day.key === dayKey(Date.now())) return 'TODAY';
  if (Date.now() - day.at < 6 * DAY) return date(day.at, { weekday: 'short' }).toUpperCase();
  return date(day.at).toUpperCase();
}

function renderForecast() {
  const outings = lastOutings();
  // The headline is today if the coat's been on today, otherwise the last time it was on.
  const shown = outings[outings.length - 1] || null;
  const n = shown ? shown.n : 0;
  document.getElementById('clock').textContent = date(Date.now(), { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + clock(Date.now());
  document.getElementById('when').textContent = !shown ? 'NOT WORN YET' : dayName(shown) === 'TODAY' ? 'TODAY' : 'LAST TIME OUT · ' + date(shown.at, { weekday: 'short', month: 'short', day: 'numeric' }).toUpperCase();
  const key = shown ? shown.key : 'not worn';
  const big = document.getElementById('today');
  if (n) countUp(big, n);
  else big.textContent = amount(0, key);
  setMarkup(document.getElementById('bigicon'), bigIcon(n));
  document.getElementById('condition').textContent = weather(n, key);
  setSky(n);

  // the conditions list: only lines that have something to say
  const lines = [];
  if (!shown) lines.push(['Forecast', 'starts the first time you put the coat on']);
  else {
    lines.push(['Kept off', n ? `${n} ${plural(n, 'thing', 'things')}` : 'nothing tried. Clear skies.']);
    const mostly = biggest(shown.counts, 2);
    if (mostly.length) lines.push(['Mostly', mostly.map(([k, c]) => `${c} ${SHORT[k]}`).join(', ')]);
    const thatDaysSites = {};
    for (const entry of data.log || []) {
      if (dayKey(entry.at) === shown.key && entry.site) thatDaysSites[entry.site] = (thatDaysSites[entry.site] || 0) + 1;
    }
    const heaviest = biggest(thatDaysSites, 1)[0];
    if (heaviest) lines.push(['Heaviest over', heaviest[0]]);
    if (outings.length > 1) {
      const total = outings.reduce((a, d) => a + d.n, 0);
      lines.push([`Last ${outings.length} outings`, `${total} ${plural(total, 'thing', 'things')}`]);
    }
  }
  const list = document.getElementById('conditions');
  list.replaceChildren();
  for (const [term, value] of lines) list.append(make('dt', null, term), make('dd', null, value));

  // the stormiest site so far
  const warning = document.getElementById('warning');
  const worst = Object.entries(data.siteTotals || {}).sort((a, b) => sum(b[1].counts) - sum(a[1].counts))[0];
  warning.hidden = !worst;
  if (worst) {
    const [site, info] = worst;
    const always = (data.alwaysSites || []).includes(site);
    warning.innerHTML = '<svg viewBox="0 0 34 30"><path d="M17 2 32 28H2Z" fill="#1b1a17"/><path d="M17 11v8" stroke="#ffd23f" stroke-width="3" stroke-linecap="round"/><circle cx="17" cy="23.5" r="1.8" fill="#ffd23f"/></svg>';
    const text = make('div');
    text.append(make('b', null, `Stormiest site: ${site}.`),
      ` ${sum(info.counts)} things ${since()}, mostly ${SHORT[biggest(info.counts, 1)[0][0]]}. ${always ? 'Always protected.' : 'Not always protected yet.'}`);
    warning.append(text);
  }

  const strip = document.getElementById('week');
  strip.replaceChildren();
  outings.forEach((day, i) => {
    const card = make('div', 'wday' + (i === outings.length - 1 && dayName(day) === 'TODAY' ? ' today' : ''));
    card.append(make('div', 'dn', dayName(day)));
    const icon = make('span');
    setMarkup(icon, `<svg viewBox="0 0 54 48">${smallIcon(day.n)}</svg>`);
    card.append(...icon.childNodes);
    card.append(make('div', 'dc', amount(day.n, day.key)), make('div', 'dw', weather(day.n, day.key)));
    hoverTip(card, () => date(day.at, { weekday: 'long', month: 'short', day: 'numeric' }) + '<br>' +
      (day.n ? biggest(day.counts, 3).map(([k, c]) => `<b>${c}</b> ${SHORT[k]}`).join('<br>') : 'coat on, nothing tried'));
    strip.append(card);
  });
  // one empty slot for the next outing, while there's room
  if (outings.length && outings.length < 7) strip.append(make('div', 'wday next', 'next time out'));
  strip.hidden = outings.length === 0;
}

function since() {
  const first = data.installedAt || Math.min(Date.now(), ...Object.keys(data.days || {}).map(key => new Date(key + 'T00:00').getTime()));
  return 'since ' + date(first, { month: 'long', day: 'numeric' });
}

// ---------------------------------------------------------------- site by site

const DROP_PATH = 'M6.5 1 2 9.5a4.5 4.5 0 1 0 9 0Z';
const DROP = `<svg viewBox="0 0 13 17"><path d="${DROP_PATH}" fill="#ffd23f" stroke="#1b1a17" stroke-width="1.6"/></svg>`;
// the last drop is only partly full: 3 things out of 5 = a drop 3/5 full
function partDrop(fraction) {
  const id = 'part' + Math.round(fraction * 100);
  return `<svg viewBox="0 0 13 17"><clipPath id="${id}"><rect x="0" y="${16.5 - 15.5 * fraction}" width="13" height="17"/></clipPath><path d="${DROP_PATH}" fill="#ffd23f" clip-path="url(#${id})"/><path d="${DROP_PATH}" fill="none" stroke="#1b1a17" stroke-width="1.6"/></svg>`;
}
// How many things one drop stands for: the smallest step that keeps the busiest row to 25 drops,
// which always fits on one line.
function dropSize(most) {
  for (const size of [1, 2, 5, 10, 25, 50, 100, 250, 500]) if (most <= size * 25) return size;
  return 1000;
}

function renderFilters() {
  const totals = data.totals || {};
  const box = document.getElementById('filters');
  box.replaceChildren();
  box.hidden = sum(totals) === 0; // nothing to filter yet
  for (const kind of ['all', ...KINDS]) {
    const n = kind === 'all' ? sum(totals) : totals[kind] || 0;
    const chip = make('button', 'chip' + (filter === kind ? ' on' : '') + (n ? '' : ' zero'));
    chip.dataset.kind = kind;
    chip.append(kind === 'all' ? 'Everything' : LABEL[kind], make('b', null, n.toLocaleString()));
    chip.onclick = () => { filter = kind; renderFilters(); renderRows(true); };
    box.append(chip);
  }
}

function renderRows(animate) {
  const siteTotals = data.siteTotals || {};
  const always = data.alwaysSites || [];
  const value = site => {
    const counts = (siteTotals[site] || {}).counts || {};
    return filter === 'all' ? sum(counts) : counts[filter] || 0;
  };
  const sites = [...new Set([...Object.keys(siteTotals), ...always])].sort((a, b) => value(b) - value(a) || a.localeCompare(b));
  const size = dropSize(Math.max(0, ...sites.map(value)));
  setMarkup(document.getElementById('key'), sites.length ? `${DROP} = ${size} ${plural(size, 'thing', 'things')}` : '');

  const rows = document.getElementById('rows');
  rows.replaceChildren();
  document.getElementById('rows-empty').hidden = sites.length > 0;
  for (const site of sites) {
    const info = siteTotals[site];
    const n = value(site);
    const row = make('div', 'row');
    const name = make('div', 'host', site);
    name.append(make('small', null, info ? 'last ' + ago(info.last) : 'nothing tried yet'));

    const drops = make('div', 'drops' + (animate ? ' fresh' : ''));
    let html = '';
    for (let i = 0; i < Math.floor(n / size); i++) html += DROP.replace('<svg', `<svg style="animation-delay:${i * 12}ms"`);
    if (n % size) html += partDrop((n % size) / size);
    setMarkup(drops, html || '<span class="none">none of this kind</span>');
    if (info) hoverTip(drops, () => `${escapeHtml(site)}<br>` + biggest(info.counts, 8).map(([k, c]) => `<b>${c}</b> ${SHORT[k]}`).join('<br>'));

    row.append(name, make('div', 'big', n.toLocaleString()), drops, hoodSwitch(site));
    rows.append(row);
  }
}

// The always-protect switch flips in place; the row and its drops stay put.
function hoodSwitch(site) {
  const hood = make('button', 'hood');
  hood.dataset.site = site;
  const label = make('span');
  hood.append(make('i'), label);
  showHood(hood, (data.alwaysSites || []).includes(site));
  hood.onclick = () => {
    const on = !hood.classList.contains('on');
    showHood(hood, on);
    hood.classList.remove('flip');
    void hood.offsetWidth; // restart the animation
    hood.classList.add('flip');
    const list = (data.alwaysSites || []).filter(s => s !== site);
    data.alwaysSites = on ? [...list, site] : list;
    browser.runtime.sendMessage({ type: 'always-sites', sites: data.alwaysSites });
    renderForecast(); // the stormiest-site line says whether it's always protected
  };
  return hood;
}
function showHood(hood, on) {
  hood.classList.toggle('on', on);
  hood.querySelector('span').textContent = on ? 'Always protected' : 'Always protect';
}

document.getElementById('add-site').addEventListener('submit', event => {
  event.preventDefault();
  const input = document.getElementById('site-input');
  const raw = input.value.trim();
  const site = raw && siteOf(raw.includes('://') ? raw : 'https://' + raw);
  input.value = '';
  if (!site || (data.alwaysSites || []).includes(site)) return;
  data.alwaysSites = [...(data.alwaysSites || []), site];
  browser.runtime.sendMessage({ type: 'always-sites', sites: data.alwaysSites });
  renderRows(false);
});

// ---------------------------------------------------------------- the ticker

function renderTicker() {
  const log = (data.log || []).slice(0, 12);
  document.getElementById('ticker').hidden = log.length === 0;
  const text = document.getElementById('ticker-text');
  text.replaceChildren();
  const items = log.map(e => `${when(e.at)}  ${VERB[e.kind] || 'Blocked something on'} ${e.site || e.host || 'a page'}`);
  for (const item of [...items, ...items]) text.append(make('span', null, item)); // twice, so the crawl loops
}

// ---------------------------------------------------------------- drawing

async function render(animate) {
  data = await browser.storage.local.get(['totals', 'days', 'siteTotals', 'log', 'alwaysSites', 'installedAt']);
  renderForecast();
  document.getElementById('since').textContent = since();
  // only the forecast's number counts up; two numbers climbing at once is noise
  document.getElementById('total').textContent = sum(data.totals).toLocaleString();
  renderFilters();
  renderRows(animate);
  renderTicker();
  firstDraw = false;
}

// A switch flipped elsewhere (the hood's right-click menu) just flips its switch here.
function syncHoods() {
  browser.storage.local.get('alwaysSites').then(({ alwaysSites = [] }) => {
    data.alwaysSites = alwaysSites;
    for (const hood of document.querySelectorAll('.hood')) showHood(hood, alwaysSites.includes(hood.dataset.site));
  });
}

if (location.search.includes('welcome')) document.querySelector('.welcome').hidden = false;
document.getElementById('welcome-close').onclick = () => { document.querySelector('.welcome').hidden = true; };

render(true);
browser.storage.onChanged.addListener(changes => {
  const keys = Object.keys(changes);
  if (keys.every(key => key === 'alwaysSites')) syncHoods();
  else if (keys.some(key => ['totals', 'days', 'siteTotals', 'log'].includes(key))) render(false);
});
setInterval(() => render(false), 30000);
