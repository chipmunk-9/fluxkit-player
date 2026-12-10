#!/usr/bin/env node
/**
 * Local CORS/Range proxy for the demo.
 *
 * The GitHub Pages demo runs on HTTPS. Browsers block HTTPS pages from
 * fetching a plain-HTTP camera (mixed content), and most cameras do not send
 * Access-Control-Allow-Origin. Run this on the same machine as the browser:
 *
 *   npm run proxy
 *
 * Then use the demo normally with http://192.168.x.x/live.flv — the page will
 * rewrite HTTP URLs through http://localhost:8787/?url=...
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';

const PORT = Number(process.env.FLUXKIT_PROXY_PORT || 8787);
const HOST = process.env.FLUXKIT_PROXY_HOST || '127.0.0.1';

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'Range, Content-Type, If-None-Match, If-Modified-Since',
    'access-control-expose-headers':
      'Content-Length, Content-Range, Accept-Ranges, Content-Type, Last-Modified, ETag',
    'access-control-max-age': '86400',
  };
}

function isPlaylist(target, contentType) {
  return /\.m3u8(?:$|[?#])/i.test(target.href) || /mpegurl|vnd\.apple\.mpegurl/i.test(contentType);
}

function rewritePlaylist(text, target, proxyBase) {
  const proxied = (uri) => {
    try {
      return `${proxyBase}${encodeURIComponent(new URL(uri, target).href)}`;
    } catch {
      return uri;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line) return line;
      if (line.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${proxied(uri)}"`);
      }
      return proxied(line.trim());
    })
    .join('\n');
}

const server = createServer(async (req, res) => {
  const headers = corsHeaders();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
    res.end('only GET and HEAD are supported\n');
    return;
  }

  let target;
  try {
    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const raw = requestUrl.searchParams.get('url');
    if (!raw) throw new Error('missing ?url=');
    target = new URL(raw);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error('only http(s) URLs are supported');
    }
  } catch (err) {
    res.writeHead(400, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
    res.end(`proxy error: ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }

  const upstreamHeaders = {};
  for (const name of ['range', 'if-none-match', 'if-modified-since', 'accept']) {
    const value = req.headers[name];
    if (typeof value === 'string') upstreamHeaders[name] = value;
  }

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: upstreamHeaders,
      redirect: 'follow',
    });
    const contentType = upstream.headers.get('content-type') || '';

    if (isPlaylist(target, contentType)) {
      const text = await upstream.text();
      const proxyBase = `http://${req.headers.host || `${HOST}:${PORT}`}/?url=`;
      const body = rewritePlaylist(text, target, proxyBase);
      res.writeHead(upstream.status, {
        ...headers,
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const responseHeaders = { ...headers };
    for (const name of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'last-modified',
      'etag',
    ]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    if (!responseHeaders['content-type']) responseHeaders['content-type'] = 'application/octet-stream';

    res.writeHead(upstream.status, responseHeaders);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    res.writeHead(502, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
    res.end(`proxy fetch failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`FluxKit demo proxy: http://${HOST}:${PORT}/?url=<encoded-url>`);
  console.log('Use it for http:// camera URLs when the demo page is HTTPS.');
});
