#!/usr/bin/env node
/* MuzicTown RTMP bridge / Cloud Relay 3.0.0 - free multi-platform simulcast engine for the MuzicTown Broadcast Studio.
   Two ways to run the same program: (1) on your own computer, listening on 127.0.0.1 only ("Advanced self-host"); (2) as a free personal CLOUD RELAY (tools/cloud-relay: Docker + render.yaml / railway.json / Hugging Face Space)
   so that nothing at all has to be installed on a phone or laptop. In cloud mode (MT_BRIDGE_HOST=0.0.0.0 or MT_BRIDGE_CLOUD=1) it needs a token of at least 12 characters (MT_BRIDGE_TOKEN), keeps stream keys in environment variables
   (MT_KEY_*), answers GET /healthz, and copies H.264 video from the browser instead of re-encoding it (free cloud CPUs are small); audio is always re-encoded to AAC per platform.
   Run it on your own computer (or your own server). The studio in your browser sends ONE stream to this program over a local WebSocket. It is encoded ONCE (H.264 video + one AAC audio
   track per distinct bitrate) and every destination (YouTube, Facebook, Instagram, TikTok, Twitch, custom) gets its own small relay process that copies the matching tracks to that platform.
   Why relays: each platform keeps its own connection, so one that drops reconnects by itself (1, 2, 4, 8, then every 15 seconds, up to 40 tries) without touching the others,
   and every platform gets the audio bitrate it accepts (default 128 kbps AAC; Twitch 160 kbps) instead of one compromise.
   Cost to MuzicTown: $0 - nothing goes through a MuzicTown server.
   Requirements: Node.js 18 or newer, and ffmpeg on your PATH (https://ffmpeg.org/download.html).
   Security: listens on 127.0.0.1 only; accepts only the origins you allow; needs the token printed at start-up (except the harmless "is it running?" ping); stream keys live in the config file
   on THIS computer and are never sent to the browser. Zero dependencies.
   First time:  node muzictown-rtmp-bridge.js --setup     (asks for your stream keys and saves them next to this file)
   Created by Ashwani Kumar Sharma for muzictown.com */
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const VERSION = '3.0.0';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024;
const TS_PACKET = 188;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const MAX_RELAY_TRIES = 40;
const RELAY_BACKLOG = 8 * 1024 * 1024;
const DEBUG = process.env.MT_BRIDGE_DEBUG === '1';          // MT_BRIDGE_DEBUG=1 prints every line ffmpeg writes (keys are still hidden)

const DEFAULTS = {
  port: 8787,
  token: '',
  allowedOrigins: ['https://muzictown.com', 'https://www.muzictown.com'],
  audioKbps: 128,
  videoPreset: 'veryfast',
  ffmpeg: 'ffmpeg',
  destinations: [
    { id: 'youtube', platform: 'YT', label: 'YouTube Live', url: 'rtmps://a.rtmps.youtube.com:443/live2', key: '', audioKbps: 128 },
    { id: 'facebook', platform: 'FB', label: 'Facebook Live', url: 'rtmps://live-api-s.facebook.com:443/rtmp/', key: '', audioKbps: 128 },
    { id: 'instagram', platform: 'IG', label: 'Instagram Live', url: '', key: '', audioKbps: 128 },
    { id: 'tiktok', platform: 'TT', label: 'TikTok LIVE', url: '', key: '', audioKbps: 128 },
    { id: 'twitch', platform: 'TW', label: 'Twitch', url: 'rtmp://live.twitch.tv/app', key: '', audioKbps: 160 },
    { id: 'custom', platform: 'RTMP', label: 'Custom RTMP(S) server', url: '', key: '', audioKbps: 128 }
  ]
};

