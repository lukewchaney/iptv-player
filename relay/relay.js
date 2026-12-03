// IPTV home relay: fetches TV streams for the web player and re-serves them
// with browser permissions (CORS), over the https address Tailscale Funnel gives it.
// No dependencies. Run: node relay.js   (settings in config.json, made by setup.ps1)
'use strict';
const http = require('http'), https = require('https'), dns = require('dns');
const net = require('net'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const PORT = cfg.port || 8765;
const HOST = cfg.host || '127.0.0.1';
if (!cfg.key || cfg.key.length < 16) throw new Error('config.json needs a "key" of 16+ characters (run setup.ps1)');
const KEY_HASH = crypto.createHash('sha256').update(cfg.key).digest();
const DEFAULT_UA = 'VLC/3.0.21 LibVLC/3.0.21';
const MAX_PLAYLIST = 5 * 1024 * 1024;

// Never fetch addresses inside the home network or the PC itself.
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
                      ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]])
  blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]])
  blocked.addSubnet(a, p, 'ipv6');
// (No ::ffff:0:0/96 rule: Node's BlockList would then match every IPv4 address.)
function isBlocked(addr, fam) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr); // IPv4-mapped IPv6: check the IPv4 part
  if (m) return blocked.check(m[1], 'ipv4');
  return blocked.check(addr, fam === 6 || fam === 'IPv6' ? 'ipv6' : 'ipv4');
}

function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const ok = addrs.filter(a => !isBlocked(a.address, a.family));
    if (!ok.length) return cb(new Error('blocked address'));
    options.all ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
  });
}

function fetchUpstream(url, headers, hops = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('bad url')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('bad protocol'));
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && isBlocked(literal, net.isIP(literal))) return reject(new Error('blocked address'));
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'GET', headers, lookup: safeLookup, timeout: 20000 }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (hops >= 5) return reject(new Error('too many redirects'));
        return resolve(fetchUpstream(new URL(res.headers.location, u).href, headers, hops + 1));
      }
      res.finalUrl = u.href;
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.end();
  });
}

function keyOk(k) {
  return typeof k === 'string' && crypto.timingSafeEqual(crypto.createHash('sha256').update(k).digest(), KEY_HASH);
}

// Point every address inside an HLS playlist back through this relay.
function rewritePlaylist(text, base, extra) {
  const wrap = v => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^https?:/i.test(v)) return v; // data:, skd: etc.
    let abs; try { abs = new URL(v, base).href; } catch { return v; }
    return 'p?' + new URLSearchParams({ u: abs, ...extra }).toString();
  };
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, v) => `URI="${wrap(v)}"`);
    return wrap(t);
  }).join('\n');
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
};

function send(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  const url = new URL(req.url, 'http://relay');
  const q = url.searchParams;
  if (url.pathname === '/health') return send(res, 200, 'ok');
  if (!keyOk(q.get('k'))) return send(res, 403, 'wrong or missing key');
  if (url.pathname === '/ping') return send(res, 200, 'ok');
  if (url.pathname !== '/p' || req.method !== 'GET') return send(res, 404, 'not found');

  const target = q.get('u');
  const extra = { k: q.get('k') };
  const headers = { 'User-Agent': q.get('ua') || DEFAULT_UA, 'Accept': '*/*' };
  if (q.get('ua')) extra.ua = q.get('ua');
  if (q.get('ref')) { headers.Referer = q.get('ref'); extra.ref = q.get('ref'); }
  if (req.headers.range) headers.Range = req.headers.range;

  let up;
  try { up = await fetchUpstream(target, headers); }
  catch (e) { return send(res, e.message === 'blocked address' ? 403 : 502, 'upstream: ' + e.message); }

  const ctype = String(up.headers['content-type'] || '');
  const looksPlaylist = /mpegurl/i.test(ctype) || /\.m3u8?(\?|$)/i.test(new URL(up.finalUrl).pathname + new URL(up.finalUrl).search);
  if (looksPlaylist && up.statusCode < 400) {
    const chunks = []; let size = 0;
    up.on('data', c => { size += c.length; if (size > MAX_PLAYLIST) up.destroy(new Error('playlist too big')); else chunks.push(c); });
    up.on('error', e => { if (!res.headersSent) send(res, 502, 'upstream: ' + e.message); });
    up.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trimStart().startsWith('#EXTM3U')) {
        res.writeHead(up.statusCode, { ...CORS, 'Content-Type': ctype || 'application/octet-stream' });
        return res.end(Buffer.concat(chunks));
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(rewritePlaylist(text, up.finalUrl, extra));
    });
    return;
  }

  const out = { ...CORS };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'])
    if (up.headers[h]) out[h] = up.headers[h];
  res.writeHead(up.statusCode, out);
  up.pipe(res);
  res.on('close', () => up.destroy());
  up.on('error', () => res.destroy());
});

server.listen(PORT, HOST, () => console.log(`IPTV relay listening on http://${HOST}:${PORT}`));
