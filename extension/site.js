'use strict';
// Shared by the background and the content script.
//
// A "site" is the part of a hostname you'd actually register:
//   player.streamy.to -> streamy.to
//   www.bbc.co.uk     -> bbc.co.uk
// Two URLs on the same site count as the same place, so moving between them is never blocked.

// Two-part endings where the registrable name sits one label further left.
// Not the full public suffix list, just the common ones. A miss only makes us a little stricter.
const TWO_PART_ENDINGS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au',
  'co.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'co.in', 'co.za', 'co.id', 'co.il', 'co.th',
  'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.hk', 'com.tw', 'com.sg', 'com.my',
  'com.ph', 'com.vn', 'com.pk', 'com.ng', 'com.eg', 'com.sa', 'com.ua', 'com.co', 'com.pe',
]);

function siteOf(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return '';
  }
  return siteOfHost(host);
}

// The same, from a hostname the browser already parsed (a link's .hostname): no URL to build.
function siteOfHost(host) {
  if (!host) return '';
  // IP addresses have no "site" above them.
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;

  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join('.');
  if (TWO_PART_ENDINGS.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

// "2026-12-09" in local time, so a day ends at your midnight, not UTC's.
function dayKey(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function hostOf(url) {
  try {
    return new URL(url).hostname || url;
  } catch {
    return String(url);
  }
}

// Files that run code on your computer (Windows, Mac, Linux, Android), plus the archives that
// usually smuggle them.
const RISKY_FILE = /\.(exe|msi|msix|msixbundle|appx|appinstaller|scr|com|pif|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|msc|lnk|reg|jar|apk|xapk|apks|aab|dmg|pkg|mpkg|app|command|tool|scpt|workflow|sh|bash|zsh|run|bin|deb|rpm|appimage|snap|flatpak|desktop|iso|img|vhd|vhdx|zip|rar|7z|tar|gz|tgz|xz)$/i;

const RISKY_TYPES = new Set([
  'application/x-msdownload', 'application/x-msdos-program', 'application/x-msi',
  'application/x-ms-installer', 'application/vnd.microsoft.portable-executable',
  'application/vnd.android.package-archive', 'application/x-apple-diskimage',
  'application/java-archive', 'application/x-ms-shortcut', 'application/hta',
]);

function isRiskyFile(name) {
  return RISKY_FILE.test(String(name || '').trim());
}

// ---------------------------------------------------------------- movie titles

// Streaming sites stuff their tab titles: "Watch Dune: Part Two (2024) Free HD 1080p | Streamy".
// We want "Dune: Part Two". Only junk at the start ("Watch") and the end ("Free HD 1080p") is
// removed, so a movie actually called "Free Guy" keeps its name.
const TITLE_TAIL_JUNK = new Set([
  'free', 'online', 'hd', 'hq', 'sd', 'fhd', 'uhd', '4k', '1080p', '720p', '480p', '2160p', 'full', 'movie',
  'movies', 'film', 'episode', 'stream', 'streaming', 'watch', 'eng', 'english', 'sub', 'subs', 'subbed',
  'dub', 'dubbed', 'subtitles', 'with', 'in', 'on', 'for', 'and', 'quality', 'no', 'sign', 'up', 'signup',
  'download', 'live', 'putlocker', '123movies', 'fmovies', 'soap2day', 'gomovies', 'now', 'here',
]);

function cleanTitle(raw, site) {
  const siteName = String(site || '').split('.')[0].toLowerCase();
  const parts = String(raw || '')
    .split(/\s+[|–—·•»]\s+|\s+-\s+/)
    .map(part => part.trim())
    .filter(part => part && !(siteName && part.toLowerCase().replace(/\s+/g, '').includes(siteName)));

  for (const part of parts) {
    const words = part.split(/\s+/);
    while (words.length && /^watch(ing)?$/i.test(words[0])) words.shift();
    // Peel junk off the end: "Free HD Online", "(2024)", "Full Movie".
    while (words.length) {
      const last = words[words.length - 1].toLowerCase().replace(/[^\w]/g, '');
      if (TITLE_TAIL_JUNK.has(last) || /^\(?(19|20)\d\d\)?$/.test(words[words.length - 1]) || last === '') words.pop();
      else break;
    }
    const title = words.join(' ').replace(/[\s:,\-|]+$/, '').trim();
    if (title) return title;
  }
  return site || 'this tab';
}

function formatDuration(seconds) {
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

// ---------------------------------------------------------------- does this site feel sketchy?

// Not a model: a few plain rules, so it's instant, private, and you can see why it fired. Built
// for sketchy sites in general, tuned hardest for free streaming, where most of the danger is.
// The address alone rarely decides it; what the page does (popups, traps, fake popups,
// notification begging, clipboard grabs) is the real tell.
const SKETCHY_NAMES = /putlocker|123movie|soap2day|fmovie|gomovie|yesmovie|solarmovie|primewire|tinyzone|flixtor|lookmovie|hdtoday|sflix|vidsrc|moviesjoy|myflixer|f2movie|bflix|goku\.|kissanime|kissasian|kisscartoon|9anime|gogoanime|aniwave|zoro\.|hianime|piratebay|1337x|yts\.|rarbg|torrent|crackstream|sportsurge|streameast|buffstream|methstream|totalsportek|nflbite|nbabite|mlbbite|footybite|hesgoal|vipbox|strikeout|freestream|watchseries|couchtuner|projectfree|seriesonline|moviesfree|freemovie/i;
const STREAMY_WORDS = /movie|film|stream|watch|series|anime|cartoon|episode|sports?live|livesport|\bhd\b/i;
// Other kinds of sketchy: cracked software, "free" prizes, gambling, game-currency scams.
const SKETCHY_WORDS = /crack|keygen|warez|nulled|serial-?key|mod-?apk|apk-?mod|free-?download|giveaway|free-?gift|claim-?prize|winner|casino|betting|freebet|robux|vbucks|unblocked/i;
const THROWAWAY_ENDINGS = new Set(['to', 'cc', 'ws', 'sx', 'su', 'is', 'nu', 'pw', 'top', 'xyz', 'lol', 'mov', 'rest',
  'fun', 'click', 'site', 'online', 'vip', 'icu', 'cyou', 'sbs', 'bid', 'cam', 'pro', 'li', 'ru', 'se', 'ac', 'gd', 'st', 'si', 'nz', 'mx', 'skin']);
// Real services. Never nag on these.
const KNOWN_GOOD = new Set(['netflix.com', 'youtube.com', 'hulu.com', 'max.com', 'hbomax.com', 'disneyplus.com',
  'primevideo.com', 'amazon.com', 'twitch.tv', 'peacocktv.com', 'paramountplus.com', 'tubitv.com', 'pluto.tv',
  'crunchyroll.com', 'apple.com', 'espn.com', 'nba.com', 'nfl.com', 'mlb.com', 'fubo.tv', 'sling.com', 'vimeo.com',
  'dailymotion.com', 'kanopy.com', 'hoopladigital.com', 'criterionchannel.com', 'mubi.com', 'plex.tv', 'roku.com',
  'bbc.co.uk', 'imdb.com', 'letterboxd.com', 'rottentomatoes.com', 'google.com', 'wikipedia.org', 'reddit.com']);

// Returns { score, reasons } for the address alone.
function addressVibe(url) {
  const reasons = [];
  let score = 0;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { score, reasons };
  }
  const site = siteOf(url);
  if (!/^https?:$/.test(parsed.protocol) || KNOWN_GOOD.has(site)) return { score, reasons };
  const name = site.split('.')[0];
  const ending = site.split('.').pop();
  if (SKETCHY_NAMES.test(parsed.hostname + parsed.pathname)) {
    score += 3;
    reasons.push('a pirate-streaming name');
  } else if (SKETCHY_WORDS.test(parsed.hostname + parsed.pathname)) {
    score += 2;
    reasons.push('a cracked-software or prize address');
  } else if (STREAMY_WORDS.test(parsed.hostname + parsed.pathname)) {
    score += 1;
    reasons.push('a free-movies address');
  }
  // A bare IP address, or a name strung together from many words.
  if (/^[\d.]+$/.test(parsed.hostname)) {
    score += 1;
    reasons.push('an IP address');
  } else if ((name.match(/-/g) || []).length >= 2) {
    score += 1;
    reasons.push('a many-dash name');
  }
  if (THROWAWAY_ENDINGS.has(ending)) {
    score += 1;
    reasons.push(`a .${ending} address`);
  }
  // "ww8.", "w3." and numbers in the name: what you get when a site keeps hopping domains.
  if (/^w+\d+\./i.test(parsed.hostname) || /\d/.test(name)) {
    score += 1;
    reasons.push('a hop-around domain');
  }
  return { score, reasons };
}
