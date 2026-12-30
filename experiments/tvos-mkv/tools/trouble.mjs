// A stand-in between the player and the test server that can make trouble on purpose. Test addresses only.
// node trouble.mjs SERVER_PORT PORT OTHER_PORT ; then GET /__arm/<stall|cut|refuse|busy|redirect-host|redirect-port|none>
// The trouble touches only reads of the file itself (/api/media/). OTHER_PORT plays a foreign server and says which headers reached it.
import http from "node:http";
const [server, port, other] = process.argv.slice(2).map(Number);
let mode = "none", hits = 0, held = new Set(), foreign = [];
const pass = (req, res, watch) => {
  const up = http.request({ host: "127.0.0.1", port: server, path: req.url, method: req.method, headers: { ...req.headers, host: `localhost:${server}`, ...(req.headers.origin ? { origin: `http://localhost:${server}` } : {}) } }, (from) => {
    res.writeHead(from.statusCode, from.headers);
    from.on("data", (part) => {
      if (watch && mode === "stall") { from.pause(); held.add(res); return; }
      if (watch && mode === "cut") { res.destroy(); up.destroy(); return; }
      if (!res.write(part)) { from.pause(); res.once("drain", () => from.resume()); }
    });
    from.on("end", () => res.end());
  });
  up.on("error", () => res.destroy());
  res.on("close", () => { held.delete(res); up.destroy(); });
  req.pipe(up);
};
http.createServer((req, res) => {
  const armed = /^\/__arm\/([a-z-]+)$/.exec(req.url);
  if (armed) { mode = armed[1]; hits = 0; foreign = []; return res.end(mode); }
  if (req.url === "/__report") return res.setHeader("content-type", "application/json").end(JSON.stringify({ mode, hits, open: held.size, foreign }));
  const film = req.url.startsWith("/api/media/");
  if (film) hits += 1;
  if (film && mode === "refuse") return res.writeHead(401, { "content-type": "application/json" }).end("{}");
  if (film && mode === "busy") return res.writeHead(429, { "retry-after": "5" }).end();
  if (film && mode === "redirect-host") return res.writeHead(302, { location: `http://127.0.0.1:${other}${req.url}` }).end();
  if (film && mode === "redirect-port") return res.writeHead(302, { location: `http://localhost:${other}${req.url}` }).end();
  pass(req, res, film);
}).listen(port, "localhost");
const stranger = (req, res) => {
  foreign.push({ host: req.headers.host, headers: Object.keys(req.headers).sort(), cookie: "cookie" in req.headers, range: req.headers.range });
  // It has no session of its own, so it answers with a refusal; what matters is what it was sent.
  res.writeHead(403).end();
};
http.createServer(stranger).listen(other, "127.0.0.1");
http.createServer(stranger).listen(other, "::1");
