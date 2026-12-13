'use strict';
// How a page looks, as a list of plain numbers, for the "suspicious aura" model.
//
// Read once per page, in idle time, by the content script in the top frame. Every reader takes
// a document and its address: the live page by default, or a saved copy (tests/replay.mjs
// re-reads crawled pages that way, so a new input never needs a new crawl). It only reads the
// page (no clicks, no network, nothing the page can notice) and only things Raincoat itself never
// removes: script and frame addresses, link addresses, the title and the visible words. That way
// a page reads the same with Raincoat on (how the training crawl saw it) or off (when the card
// shows).
//
// Every feature is 0..1 so the model's weights are easy to read: a yes/no is 0 or 1, a count is
// squashed by soft(), a share is already 0..1.

// Ad networks that run popunders and redirect ads. Matched against hostnames only (never raw
// inline JS, where words like "onClickAction" or "data-ads" false-positive on normal sites).
const POPUNDER_HOSTS = /(?:^|\.)(popads|popcash|propellerads|adsterra|exoclick|exosrv|juicyads|hilltopads|adcash|clickadu|monetag|galaksion|admaven|ad-maven|onclicka|onclkds|trafficjunky|trafficstars|tsyndicate|realsrv|a-ads|adspyglass|popmyads|bidgear|clickaine|richads|evadav|pushground|rollerads|dynsrvtbg|acint|highperformanceformat|profitablecpmrate|effectivegatecpm|displaycontentnetwork|rtmark|luugy|llvpn|usrpubtrck|yamaexchange|acscdn|adsco\.re|protrafficinspector|alwingulla|wpadmngr|bvtpk|adcdnx|aarems|directyp|al5sm|vak345|moviead55|ukankingwithea|dyetcannotc|nsouciwheres|ingauntame|belovedgemel|subduepaler|aichouphaugn)(?:\.|$)/i;
// Inline script symbols used by popunder / ad-injection loaders.
const POPUNDER_INLINE = /\b(atOptions|popunder|popMagic|zfgloaded|aclib\.(?:runPop|runAutoTag)|ExoLoader|juicy_code|puShown|popads|popcash|adsterra|propellerads|monetag|exoclick|clickadu|hilltopads|adcash|disable-devtool)\b/i;
// Video hosts that free-movie sites embed as "Server 1, Server 2".
const MIRROR_PLAYERS = /vidsrc|vidcloud|streamtape|doodstream|dood\.|mixdrop|filemoon|upstream|voe\.sx|streamwish|vidplay|mycloud|rabbitstream|megacloud|embedsito|2embed|autoembed|vidlink|multiembed|streamlare|vidmoly|vidhide|lulustream|smashystream|embtaku|gogoplay|mp4upload|ok\.ru\/videoembed/i;
// Cookie-consent tools. Real companies use them; throwaway sites almost never do.
const CONSENT_TOOLS = /onetrust|cookielaw|cookiebot|didomi|quantcast|trustarc|usercentrics|sourcepoint|consensu\.org|cookieyes|termly|iubenda|osano|privacy-mgmt|consentframework/i;
// Mainstream publisher, commerce, analytics and programmatic-ad infrastructure. Pirate sites
// almost never pass approval for these; real news/media/commerce sites routinely use them.
const LEGIT_INFRA = /(?:^|\.)(onetrust|cookielaw|cookiebot|didomi|quantcast|trustarc|usercentrics|sourcepoint|consentframework|googletagmanager|google-analytics|googlesyndication|doubleclick|criteo|pubmatic|rubiconproject|adnxs|openx|amazon-adsystem|taboola|stripe|shopify|shopifysvc|sentry|datadoghq|newrelic|hubspot|intercom|zendesk|licdn|redditstatic|outbrain|ads-twitter|adobedtm|bing|typekit|bidswitch|3lift|qualtrics|salesforce|marketo|optimizely|launchdarkly)(?:\.|$)/i;
// Hit counters popular on pirate streaming clones, almost absent on modern legit sites.
const HIT_COUNTERS = /(?:^|\.)(histats|amung\.us|supercounters|flagcounter)(?:\.|$)/i;
// Poster/metadata CDNs hotlinked by pirate streaming catalogs.
const POSTER_HOTLINKS = /(?:^|\.)(tmdb\.org|themoviedb\.org|anilist\.co|wsrv\.nl)(?:\.|$)/i;
// Official social / app-store sites linked from real sites' headers and footers.
const LEGIT_SOCIAL = new Set(['linkedin.com', 'instagram.com', 'youtube.com', 'apple.com', 'github.com', 'facebook.com', 'twitter.com', 'x.com']);