/* ------------------------------------------------------------------ config */
function loadConfig(file, log) {
  let cfg = JSON.parse(JSON.stringify(DEFAULTS)), created = false;
  if (fs.existsSync(file)) {
    const user = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    cfg = Object.assign(cfg, user);
    if (Array.isArray(user.destinations)) cfg.destinations = user.destinations;
  } else {
    cfg.token = crypto.randomBytes(12).toString('hex');
    try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 }); created = true; } catch (e) { log('Could not write ' + file + ': ' + e.message); }
  }
  if (process.env.MT_BRIDGE_TOKEN) cfg.token = String(process.env.MT_BRIDGE_TOKEN).trim();      // cloud relay: the token comes from the host's environment, so it survives restarts
  if (!cfg.token) { cfg.token = crypto.randomBytes(12).toString('hex'); try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 }); } catch (e) { /* keep in memory */ } }
  if (process.env.MT_BRIDGE_ORIGINS) cfg.allowedOrigins = String(process.env.MT_BRIDGE_ORIGINS).split(',').map((s) => s.trim()).filter((s) => /^https?:\/\/[^/\s]+$/.test(s));
  if (process.env.MT_BRIDGE_HOST) cfg.host = String(process.env.MT_BRIDGE_HOST).trim();
  if (process.env.PORT && !process.env.MT_BRIDGE_PORT) cfg.port = Number(process.env.PORT) || cfg.port;       // Render, Railway and Hugging Face tell the program which port to use
  if (process.env.MT_BRIDGE_PORT) cfg.port = Number(process.env.MT_BRIDGE_PORT) || cfg.port;
  if (process.env.MT_BRIDGE_CLOUD === '1') cfg.cloud = true;
  for (const d of cfg.destinations) {
    const id = String(d.id).toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const envKey = process.env['MT_KEY_' + id], envUrl = process.env['MT_URL_' + id], envKbps = Number(process.env['MT_KBPS_' + id]);
    if (envKey) d.key = envKey;
    if (envUrl) d.url = envUrl;
    if (envKbps) d.audioKbps = envKbps;
    if (!d.audioKbps) d.audioKbps = cfg.audioKbps || 128;
  }
  return { cfg, created };
}
function fullUrl(d) { const base = String(d.url || '').trim(); const key = String(d.key || '').trim(); return key ? base.replace(/\/+$/, '') + '/' + key : base; }
function isConfigured(d) { const u = fullUrl(d); return /^rtmps?:\/\//i.test(u) && (!!String(d.key || '').trim() || d.keyInUrl === true); }
function clamp(n, lo, hi) { n = Number(n); if (!isFinite(n)) return lo; return Math.max(lo, Math.min(hi, n)); }
function destKbps(d, cfg) { return Math.round(clamp(Number(d.audioKbps) || cfg.audioKbps || 128, 64, 320)); }
/* a bridge reachable from outside this computer is a "cloud relay" */
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1'];
function isCloud(cfg) { return cfg.cloud === true || (!!cfg.host && !LOCAL_HOSTS.includes(String(cfg.host))); }
function cloudProblems(cfg) {
  const p = [];
  if (isCloud(cfg) && String(cfg.token || '').length < 12) p.push('A cloud relay needs a token of at least 12 characters (set MT_BRIDGE_TOKEN).');
  return p;
}
function publicDest(d, cfg) { return { id: String(d.id), label: String(d.label || d.id), platform: String(d.platform || '').slice(0, 5), configured: isConfigured(d), audioKbps: destKbps(d, cfg || DEFAULTS) }; }
function redactor(cfg) { const secrets = cfg.destinations.map((d) => String(d.key || '')).concat([String(cfg.token || '')]).filter((k) => k.length >= 4); return (s) => secrets.reduce((a, k) => a.split(k).join('***'), String(s)); }

/* ------------------------------------------------------------------ FIX 1.5.0: per-broadcast destinations
   A visitor of the site has their own Facebook / YouTube / Kick ... stream key. The browser may therefore send  dests: [{ id, url?, key, label? }]  in the "start" message (over the token-protected, origin-checked socket).
   Every entry is validated here: rtmp:// or rtmps:// only, no user:password in the address, in cloud mode no private / loopback / link-local host (no way to point the relay at an internal service), a key of safe characters only.
   The key is kept in memory for the broadcast, redacted from every log line, and forgotten when the broadcast ends. The relay answers \"ready\" with dests: true so the browser knows. */
const KNOWN_INGEST = { youtube: 'rtmps://a.rtmps.youtube.com:443/live2', facebook: 'rtmps://live-api-s.facebook.com:443/rtmp/', twitch: 'rtmp://live.twitch.tv/app', kick: 'rtmps://fa723fc1b171.global-contribute.live-video.net:443/app' };
function privateHost(h) {
  h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) { const [a, b] = h.split('.').map(Number); return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224; }
  return false;
}
function sanitizeDests(list, cfg) {
  const out = []; out.rejected = [];
  if (!Array.isArray(list)) return out;
  for (const d of list.slice(0, 8)) {
    if (!d || typeof d !== 'object') continue;
    const id = String(d.id || '').toLowerCase();
    if (!/^[a-z0-9_-]{1,24}$/.test(id)) { out.rejected.push('a destination has an invalid name'); continue; }
    const key = String(d.key || '').trim(), raw = String(d.url || KNOWN_INGEST[id] || '').trim();
    let u; try { u = new URL(raw); } catch (e) { out.rejected.push(id + ': the server address is not valid'); continue; }
    if (raw.length > 300 || (u.protocol !== 'rtmp:' && u.protocol !== 'rtmps:')) { out.rejected.push(id + ': the server address must start with rtmp:// or rtmps://'); continue; }
    if (u.username || u.password) { out.rejected.push(id + ': the server address must not contain a user name or password'); continue; }
    if (isCloud(cfg) && privateHost(u.hostname)) { out.rejected.push(id + ': that server address is not allowed'); continue; }
    if (!/^[\w\-.~=?&:/%+@!*,;]{1,300}$/.test(key)) { out.rejected.push(id + ': the stream key is empty or has characters a key never has'); continue; }
    out.push({ id, platform: id.slice(0, 5).toUpperCase(), label: String(d.label || id).replace(/[^\w .&-]/g, '').slice(0, 40) || id, url: raw, key, audioKbps: id === 'twitch' ? 160 : 128, perUser: true });
  }
  return out;
}

