// Train the "suspicious aura" model from what tests/collect.mjs / tests/replay.mjs gathered.
//
//   node tests/train.mjs <data: jsonl files or folders, comma-separated> [--holdout <same>] [--write]
//     [--quick] [--any-attack] [--tokens 4000] [--dump oof.jsonl] [--dump-holdout holdout.jsonl]
//
// --holdout scores a second, never-touched set of pages with the final model (trained on the
// whole first set, settings and bars frozen): the honest answer to "is it overfit?".
// --quick evaluates only the blend. --any-attack counts any blocked thing as a sketchy label
// (default: strong attacks only, see strongAttack). --tokens caps the shipped token weights.
// --dump / --dump-holdout write per-page scores for tools/policy-sim.mjs.
//
// Plain Node, no packages. False alarms are what we can't afford, so each candidate is evaluated
// with strict 5-fold site-family-grouped nested cross-validation:
//   - every page is scored by a model that never saw it, and never saw its site family either
//     (putlocker.style and putlocker.digital always land in the same fold);
//   - settings, stacking weights, and thresholds are picked inside the training folds only, then
//     applied to the untouched test fold;
//   - reports ROC-AUC, looks-only catch rate, whole-card catch rate (looks + behaviour), and
//     per-source breakdown.
//
//   rules  - addressVibe alone, the bar to beat
//   linear - L2 logistic regression on the looks.js features
//   trees  - gradient-boosted decision trees on the looks.js features (XGBoost recipe)
//   tokens - exact-vocabulary IDF-weighted sparse logistic regression (zero hash collisions)
//   blend  - trees and tokens stacked by a tiny logistic regression on out-of-fold log-odds
//
// --write saves the winning blend to extension/vibe-model.js (pruned to keep it compact & fast).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const args = process.argv.slice(2);
const file = args[0];
const flag = args.includes('--write') ? '--write' : null;
const holdoutPath = args.includes('--holdout') ? args[args.indexOf('--holdout') + 1] : null;
const MAX_TOKENS = args.includes('--tokens') ? Number(args[args.indexOf('--tokens') + 1]) : 4000; // the shipped model keeps this many tokens; CV evaluates exactly that
// Bothering someone on a normal site is worse than missing a sketchy one (they can put the coat on
// themselves), so the bars sit far out: 0.2% of normal pages over `bar`, 1% over `maybe`. Counted
// on normals that didn't attack in the crawl (Tranco has piracy sites in it).
const TARGET_FPR = 0.002, MAYBE_FPR = 0.01;
// Behaviour alone has to add up to this: two kinds of sketchy thing, or two popups. One fake
// popup is too often a newsletter or cookie box.
const MAYBE_ACTS = 3, ACTS_ALONE = 4, NORMAL_LOOKS = 0.02; // content.js feelsSketchy uses the same rule

// Objective adult/piracy filter applied ONLY to unfiltered Tranco lists (never hard-negative or
// fmhy-legit): adult tube/cam sites are excluded per handoff.md, and obvious piracy sites that
// slipped past HaGeZi into Tranco shouldn't poison the normal set.
const ADULT_RE = /\b(porn|porno|pornos|xxx|hentai|xvideos|xnxx|xhamster|chaturbate|stripchat|cam4|bongacams|jav|nude|nsfw|milf|fap|rule34|nhentai|hanime|pornhub|redtube|youporn|tube8|spankbang|eporner|hqporner|daftsex|tnaflix|motherless|beeg|brazzers|escort|erothots|cumtube|sexvideos|live sex|adult webcams|adult porn|free porn|porn gif|pornstars|camuptime|maturekinkys|sex|boobs|kambi|novinhas|gostosas|onlyfans|leaks?)\b|sexcc|arabx|arab-xn|porngif|xv-sex|xhdfriday|xesxy|thegay\.cc|indianporn|tubetria|topcams|livesex|moscarossa|kimochi\.info/i;
// Tranco ranks by traffic, not by being legit, so its "normal" rows hold plenty of pirate
// sites. A row whose own address or title talks like one is left out, as unsure. Keywords only,
// never the model's score, so the same rule cuts easy and hard rows alike.
const PIRACY_TRANCO_RE = /\b(480p|720p|1080p|bollywood|hollywood|tollywood|hindi movies?|movies? download|download movies?|watch (free|online|anime|movies?|series)|free (movies?|streams?|sports streams?|live sports?|live tv)|live (sports?|streams?)|sports streams?|anime online|ver anime|web series|mp3|song download|torrents?|yify|yts|vietsub|izle|dizi|hd movies|series online|kinogo|filmywap|123movies|putlocker|fmovies|soap2day|gomovies|streameast|vipbox|crackstreams|apk download|ullu)\b|anisnatch|moviezwap|worldfree4u|movies07prime|turskeserije|7starhd|netnaija|toonstream|animeflv|tubidy|kisskh/i;

