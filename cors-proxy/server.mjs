// CORS proxy for GTFS feeds: https://cors.gtfs.zone/<target URL>
//
// Runs under supervisord on OpenRail's Uberspace for gtfs.zone (set up in
// openrail-ansible), behind `uberspace web backend`. No dependencies, so the
// one file is the whole deploy.
//
// Fetches the target for an allowlisted Origin and returns it with CORS
// headers, but only if it is GTFS: the body must start as a zip (GTFS
// Schedule) or a protobuf FeedMessage (GTFS Realtime), anything else is cut
// off. Only GET and HEAD, never a private or local address (checked on every
// resolved address and every redirect, so DNS names pointing inward are
// refused too), a size cap and a per-IP rate limit. The bare / is a page that
// says what this is, for any origin.
//
// Environment:
//   ALLOWED_ORIGINS  comma-separated; "https://*-x.example" matches one label,
//                    "http://localhost:*" any port
//   PORT, HOST       where to listen (8080, 0.0.0.0)
//   MAX_BYTES        largest body passed through (500 MB)
//   RATE_LIMIT       requests per client IP per minute (120)
//   PROXY_HOPS       proxies in front that append to X-Forwarded-For (1)

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const MAX_REDIRECTS = 5;
const HEADERS_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 60_000;

// Request headers never sent upstream: credentials, the caller's identity,
// hop-by-hop headers, and Range, which would defeat the content check.
const DROP_REQUEST = new Set([
  'host', 'cookie', 'authorization', 'origin', 'referer', 'connection',
  'keep-alive', 'te', 'trailer', 'upgrade', 'transfer-encoding',
  'content-length', 'proxy-authorization', 'proxy-connection', 'range',
  'if-range', 'accept-encoding', 'forwarded', 'via', 'x-real-ip',
]);

// Response headers never passed back.
const DROP_RESPONSE = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'set-cookie',
  'set-cookie2', 'content-encoding', 'content-length', 'trailer', 'upgrade',
  'access-control-allow-origin', 'access-control-allow-credentials',
  'access-control-expose-headers', 'alt-svc', 'strict-transport-security',
]);