/* ------------------------------------------------------------------ ffmpeg commands (pure, unit-tested) */
/* one AAC track per distinct bitrate; every destination is mapped to the track that matches its own bitrate */
function audioPlan(dests, cfg) {
  const kbps = Array.from(new Set(dests.map((d) => destKbps(d, cfg)))).sort((a, b) => a - b), index = {};
  dests.forEach((d) => { index[d.id] = kbps.indexOf(destKbps(d, cfg)); });
  return { kbps, index };
}
/* 'copy' (cloud relay, video already H.264), 'light' (cloud relay, anything else) or 'encode' (your own computer: the original full-quality encode) */
function videoMode(msg, cfg) {
  const video = msg && msg.video && typeof msg.video === 'object' ? msg.video : null;
  if (!video || !cfg || !isCloud(cfg)) return 'encode';
  return String(video.codec || '').toLowerCase() === 'h264' && cfg.copyH264 !== false ? 'copy' : 'light';
}
function buildEncoderArgs(msg, plan, cfg) {
  const video = msg.video && typeof msg.video === 'object' ? msg.video : null;
  const fps = Math.round(clamp(video ? video.fps : 30, 15, 60)), vk = Math.round(clamp(video ? video.kbps : 4500, 800, 9000));
  const container = msg.container === 'mp4' ? 'mp4' : 'webm';
  const args = ['-hide_banner', '-loglevel', 'warning', '-stats', '-fflags', '+genpts', '-probesize', '2000000', '-analyzeduration', '1000000', '-f', container, '-i', 'pipe:0'];
  if (!video) args.push('-f', 'lavfi', '-i', 'color=c=0x0b0710:s=1280x720:r=15');   // platforms need a picture: audio-only radio gets a dark still
  const vfps = video ? fps : 15, vbit = video ? vk : 800;
  args.push('-map', video ? '0:v:0' : '1:v:0');
  plan.kbps.forEach(() => args.push('-map', '0:a:0'));
  const mode = videoMode(msg, cfg);
  if (mode === 'copy') args.push('-c:v', 'copy');                                      // cloud relay + H.264 from the browser: no video encoding at all, so a free 0.1-0.5 CPU instance is enough
  else if (mode === 'light') {                                                          // cloud relay, but the browser sent VP8/VP9: a light software encode, capped at 720p30
    const lb = Math.min(vbit, 2500);
    args.push('-vf', 'scale=-2:min(ih\\,720)', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-b:v', lb + 'k', '-maxrate', lb + 'k', '-bufsize', (lb * 2) + 'k', '-g', '60', '-keyint_min', '30', '-sc_threshold', '0', '-r', '30');
  } else args.push('-c:v', 'libx264', '-preset', (cfg && cfg.videoPreset) || 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-b:v', vbit + 'k', '-maxrate', vbit + 'k', '-bufsize', (vbit * 2) + 'k', '-g', String(vfps * 2), '-keyint_min', String(vfps), '-sc_threshold', '0', '-r', String(vfps));
  plan.kbps.forEach((k, i) => args.push('-c:a:' + i, 'aac', '-b:a:' + i, k + 'k', '-ar:a:' + i, '48000', '-ac:a:' + i, '2'));
  if (!video) args.push('-shortest');
  args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers', 'pipe:1');
  return args;
}
function buildRelayArgs(dest, audioIndex) {
  /* a live stream is probed for ~1.5 s, not ffmpeg's default 5 s / 5 MB (at a few Mbit/s that default means a 10 s wait before anything goes on air); PAT/PMT are repeated, so a relay that restarts locks on quickly */
  return ['-hide_banner', '-loglevel', 'warning', '-stats', '-probesize', '1000000', '-analyzeduration', '1500000', '-f', 'mpegts', '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:' + (audioIndex | 0), '-c', 'copy', '-f', 'flv', fullUrl(dest)];
}

/* ------------------------------------------------------------------ minimal RFC 6455 WebSocket server (client frames are masked; server frames are not) */
function wsAccept(key) { return crypto.createHash('sha1').update(key + GUID).digest('base64'); }
function frame(op, payload) {
  const len = payload.length; let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
class WsConn {
  constructor(socket, onMessage, onClose) {
    this.s = socket; this.buf = Buffer.alloc(0); this.frag = []; this.fragOp = 0; this.fragLen = 0; this.closed = false; this.onMessage = onMessage; this.onClose = onClose;
    socket.on('data', (d) => { try { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.parse(); } catch (e) { this.close(1002, 'protocol error'); } });
    socket.on('close', () => this._end()); socket.on('error', () => this._end());
  }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80); let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(MAX_MESSAGE)) return this.close(1009, 'too big'); len = Number(big); off = 10; }
      if (!masked) return this.close(1002, 'unmasked client frame');
      if (len > MAX_MESSAGE) return this.close(1009, 'too big');
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 0x8) { this.close(1000, ''); return; }
      if (op === 0x9) { this.s.write(frame(0xA, payload)); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x2) { this.fragOp = op; this.frag = [payload]; this.fragLen = payload.length; }
      else if (op === 0x0) { this.frag.push(payload); this.fragLen += payload.length; if (this.fragLen > MAX_MESSAGE) return this.close(1009, 'too big'); }
      if (fin) { const data = this.frag.length === 1 ? this.frag[0] : Buffer.concat(this.frag); const type = this.fragOp; this.frag = []; this.fragLen = 0; this.onMessage(type === 0x1 ? data.toString('utf8') : data, type === 0x1); }
    }
  }
  sendJson(o) { if (!this.closed) this.s.write(frame(0x1, Buffer.from(JSON.stringify(o)))); }
  close(code, reason) {
    if (this.closed) return; const r = Buffer.from(String(reason || '').slice(0, 100)), p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code || 1000, 0); r.copy(p, 2);
    try { this.s.write(frame(0x8, p)); } catch (e) { /* gone */ } try { this.s.end(); } catch (e) { /* gone */ } this._end();
  }
  _end() { if (this.closed) return; this.closed = true; try { this.s.destroy(); } catch (e) { /* gone */ } this.onClose(); }
}