// Gambling/slot spam in Tranco: sketchy-ish but not what the card is for, so neither label fits.
const GAMBLING_RE = /\b(slot|slots|gacor|judi|togel|casino|bokep|maxwin|situs|toto|bandar|sbobet|pragmatic)\b|slot\d|\d{2,3}(slot|bet|toto)|gacor|togel|bokep/i;

const attacked = row => Object.values(row.blocked || {}).some(n => n > 0);
// A sketchy label needs strong evidence: a popup/new-tab hijack, a clipboard grab (a copied
// command is logged as clickfix), or two
// different kinds of attack. A lone overlay, trap, redirect, notification prompt or download
// block also happens on plenty of normal sites (cookie walls, locale redirects, sign-in boxes),
// so a list page with only that is left out as unsure. --any-attack goes back to "anything blocked".
const strongAttack = row => {
  const b = row.blocked || {};
  const kinds = Object.keys(b).filter(k => b[k] > 0);
  return b.tab > 0 || b.clipboard > 0 || b.clickfix > 0 || kinds.length >= 2;
};
const ANY_ATTACK = args.includes('--any-attack');

// FMHY's reading section lists libraries and publishers (HathiTrust, Calameo) beside pirate
// manga sites, so a site from there is only sketchy if a piracy blocklist also has it.
const DOWNLOADS = path.resolve(import.meta.dirname, '..', '..', 'training', 'downloads');
const blocklisted = new Set(['hagezi-anti-piracy.txt', 'blp-piracy.txt']
  .filter(name => fs.existsSync(path.join(DOWNLOADS, name)))
  .flatMap(name => fs.readFileSync(path.join(DOWNLOADS, name), 'utf8').split('\n'))
  .map(line => line.trim().toLowerCase().replace(/^www\d*\./, '')).filter(line => line && !line.startsWith('#')));
const onBlocklist = url => {
  const parts = new URL(url).hostname.replace(/^www\d*\./, '').split('.');
  return parts.some((_, k) => k < parts.length - 1 && blocklisted.has(parts.slice(k).join('.')));
};

function load(where) {
  // Comma-separated files or folders; a site seen twice keeps its first row.
  const files = where.split(',').flatMap(one => fs.statSync(one).isDirectory()
    ? fs.readdirSync(one).filter(name => /^data.*\.jsonl$/.test(name)).map(name => path.join(one, name))
    : [one]);
  const seenUrls = new Set();
  const all = [];
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (seenUrls.has(row.url)) continue;
      seenUrls.add(row.url);
      if (row.looks && row.tokens && row.looks.links > 0.02) all.push(row);
    }
  }
  let excluded = 0;
  const kept = [];
  for (const row of all) {
    if (row.label && !(ANY_ATTACK ? attacked(row) : strongAttack(row))) continue;
    if (row.label && row.source === 'fmhy-reading' && !onBlocklist(row.url)) continue;
    if (/^tranco/.test(row.source || '')) {
      const title = row.tokens.filter(t => t.startsWith('t:')).map(t => t.slice(2)).join(' ');
      const text = row.url + ' ' + title;
      if (ADULT_RE.test(text) || GAMBLING_RE.test(text) || PIRACY_TRANCO_RE.test(row.url)) {
        excluded++;
        continue;
      }
    }
    kept.push(row);
  }
  return { all, rows: kept, excluded };
}

