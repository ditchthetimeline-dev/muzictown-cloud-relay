#!/usr/bin/env node
/* MuzicTown Cloud Relay 4.3.0 - relay-manager.js: the front door and supervisor of the free cloud relay (zero dependencies).
   One container, one public port ($PORT), three engines behind it:
     1. the v3 WebSocket bridge (muzictown-rtmp-bridge.js)  browser -> wss -> ffmpeg -> RTMP. Works on EVERY free host, because it needs only the one HTTP port.
     2. MediaMTX (bluenviron/mediamtx)                      browser -> WHIP (WebRTC) -> MediaMTX path "live". Low-RAM ingest; needs the host to let WebRTC media in (UDP / TCP 8189, or a TURN server: see README).
     3. an ffmpeg fan-out (the restreamer / katsstreamingtoolkit pattern)  reads MediaMTX's "live" path and pushes it to every destination whose key is set (YouTube, Facebook, Instagram, Twitch, custom),
        plus a 9:16 vertical rendition for TikTok, plus an optional public HLS / WHEP listener endpoint (the Owncast-style "watch it here" page).
   This file: (a) proxies the single public port to those engines and checks the bearer token on every WHIP request, (b) writes MediaMTX's config, (c) starts and restarts the processes, (d) answers /healthz.
   Stream keys live only in this container's environment (MT_KEY_*), never in the browser. Cost to MuzicTown: $0 (nothing passes through a MuzicTown server).
   Usage: node relay-manager.js serve | write-config | print-plan.   v4.3: WebSocket only unless MT_ENABLE_WHIP=1.     Created by Ashwani Kumar Sharma for muzictown.com */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VERSION = '4.3.0';
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const DEST_DEFAULTS = [
  { id: 'youtube', label: 'YouTube Live', url: 'rtmps://a.rtmps.youtube.com:443/live2', kbps: 128 },
  { id: 'facebook', label: 'Facebook Live', url: 'rtmps://live-api-s.facebook.com:443/rtmp/', kbps: 128 },
  { id: 'instagram', label: 'Instagram Live', url: '', kbps: 128 },
  { id: 'tiktok', label: 'TikTok LIVE', url: '', kbps: 128, vertical: true },
  { id: 'twitch', label: 'Twitch', url: 'rtmp://live.twitch.tv/app', kbps: 160 },
  { id: 'custom', label: 'Custom RTMP(S)', url: '', kbps: 128 }
];