/* ------------------------------------------------------------------ the bridge */
function startBridge(opts) {
  const log = opts.log || (() => {});
  const cfg = opts.cfg, redact0 = redactor(cfg), extraSecrets = [], redact = (s) => extraSecrets.reduce((a, k) => a.split(k).join('***'), redact0(s)), origins = new Set(cfg.allowedOrigins.concat(opts.extraOrigins || []));
  const backoff = opts.backoffMs || BACKOFF_MS;
  let active = null;       // the one session that is streaming
  const server = http.createServer((req, res) => {
    if (req.url && /^\/healthz\/?(\?|$)/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: true, version: VERSION, cloud: isCloud(cfg) })); return; }     // hosting platforms ask this to see that the relay is alive; nothing secret
    res.writeHead(426, { 'content-type': 'text/plain' }); res.end('MuzicTown RTMP bridge ' + VERSION + '. Connect from the MuzicTown Broadcast Studio.\n');
  });

  function ffVersion() { try { const r = spawnSync(cfg.ffmpeg, ['-version'], { encoding: 'utf8', windowsHide: true }); if (r.status === 0) return (/ffmpeg version (\S+)/.exec(r.stdout) || [])[1] || 'unknown'; } catch (e) { /* missing */ } return false; }
  const stat = (line) => /frame=\s*(\d+)\s+fps=\s*([\d.]+).*?bitrate=\s*([\d.]+)kbits\/s/.exec(line);
  const relayStat = (line) => /time=\d+:\d\d:\d\d[\d.]*\s+bitrate=\s*([\d.]+)kbits\/s/.test(line);     // a copy-only relay prints size= time= bitrate= (no frame= / fps=)
  const harmless = (line) => /Failed to update header with correct (duration|filesize)/.test(line);

  /* ---- per-destination relay: copies the matching tracks to one platform, reconnects on its own ---- */
  function sendStatus(sess, r, state, extra) { sess.conn.sendJson(Object.assign({ t: 'status', id: r.d.id, platform: r.d.platform, state, attempt: r.attempt }, extra || {})); r.state = state; }
  function spawnRelay(sess, r) {
    if (sess.stopping || r.stopped || r.proc) return;
    let p;
    try { p = spawn(cfg.ffmpeg, buildRelayArgs(r.d, sess.plan.index[r.d.id]), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }); }
    catch (e) { sendStatus(sess, r, 'error', { msg: 'Could not start ffmpeg: ' + e.message }); return; }
    r.proc = p; r.startedAt = Date.now(); r.liveAt = 0;
    p.stdin.on('error', () => { /* relay ended */ });
    let tail = '';
    p.stderr.on('data', (d) => {
      const parts = (tail + d.toString('utf8')).split(/[\r\n]+/); tail = parts.pop();
      for (const line of parts) {
        if (!line.trim()) continue;
        if (DEBUG) log('relay ' + r.d.id + '> ' + redact(line));
        if (relayStat(line)) { if (r.state !== 'live') { r.liveAt = Date.now(); sendStatus(sess, r, 'live'); } continue; }
        if (harmless(line)) continue;                                   // written when a non-seekable output (a platform) is closed
        const safe = redact(line); log('relay ' + r.d.id + ': ' + safe);
        if (/error|failed|refused|timed out|unable|denied|invalid|broken pipe|reset/i.test(safe)) sess.conn.sendJson({ t: 'status', id: r.d.id, platform: r.d.platform, state: r.state === 'live' ? 'live' : 'error', attempt: r.attempt, msg: safe.slice(0, 160) });
      }
    });
    p.on('exit', (code, sig) => {
      if (r.proc === p) r.proc = null;
      log('relay ' + r.d.id + ' exited ' + (code === null ? sig : code));
      if (sess.stopping || r.stopped) return;
      if (r.liveAt && Date.now() - r.liveAt > 30000) r.attempt = 0;               // it had been healthy for a while: start the count again
      r.attempt++;
      if (r.attempt > MAX_RELAY_TRIES) { sendStatus(sess, r, 'error', { msg: 'Gave up after ' + MAX_RELAY_TRIES + ' tries. Check the stream key and that you are allowed to go live.', final: true }); return; }
      const wait = backoff[Math.min(r.attempt - 1, backoff.length - 1)];
      sendStatus(sess, r, 'reconnecting', { inMs: wait });
      r.timer = setTimeout(() => { r.timer = 0; spawnRelay(sess, r); }, wait);
    });
  }
  function startRelay(sess, d) { const r = { d, proc: null, timer: 0, attempt: 0, stopped: false, state: '', startedAt: 0, liveAt: 0 }; sess.relays.set(d.id, r); sendStatus(sess, r, 'connecting'); spawnRelay(sess, r); return r; }
  function killProc(p, ms) { if (!p) return; try { p.stdin.end(); } catch (e) { /* closed */ } const t = setTimeout(() => { try { p.kill('SIGTERM'); } catch (e) { /* gone */ } }, ms || 3000); p.once('exit', () => clearTimeout(t)); }
  function stopAll(sess, why) {
    if (!sess || sess.stopping) return; sess.stopping = true; log('stopping (' + why + ')');
    for (const r of sess.relays.values()) { r.stopped = true; if (r.timer) clearTimeout(r.timer); r.timer = 0; killProc(r.proc, 2500); }
    killProc(sess.enc, 3000); sess.enc = null; if (active === sess) { active = null; setTimeout(() => { if (!active) extraSecrets.length = 0; }, 6000).unref(); }
  }
  /* the encoder's MPEG-TS output is cut into whole 188-byte packets, so a relay that (re)starts always begins on a packet boundary */
  function feedTs(sess, chunk) {
    const buf = sess.tsRest.length ? Buffer.concat([sess.tsRest, chunk]) : chunk, n = Math.floor(buf.length / TS_PACKET) * TS_PACKET;
    sess.tsRest = buf.subarray(n); if (!n) return; const out = buf.subarray(0, n);
    for (const r of sess.relays.values()) {
      const p = r.proc; if (!p || !p.stdin.writable) continue;
      if (p.stdin.writableLength > RELAY_BACKLOG) { log('relay ' + r.d.id + ' cannot keep up: restarting it'); try { p.kill('SIGKILL'); } catch (e) { /* gone */ } continue; }
      p.stdin.write(out);
    }
  }

  server.on('upgrade', (req, socket) => {
    const origin = req.headers.origin;
    if (!(origin ? origins.has(origin) : (opts.allowNoOrigin === true))) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); log('refused a connection from origin ' + (origin || '(none)')); return; }
    const key = req.headers['sec-websocket-key']; if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
    socket.setNoDelay(true);
    const sess = { conn: null, enc: null, authed: false, relays: new Map(), plan: null, tsRest: Buffer.alloc(0), stopping: false, lastStats: 0 };
    sess.conn = new WsConn(socket, (data, isText) => onMessage(sess, data, isText), () => { stopAll(sess, 'client left'); });
  });

  function onMessage(sess, data, isText) {
    const conn = sess.conn;
    if (!isText) {
      if (!sess.authed || !sess.enc || sess.stopping) return;
      const ok = sess.enc.stdin.write(data);
      if (!ok) { conn.s.pause(); sess.enc.stdin.once('drain', () => { if (!conn.closed) conn.s.resume(); }); }
      return;
    }
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (m.t === 'ping') { conn.sendJson({ t: 'pong', dests: true, version: VERSION, ffmpeg: !!ffVersion(), cloud: isCloud(cfg) }); return; }          // answers anyone allowed by the origin check; carries no key and no token
    if (m.t === 'hello') {
      const given = Buffer.from(String(m.token || '')), want = Buffer.from(cfg.token);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) { conn.sendJson({ t: 'denied', reason: isCloud(cfg) ? 'Wrong relay token. Copy it from your relay\u2019s dashboard (Environment > MT_BRIDGE_TOKEN).' : 'Wrong bridge token. Copy it from the bridge window or muzictown-bridge.config.json.' }); setTimeout(() => conn.close(1008, 'denied'), isCloud(cfg) ? 1000 : 50); return; }       // a cloud relay slows guessing down
      if (active && active !== sess && active.enc) { conn.sendJson({ t: 'denied', reason: 'The bridge is already streaming for another window.' }); setTimeout(() => conn.close(1008, 'busy'), 50); return; }
      sess.authed = true;
      conn.sendJson({ t: 'ready', v: 2, dests: true, version: VERSION, ffmpeg: ffVersion(), reconnect: true, cloud: isCloud(cfg), destinations: cfg.destinations.map((d) => publicDest(d, cfg)) });
      return;
    }
    if (!sess.authed) return;
    if (m.t === 'start') {
      if (sess.enc) return conn.sendJson({ t: 'error', msg: 'A stream is already running.' });
      const ids = Array.isArray(m.ids) ? m.ids.map(String) : [], extra = sanitizeDests(m.dests, cfg), dests = cfg.destinations.filter((d) => ids.includes(String(d.id)) && isConfigured(d) && !extra.some((x) => x.id === d.id)).concat(extra);
      extra.forEach((x) => { if (x.key.length >= 4) extraSecrets.push(x.key); });
      if (!dests.length && extra.rejected.length) return conn.sendJson({ t: 'error', msg: 'Destination refused: ' + extra.rejected[0] + '.' });
      if (!dests.length) return conn.sendJson({ t: 'error', msg: 'No configured destination was selected. Add stream keys to the bridge config file (or run it with --setup).' });
      if (!ffVersion()) return conn.sendJson({ t: 'error', msg: 'ffmpeg was not found. Install it and make sure "ffmpeg -version" works in a terminal.', fatal: true });
      sess.plan = audioPlan(dests, cfg);
      const args = buildEncoderArgs(m, sess.plan, cfg);
      log('starting: ' + dests.map((d) => d.id + '@' + destKbps(d, cfg) + 'k').join(', ') + ' (video: ' + videoMode(m, cfg) + ')');
      let enc; try { enc = spawn(cfg.ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return conn.sendJson({ t: 'error', msg: 'Could not start ffmpeg: ' + e.message, fatal: true }); }
      sess.enc = enc; active = sess; sess.stopping = false;
      enc.stdin.on('error', () => { /* encoder ended */ });
      enc.stdout.on('data', (ch) => feedTs(sess, ch));
      let tail = '';
      enc.stderr.on('data', (d) => {
        const parts = (tail + d.toString('utf8')).split(/[\r\n]+/); tail = parts.pop();
        for (const line of parts) {
          if (!line.trim()) continue;
          const st = stat(line); if (DEBUG) log('encoder> ' + redact(line));
          if (st) { const now = Date.now(); if (now - sess.lastStats > 1000) { sess.lastStats = now; conn.sendJson({ t: 'stats', fps: Number(st[2]), kbps: Number(st[3]) }); } continue; }
          log('encoder: ' + redact(line));
        }
      });
      enc.on('exit', (code, sig) => { const wasStopping = sess.stopping; log('encoder exited ' + (code === null ? sig : code)); if (!wasStopping) { conn.sendJson({ t: 'ended', code, msg: code ? 'The encoder stopped (code ' + code + '). The picture or audio from the browser could not be read.' : '' }); stopAll(sess, 'encoder ended'); } });
      enc.on('error', (e) => { conn.sendJson({ t: 'error', msg: 'ffmpeg error: ' + e.message, fatal: true }); });
      dests.forEach((d) => startRelay(sess, d));
      conn.sendJson({ t: 'started', ids: dests.map((d) => d.id), audio: sess.plan, video: videoMode(m, cfg) });
      return;
    }
    if (m.t === 'stop') { stopAll(sess, 'stop requested'); }
  }

  const probs = cloudProblems(cfg); if (probs.length) return Promise.reject(new Error(probs.join(' ')));
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error('Port ' + cfg.port + ' is already in use. Another copy of the bridge may be running (use --port to change it).') : e));
    server.listen(cfg.port, opts.host || cfg.host || '127.0.0.1', () => resolve({
      server, port: server.address().port,
      debug: { killRelay(id) { for (const s of [active]) { const r = s && s.relays.get(id); if (r && r.proc) { r.proc.kill('SIGKILL'); return true; } } return false; }, relayState(id) { const r = active && active.relays.get(id); return r ? { state: r.state, attempt: r.attempt } : null; } },
      close() { if (active) { stopAll(active, 'shutdown'); try { active.conn.close(1001, 'bye'); } catch (e) { /* gone */ } } return new Promise((r) => server.close(() => r())); }
    }));
  });
}

