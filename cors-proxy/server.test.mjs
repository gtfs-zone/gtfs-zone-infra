// Holds the proxy's contract: only allowlisted origins, only GTFS bodies,
// never a private address (cors-proxy/server.mjs header).
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';

import { createProxy, isAllowedOrigin, isBlockedAddress, sniffGtfs } from './server.mjs';

const ORIGIN = 'https://edit.gtfs.zone';
const ZIP = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(64, 1)]);
const PROTOBUF = Buffer.from([0x0a, 0x0d, 0x0a, 0x03, 0x32, 0x2e, 0x30]);

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

describe('isBlockedAddress', () => {
  it('blocks private, loopback, link-local and mapped addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
      '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1',
      '::ffff:7f00:1', '64:ff9b::a00:1', 'not-an-ip']) {
      assert.equal(isBlockedAddress(a), true, a);
    }
  });
  it('lets public addresses through', () => {
    for (const a of ['185.139.158.62', '8.8.8.8', '2a0b:20c0:2000:62::1', '::ffff:8.8.8.8']) {
      assert.equal(isBlockedAddress(a), false, a);
    }
  });
});

describe('isAllowedOrigin', () => {
  const allowed = ['https://edit.gtfs.zone', 'http://localhost:*', 'https://*-home.example.dev'];
  it('matches exact, any-port and one-label wildcard entries', () => {
    assert.ok(isAllowedOrigin('https://edit.gtfs.zone', allowed));
    assert.ok(isAllowedOrigin('http://localhost:5173', allowed));
    assert.ok(isAllowedOrigin('https://pr-3-home.example.dev', allowed));
  });
  it('rejects look-alikes', () => {
    assert.ok(!isAllowedOrigin('https://edit.gtfs.zone.evil.com', allowed));
    assert.ok(!isAllowedOrigin('http://localhost:80a', allowed));
    assert.ok(!isAllowedOrigin('https://a.b-home.example.dev', allowed));
  });
});

describe('sniffGtfs', () => {
  it('accepts zips and protobuf, rejects HTML', () => {
    assert.equal(sniffGtfs(ZIP, false), true);
    assert.equal(sniffGtfs(Buffer.from('PK\x05\x06'), true), true);
    assert.equal(sniffGtfs(PROTOBUF, false), true);
    assert.equal(sniffGtfs(Buffer.from('<!doctype html>'), false), false);
    assert.equal(sniffGtfs(Buffer.from('PK'), false), null);
    assert.equal(sniffGtfs(Buffer.from('PK'), true), false);
  });
});

describe('proxy', () => {
  let upstream;
  let proxy;
  let base;
  let target;

  before(async () => {
    upstream = http.createServer((req, res) => {
      const seen = JSON.stringify({ cookie: req.headers.cookie, range: req.headers.range, key: req.headers['x-api-key'] });
      switch (req.url) {
        case '/feed.zip':
          res.writeHead(200, { 'content-type': 'application/zip', 'set-cookie': 'a=b', 'x-seen': seen });
          res.end(ZIP);
          break;
        case '/rt.pb.gz':
          res.writeHead(200, { 'content-encoding': 'gzip' });
          res.end(zlib.gzipSync(PROTOBUF));
          break;
        case '/page.html':
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!doctype html><p>secret</p>');
          break;
        case '/redirect':
          res.writeHead(302, { location: '/feed.zip' });
          res.end();
          break;
        case '/to-metadata':
          res.writeHead(302, { location: 'http://169.254.169.254/latest/' });
          res.end();
          break;
        case '/big.zip':
          res.writeHead(200);
          res.write(ZIP);
          res.end(Buffer.alloc(4096));
          break;
        default:
          res.writeHead(404, { 'content-type': 'text/html' });
          res.end('<p>not found, with details</p>');
      }
    });
    const upPort = await listen(upstream);
    target = `http://127.0.0.1:${upPort}`;
    // The upstream is on loopback, so only 169.254/16 stays blocked here.
    proxy = createProxy({
      allowedOrigins: [ORIGIN],
      maxBytes: 1024,
      rateLimit: 1000,
      proxyHops: 0,
      isBlocked: (a) => a.startsWith('169.254.'),
    });
    base = `http://127.0.0.1:${await listen(proxy)}/`;
  });

  after(() => {
    upstream.closeAllConnections();
    upstream.close();
    proxy.closeAllConnections();
    proxy.close();
  });

  const get = (path, headers = {}, method = 'GET') =>
    fetch(base + path, { method, headers: { origin: ORIGIN, ...headers } });

  it('passes a zip with CORS headers and without cookies', async () => {
    const res = await get(`${target}/feed.zip`, { cookie: 'c=d', range: 'bytes=0-1', 'x-api-key': 'k' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.deepEqual(JSON.parse(res.headers.get('x-seen')), { key: 'k' });
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), ZIP);
  });

  it('decodes and passes gzipped protobuf', async () => {
    const res = await get(`${target}/rt.pb.gz`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PROTOBUF);
  });

  it('cuts off anything that is not GTFS', async () => {
    const res = await get(`${target}/page.html`);
    assert.equal(res.status, 422);
    assert.ok(!(await res.text()).includes('secret'));
  });

  it('drops the body of an upstream error', async () => {
    const res = await get(`${target}/missing`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'Upstream answered 404');
  });

  it('follows redirects and reports the final URL', async () => {
    const res = await get(`${target}/redirect`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-final-url'), `${target}/feed.zip`);
  });

  it('refuses a redirect to a private address', async () => {
    const res = await get(`${target}/to-metadata`);
    assert.equal(res.status, 403);
  });

  it('refuses private targets by IP and by name', async () => {
    assert.equal((await get('http://169.254.169.254/')).status, 403);
    assert.equal((await get('http://localhost/')).status, 403);
  });

  it('cuts a body over the size cap', async () => {
    await assert.rejects(async () => {
      const res = await get(`${target}/big.zip`);
      await res.arrayBuffer();
    });
  });

  it('refuses unlisted origins, missing origins and other methods', async () => {
    assert.equal((await get(`${target}/feed.zip`, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(base + `${target}/feed.zip`)).status, 400);
    assert.equal((await get(`${target}/feed.zip`, {}, 'POST')).status, 405);
  });

  it('serves a noindex page at the bare root, without an Origin', async () => {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    assert.ok((await res.text()).includes('https://cors.gtfs.zone/&lt;feed URL&gt;'));
    const head = await fetch(base, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  });

  it('keeps the Origin check for the root with a query or another method', async () => {
    assert.equal((await fetch(`${base}?x=1`)).status, 400);
    assert.equal((await fetch(base, { method: 'POST' })).status, 400);
    assert.equal((await fetch(base, { method: 'OPTIONS' })).status, 400);
  });

  it('answers preflight requests', async () => {
    const res = await get(`${target}/feed.zip`, { 'access-control-request-headers': 'x-api-key' }, 'OPTIONS');
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-headers'), 'x-api-key');
  });

  it('restores a collapsed scheme slash', async () => {
    const res = await get(`${target.replace('//', '/')}/feed.zip`);
    assert.equal(res.status, 200);
  });
});

describe('rate limit', () => {
  it('answers 429 past the per-minute limit', async () => {
    const proxy = createProxy({ allowedOrigins: [ORIGIN], rateLimit: 2, proxyHops: 0 });
    const base = `http://127.0.0.1:${await listen(proxy)}/`;
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await fetch(base + 'http://169.254.169.254/', { headers: { origin: ORIGIN } })).status);
    }
    proxy.closeAllConnections();
    proxy.close();
    assert.deepEqual(statuses, [403, 403, 429]);
  });
});
