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

// ---------- converter: formats browsers can't play (rtmp, rtsp, raw .ts/.flv, odd codecs) -> HLS via FFmpeg ----------
const { spawn, execFile } = require('child_process');
const os = require('os');
const FFMPEG = cfg.ffmpeg || 'ffmpeg';
const FFPROBE = cfg.ffprobe || path.join(path.dirname(FFMPEG), path.basename(FFMPEG).replace(/ffmpeg/i, 'ffprobe'));
const WORK = path.join(os.tmpdir(), 'iptv-relay');
const MAX_SESSIONS = cfg.maxConversions || 3;
const IDLE_MS = 45_000;
const sessions = new Map(); // id -> { id, src, dir, proc, last, error, started }
const bySource = new Map(); // source key -> id
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

async function checkSource(u) {
  let url; try { url = new URL(u); } catch { throw new Error('bad url'); }
  if (!['http:', 'https:', 'rtmp:', 'rtmps:', 'rtsp:', 'mms:', 'mmsh:'].includes(url.protocol)) throw new Error('unsupported protocol');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.promises.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => isBlocked(a.address, a.family))) throw new Error('blocked address');
  return url.href;
}

function probeVideoCodec(src, inputArgs) {
  return new Promise(resolve => {
    execFile(FFPROBE, ['-v', 'error', ...inputArgs, '-select_streams', 'v:0', '-show_entries', 'stream=codec_name',
      '-of', 'csv=p=0', src], { timeout: 15000, windowsHide: true }, (err, out) => resolve(err ? '' : String(out).trim()));
  });
}

function endSession(s) {
  sessions.delete(s.id);
  if (bySource.get(s.key) === s.id) bySource.delete(s.key);
  try { s.proc?.kill('SIGKILL'); } catch {}
  setTimeout(() => fs.rm(s.dir, { recursive: true, force: true }, () => {}), 2000);
}

setInterval(() => { for (const s of sessions.values()) if (Date.now() - s.last > IDLE_MS) endSession(s); }, 10_000).unref();

async function startSession(src, ua, ref, insecure = false) {
  const key = crypto.createHash('sha256').update([src, ua, ref, insecure].join('\n')).digest('hex');
  const existing = sessions.get(bySource.get(key));
  if (existing && !existing.dead) { existing.last = Date.now(); return existing; }
  if (existing) endSession(existing);
  while (sessions.size >= MAX_SESSIONS) endSession([...sessions.values()].sort((a, b) => a.last - b.last)[0]);

  const id = crypto.randomBytes(16).toString('hex');
  const dir = path.join(WORK, id);
  fs.mkdirSync(dir);
  const s = { id, key, src, dir, proc: null, last: Date.now(), error: '', started: Date.now() };
  sessions.set(id, s); bySource.set(key, id);

  const inputArgs = ['-protocol_whitelist', 'http,https,tcp,tls,crypto,rtmp,rtmps,rtsp,rtp,udp,mmsh,mmst,httpproxy,data'];
  if (/^https?:/.test(src)) {
    inputArgs.push('-user_agent', ua || DEFAULT_UA);
    if (ref) inputArgs.push('-headers', `Referer: ${ref}\r\n`);
    inputArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    // FFmpeg's certificate list misses some that Windows trusts; only used after a certificate error (public video only).
    if (insecure) inputArgs.push('-tls_verify', '0');
  }
  if (/^rtsp:/.test(src)) inputArgs.push('-rtsp_transport', 'tcp');
  const vcodec = await probeVideoCodec(src, inputArgs);
  // H.264 passes straight through (light on the PC); anything else is re-encoded so every browser can play it.
  const video = !vcodec || vcodec === 'h264' ? ['-c:v', 'copy']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '23', '-g', '50'];
  const args = ['-hide_banner', '-loglevel', 'error', ...inputArgs, '-i', src,
    '-map', '0:v:0?', '-map', '0:a:0?', ...video, '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-f', 'hls', '-hls_time', '4', '-hls_list_size', '8',
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist',
    '-hls_segment_filename', path.join(dir, 'seg_%05d.ts'), path.join(dir, 'index.m3u8')];
  if (!sessions.has(id)) return s; // ended while probing
  s.proc = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  s.proc.stderr.on('data', d => { s.error = (s.error + d).slice(-500); });
  s.proc.on('error', e => { s.error = 'ffmpeg: ' + e.message; });
  s.proc.on('exit', code => { s.proc = null; if (!s.error) s.error = `stream ended (ffmpeg exit ${code})`; s.dead = true; });
  console.log(`convert ${id.slice(0, 8)} (${vcodec || 'unknown'} video): ${src}`);
  return s;
}

async function waitForPlaylist(s, ms) {
  const file = path.join(s.dir, 'index.m3u8');
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 500))) {
    if (fs.existsSync(file) && /#EXTINF/.test(fs.readFileSync(file, 'utf8'))) return true;
    if (s.dead) return false;
  }
  return false;
}

async function handleConvert(req, res, url) {
  const q = url.searchParams;
  // /x/<session id>/<file> : the session id (random, 128-bit) is the permission for its files
  const m = /^\/x\/([0-9a-f]{32})\/(index\.m3u8|seg_\d{5}\.ts)$/.exec(url.pathname);
  if (m) {
    const s = sessions.get(m[1]);
    if (!s) return send(res, 404, 'conversion ended');
    s.last = Date.now();
    const file = path.join(s.dir, m[2]);
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not ready');
      res.writeHead(200, { ...CORS, 'Cache-Control': 'no-store',
        'Content-Type': m[2].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t' });
      res.end(data);
    });
    return;
  }
  // /x?u=...&k=... : start (or reuse) a conversion, then send its playlist
  if (url.pathname !== '/x') return send(res, 404, 'not found');
  if (!keyOk(q.get('k'))) return send(res, 403, 'wrong or missing key');
  let src;
  try { src = await checkSource(q.get('u')); }
  catch (e) { return send(res, e.message === 'blocked address' ? 403 : 400, e.message); }
  let s = await startSession(src, q.get('ua') || '', q.get('ref') || '');
  let ready = await waitForPlaylist(s, 30_000);
  if (!ready && /certificate/i.test(s.error) && /^https:/.test(src)) {
    endSession(s);
    s = await startSession(src, q.get('ua') || '', q.get('ref') || '', true);
    ready = await waitForPlaylist(s, 30_000);
  }
  if (!ready) {
    const why = s.error || 'no video after 30 s';
    endSession(s);
    return send(res, 502, 'could not convert: ' + why);
  }
  res.writeHead(302, { ...CORS, Location: `x/${s.id}/index.m3u8`, 'Cache-Control': 'no-store' });
  res.end();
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
  if (url.pathname === '/x' || url.pathname.startsWith('/x/')) {
    return handleConvert(req, res, url).catch(e => { if (!res.headersSent) send(res, 500, 'convert: ' + e.message); });
  }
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
