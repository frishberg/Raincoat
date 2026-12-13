// A tiny web server that pretends to be several websites.
// The Host header picks the folder: http://streamy.test:8777/x.html -> pages/streamy.test/x.html

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PAGES = path.join(import.meta.dirname, 'pages');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

export function startServer(port = 8777) {
  const hits = [];

  const server = http.createServer((request, response) => {
    const host = (request.headers.host || '').split(':')[0];
    const url = new URL(request.url, `http://${host}`);
    hits.push({ host, path: url.pathname, query: url.search, at: Date.now() });

    // Anything ending in .exe/.apk/.zip is a "malware" download.
    if (/\.(exe|apk|zip)$/i.test(url.pathname)) {
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${path.basename(url.pathname)}"`,
      });
      response.end('MZ this is a pretend program');
      return;
    }

    // A torrent file: not a program, no "attachment" header, but Firefox can't show it, so it downloads.
    if (url.pathname.endsWith('.torrent')) {
      response.writeHead(200, { 'Content-Type': 'application/x-bittorrent' });
      response.end('d8:announce0:e');
      return;
    }

    // A redirector, like the ones ad networks chain together: /hop?to=<url>
    if (url.pathname === '/hop') {
      response.writeHead(302, { Location: url.searchParams.get('to') });
      response.end();
      return;
    }

    const file = path.join(PAGES, host, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(PAGES) || !fs.existsSync(file)) {
      response.writeHead(404, { 'Content-Type': 'text/plain' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(response);
  });

  return new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, hits, close: () => server.close() }));
  });
}
