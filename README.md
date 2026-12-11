---
title: MuzicTown Cloud Relay
emoji: 📡
colorFrom: orange
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# MuzicTown Cloud Relay 4.3.0

A free personal relay so that **nobody has to install anything on a phone or laptop** to go live on YouTube, Facebook, Instagram, TikTok and Twitch from the MuzicTown Broadcast Studio.
You launch it **once** (about a minute), paste its address and token **once** into MuzicTown, and from then on you can broadcast from any iPhone, Android phone or computer.

*(The block of settings at the very top of this file is what Hugging Face Spaces reads. Render and Railway ignore it.)*

## Two editions (v4.3): WebSocket is the default, WHIP is optional

| | **Default: WebSocket relay** (`Dockerfile`, `render.yaml`, `railway.json`) | **Optional: WHIP edition** (`Dockerfile.whip`, `render.whip.yaml`, `railway.whip.json`) |
|---|---|---|
| Browser sends | one secure WebSocket (`wss://`) | WebRTC (WHIP) at `https://<relay>/live/whip` |
| Needs | the **one HTTP port** every free host gives you | UDP / TCP **8189** reachable, or a TURN server |
| Runs on | **Render free, Hugging Face Spaces, Railway, Fly.io, any Docker host** | a VPS, an always-free VM, Railway with a TCP proxy, Fly.io |
| Inside | Node + ffmpeg + the v3 bridge (`muzictown-rtmp-bridge.js`) | Node + ffmpeg + MediaMTX + `relay-manager.js` (front door, token check, ffmpeg fan-out, 9:16 TikTok, optional HLS listener) |
| Cost to MuzicTown | $0 | $0 |

**Why the default changed.** Free Render and Hugging Face web services open one HTTP port. WebSocket traffic passes through it; WebRTC *media* does not (it needs UDP / TCP 8189), so WHIP could not connect there. Everything the Studio does (YouTube, Facebook, Instagram, TikTok, Twitch from one stream) works over the WebSocket path, on every free host. `relay-manager.js` therefore starts **no MediaMTX and no fan-out** unless `MT_ENABLE_WHIP=1` (which `Dockerfile.whip` sets); without it, WHIP / WHEP / HLS requests get a plain 404 that says why, and `/healthz` reports `"whip": false`.

**Studio side.** In **Pro Controls**, step 2, the free cloud relay card is listed first and is the recommended path; "Optional: WebRTC (WHIP)" is second. If you point the *My own WHIP relay* preset at a WebSocket-only relay, the Studio reads `/healthz`, sees there is no `"whip": true`, and says so in plain words before sending anything.

**WHIP edition notes.** Every WHIP request needs `Authorization: Bearer <MT_BRIDGE_TOKEN>` (12+ characters); the token is not passed on to MediaMTX, which listens on 127.0.0.1 only; CORS is limited to `https://muzictown.com` and `https://www.muzictown.com` (`MT_BRIDGE_ORIGINS`). H.264 from the browser is copied (no video CPU); VP8 / VP9 / AV1 gets a light 720p30 x264 re-encode; TikTok gets a 1080 x 1920 centre-crop (a re-encode). Environment: `MT_ENABLE_WHIP=1`, `MT_PUBLIC_LISTEN=1` (public `/listen` page and HLS, off by default), `MT_TURN_URL` / `MT_TURN_USER` / `MT_TURN_PASS`, `MT_WEBRTC_HOST`, and the same `MT_KEY_*` / `MT_URL_*` as the default edition. Pin MediaMTX once you have tested a release: `--build-arg MEDIAMTX_IMAGE=bluenviron/mediamtx:<tag>`.

**Honest limit.** Not exercised in the sandbox this was built in: the real MediaMTX, the Docker images, or any free host. The front door, config writer, ffmpeg arguments and supervisor are tested with stand-in programs (`node --test test/cast-live.relay.test.mjs`).

## How it works
Your browser sends **one** stream to your relay over a secure WebSocket (`wss://`). The relay hands it to every platform you ticked (RTMP). MuzicTown's own servers are never in the path, so MuzicTown pays nothing.

- **Video:** Chrome, Edge and Android send H.264, which the relay passes through untouched (no video encoding, so a small free instance is enough). If a browser sends VP8/VP9 instead, the relay does a light 720p30 re-encode and the studio tells you so.
- **Audio:** converted to AAC for each platform (128 kbps; Twitch 160 kbps).
- **Your stream keys live only here**, as environment variables of your relay. They are never sent to the browser.
- Protected by a token (min. 12 characters), an allow-list of origins (`https://muzictown.com`), and a delay on wrong guesses.