const { all, rows, excluded: excludedTranco } = load(file);

const names = Object.keys(rows[0].looks);
const X = rows.map(row => names.map(name => row.looks[name] || 0));
const T = rows.map(row => [...new Set(row.tokens)]);
const Y = rows.map(row => row.label);
const sketchy = Y.filter(y => y).length;
const normal = Y.length - sketchy;
console.log(`${rows.length} pages: ${sketchy} sketchy, ${normal} normal (${all.length - rows.length - excludedTranco} piracy-list pages never attacked, ${excludedTranco} adult/piracy Tranco rows excluded), ${names.length} numeric features\n`);

const sigmoid = z => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const logit = p => Math.log(Math.max(p, 1e-6) / Math.max(1 - p, 1e-6));

function rocAuc(scores, ids) {
  const pairs = ids.map(i => [scores.get(i), Y[i]]).sort((a, b) => a[0] - b[0]);
  let pos = 0, neg = 0, rankSum = 0;
  for (let k = 0; k < pairs.length; k++) {
    if (pairs[k][1]) { pos++; rankSum += k + 1; }
    else neg++;
  }
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

// ---------------------------------------------------------------- linear, on the features

function trainLinear(ids, { steps = 1500, rate = 0.5, l2 = 0.003 } = {}) {
  const w = new Array(names.length).fill(0);
  let b = 0;
  for (let step = 0; step < steps; step++) {
    const gw = new Array(w.length).fill(0);
    let gb = 0;
    for (const i of ids) {
      let z = b;
      const xi = X[i];
      for (let j = 0; j < xi.length; j++) z += xi[j] * w[j];
      const err = sigmoid(z) - Y[i];
      for (let j = 0; j < xi.length; j++) gw[j] += err * xi[j];
      gb += err;
    }
    for (let j = 0; j < w.length; j++) w[j] -= rate * (gw[j] / ids.length + l2 * w[j]);
    b -= rate * gb / ids.length;
  }
  const raw = x => {
    let z = b;
    for (let j = 0; j < x.length; j++) z += x[j] * w[j];
    return z;
  };
  return { w, b, raw, score: i => sigmoid(raw(X[i])) };
}

// ---------------------------------------------------------------- boosted trees, on the features

function predictTree(tree, x) {
  while (typeof tree !== 'number') tree = x[tree[0]] < tree[1] ? tree[2] : tree[3];
  return tree;
}

function growTree(ids, x, g, h, depth, { lambda = 2, minLeaf = 6, rate }) {
  let G = 0, H = 0;
  for (const i of ids) { G += g[i]; H += h[i]; }
  const leaf = -rate * G / (H + lambda);
  if (depth === 0 || ids.length < 2 * minLeaf) return leaf;
  let best = null;
  const baseScore = (G * G) / (H + lambda);
  for (let j = 0; j < names.length; j++) {
    const sorted = [...ids].sort((a, b) => x[a][j] - x[b][j]);
    let gl = 0, hl = 0;
    for (let k = 0; k < sorted.length - 1; k++) {
      gl += g[sorted[k]];
      hl += h[sorted[k]];
      const here = x[sorted[k]][j], next = x[sorted[k + 1]][j];
      if (here === next || k + 1 < minLeaf || sorted.length - k - 1 < minLeaf) continue;
      const gain = (gl * gl) / (hl + lambda) + ((G - gl) ** 2) / (H - hl + lambda) - baseScore;
      if (!best || gain > best.gain) best = { gain, j, threshold: (here + next) / 2 };
    }
  }
  if (!best || best.gain < 1e-3) return leaf;
  const left = ids.filter(i => x[i][best.j] < best.threshold);
  const right = ids.filter(i => x[i][best.j] >= best.threshold);
  const opts = { lambda, minLeaf, rate };
  return [best.j, Number(best.threshold.toFixed(4)), growTree(left, x, g, h, depth - 1, opts), growTree(right, x, g, h, depth - 1, opts)];
}

function trainTrees(ids, { rounds = 150, depth = 3, rate = 0.08, lambda = 2, minLeaf = 6 } = {}) {
  const positives = ids.filter(i => Y[i]).length;
  const base = logit(positives / ids.length);
  const F = new Float64Array(rows.length).fill(base);
  const g = new Float64Array(rows.length);
  const h = new Float64Array(rows.length);
  const trees = [];
  for (let round = 0; round < rounds; round++) {
    for (const i of ids) {
      const p = sigmoid(F[i]);
      g[i] = p - Y[i];
      h[i] = Math.max(p * (1 - p), 1e-6);
    }
    const tree = growTree(ids, X, g, h, depth, { lambda, minLeaf, rate });
    trees.push(tree);
    for (const i of ids) F[i] += predictTree(tree, X[i]);
  }
  const raw = x => {
    let z = base;
    for (const tree of trees) z += predictTree(tree, x);
    return z;
  };
  return { base, trees, raw, score: i => sigmoid(raw(X[i])) };
}

// ---------------------------------------------------------------- exact-vocab IDF sparse logistic regression

// Every token seen in >= 2 training pages gets its own exact index (zero hash collisions).
// Features are idf(t) / sqrt(|doc_tokens|), so at inference we fold idf into the weight:
//   w_eff[t] = w[t] * idf[t],  score = sigmoid(b + sum(w_eff[t]) / sqrt(|tokens|))
// Exact parity between training and vibe-model.js, with only 1 number stored per token.
function trainTokens(ids, { l2 = 2e-4, steps = 160, rate = 6.0 } = {}) {
  const df = new Map();
  for (const i of ids) {
    for (const tok of T[i]) df.set(tok, (df.get(tok) || 0) + 1);
  }
  const vocab = [];
  const tokToIdx = new Map();
  const idf = [];
  const N = ids.length;
  for (const [tok, count] of df) {
    if (count < 2) continue;
    tokToIdx.set(tok, vocab.length);
    vocab.push(tok);
    idf.push(Math.log((N + 1) / (count + 1)) + 1);
  }
  const V = vocab.length;
  // Pre-encode training docs as (index array, scale) for fast Nesterov AGD.
  const docs = ids.map(i => {
    const idxs = [];
    for (const tok of T[i]) {
      const idx = tokToIdx.get(tok);
      if (idx !== undefined) idxs.push(idx);
    }
    return { y: Y[i], idxs, scale: 1 / Math.sqrt(T[i].length || 1) };
  });

  const w = new Float64Array(V);
  const v = new Float64Array(V);
  let b = logit(ids.filter(i => Y[i]).length / N);
  let vb = 0;
  const mu = 0.85;
  const grad = new Float64Array(V);

  for (let step = 0; step < steps; step++) {
    grad.fill(0);
    let gb = 0;
    for (let d = 0; d < docs.length; d++) {
      const doc = docs[d];
      let z = b + mu * vb;
      const idxs = doc.idxs;
      for (let k = 0; k < idxs.length; k++) {
        const j = idxs[k];
        z += (w[j] + mu * v[j]) * idf[j] * doc.scale;
      }
      const err = sigmoid(z) - doc.y;
      const es = err * doc.scale;
      for (let k = 0; k < idxs.length; k++) {
        const j = idxs[k];
        grad[j] += es * idf[j];
      }
      gb += err;
    }
    const lr = rate / (1 + step * 0.01);
    const invN = 1 / docs.length;
    for (let j = 0; j < V; j++) {
      const g = grad[j] * invN + l2 * (w[j] + mu * v[j]);
      v[j] = mu * v[j] - lr * g;
      w[j] += v[j];
    }
    vb = mu * vb - (lr * 0.1) * (gb * invN);
    b += vb;
  }

  // Fold idf into weights for O(1) lookup at inference, keeping only the MAX_TOKENS strongest
  // (rounded like the shipped file), so what is evaluated is exactly what ships.
  const weights = new Map([...vocab.keys()]
    .map(j => [vocab[j], Number((w[j] * idf[j]).toFixed(3))])
    .filter(([, eff]) => Math.abs(eff) >= 1e-3)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, MAX_TOKENS));
  const raw = tokens => {
    let sum = 0;
    for (const tok of tokens) {
      const wt = weights.get(tok);
      if (wt !== undefined) sum += wt;
    }
    return b + sum / Math.sqrt(tokens.length || 1);
  };
  return { weights, b, raw, score: i => sigmoid(raw(T[i])) };
}