function isDgaHost(host) {
  const parts = String(host || '').split('.');
  const base = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  if (!base || base.length < 12) return false;
  if (/google|amazon|apple|micro|cloud|face|insta|twit|you|tik|net|wiki|word|shop|strip|adob|fast|akam|edge|stat|analyt|track|media|video|stream|image|asset|content|static|cdn|api|consent|privacy|cookie|service|storage|digital|global|public|server/i.test(base)) return false;
  let vowels = 0;
  for (let k = 0; k < base.length; k++) if ('aeiou'.includes(base[k])) vowels++;
  return (vowels / base.length) < 0.22;
}

function soft(count, scale) { return count / (count + scale); }

function hostOfSrc(src, base) {
  try { return new URL(src, base).hostname; } catch { return ''; }
}

// The page's text, up to `limit` characters: the same as body.textContent.slice(0, limit), but it
// stops walking once it has enough instead of copying a megabyte of text first.
function textUpTo(doc, limit) {
  if (!doc.body) return '';
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let text = '';
  while (text.length < limit && walker.nextNode()) text += walker.currentNode.data;
  return text.slice(0, limit);
}

// The first `count` links, without copying the page's whole link list.
function firstLinks(doc, count) {
  const all = doc.links, out = [];
  for (let k = 0; k < all.length && k < count; k++) out.push(all[k]);
  return out;
}

