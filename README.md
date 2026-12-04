# IPTV Player

Watch the free public TV channels collected by [iptv-org/iptv](https://github.com/iptv-org/iptv) in any browser, from anywhere.

**Player:** https://lukewchaney.github.io/iptv-player/

## How it fits together

- `index.html` — the player (hosted on GitHub Pages). Pick a country or category, search, favourite, click to play.
- `relay/` — an optional **home relay** that runs on your home PC. Browsers block some streams (plain `http://` ones, and ones whose servers don't allow browsers). The player tries each channel directly first; if that fails, it asks the relay, which fetches the stream and re-sends it in a way the browser accepts. With the relay, the player can show nearly everything VLC can.
- Tailscale Funnel gives the relay a public `https://…ts.net` address, so it works away from home without opening ports on your router.

## Setting up the relay (once, on the home PC)

1. Install [Node.js](https://nodejs.org) (already installed on the home PC) and [Tailscale](https://tailscale.com/download). Sign in to Tailscale.
2. In the Tailscale admin console, allow Funnel if it asks (Access controls → Funnel).
3. Run in PowerShell:
   ```powershell
   & "C:\Users\lukew\Documents\IPTV Player\relay\setup.ps1"
   ```
   It makes a secret key (`relay/config.json`, never committed), starts the relay with Windows (before log-in; one admin prompt), turns on Funnel, and copies a **setup link** to the clipboard.
4. Open the setup link once on each phone / laptop / TV browser. The ⚙ Relay button turns green (✓) when connected. Keep the link private: it contains the key.

To get the link again later, open ⚙ Relay on a device that's already set up → **Copy setup link**.

## Limits

- The home PC must be on and awake (set Windows sleep to "Never" when plugged in). After a sleep it resumes on wake; after a restart it starts before log-in. Check: `https://<your-pc>.ts.net/health` shows "ok".
- Video sent through the relay uses your home upload speed (about 3–5 Mbps per HD channel) and Tailscale Funnel's speed limits.
- Channels that are offline, or only available in their own country, still won't play.

## Relay details

- `relay/relay.js` — no dependencies. Endpoints: `/health`, `/ping?k=KEY`, `/p?u=URL&k=KEY[&ua=…&ref=…]`. Rewrites HLS playlists so every chunk goes through the relay, and passes on the user-agent/referrer some channels need.
- `/x?u=URL&k=KEY` — **converter**: FFmpeg (path in `config.json`) turns formats browsers can't play (rtmp, rtsp, raw .ts/.flv, non-H.264 video) into a live HLS stream at `/x/<session>/index.m3u8`. H.264 is copied (light on the PC), other video is re-encoded. Up to 3 at once; a conversion stops 45 s after nobody is watching. The player tries: direct → relay → converter.
- It refuses to fetch addresses on the home network or the PC itself, and every request needs the key.
- Stop it: `Stop-ScheduledTask "IPTV Relay"`. Remove it: `Unregister-ScheduledTask "IPTV Relay"` and `tailscale funnel reset`.