const HOME_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>CORS proxy - gtfs.zone</title>
    <meta name="robots" content="noindex" />
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #06080a; color: #e8eef2; font: 18px/1.5 system-ui, sans-serif; }
      main { padding: 1rem; text-align: center; }
      a { color: #a6dc68; }
    </style>
  </head>
  <body>
    <main>
      <h1>CORS proxy</h1>
      <p>Lets the gtfs.zone tools read feeds whose servers send no CORS headers.</p>
      <p><code>https://cors.gtfs.zone/&lt;feed URL&gt;</code></p>
      <p>Only gtfs.zone apps can use it. It is not a public proxy.</p>
      <p><a href="https://gtfs.zone">gtfs.zone</a> | <a href="https://github.com/gtfs-zone/gtfs-zone-infra/blob/main/cors-proxy/server.mjs">Source</a></p>
    </main>
  </body>
</html>
`;

const BLOCKED = new net.BlockList();
for (const [net4, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) {
  BLOCKED.addSubnet(net4, prefix, 'ipv4');
}
for (const [net6, prefix] of [
  ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) {
  BLOCKED.addSubnet(net6, prefix, 'ipv6');
}

/** True for loopback, private, shared, link-local, multicast and reserved addresses. */
export function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    return BLOCKED.check(address, 'ipv4');
  }
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) {
      return BLOCKED.check(mapped[1], 'ipv4');
    }
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return BLOCKED.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
    return BLOCKED.check(address, 'ipv6');
  }
  return true;
}

/**
 * True if origin is in the allowlist. An entry ending in ":*" matches its
 * scheme and host on any port. A "*" in the host matches one or more
 * characters within a single label (letters, digits, hyphens).
 */
export function isAllowedOrigin(origin, allowed) {
  return allowed.some((a) => {
    if (a.endsWith(':*')) {
      const base = a.slice(0, -2);
      return origin === base ||
        (origin.startsWith(base + ':') && /^\d+$/.test(origin.slice(base.length + 1)));
    }
    if (!a.includes('*')) {
      return a === origin;
    }
    const pattern = a.split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[a-z0-9-]+');
    return new RegExp(`^${pattern}$`).test(origin);
  });
}

/**
 * GTFS or not, from the first bytes of a decoded body: a zip local file
 * header (or an empty zip's end record), or a protobuf whose first field is
 * FeedMessage.header (field 1, length-delimited: tag byte 0x0a). null while
 * too few bytes have arrived to tell.
 */
export function sniffGtfs(head, ended) {
  if (head.length === 0) {
    return ended ? true : null;
  }
  if (head[0] === 0x0a) {
    return true;
  }
  if (head.length < 4) {
    return ended ? false : null;
  }
  return head[0] === 0x50 && head[1] === 0x4b &&
    ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
}

/** dns.lookup that fails when any address of the host is blocked. */
function guardedLookup(isBlocked) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err);
        return;
      }
      const bad = addresses.find((a) => isBlocked(a.address));
      if (bad) {
        const e = new Error(`${hostname} resolves to a private address`);
        e.code = 'EPRIVATE';
        callback(e);
        return;
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  };
}

class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Throws a 403 for a target the proxy must not reach. */
function checkTarget(target, isBlocked) {
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new ProxyError(400, 'Bad Request: invalid or missing target URL');
  }
  if (target.username || target.password) {
    throw new ProxyError(400, 'Bad Request: credentials in the target URL');
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') ||
      (net.isIP(host) && isBlocked(host))) {
    throw new ProxyError(403, 'Forbidden: private network targets not allowed');
  }
}

/** Requests target, following redirects; resolves to { res, url }. */
function fetchUpstream(target, method, headers, opts, redirects = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    // Inside the executor, so a refused redirect target rejects instead of throwing.
    checkTarget(target, opts.isBlocked);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, {
      method,
      headers: { ...headers, 'accept-encoding': 'gzip, deflate, br' },
      lookup: guardedLookup(opts.isBlocked),
      timeout: IDLE_TIMEOUT_MS,
    });
    const headersTimer = setTimeout(() => {
      req.destroy(new ProxyError(504, 'Gateway Timeout: no answer from the target'));
    }, HEADERS_TIMEOUT_MS);
    req.on('timeout', () => req.destroy(new ProxyError(504, 'Gateway Timeout: the target stalled')));
    req.on('error', (e) => {
      clearTimeout(headersTimer);
      if (e instanceof ProxyError) {
        reject(e);
      } else if (e.code === 'EPRIVATE') {
        reject(new ProxyError(403, 'Forbidden: private network targets not allowed'));
      } else {
        reject(new ProxyError(502, `Bad Gateway: ${e.message}`));
      }
    });
    req.on('response', (res) => {
      clearTimeout(headersTimer);
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && location) {
        res.resume();
        if (redirects === 0) {
          reject(new ProxyError(502, 'Bad Gateway: too many redirects'));
          return;
        }
        let next;
        try {
          next = new URL(location, target);
        } catch {
          reject(new ProxyError(502, 'Bad Gateway: invalid redirect'));
          return;
        }
        fetchUpstream(next, method, headers, opts, redirects - 1).then(resolve, reject);
        return;
      }
      resolve({ res, url: target });
    });
    req.end();
  });
}

/** The upstream body, decompressed per its Content-Encoding. */
function decodedBody(res) {
  const encoding = (res.headers['content-encoding'] || '').trim().toLowerCase();
  const decoder = {
    gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip,
    deflate: zlib.createInflate, br: zlib.createBrotliDecompress,
  }[encoding];
  if (!decoder) {
    return res;
  }
  const out = decoder();
  res.on('error', (e) => out.destroy(e));
  return res.pipe(out);
}

function text(res, status, body, extra = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extra });
  res.end(body);
}

/** The client's IP: the entry PROXY_HOPS from the right of X-Forwarded-For. */
function clientIp(req, hops) {
  const xff = (req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (hops > 0 && xff.length >= hops) {
    return xff[xff.length - hops];
  }
  return req.socket.remoteAddress || '';
}

/**
 * The proxy as an http.Server. Options: allowedOrigins (array), maxBytes,
 * rateLimit (per minute and IP), proxyHops, isBlocked (address -> bool, for
 * tests that need a local upstream).
 */
export function createProxy(options) {
  const opts = {
    maxBytes: 500 * 1024 * 1024,
    rateLimit: 120,
    proxyHops: 1,
    isBlocked: isBlockedAddress,
    ...options,
  };
  const windows = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, w] of windows) {
      if (w.reset <= now) windows.delete(ip);
    }
  }, 60_000);
  sweep.unref();

  function overLimit(ip) {
    const now = Date.now();
    let w = windows.get(ip);
    if (!w || w.reset <= now) {
      w = { count: 0, reset: now + 60_000 };
      windows.set(ip, w);
    }
    w.count += 1;
    return w.count > opts.rateLimit ? Math.ceil((w.reset - now) / 1000) : 0;
  }

  async function handle(req, res) {
    const path = req.url || '/';
    if (path === '/robots.txt') {
      text(res, 200, 'User-agent: *\nDisallow: /\n');
      return;
    }
    if (path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      text(res, 200, HOME_PAGE, { 'content-type': 'text/html; charset=utf-8' });
      return;
    }

    // Origin, or the Referer's origin when the browser omitted Origin.
    let origin = req.headers.origin;
    if (!origin && req.headers.referer) {
      try {
        const r = new URL(req.headers.referer).origin;
        if (isAllowedOrigin(r, opts.allowedOrigins)) origin = r;
      } catch {
        // An unparsable Referer counts as no Referer.
      }
    }
    if (!origin) {
      text(res, 400, 'Missing required request header: Origin');
      return;
    }
    if (!isAllowedOrigin(origin, opts.allowedOrigins)) {
      text(res, 403, `Origin ${origin} is not allowed`);
      return;
    }
    const cors = { 'access-control-allow-origin': origin, vary: 'Origin' };

    if (req.method === 'OPTIONS') {
      const h = { ...cors, 'access-control-max-age': '86400', 'access-control-allow-methods': 'GET, HEAD' };
      const rh = req.headers['access-control-request-headers'];
      if (rh) h['access-control-allow-headers'] = rh;
      res.writeHead(204, h);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      text(res, 405, 'Method Not Allowed: only GET and HEAD', { ...cors, allow: 'GET, HEAD, OPTIONS' });
      return;
    }

    const wait = overLimit(clientIp(req, opts.proxyHops));
    if (wait) {
      text(res, 429, 'Too Many Requests', { ...cors, 'retry-after': String(wait) });
      return;
    }

    // Target is the path plus query; restore the "//" that browsers and
    // proxies collapse.
    const raw = path.slice(1).replace(/^(https?:)\/(?!\/)/, '$1//');
    let target;
    try {
      target = new URL(raw);
    } catch {
      text(res, 400, 'Bad Request: invalid or missing target URL', cors);
      return;
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP_REQUEST.has(k) && !k.startsWith('x-forwarded-') && !k.startsWith('sec-')) {
        headers[k] = v;
      }
    }

    let upstream;
    try {
      upstream = await fetchUpstream(target, req.method, headers, opts);
    } catch (e) {
      const status = e instanceof ProxyError ? e.status : 502;
      text(res, status, e.message, cors);
      return;
    }
    const { res: up, url: finalUrl } = upstream;

    const out = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (!DROP_RESPONSE.has(k)) out[k] = v;
    }
    out['x-request-url'] = target.toString();
    out['x-final-url'] = finalUrl.toString();
    Object.assign(out, cors);
    out['access-control-expose-headers'] = Object.keys(out).join(',');

    const declared = Number(up.headers['content-length']);
    if (!up.headers['content-encoding'] && declared > opts.maxBytes) {
      up.destroy();
      text(res, 413, `Payload Too Large: over ${opts.maxBytes} bytes`, cors);
      return;
    }

    // No body to check: HEAD, 304 and errors. An error's body is dropped, so
    // only GTFS ever passes through.
    if (req.method === 'HEAD' || up.statusCode === 204 || up.statusCode === 304) {
      up.resume();
      res.writeHead(up.statusCode, out);
      res.end();
      return;
    }
    if (up.statusCode < 200 || up.statusCode >= 300) {
      up.resume();
      text(res, up.statusCode, `Upstream answered ${up.statusCode}`, cors);
      return;
    }

    await relayGtfs(decodedBody(up), up, res, out, cors, opts.maxBytes);
  }

  /** Streams body to res once its first bytes look like GTFS. */
  function relayGtfs(body, up, res, headers, cors, maxBytes) {
    return new Promise((resolve) => {
      let head = Buffer.alloc(0);
      let sent = 0;
      let started = false;
      // Events already queued when the body is destroyed still arrive.
      let done = false;
      const finish = () => {
        done = true;
        resolve();
      };

      const fail = (status, message) => {
        if (done) return;
        body.destroy();
        up.destroy();
        if (!started) {
          text(res, status, message, cors);
        } else {
          res.destroy();
        }
        finish();
      };

      const write = (chunk) => {
        sent += chunk.length;
        if (sent > maxBytes) {
          fail(413, `Payload Too Large: over ${maxBytes} bytes`);
          return false;
        }
        if (!res.write(chunk)) {
          body.pause();
          res.once('drain', () => body.resume());
        }
        return true;
      };

      const start = (ended) => {
        const verdict = sniffGtfs(head, ended);
        if (verdict === null) return;
        if (!verdict) {
          fail(422, 'Unprocessable: the response is neither a GTFS zip nor a GTFS Realtime protobuf');
          return;
        }
        started = true;
        res.writeHead(up.statusCode, headers);
        const first = head;
        head = null;
        if (first.length && !write(first)) return;
        if (ended) {
          res.end();
          finish();
        }
      };

      body.on('data', (chunk) => {
        if (done) return;
        if (started) {
          write(chunk);
          return;
        }
        head = Buffer.concat([head, chunk]);
        start(false);
      });
      body.on('end', () => {
        if (done) return;
        if (!started) {
          if (head !== null) start(true);
          return;
        }
        res.end();
        finish();
      });
      body.on('error', (e) => fail(502, `Bad Gateway: ${e.message}`));
      res.on('close', () => {
        if (!res.writableFinished) {
          body.destroy();
          up.destroy();
          finish();
        }
      });
    });
  }

  const server = http.createServer((req, res) => {
    const started = Date.now();
    res.setHeader('x-robots-tag', 'noindex');
    res.on('finish', () => {
      let host = '-';
      try {
        host = new URL((req.url || '/').slice(1).replace(/^(https?:)\/(?!\/)/, '$1//')).host;
      } catch {
        // Not a target URL; logged as "-".
      }
      console.log(`[cors-proxy] ${req.method} ${host} ${res.statusCode} ${Date.now() - started}ms`);
    });
    handle(req, res).catch((e) => {
      console.error('[cors-proxy] unexpected error', e);
      if (!res.headersSent) {
        text(res, 500, 'Internal Server Error');
      } else {
        res.destroy();
      }
    });
  });
  server.on('close', () => clearInterval(sweep));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allowedOrigins.length === 0) {
    throw new Error('[cors-proxy] ALLOWED_ORIGINS is empty');
  }
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const server = createProxy({
    allowedOrigins,
    maxBytes: Number(process.env.MAX_BYTES || 500 * 1024 * 1024),
    rateLimit: Number(process.env.RATE_LIMIT || 120),
    proxyHops: Number(process.env.PROXY_HOPS ?? 1),
  });
  server.listen(port, host, () => {
    console.log(`[cors-proxy] listening on ${host}:${port}, origins ${allowedOrigins.join(', ')}`);
  });
}