// ---------------------------------------------------------------- blend

function fitStack(pairs, ys) {
  let w0 = 0.7, w1 = 1.0, b = 0;
  for (let step = 0; step < 2500; step++) {
    let g0 = 0, g1 = 0, gb = 0;
    for (let k = 0; k < pairs.length; k++) {
      const [a, c] = pairs[k];
      const err = sigmoid(b + w0 * a + w1 * c) - ys[k];
      g0 += err * a; g1 += err * c; gb += err;
    }
    w0 -= 0.05 * (g0 / pairs.length + 0.01 * w0);
    w1 -= 0.05 * (g1 / pairs.length + 0.01 * w1);
    b -= 0.05 * gb / pairs.length;
  }
  return { w0, w1, b };
}

// ---------------------------------------------------------------- honest evaluation

function family(i) {
  const parts = new URL(rows[i].url).hostname.replace(/^www\d*\./, '').split('.');
  return (parts.length > 1 ? parts[parts.length - 2] : parts[0]).replace(/[^a-z]/g, '') || parts.join('');
}
function folds(ids, k, salt) {
  const out = Array.from({ length: k }, () => []);
  for (const i of ids) {
    let h = salt;
    for (const ch of family(i)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out[h % k].push(i);
  }
  return out;
}

const GRID = {
  linear: [{ l2: 0.001 }, { l2: 0.01 }],
  trees: [
    { depth: 3, rounds: 120, rate: 0.08, lambda: 2 },
    { depth: 3, rounds: 200, rate: 0.06, lambda: 2 },
    { depth: 4, rounds: 150, rate: 0.06, lambda: 3 },
  ],
  tokens: [
    { l2: 1e-4, steps: 160, rate: 6.0 },
    { l2: 3e-4, steps: 160, rate: 6.0 },
    { l2: 8e-4, steps: 160, rate: 6.0 },
  ],
};
const TRAIN = { linear: trainLinear, trees: trainTrees, tokens: trainTokens };

function outOfFold(name, ids, settings, k = 4) {
  const scores = new Map();
  for (const test of folds(ids, k, 99)) {
    if (!test.length) continue;
    const testSet = new Set(test);
    const model = TRAIN[name](ids.filter(i => !testSet.has(i)), settings);
    for (const i of test) scores.set(i, model.score(i));
  }
  return scores;
}
const logLoss = (scores, ids) => ids.reduce((a, i) => a - Math.log(Math.max(1e-6, Y[i] ? scores.get(i) : 1 - scores.get(i))), 0) / ids.length;

function quantileBar(scores, ids, fpr) {
  const normals = ids.filter(i => !Y[i] && !strongAttack(rows[i])).map(i => scores.get(i)).sort((a, b) => b - a);
  const idx = Math.floor(normals.length * fpr);
  return (normals[idx] ?? 1) + 1e-9;
}

function fit(name, ids) {
  if (name === 'rules') {
    const score = i => X[i][names.indexOf('address')] * 6;
    const oof = new Map(ids.map(i => [i, score(i)]));
    return { score, bar: quantileBar(oof, ids, TARGET_FPR), maybe: quantileBar(oof, ids, MAYBE_FPR) };
  }
  const tune = part => {
    let best = null;
    for (const settings of GRID[part]) {
      const oof = outOfFold(part, ids, settings);
      const loss = logLoss(oof, ids);
      if (!best || loss < best.loss) best = { settings, oof, loss };
    }
    return { ...best, model: TRAIN[part](ids, best.settings) };
  };
  if (name !== 'blend') {
    const t = tune(name);
    return { ...t, score: t.model.score, bar: quantileBar(t.oof, ids, TARGET_FPR), maybe: quantileBar(t.oof, ids, MAYBE_FPR) };
  }
  const trees = tune('trees'), tokens = tune('tokens');
  const stack = fitStack(ids.map(i => [logit(trees.oof.get(i)), logit(tokens.oof.get(i))]), ids.map(i => Y[i]));
  const mix = (a, c) => sigmoid(stack.b + stack.w0 * logit(a) + stack.w1 * logit(c));
  const oof = new Map(ids.map(i => [i, mix(trees.oof.get(i), tokens.oof.get(i))]));
  return {
    trees,
    tokens,
    stack,
    score: i => mix(trees.model.score(i), tokens.model.score(i)),
    bar: quantileBar(oof, ids, TARGET_FPR),
    maybe: quantileBar(oof, ids, MAYBE_FPR),
  };
}

function actsOf(row) {
  const b = row.blocked || {};
  return 2 * Math.min(b.tab || 0, 2) + (b.trap ? 2 : 0) + (b.overlay ? 3 : 0) + (b.notification ? 2 : 0) + (b.clipboard ? 3 : 0);
}

function evaluate(name) {
  const ids = rows.map((_, i) => i);
  let caught = 0, alarms = 0, wholeCard = 0;
  const scores = new Map();
  const hitBar = new Map();
  const hitCard = new Map();
  for (const test of folds(ids, 5, 7)) {
    if (!test.length) continue;
    const testSet = new Set(test);
    const model = fit(name, ids.filter(i => !testSet.has(i)));
    for (const i of test) {
      const s = model.score(i);
      scores.set(i, s);
      if (name === 'blend') foldBars.set(i, [model.bar, model.maybe]);
      const byLooks = s >= model.bar;
      const byCard = byLooks || (s >= model.maybe && actsOf(rows[i]) >= MAYBE_ACTS) || (actsOf(rows[i]) >= ACTS_ALONE && s >= NORMAL_LOOKS);
      hitBar.set(i, byLooks);
      hitCard.set(i, byCard);
      if (byLooks) Y[i] ? caught++ : alarms++;
      if (Y[i] && byCard) wholeCard++;
    }
  }
  const auc = rocAuc(scores, ids);
  return { caught, alarms, wholeCard, auc, scores, hitBar, hitCard };
}

const foldBars = new Map();
const results = {};
for (const name of args.includes('--quick') ? ['blend'] : ['rules', 'linear', 'trees', 'tokens', 'blend']) {
  const started = Date.now();
  const r = results[name] = evaluate(name);
  const faPct = (100 * r.alarms / normal).toFixed(2);
  console.log(
    `${name.padEnd(7)} AUC=${r.auc.toFixed(4)} | looks: ${String(r.caught).padStart(3)}/${sketchy} (${(100 * r.caught / sketchy).toFixed(1).padStart(5)}%), ` +
    `${String(r.alarms).padStart(2)}/${normal} FA (${faPct}%) | whole-card: ${r.wholeCard}/${sketchy} (${(100 * r.wholeCard / sketchy).toFixed(1)}%)  [${((Date.now() - started) / 1000).toFixed(1)}s]`
  );
}

// Per-source breakdown for blend (held out)
const br = results.blend;
console.log('\nper-source breakdown (blend, held out):');
for (const src of [...new Set(rows.map(r => r.source || ''))].sort()) {
  const idxs = rows.map((_, i) => i).filter(i => (rows[i].source || '') === src);
  const looksHits = idxs.filter(i => br.hitBar.get(i)).length;
  const cardHits = idxs.filter(i => br.hitCard.get(i)).length;
  console.log(`  ${src.padEnd(18)} n=${String(idxs.length).padStart(4)}  looks=${String(looksHits).padStart(3)} (${(100 * looksHits / idxs.length).toFixed(1).padStart(5)}%)  whole-card=${String(cardHits).padStart(3)} (${(100 * cardHits / idxs.length).toFixed(1).padStart(5)}%)`);
}

const show = (list, title) => {
  console.log('\n' + title);
  for (const [i, s] of list) console.log(`  ${s.toFixed(3)} [${(rows[i].source || '').padEnd(13)}] ${rows[i].url}`);
};
show([...br.scores].filter(([i]) => !Y[i]).sort((a, b) => b[1] - a[1]).slice(0, 10), 'most sketchy-looking normal sites (blend, held out):');
show([...br.scores].filter(([i]) => Y[i]).sort((a, b) => a[1] - b[1]).slice(0, 10), 'most normal-looking sketchy sites (blend, held out):');

if (args.includes('--dump')) {
  const where = args[args.indexOf('--dump') + 1];
  fs.writeFileSync(where, [...br.scores].map(([i, score]) => JSON.stringify({
    url: rows[i].url, source: rows[i].source, label: Y[i], score, bar: foldBars.get(i)[0], maybe: foldBars.get(i)[1], blocked: rows[i].blocked || {},
  })).join('\n') + '\n');
  console.log(`\nheld-out scores -> ${where}`);
}

// Fit final model on all rows
const final = fit('blend', rows.map((_, i) => i));
console.log('\nchosen settings: trees', JSON.stringify(final.trees.settings), 'tokens', JSON.stringify(final.tokens.settings),
  `| stack: ${final.stack.w0.toFixed(2)} x trees + ${final.stack.w1.toFixed(2)} x tokens + ${final.stack.b.toFixed(2)} | bar ${final.bar.toFixed(3)}, maybe ${final.maybe.toFixed(3)}`);

const topToks = [...final.tokens.model.weights.entries()].sort((a, b) => b[1] - a[1]);
console.log('strongest sketchy tokens:', topToks.slice(0, 15).map(([t, w]) => `${t}(${w.toFixed(1)})`).join(' '));
console.log('strongest normal tokens: ', topToks.slice(-15).reverse().map(([t, w]) => `${t}(${w.toFixed(1)})`).join(' '));

{
  const weights = Object.fromEntries(final.tokens.model.weights);
  const kept = final.tokens.model.weights;
  const out = `'use strict';
// The "suspicious aura" model. Made by tests/train.mjs from ${rows.length} crawled pages; don't edit by
// hand, re-run the trainer. Held out (5-fold grouped by site family):
//   ROC-AUC ${br.auc.toFixed(4)} | looks-only ${br.caught}/${sketchy} (${(100 * br.caught / sketchy).toFixed(1)}%) at ${br.alarms}/${normal} (${(100 * br.alarms / normal).toFixed(2)}%) FA | whole-card ${br.wholeCard}/${sketchy} (${(100 * br.wholeCard / sketchy).toFixed(1)}%).
// Boosted trees over the looks.js features and an exact-vocab IDF-weighted sparse linear model over
// readTokens(), mixed by a tiny logistic regression. A tree is a leaf number, or [feature, threshold, left, right].
const VIBE_MODEL = {
  bar: ${final.bar.toFixed(4)},
  maybe: ${final.maybe.toFixed(4)},
  features: ${JSON.stringify(names)},
  base: ${final.trees.model.base.toFixed(4)},
  trees: ${JSON.stringify(final.trees.model.trees)},
  bias: ${final.tokens.model.b.toFixed(4)},
  weights: ${JSON.stringify(weights)},
  mix: [${final.stack.w0.toFixed(4)}, ${final.stack.w1.toFixed(4)}, ${final.stack.b.toFixed(4)}],
};

// 0..1: how sketchy the page looks. Sketchy enough for the card at VIBE_MODEL.bar.
function vibeOf(looks, tokens) {
  const x = VIBE_MODEL.features.map(name => looks[name] || 0);
  let trees = VIBE_MODEL.base;
  for (let tree of VIBE_MODEL.trees) {
    while (typeof tree !== 'number') tree = x[tree[0]] < tree[1] ? tree[2] : tree[3];
    trees += tree;
  }
  const seen = new Set(tokens);
  let words = 0;
  for (const tok of seen) {
    const w = VIBE_MODEL.weights[tok];
    if (w !== undefined) words += w;
  }
  words = VIBE_MODEL.bias + words / Math.sqrt(seen.size || 1);
  const [a, c, b] = VIBE_MODEL.mix;
  const z = b + a * trees + c * words;
  return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
}
`;
  // Score with the exact text that ships, so training and the extension can't drift apart.
  const shipped = new vm.Script(out + '\n({ VIBE_MODEL, vibeOf })').runInNewContext({});
  const drift = Math.max(...rows.slice(0, 300).map((row, i) => Math.abs(shipped.vibeOf(row.looks, row.tokens) - final.score(i))));
  console.log(`\nshipped-file parity: max |vibeOf - trainer| = ${drift.toExponential(2)} over 300 pages`);
  if (holdoutPath) holdout(shipped, holdoutPath);
  if (flag === '--write') {
    fs.writeFileSync(path.resolve(import.meta.dirname, '..', 'extension', 'vibe-model.js'), out);
    console.log(`wrote extension/vibe-model.js (${(out.length / 1024).toFixed(1)} KB, ${kept.size} tokens)`);
  }
}

// A set of pages the trainer never saw: no tuning, no bars, nothing came from them.
function holdout({ VIBE_MODEL, vibeOf }, where) {
  const { rows: test, excluded } = load(where);
  const trainUrls = new Set(rows.map(r => r.url));
  const fresh = test.filter(r => !trainUrls.has(r.url));
  const pos = fresh.filter(r => r.label), neg = fresh.filter(r => !r.label);
  const scores = new Map(fresh.map(r => [r, vibeOf(r.looks, r.tokens)]));
  const looks = r => scores.get(r) >= VIBE_MODEL.bar;
  const card = r => looks(r) || (scores.get(r) >= VIBE_MODEL.maybe && actsOf(r) >= MAYBE_ACTS) || (actsOf(r) >= ACTS_ALONE && scores.get(r) >= NORMAL_LOOKS);
  const pct = (a, b) => `${a}/${b} (${(100 * a / Math.max(b, 1)).toFixed(1)}%)`;
  const sorted = fresh.map(r => [scores.get(r), r.label]).sort((a, b) => a[0] - b[0]);
  let p = 0, rs = 0;
  sorted.forEach(([, y], k) => { if (y) { p++; rs += k + 1; } });
  const auc = (rs - p * (p + 1) / 2) / (p * (sorted.length - p));
  console.log(`\n=== HOLDOUT: ${fresh.length} never-seen pages (${pos.length} sketchy, ${neg.length} normal; ${excluded} adult/piracy Tranco rows excluded) ===`);
  console.log(`AUC ${auc.toFixed(4)} | looks-only catch ${pct(pos.filter(looks).length, pos.length)} | whole-card catch ${pct(pos.filter(card).length, pos.length)} | looks FA ${pct(neg.filter(looks).length, neg.length)} | card FA ${pct(neg.filter(card).length, neg.length)}`);
  for (const src of [...new Set(fresh.map(r => r.source))].sort()) {
    const s = fresh.filter(r => r.source === src);
    console.log(`  ${String(src).padEnd(18)} n=${String(s.length).padStart(4)}  looks=${pct(s.filter(looks).length, s.length).padStart(14)}  whole-card=${pct(s.filter(card).length, s.length).padStart(14)}`);
  }
  const top = (list, desc) => list.sort((a, b) => desc ? scores.get(b) - scores.get(a) : scores.get(a) - scores.get(b)).slice(0, 12)
    .map(r => `  ${scores.get(r).toFixed(3)} [${String(r.source).padEnd(13)}] acts=${actsOf(r)} ${r.url}`).join('\n');
  console.log('holdout normals that look sketchiest:\n' + top([...neg], true));
  console.log('holdout sketchy that look most normal:\n' + top([...pos], false));
  if (args.includes('--dump-holdout')) {
    const to = args[args.indexOf('--dump-holdout') + 1];
    fs.writeFileSync(to, fresh.map(r => JSON.stringify({
      url: r.url, source: r.source, label: r.label, score: scores.get(r), bar: VIBE_MODEL.bar, maybe: VIBE_MODEL.maybe, blocked: r.blocked || {},
      title: r.tokens.filter(t => t.startsWith('t:')).map(t => t.slice(2)).join(' '),
    })).join('\n') + '\n');
  }
}