/* ------------------------------------------------------------------ CLI */
function parseArgs(argv) {
  const o = { origins: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') o.port = Number(argv[++i]); else if (a === '--config') o.config = argv[++i]; else if (a === '--allow-origin') o.origins.push(argv[++i]);
    else if (a === '--allow-no-origin') o.allowNoOrigin = true; else if (a === '--check') o.check = true; else if (a === '--setup') o.setup = true; else if (a === '--help' || a === '-h') o.help = true;
  }
  return o;
}
async function setupWizard(file, log) {
  const readline = require('readline'), rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((res) => rl.question(q, (a) => res(a.trim())));
  const { cfg } = loadConfig(file, log);
  console.log('\nMuzicTown bridge setup. Press Enter to keep what is already there (shown as [set]). Keys are saved in ' + file + ' on this computer only.\n');
  for (const d of cfg.destinations) {
    if (!/^(instagram|tiktok|custom)$/.test(d.id) && d.url) { const k = await ask(d.label + ' stream key ' + (d.key ? '[set]' : '(Enter to skip)') + ': '); if (k) d.key = k; }
    else { const u = await ask(d.label + ' server URL (rtmp:// or rtmps://) ' + (d.url ? '[set]' : '(Enter to skip)') + ': '); if (u) d.url = u; if (d.url) { const k = await ask('   its stream key ' + (d.key ? '[set]' : '(Enter to skip)') + ': '); if (k) d.key = k; } }
  }
  rl.close(); fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  console.log('\nSaved. Start the bridge with:  node muzictown-rtmp-bridge.js\n');
}
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('MuzicTown RTMP bridge ' + VERSION + '\n  node muzictown-rtmp-bridge.js [--setup] [--port 8787] [--config file.json] [--allow-origin https://example.com] [--check]\n  Stream keys: run with --setup, or edit muzictown-bridge.config.json (created on first run), or set MT_KEY_YOUTUBE, MT_KEY_FACEBOOK, MT_KEY_INSTAGRAM, MT_KEY_TIKTOK, MT_KEY_TWITCH, MT_KEY_CUSTOM.'); return; }
  const file = path.resolve(o.config || process.env.MT_BRIDGE_CONFIG || path.join(__dirname, 'muzictown-bridge.config.json'));
  const log = (s) => console.log(new Date().toISOString().slice(11, 19) + ' ' + s);
  if (o.setup) { await setupWizard(file, log); return; }
  const { cfg, created } = loadConfig(file, log);
  if (o.port) cfg.port = o.port;
  if (isCloud(cfg) && !process.env.MT_BRIDGE_TOKEN) { console.error('\nThis is a cloud relay (it is reachable from outside), so it will not start without MT_BRIDGE_TOKEN: set it to 12 or more characters in your host\u2019s environment settings and paste the same value into MuzicTown.\n'); process.exit(1); }
  if (created) log('Created ' + file + ' . Add your stream keys there, or run: node muzictown-rtmp-bridge.js --setup');
  const ver = (() => { try { const r = spawnSync(cfg.ffmpeg, ['-version'], { encoding: 'utf8', windowsHide: true }); return r.status === 0 ? (/ffmpeg version (\S+)/.exec(r.stdout) || [])[1] : null; } catch (e) { return null; } })();
  console.log('\nMuzicTown RTMP bridge ' + VERSION);
  console.log('  ffmpeg      : ' + (ver ? 'found (' + ver + ')' : 'NOT FOUND - install it: winget install Gyan.FFmpeg  (then open a new window)'));
  console.log('  destinations: ' + cfg.destinations.map((d) => (isConfigured(d) ? '[x] ' : '[ ] ') + d.id + (isConfigured(d) ? ' ' + destKbps(d, cfg) + 'k' : '')).join('  '));
  console.log('  address     : ' + (isCloud(cfg) ? 'wss://<your-relay-host> (port ' + cfg.port + ', cloud relay)' : 'ws://127.0.0.1:' + cfg.port));
  console.log('  token       : ' + (isCloud(cfg) ? '(set by MT_BRIDGE_TOKEN; not printed in a cloud log)' : cfg.token + '   (paste it into the Broadcast Studio, step 2 > 3)'));
  console.log('  allowed     : ' + cfg.allowedOrigins.concat(o.origins).join(', ') + '\n');
  if (o.check) return;
  const b = await startBridge({ cfg, log, extraOrigins: o.origins, allowNoOrigin: o.allowNoOrigin || process.env.MT_BRIDGE_DEV === '1' });
  log(isCloud(cfg) ? 'Cloud relay listening on port ' + b.port + '. GET /healthz answers. Ctrl+C to stop.' : 'Listening on 127.0.0.1:' + b.port + '. Leave this window open while you stream. Ctrl+C to stop.');
  const bye = () => { b.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3500).unref(); };
  process.on('SIGINT', bye); process.on('SIGTERM', bye);
}
if (require.main === module) main().catch((e) => { console.error('\n' + e.message + '\n'); process.exit(1); });

module.exports = { sanitizeDests, KNOWN_INGEST, VERSION, videoMode, isCloud, cloudProblems, buildEncoderArgs, buildRelayArgs, audioPlan, startBridge, loadConfig, fullUrl, isConfigured, wsAccept, frame, WsConn, DEFAULTS, destKbps, BACKOFF_MS };