## Launch it (pick one, once)

### Render (free instance) - recommended
1. Put this folder in a **public GitHub repository** (see "Publishing this folder" below), then open  
   `https://render.com/deploy?repo=https://github.com/<you>/<repo>`  
   (the Studio's "Launch free cloud relay" button opens exactly this link).
2. Paste the stream keys you want (leave the rest empty), press **Deploy**.
3. When it is live, copy the service address (`https://muzictown-cloud-relay.onrender.com`) and, from **Environment**, the value of `MT_BRIDGE_TOKEN`.

### Hugging Face Space (Docker)
1. Create a Space with the **Docker** SDK and upload this folder (the settings block above is already in place), or use *Duplicate this Space* on a Space you published.
2. **Settings > Variables and secrets**: add secrets `MT_BRIDGE_TOKEN` (any 12+ characters) and `MT_KEY_YOUTUBE`, `MT_KEY_FACEBOOK`, ... as needed.
3. The address is `https://<owner>-<space>.hf.space`.

### Railway
1. New project > Deploy from GitHub repo > this folder. Railway reads `railway.json`.
2. Add the variables from the table below, then generate a public domain.

## Settings (environment variables)
| Variable | Meaning |
|---|---|
| `MT_BRIDGE_TOKEN` | **Required.** 12+ characters. Paste the same value into MuzicTown. |
| `MT_KEY_YOUTUBE`, `MT_KEY_FACEBOOK`, `MT_KEY_TWITCH` | Stream keys (server addresses are pre-filled). |
| `MT_URL_INSTAGRAM` + `MT_KEY_INSTAGRAM`, `MT_URL_TIKTOK` + `MT_KEY_TIKTOK`, `MT_URL_CUSTOM` + `MT_KEY_CUSTOM` | These platforms hand out an address and a key; paste both. Instagram's change every broadcast. |
| `MT_KBPS_<ID>` | Audio bitrate for one platform, 64-320 (default 128; Twitch 160). |
| `MT_BRIDGE_ORIGINS` | Comma-separated sites allowed to connect. Default `https://muzictown.com,https://www.muzictown.com`. |
| `MT_BRIDGE_HOST`, `PORT` | Set by the template / the host. |

`GET /healthz` answers `{ "ok": true }` for the host's health check. Nothing secret is on it.

## Free-tier facts (check the platform's current terms, they change)
- **Render free web service:** spins down after 15 minutes without inbound traffic and takes up to about a minute to wake (Render's docs and community posts agree on this; I checked them on the day this was written). The Studio shows "Waking your free relay..." and waits. Free web services share a monthly allowance of instance hours (750 h at the time of writing), so do not keep one pinged awake all month. A running broadcast sends data constantly (inbound WebSocket traffic), but I could not test a long broadcast on a real free Render instance, so treat "it stays awake while streaming" as expected, not proven.
- **Not tested on real free instances:** whether a free Render / Hugging Face / Railway instance has enough CPU for the audio conversion plus the copy, and whether their networks allow outbound RTMP(S) to every platform. The tests ran the real relay + ffmpeg + an RTMP receiver on one machine.
- **Hugging Face Spaces:** the Docker SDK listens on port 7860 (`app_port`) and runs the container as user 1000, which is the `node` user of the base image used here. If a platform will not connect from a Space, use Render.
- **Railway:** the free plan sleeps services when idle and its credits are limited; see their pricing page.
- A relay is meant for **your own** broadcasts. Respect each platform's rules and music-rights terms.

## Publishing this folder (one time, for the site owner)
`git init`, commit these files (`Dockerfile`, `muzictown-rtmp-bridge.js`, `package.json`, `render.yaml`, `railway.json`, `README.md`, `.dockerignore`), push to a **public** GitHub repo, then run the MuzicTown installer with `-RelayRepo https://github.com/<you>/<repo>` so the Studio's launch buttons point to it.

## Test it locally (optional)
```
MT_BRIDGE_TOKEN=change-me-please-123 MT_BRIDGE_HOST=0.0.0.0 PORT=7860 node muzictown-rtmp-bridge.js
curl http://127.0.0.1:7860/healthz
```
