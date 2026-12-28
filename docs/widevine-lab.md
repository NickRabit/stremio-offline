# Widevine development lab

`web/drm-lab.html` is a development-only page for checking Widevine without
touching the ordinary player. It is not an input to the production Vite build
and adds no switch or code path to the application.

Start the web development server from the repository root:

```sh
npm run dev:web
```

Open `http://localhost:5173/drm-lab.html` in a browser with a Widevine CDM,
normally desktop Chrome. The page loads Shaka Player only when this URL is
opened. An unavailable CDM, unsupported browser or refused licence appears as a
playback error.

The fixture is Shaka Player's public development demonstration:

- manifest: `https://storage.googleapis.com/shaka-demo-assets/angel-one-widevine/dash.mpd`
- licence: `https://cwip-shaka-proxy.appspot.com/no_auth`

It is not a provider integration. The page keeps no account, licence or media
data. After opening the page, the browser exposes `window.__drmLab` for the
manual checks:

```js
window.__drmLab.video.currentTime = 30
await window.__drmLab.video.play()
await window.__drmLab.destroy()
```

Check playback, seeking, pause, leaving the page and a reload. A successful
licence shows video in the element; destroying the lab releases Shaka and its
video attachment. The production player and its `hls.js` path remain unchanged.