function readLooks(doc = document, url = location.href) {
  const site = siteOf(url);
  const sameSite = host => host === '' || siteOfHost(host) === site;
  const title = doc.title || '';
  // textContent, not innerText: innerText makes the browser lay the page out first.
  const words = textUpTo(doc, 60000).replace(/\s+/g, ' ');

  const scripts = [...doc.scripts];
  const scriptHosts = new Set(scripts.map(s => hostOfSrc(s.src, url)).filter(h => h && !sameSite(h)));
  const frames = [...doc.querySelectorAll('iframe')];
  const frameHosts = frames.map(f => hostOfSrc(f.src, url)).filter(h => h && !sameSite(h));
  const inline = scripts.filter(s => !s.src).map(s => s.textContent.slice(0, 20000)).join('\n');
  const outsideHosts = [...scriptHosts, ...frameHosts];
  const outside = outsideHosts.join(' ');

  const throwaway = host => THROWAWAY_ENDINGS.has(host.split('.').pop());
  // One pass, each property read once: every a.hostname / a.pathname re-reads the address.
  const links = firstLinks(doc, 1500);
  let offsite = 0, throwawayLinks = 0, catalog = 0, magnet = 0, privacy = 0;
  const socialFound = new Set();
  for (const a of links) {
    const host = a.hostname, path = a.pathname;
    if (!sameSite(host)) {
      offsite++;
      if (throwaway(host)) throwawayLinks++;
      const ls = siteOfHost(host);
      if (LEGIT_SOCIAL.has(ls)) socialFound.add(ls);
    }
    if (/\/(watch|movie|movies|film|tv|series|episode|anime|show)s?[\/-]/i.test(path)) catalog++;
    if (a.protocol === 'magnet:') magnet = 1;
    if (!privacy && /privacy/i.test(path + a.textContent)) privacy = 1;
  }

  const canonical = doc.querySelector('link[rel="canonical"]');
  const canonicalSite = canonical ? siteOf(canonical.href) : site;
  const referrer = doc.querySelector('meta[name="referrer"]');
  const blankFrames = frames.some(f => {
    const src = f.getAttribute('src');
    return !src || /^(about:blank|javascript:)|undefined$/i.test(src);
  }) ? 1 : 0;

  return {
    address: Math.min(addressVibe(url).score, 6) / 6,
    // What the page says about itself.
    titleFreeWatch: /watch .*(online|free)|free (movies|streaming)|full movie|full episode|hd online|eng sub|123|putlocker/i.test(title) ? 1 : 0,
    mirrorWords: /server ?[1-4]\b|vidcloud|streamtape|doodstream|mixdrop|upcloud|filemoon|switch server|try another server/i.test(words) ? 1 : 0,
    noFilesHere: /(do(es)? not (host|store)|no files are (hosted|stored)|not (host|store) any (files|videos|content)|links? (provided|hosted) by (third|3rd))/i.test(words) ? 1 : 0,
    adblockNag: /ad ?block(er)? (detected|is on|enabled)|disable (your )?ad ?block|turn off (your )?ad ?block|whitelist (us|this site)/i.test(words) ? 1 : 0,
    fastDownload: /(fast|direct|high[- ]speed|free) download|download (now|hd|in hd|full)/i.test(words) ? 1 : 0,
    crackWords: /\b(keygen|nulled|warez|repack|torrents?|magnet link|pre-?activated|crack (only|fix|download))\b/i.test(words) ? 1 : 0,
    sportsStream: /(live stream|stream links?|watch live|reddit streams|free stream)/i.test(words) && /\b(vs\.?|v)\b/i.test(words) ? 1 : 0,
    joinTelegram: /join (our |us on )?(telegram|discord)|telegram channel/i.test(words) ? 1 : 0,
    dmca: /\bdmca\b/i.test(words) ? 1 : 0,
    // What it loads.
    frames: soft(frames.length, 4),
    blankFrames,
    mirrorFrames: frameHosts.some(h => MIRROR_PLAYERS.test(h)) || MIRROR_PLAYERS.test(inline.slice(0, 50000)) ? 1 : 0,
    outsideScripts: soft(scriptHosts.size, 10),
    throwawayScripts: soft([...scriptHosts].filter(throwaway).length, 1),
    popunderNetwork: outsideHosts.some(h => POPUNDER_HOSTS.test(h)) ? 1 : 0,
    adCodeInline: POPUNDER_INLINE.test(inline) ? 1 : 0,
    scrambledCode: /eval\(function\(p,a,c,k,e|_0x[0-9a-f]{4,}|\\x[0-9a-f]{2}\\x[0-9a-f]{2}\\x[0-9a-f]{2}/i.test(inline) ? 1 : 0,
    antiDevtools: /disable-devtool|devtools-detect|debugger;?\s*\}|setInterval\(\s*function\s*\(\)\s*\{\s*debugger/i.test(inline + outside) ? 1 : 0,
    cookieConsent: CONSENT_TOOLS.test(outside) || CONSENT_TOOLS.test(inline.slice(0, 50000)) ? 1 : 0,
    // Where it points.
    links: soft(links.length, 100),
    offsiteLinks: links.length ? offsite / links.length : 0,
    throwawayLinks: links.length ? throwawayLinks / links.length : 0,
    catalogLinks: links.length ? catalog / links.length : 0,
    magnetLinks: magnet,
    privacyLink: privacy,
    legitSocial: soft(socialFound.size, 2),
    otherCanonical: canonicalSite !== site ? 1 : 0,
    noReferrer: referrer && /no-referrer|never/i.test(referrer.content) ? 1 : 0,
    video: doc.querySelector('video') ? 1 : 0,
    structuredData: doc.querySelector('script[type="application/ld+json"]') ? 1 : 0,
  };
}

// The page's raw "words", for the token half of the model (the way spam filters read mail).
// Each word is tagged with where it came from, so "watch" in the title and "watch" in a link
// count separately, and each source has its own cap so no one source drowns out the rest:
//   u: tld:  the address, and h: its name in 4-letter chunks (so 123movies, 0123movies and
//            123moviesfree share most of theirs)
//   t: d:    title and description words      a:  link-text words
//   s: f:    sites its scripts and frames come from
//   p:       first folder of its own links     l:  sites it links out to
//   c:       class and id names (server-list, player-wrap, btn-download)
//   j:       words in its inline scripts (ad code: atOptions, zoneid, popunder)
//   n:       sites it contacted (added later by addNetwork)
function readTokens(doc = document, url = location.href) {
  const tokens = new Set();
  const add = (tag, text, cap) => {
    let added = 0;
    for (const word of String(text).toLowerCase().match(/[a-z0-9_]{2,24}/g) || []) {
      if (added >= cap) return;
      if (!tokens.has(tag + word)) {
        tokens.add(tag + word);
        added++;
      }
    }
  };
  const site = siteOf(url);
  add('u:', site.replace(/\./g, ' '), 10);
  tokens.add('tld:' + site.split('.').pop());
  const name = site.split('.')[0];
  for (let k = 0; k + 4 <= name.length && k < 30; k++) tokens.add('h:' + name.slice(k, k + 4));
  add('t:', doc.title || '', 30);
  const description = doc.querySelector('meta[name="description"]');
  if (description) add('d:', description.content.slice(0, 300), 40);

  const scripts = doc.scripts;
  for (let k = 0; k < scripts.length && k < 200; k++) if (scripts[k].src) tokens.add('s:' + siteOf(scripts[k].src));
  for (const f of doc.querySelectorAll('iframe')) if (f.src) tokens.add('f:' + siteOf(f.src));
  let inline = '';
  for (let k = 0; k < scripts.length && inline.length < 30000; k++) {
    if (!scripts[k].src) inline += ' ' + scripts[k].textContent.slice(0, 30000 - inline.length);
  }
  add('j:', inline.replace(/[^a-zA-Z_]+/g, ' ').replace(/\b\w{1,3}\b/g, ' '), 300);

  const links = firstLinks(doc, 400);
  let outSites = 0;
  for (const a of links) {
    const linkSite = siteOfHost(a.hostname);
    if (linkSite === site) add('p:', a.pathname.split('/')[1] || '', 1);
    else if (linkSite && outSites++ < 100) tokens.add('l:' + linkSite);
  }
  let words = '';
  for (let k = 0; k < links.length && k < 150; k++) words += ' ' + links[k].textContent.slice(0, 60);
  add('a:', words, 200);

  // class and id names; getAttribute, because an SVG's className isn't a string
  const named = doc.querySelectorAll('[class], [id]');
  let names = '';
  for (let k = 0; k < named.length && k < 3000; k++) names += ' ' + (named[k].getAttribute('class') || '') + ' ' + (named[k].id || '');
  add('c:', names.replace(/[-]/g, '_'), 400);

  tokens.delete('s:');
  tokens.delete('f:');
  return [...tokens];
}

// Fold in what the background saw: every site the page called out to. Popunder pages contact
// dozens of throwaway ad domains in their first seconds; real sites mostly a handful of known ones.
function addNetwork(looks, tokens, contacted, url = location.href) {
  const site = siteOf(url);
  const others = contacted.filter(s => s && s !== site);
  looks.netSites = soft(others.length, 15);
  looks.netThrowaway = soft(others.filter(s => THROWAWAY_ENDINGS.has(s.split('.').pop())).length, 2);
  looks.netPopunder = soft(others.filter(s => POPUNDER_HOSTS.test(s)).length, 1);
  looks.netLegitInfra = soft(others.filter(s => LEGIT_INFRA.test(s)).length, 2);
  looks.netHitCounter = others.some(s => HIT_COUNTERS.test(s)) ? 1 : 0;
  looks.netPosterHotlink = !POSTER_HOTLINKS.test(site) && others.some(s => POSTER_HOTLINKS.test(s)) ? 1 : 0;
  looks.netDga = soft(others.filter(isDgaHost).length, 1);
  looks.netCfBeacon = others.includes('cloudflareinsights.com') ? 1 : 0;
  for (const s of others.slice(0, 150)) tokens.push('n:' + s);
}
