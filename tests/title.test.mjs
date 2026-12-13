// Unit tests for the title cleaner and duration format.   node tests/title.test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const context = { URL };
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(import.meta.dirname, '..', 'extension', 'site.js'), 'utf8') +
  '\nthis.cleanTitle = cleanTitle; this.formatDuration = formatDuration; this.addressVibe = addressVibe;', context);

const cases = [
  ['Watch Dune: Part Two (2024) Free HD 1080p | Streamy', 'streamy.test', 'Dune: Part Two'],
  ['Watch Free Guy (2021) Free HD Online', 'fmovies.to', 'Free Guy'],
  ['The Office Season 2 Episode 4 - Watch Free on Streamy', 'streamy.to', 'The Office Season 2 Episode 4'],
  ['Streamy | Watch Oppenheimer Full Movie Online', 'streamy.to', 'Oppenheimer'],
  ['Severance S02E03 English Subbed - SFlix', 'sflix.to', 'Severance S02E03'],
  ['Watch Movies Online Free | Streamy', 'streamy.to', 'streamy.to'],
  ['Arsenal vs Chelsea Live Stream HD', 'methstreams.com', 'Arsenal vs Chelsea'],
  ['', 'streamy.to', 'streamy.to'],
  ['Spirited Away (2001) - 123Movies', '123movies.net', 'Spirited Away'],
];
let failed = 0;
for (const [raw, site, want] of cases) {
  const got = context.cleanTitle(raw, site);
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? '  ok ' : 'FAIL '} ${JSON.stringify(raw)} -> ${JSON.stringify(got)}${ok ? '' : `  (wanted ${JSON.stringify(want)})`}`);
}
for (const [seconds, want] of [[30, 'under a minute'], [47 * 60, '47m'], [134 * 60, '2h 14m'], [7200, '2h']]) {
  const got = context.formatDuration(seconds);
  if (got !== want) failed++;
  console.log(`${got === want ? '  ok ' : 'FAIL '} ${seconds}s -> ${got}`);
}

// ---------------------------------------------------------------- address vibe
{
  const vibe = url => context.addressVibe(url).score;
  const checks = [
    ['https://ww8.123moviesfree.net/movie/marty-supreme/', s => s >= 3],
    ['https://fmovies.to/watch/dune', s => s >= 3],
    ['https://1moreseed.org/movies/woodmor-the-face-of-death-2026', s => s >= 1 && s < 3],
    ['https://www.netflix.com/watch/81234', s => s === 0],
    ['https://www.youtube.com/watch?v=x', s => s === 0],
    ['https://www.nytimes.com/2026/12/08/movies/review.html', s => s < 3],
    ['https://github.com/', s => s === 0],
    ['https://free-adobe-crack-download.xyz/photoshop', s => s >= 3],
    ['http://203.0.113.9/claim-prize', s => s >= 3],
    ['https://developer.mozilla.org/en-US/docs/Web/API/Window/open', s => s === 0],
    ['https://www.bbc.co.uk/sport/football/live', s => s === 0],
  ];
  for (const [url, ok] of checks) {
    const score = vibe(url);
    if (!ok(score)) failed++;
    console.log(`${ok(score) ? '  ok ' : 'FAIL '} vibe ${score} ${url}`);
  }
}

process.exit(failed ? 1 : 0);