/* ---------------------------------------------------------------- pure helpers (unit-tested) */
function envId(id) { return String(id).toUpperCase().replace(/[^A-Z0-9]/g, '_'); }
function destinationsFromEnv(env) {
  env = env || process.env;
  return DEST_DEFAULTS.map((d) => {
    const E = envId(d.id), url = String(env['MT_URL_' + E] || d.url || '').trim(), key = String(env['MT_KEY_' + E] || '').trim(), kbps = Math.max(64, Math.min(320, Number(env['MT_KBPS_' + E]) || d.kbps));
    return { id: d.id, label: d.label, url, key, kbps, vertical: !!d.vertical, configured: /^rtmps?:\/\//i.test(url) && key.length > 0 };
  });
}
function fullUrl(d) { return d.key ? d.url.replace(/\/+$/, '') + '/' + d.key : d.url; }
function redact(text, dests, token) { const secrets = dests.map((d) => d.key).concat([token || '']).filter((k) => k && k.length >= 4); return secrets.reduce((a, k) => a.split(k).join('***'), String(text)); }
/* videoMode: 'copy' when MediaMTX reports H.264 (no CPU), 'light' (720p30 x264 ultrafast) for anything else */
function videoModeFor(tracksText) { return /h\.?264|avc/i.test(String(tracksText || '')) ? 'copy' : (/vp8|vp9|av1/i.test(String(tracksText || '')) ? 'light' : 'copy'); }
function ffmpegArgs(dest, opt) {
  opt = opt || {}; const src = opt.src || 'rtsp://127.0.0.1:8554/live', mode = opt.mode || 'copy';
  const a = ['-hide_banner', '-loglevel', 'warning', '-rtsp_transport', 'tcp', '-i', src];
  const x264 = (kbps) => ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60', '-b:v', kbps + 'k', '-maxrate', kbps + 'k', '-bufsize', (kbps * 2) + 'k'];
  if (dest.vertical && !opt.sourceIsVertical) a.push('-vf', 'crop=ih*9/16:ih,scale=1080:1920', ...x264(3500));      // 9:16 centre crop of a 16:9 picture (needs a re-encode)
  else if (mode === 'light') a.push('-vf', 'scale=-2:720', ...x264(2500));
  else a.push('-c:v', 'copy');
  a.push('-c:a', 'aac', '-b:a', dest.kbps + 'k', '-ar', '48000', '-ac', '2', '-f', 'flv', fullUrl(dest));
  return a;
}
function mediamtxYaml(env) {
  env = env || process.env;
  const host = String(env.MT_WEBRTC_HOST || env.MT_PUBLIC_IP || '').trim(), turn = String(env.MT_TURN_URL || '').trim();
  const L = [
    '# MuzicTown Cloud Relay 4.3.0: MediaMTX configuration (written by relay-manager.js; edit tools/cloud-relay/mediamtx.yml for a static copy)',
    'logLevel: info', 'api: yes', 'apiAddress: 127.0.0.1:9997',
    'rtsp: yes', 'rtspAddress: 127.0.0.1:8554', 'rtmp: no', 'srt: no',
    'hls: yes', 'hlsAddress: 127.0.0.1:8888', 'hlsVariant: lowLatency', 'hlsAlwaysRemux: no',
    'webrtc: yes', 'webrtcAddress: 127.0.0.1:8889',
    'webrtcLocalUDPAddress: :8189', 'webrtcLocalTCPAddress: :8189'
  ];
  L.push('webrtcAdditionalHosts: [' + (host ? JSON.stringify(host) : '') + ']');
  if (turn) { L.push('webrtcICEServers2:', '  - url: ' + JSON.stringify(turn)); if (env.MT_TURN_USER) L.push('    username: ' + JSON.stringify(String(env.MT_TURN_USER))); if (env.MT_TURN_PASS) L.push('    password: ' + JSON.stringify(String(env.MT_TURN_PASS))); L.push('    clientOnly: false'); }
  else L.push('webrtcICEServers2: []');
  L.push('# only this container (the front door) may talk to MediaMTX; the front door checks the bearer token', 'authMethod: internal', 'authInternalUsers:', '  - user: any', '    pass:', "    ips: ['127.0.0.1', '::1']", '    permissions:', '      - action: publish', '      - action: read', '      - action: api', '      - action: metrics',
    'paths:', '  live:', '    source: publisher', '  all_others:');
  return L.join('\n') + '\n';
}
function authOk(req, token) {
  if (!token || token.length < 12) return false;
  const h = String(req.headers.authorization || ''), m = /^Bearer\s+(.+)$/i.exec(h); let given = m ? m[1].trim() : '';
  if (!given) { try { given = new URL(req.url, 'http://x').searchParams.get('token') || ''; } catch (e) { given = ''; } }
  const a = Buffer.from(given), b = Buffer.from(token); return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function routeFor(url) {
  const p = String(url || '/').split('?')[0];
  if (p === '/healthz') return 'health';
  if (/^\/live\/whip(\/|$)/.test(p)) return 'whip';
  if (/^\/live\/whep(\/|$)/.test(p)) return 'whep';
  if (/^\/hls\/live(\/|$)/.test(p)) return 'hls';
  if (p === '/listen' || p === '/listen/') return 'listen';
  return 'bridge';
}
function listenerPage() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>MuzicTown live</title><style>html,body{margin:0;height:100%;background:#0b0710;color:#f3f1fb;font:16px system-ui}main{display:grid;place-items:center;height:100%;gap:12px;padding:16px}video{width:min(100%,960px);background:#000;border-radius:14px}</style></head><body><main><video id="v" controls autoplay playsinline></video><p>MuzicTown.com</p></main>' +
    '<script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script><script>var v=document.getElementById("v"),u="/hls/live/index.m3u8";if(v.canPlayType("application/vnd.apple.mpegurl"))v.src=u;else if(window.Hls&&Hls.isSupported()){var h=new Hls({lowLatencyMode:true});h.loadSource(u);h.attachMedia(v)}</script></body></html>';
}
/* ---------------------------------------------------------------- the front door */
function makeProxy(opt) {
  const token = opt.token || '', origins = opt.origins || ['https://muzictown.com', 'https://www.muzictown.com'], up = opt.upstream, publicListen = !!opt.publicListen, whipOn = opt.whip !== false, status = opt.status || (() => ({}));
  const hostPort = (s) => { const [h, p] = String(s).split(':'); return { host: h, port: Number(p) }; };
  const cors = (req, res) => { const o = req.headers.origin; if (o && origins.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Expose-Headers', 'Location, Link, ETag'); } };
  function forward(req, res, target, rewrite) {
    const t = hostPort(target), headers = Object.assign({}, req.headers); delete headers.authorization; delete headers.host; headers.host = target;
    const pr = http.request({ host: t.host, port: t.port, method: req.method, path: rewrite ? rewrite(req.url) : req.url, headers }, (r) => { const h = Object.assign({}, r.headers); delete h['access-control-allow-origin']; cors(req, res); res.writeHead(r.statusCode, h); r.pipe(res); });
    pr.on('error', () => { if (!res.headersSent) { cors(req, res); res.writeHead(502, { 'content-type': 'text/plain' }); } res.end('The relay engine is not ready yet.'); });
    req.pipe(pr);
  }
  const server = http.createServer((req, res) => {
    const route = routeFor(req.url);
    if (route === 'health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(Object.assign({ ok: true, version: VERSION }, status()))); }
    if (req.method === 'OPTIONS' && (route === 'whip' || route === 'whep')) {
      if (!(req.headers.origin && origins.includes(req.headers.origin))) { res.writeHead(403); return res.end(); }
      cors(req, res); res.writeHead(204, { 'access-control-allow-methods': 'POST, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, if-match', 'access-control-max-age': '600' }); return res.end();
    }
    if (!whipOn && (route === 'whip' || route === 'whep' || route === 'hls' || route === 'listen')) {
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('WHIP is off on this relay: it takes the WebSocket path (wss://), which free hosts allow. Run Dockerfile.whip with MT_ENABLE_WHIP=1 on a server where UDP / TCP 8189 is open to use WebRTC.');
    }
    if (route === 'whip') {
      if (!token || token.length < 12) { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('Set MT_BRIDGE_TOKEN (12+ characters) to enable WHIP.'); }
      if (!authOk(req, token)) { return setTimeout(() => { cors(req, res); res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Bearer' }); res.end('Unauthorized'); }, 500); }
      return forward(req, res, up.webrtc);
    }
    if (route === 'whep' || route === 'hls' || route === 'listen') {
      if (!publicListen) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('The public listener endpoint is off (set MT_PUBLIC_LISTEN=1).'); }
      if (route === 'listen') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(listenerPage()); }
      return forward(req, res, route === 'hls' ? up.hls : up.webrtc, route === 'hls' ? (u) => u.replace(/^\/hls/, '') : null);
    }
    return forward(req, res, up.bridge);
  });
  server.on('upgrade', (req, socket, head) => {       /* WebSocket (the v3 bridge): a plain TCP pipe, so the bridge still checks its own Origin and token */
    const t = hostPort(up.bridge), s2 = net.connect(t.port, t.host, () => { s2.write(req.method + ' ' + req.url + ' HTTP/1.1\r\n' + Object.keys(req.headers).map((k) => k + ': ' + req.headers[k]).join('\r\n') + '\r\n\r\n'); if (head && head.length) s2.write(head); socket.pipe(s2); s2.pipe(socket); });
    s2.on('error', () => socket.destroy()); socket.on('error', () => s2.destroy());
  });
  return server;
}
/* ---------------------------------------------------------------- supervisor */
function serve(env) {
  env = env || process.env;
  const PORT = Number(env.PORT || env.MT_BRIDGE_PORT || 7860), BRIDGE_PORT = Number(env.MT_INNER_BRIDGE_PORT || 7861), token = String(env.MT_BRIDGE_TOKEN || '').trim();
  const dests = destinationsFromEnv(env), log = (m) => console.log('[relay] ' + redact(m, dests, token));
  /* v4.3: the WebSocket-to-RTMP path (the v3 bridge) is the default and needs only the one HTTP port every free host gives. MediaMTX / WHIP / the fan-out start only with MT_ENABLE_WHIP=1 (Dockerfile.whip, a server with UDP 8189 open). */
  const whipOn = String(env.MT_ENABLE_WHIP || '') === '1';
  const state = { mediamtx: 'off', bridge: 'off', ready: false, fanout: [] }, kids = new Set(), fan = new Map(); let down = false;
  const bin = env.MT_MEDIAMTX_BIN || '/usr/local/bin/mediamtx', ff = env.MT_FFMPEG || 'ffmpeg', apiBase = env.MT_API || '127.0.0.1:9997';
  const cfgFile = env.MT_MEDIAMTX_CONFIG || '/tmp/mediamtx.yml';
  function run(name, cmd, args, opts, onExit) {
    const nodeFixture = /\.(?:c|m)?js$/i.test(String(cmd));
    const p = spawn(nodeFixture ? process.execPath : cmd, nodeFixture ? [cmd, ...args] : args, Object.assign({ stdio: ['ignore', 'pipe', 'pipe'] }, opts)); kids.add(p);
    p.stdout.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => log(name + ': ' + l))); p.stderr.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => log(name + ': ' + l)));
    p.on('error', (e) => { kids.delete(p); log(name + ' could not start: ' + e.message); onExit && onExit(-1); }); p.on('exit', (c) => { kids.delete(p); onExit && onExit(c); }); return p;
  }
  /* MediaMTX (optional: without the binary the relay is the v3 WebSocket relay only) */
  let tries = 0; const startMtx = () => { fs.writeFileSync(cfgFile, mediamtxYaml(env)); state.mediamtx = 'starting'; run('mediamtx', bin, [cfgFile], {}, (c) => { state.mediamtx = 'off'; if (down || c === -1 || tries > 20) return; setTimeout(startMtx, BACKOFF_MS[Math.min(tries++, 4)]); }); };
  if (whipOn && fs.existsSync(bin)) startMtx(); else log(whipOn ? 'MediaMTX not found at ' + bin + ': WHIP is off, the WebSocket relay still works.' : 'WHIP is off (default): WebSocket relay only.');
  /* the v3 WebSocket bridge, inside */
  const bridgeScript = env.MT_BRIDGE_SCRIPT || path.join(__dirname, 'muzictown-rtmp-bridge.js'); let bt = 0;
  const startBridge = () => { state.bridge = 'starting'; run('bridge', process.execPath, [bridgeScript], { env: Object.assign({}, env, { MT_BRIDGE_PORT: String(BRIDGE_PORT), PORT: '', MT_BRIDGE_HOST: '127.0.0.1', MT_BRIDGE_CLOUD: '1' }) }, (c) => { state.bridge = 'off'; if (down || bt > 20) return; setTimeout(startBridge, BACKOFF_MS[Math.min(bt++, 4)]); }); };
  if (fs.existsSync(bridgeScript)) startBridge();
  /* fan-out: when MediaMTX says "live" is ready, one ffmpeg per configured destination; when it is not, stop them all */
  function stopFan() { fan.forEach((f) => { f.stop = true; try { f.p && f.p.kill('SIGTERM'); } catch (e) { /* gone */ } }); fan.clear(); state.fanout = []; }
  function startFan(tracks) {
    const mode = videoModeFor(tracks), vertical = /1080x1920|9:16/.test(String(tracks)), list = dests.filter((d) => d.configured);
    list.forEach((d) => {
      if (fan.has(d.id)) return; const f = { stop: false, p: null, n: 0 }; fan.set(d.id, f);
      const go = () => { if (f.stop) return; f.p = run('ffmpeg:' + d.id, ff, ffmpegArgs(d, { mode, sourceIsVertical: vertical }), {}, (c) => { if (down || f.stop) return; setTimeout(go, BACKOFF_MS[Math.min(f.n++, 4)]); }); }; go();
    });
    state.fanout = list.map((d) => d.id + (d.vertical ? ' (9:16)' : '')); log('fan-out started: ' + (state.fanout.join(', ') || 'no destination has a key') + ' [video ' + mode + ']');
  }
  const poll = setInterval(() => {
    if (down || !whipOn) return;
    const t = apiBase.split(':'); const r = http.get({ host: t[0], port: Number(t[1]), path: '/v3/paths/get/live', timeout: 1500 }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) { /* not ready */ } const ready = !!(j && (j.ready === true || j.available === true)); if (ready && !state.ready) { state.ready = true; startFan(JSON.stringify(j.tracks || j.tracks2 || '')); } else if (!ready && state.ready) { state.ready = false; stopFan(); log('the live path ended: fan-out stopped'); } });
    }); r.on('error', () => {}); r.on('timeout', () => r.destroy());
  }, 2000);
  const server = makeProxy({ token, upstream: { webrtc: '127.0.0.1:8889', hls: '127.0.0.1:8888', bridge: '127.0.0.1:' + BRIDGE_PORT }, origins: String(env.MT_BRIDGE_ORIGINS || 'https://muzictown.com,https://www.muzictown.com').split(',').map((s) => s.trim()).filter(Boolean), publicListen: whipOn && env.MT_PUBLIC_LISTEN === '1', whip: whipOn, status: () => ({ whip: whipOn, mediamtx: state.mediamtx, bridge: state.bridge, live: state.ready, fanout: state.fanout }) });
  server.listen(PORT, env.MT_BIND || '0.0.0.0', () => log('front door on :' + PORT + ' (token ' + (token.length >= 12 ? 'set' : 'MISSING') + '; ' + dests.filter((d) => d.configured).length + ' destination(s) configured; WHIP ' + (whipOn ? 'on' : 'off (WebSocket only)') + '; public listener ' + (whipOn && env.MT_PUBLIC_LISTEN === '1' ? 'on' : 'off') + ')'));
  const bye = () => { down = true; clearInterval(poll); stopFan(); kids.forEach((k) => { try { k.kill('SIGTERM'); } catch (e) { /* gone */ } }); server.close(); if (env.MT_NO_EXIT !== '1') setTimeout(() => process.exit(0), 300); };
  if (env.MT_NO_EXIT !== '1') { process.on('SIGTERM', bye); process.on('SIGINT', bye); }
  return { server, state, stop: bye, destinations: dests };
}

module.exports = { whipEnabled: (env) => String((env || process.env).MT_ENABLE_WHIP || '') === '1', VERSION, destinationsFromEnv, ffmpegArgs, mediamtxYaml, authOk, routeFor, makeProxy, serve, videoModeFor, redact, listenerPage, fullUrl };
if (require.main === module) {
  const cmd = process.argv[2] || 'serve';
  if (cmd === 'write-config') process.stdout.write(mediamtxYaml(process.env));
  else if (cmd === 'print-plan') { const d = destinationsFromEnv(process.env); console.log(JSON.stringify({ version: VERSION, destinations: d.map((x) => ({ id: x.id, configured: x.configured, vertical: x.vertical, kbps: x.kbps })) }, null, 2)); }
  else serve(process.env);
}
