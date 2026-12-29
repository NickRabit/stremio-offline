import assert from "node:assert/strict";
import { test } from "node:test";
import { ManifestRefused, rewriteDashManifest } from "./dash-manifest.js";

const SOURCE = "https://cdn.example/films/one/manifest.mpd?signed=secret";
const PREFIX = "/api/online/abc/media";
const rewrite = (body: string, attrs = "", drm?: "widevine" | "fairplay") => rewriteDashManifest(
  `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" xmlns:xlink="http://www.w3.org/1999/xlink" type="static"${attrs}>${body}</MPD>`,
  SOURCE, PREFIX, drm);
const MARK = '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>';
const set = (body: string) => `<Period><AdaptationSet mimeType="video/mp4">${MARK}${body}</AdaptationSet></Period>`;
/** The address behind the path a player would build. */
const reach = (manifest: ReturnType<typeof rewrite>, path: string) => {
  assert.ok(path.startsWith(`${PREFIX}/`), path);
  const [entry, ...rest] = path.slice(PREFIX.length + 1).split("/");
  return manifest.addressOf(entry, rest);
};
const attr = (xml: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(xml)?.[1] ?? assert.fail(`${name} is missing in ${xml}`);

test("only a protected picture counts, not protected subtitles beside a clear one", () => {
  const group = (attrs: string, mark = "") => `<AdaptationSet ${attrs}>${mark}<Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation></AdaptationSet>`;
  const period = (...groups: string[]) => `<Period>${groups.join("")}</Period>`;
  const clear = group('mimeType="video/mp4"');
  for (const attrs of ['mimeType="application/mp4" codecs="stpp"', 'mimeType="application/mp4" codecs="wvtt"', 'codecs="mp4a.40.2"', 'id="1"', 'contentType="audio" codecs="avc1"']) {
    assert.throws(() => rewrite(period(clear, group(attrs, MARK))), ManifestRefused, attrs);
  }
  for (const attrs of ['contentType="video"', 'mimeType="video/mp4" codecs="hvc1.2"', 'codecs="avc1.64001f"']) rewrite(period(group(attrs, MARK)));
});

test("a clear form beside the protected picture is left out, a clear introduction stays", () => {
  const group = (id: string, mark = "") => `<AdaptationSet mimeType="video/mp4">${mark}<Representation id="${id}" bandwidth="1"><BaseURL>${id}.mp4</BaseURL></Representation></AdaptationSet>`;
  const manifest = rewrite(`<Period>${group("intro")}</Period><Period>${group("film", MARK)}${group("clear")}<AdaptationSet mimeType="audio/mp4"><Representation id="sound" bandwidth="1"><BaseURL>s.mp4</BaseURL></Representation></AdaptationSet></Period>`);
  const found = [0, 1, 2, 3].map((entry) => manifest.addressOf(String(entry), ["f"])?.replace(/.*\//, ""));
  assert.deepEqual(found, ["intro.mp4", "film.mp4", "s.mp4", undefined]);
  assert.equal(manifest.xml.match(/<AdaptationSet/g)?.length, 3);
});

test("a segment template leads back here and to exactly the addresses it named", () => {
  const manifest = rewrite(set(`
    <SegmentTemplate timescale="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/b$Bandwidth%08d$/seg-$Number%05d$.m4s?t=$$1" startNumber="1"/>
    <Representation id="video/1080" bandwidth="4500000"/><Representation id="low" bandwidth="800000"/>`));
  const media = attr(manifest.xml, "media");
  assert.match(media, /^\/api\/online\/abc\/media\/\d+\/\$RepresentationID\$\/\$Number%05d\$$/);
  assert.equal(reach(manifest, media.replace("$RepresentationID$", "r0").replace("$Number%05d$", "00007")),
    "https://cdn.example/films/one/video/1080/b04500000/seg-00007.m4s?t=$1");
  assert.equal(reach(manifest, attr(manifest.xml, "initialization").replace("$RepresentationID$", "r1")),
    "https://cdn.example/films/one/low/init.mp4");
  assert.doesNotMatch(manifest.xml, /cdn\.example|secret|seg-|video\/1080/);
});

test("a template above variants kept in different places is filled in for each one", () => {
  const manifest = rewrite(`<BaseURL>https://media.example/base/</BaseURL>${set(`
    <SegmentTemplate media="$Time$.m4s"/>
    <Representation id="a" bandwidth="1"><BaseURL>a/</BaseURL></Representation>
    <Representation id="b" bandwidth="2"><BaseURL>https://other.example/b/</BaseURL></Representation>`)}`);
  const path = attr(manifest.xml, "media").replace("$Time$", "900719925474099312");
  assert.equal(reach(manifest, path.replace("$RepresentationID$", "r0")), "https://media.example/base/a/900719925474099312.m4s");
  assert.equal(reach(manifest, path.replace("$RepresentationID$", "r1")), "https://other.example/b/900719925474099312.m4s");
  assert.doesNotMatch(manifest.xml, /BaseURL|example/);
});

test("a single-file variant and a segment list keep their ranges", () => {
  const manifest = rewrite(set(`
    <Representation id="one" bandwidth="1"><BaseURL>one.mp4</BaseURL><SegmentBase indexRange="100-200"><Initialization range="0-99"/></SegmentBase></Representation>
    <Representation id="two" bandwidth="2"><BaseURL>two/</BaseURL><SegmentList duration="2"><Initialization sourceURL="i.mp4"/><SegmentURL media="1.m4s"/><SegmentURL mediaRange="5-9"/></SegmentList></Representation>`));
  const bases = [...manifest.xml.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g)].map((match) => reach(manifest, match[1]));
  assert.deepEqual(bases, ["https://cdn.example/films/one/one.mp4", "https://cdn.example/films/one/two/"]);
  assert.equal(reach(manifest, attr(manifest.xml, "sourceURL")), "https://cdn.example/films/one/two/i.mp4");
  assert.equal(reach(manifest, attr(manifest.xml, "media")), "https://cdn.example/films/one/two/1.m4s");
  assert.match(manifest.xml, /indexRange="100-200"/);
  assert.match(manifest.xml, /mediaRange="5-9"/);
});

test("only paths the description named are answered", () => {
  const manifest = rewrite(set(`<SegmentTemplate media="$RepresentationID$-$Number$.m4s"/><Representation id="a" bandwidth="1"/>`)
    + set(`<Representation id="a" bandwidth="1"><BaseURL>x.mp4</BaseURL></Representation>`));
  assert.ok(manifest.addressOf("0", ["r0", "1"]));
  for (const [entry, rest] of [
    ["0", ["r0"]], ["0", ["r0", "1", "2"]], ["0", ["r0", "../x"]], ["0", ["r0", "1e3"]], ["0", ["a", "1"]], ["0", ["r1", "1"]],
    ["0", ["__proto__", "1"]], ["1", ["g"]], ["1", []], ["1", ["f", "x"]], ["9", ["f"]], ["-1", ["f"]], ["constructor", ["f"]],
  ] as Array<[string, string[]]>) assert.equal(manifest.addressOf(entry, rest), undefined, `${entry}/${rest.join("/")}`);
});

test("only Widevine and the common marking of encryption reach the player", () => {
  const manifest = rewrite(set(`
    <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="1234"/>
    <ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"><cenc:pssh>AAAA</cenc:pssh><ms:laurl xmlns:ms="urn:microsoft" licenseUrl="https://licence.example/"/></ContentProtection>
    <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"><mspr:pro xmlns:mspr="urn:microsoft:playready">QUJD</mspr:pro></ContentProtection>
    <Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation>`));
  assert.match(manifest.xml, /cenc:default_KID="1234"/);
  assert.match(manifest.xml, /<cenc:pssh>AAAA<\/cenc:pssh>/);
  assert.doesNotMatch(manifest.xml, /laurl|licence\.example|9a04f079|QUJD/);
});

test("an introduction offers only the subtitles the film after it has", () => {
  const text = (id: string, lang: string, role = "subtitle", how = 'contentType="text"') =>
    `<AdaptationSet ${how} lang="${lang}"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="${role}"/><Representation id="${id}" bandwidth="1"><BaseURL>${id}.vtt</BaseURL></Representation></AdaptationSet>`;
  const picture = (id: string, mark = "") => `<AdaptationSet mimeType="video/mp4" lang="da">${mark}<Representation id="${id}" bandwidth="1"><BaseURL>${id}.mp4</BaseURL></Representation></AdaptationSet>`;
  const sound = '<AdaptationSet contentType="audio" lang="da"><Representation id="s" bandwidth="1"><BaseURL>s.mp4</BaseURL></Representation></AdaptationSet>';
  const languages = (xml: string) => xml.split("<Period").slice(1).map((period) =>
    [...period.matchAll(/<AdaptationSet[^>]*lang="([^"]+)"[^>]*><Role[^>]*value="([^"]+)"/g)].map(([, lang, role]) => `${lang} ${role}`));
  const trailer = `<Period>${picture("t")}${sound}${text("a", "da")}${text("b", "CS")}${text("c", "en", "forced-subtitle")}${text("d", "sv", "subtitle", 'mimeType="application/ttml+xml"')}</Period>`;
  const film = `<Period>${picture("f", MARK)}${text("e", "cs")}${text("g", "en")}</Period>`;
  const { xml } = rewrite(trailer + film);
  assert.deepEqual(languages(xml), [["CS subtitle"], ["cs subtitle", "en subtitle"]]);
  assert.match(xml, /contentType="audio" lang="da"/, "the sound and the picture of the introduction stay");
  assert.equal(xml.match(/mimeType="video\/mp4"/g)?.length, 2);
  assert.deepEqual(languages(rewrite(`<Period>${picture("t")}${text("a", "da")}</Period><Period>${picture("f", MARK)}</Period>`).xml), [[], []]);
  // What comes after the film has begun is the film's own.
  assert.deepEqual(languages(rewrite(film + trailer).xml)[1], ["da subtitle", "CS subtitle", "en forced-subtitle", "sv subtitle"]);
});

test("a FairPlay DASH variant replaces the other protection systems only for cbcs", () => {
  const body = `
    <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cbcs" cenc:default_KID="1234"/>
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"><cenc:pssh>AAAA</cenc:pssh></ContentProtection>
    <Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation>`;
  const document = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static"><Period><AdaptationSet mimeType="video/mp4">${body}</AdaptationSet></Period></MPD>`;
  const manifest = rewriteDashManifest(document, SOURCE, PREFIX, "fairplay");
  assert.match(manifest.xml, /value="cbcs" cenc:default_KID="1234"/);
  assert.match(manifest.xml, /94ce86fb-07ff-4f43-adb8-93d2fa968ca2/);
  assert.doesNotMatch(manifest.xml, /edef8ba9|<cenc:pssh>AAAA/);
  assert.throws(() => rewriteDashManifest(document.replace('value="cbcs"', 'value="cenc"'), SOURCE, PREFIX, "fairplay"), ManifestRefused);
});

test("reports, clocks and outside addresses are left out", () => {
  const manifest = rewrite(`<ProgramInformation moreInformationURL="https://info.example/"/><Location>https://cdn.example/again.mpd</Location>
    <Metrics metrics="x"><Reporting schemeIdUri="urn:x" value="https://report.example/"/></Metrics>
    <UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-iso:2014" value="https://time.example/"/>
    ${set(`<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/><SupplementalProperty schemeIdUri="urn:x" value="//track.example/"/>
    <Label>Original &amp; "loud" &lt;5.1&gt;</Label>
    <Representation id="a" bandwidth="1" note="https://note.example/"><BaseURL>a.mp4</BaseURL></Representation>`)}`);
  assert.doesNotMatch(manifest.xml, /\.example/);
  assert.match(manifest.xml, /dashif\.org\/guidelines\/trickmode/);
  assert.match(manifest.xml, /<Label>Original &amp; &quot;loud&quot; &lt;5\.1&gt;<\/Label>/);
});

test("a description this server cannot vouch for is refused", () => {
  const variant = `<Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation>`;
  for (const [why, body] of Object.entries({
    "plain HTTP": set(`<Representation id="a" bandwidth="1"><BaseURL>http://cdn.example/a.mp4</BaseURL></Representation>`),
    "a file": set(`<Representation id="a" bandwidth="1"><BaseURL>file:///etc/passwd</BaseURL></Representation>`),
    "credentials": set(`<Representation id="a" bandwidth="1"><BaseURL>https://u:p@cdn.example/a.mp4</BaseURL></Representation>`),
    "another document": `<Period xlink:href="https://cdn.example/period.xml"/>${set(variant)}`,
    "an unknown variable": set(`<SegmentTemplate media="$Secret$.m4s"/>${variant}`),
    "half a variable": set(`<SegmentTemplate media="$Number.m4s"/>${variant}`),
    "nothing to play": "<Period/>",
    "an essential address": set(`<EssentialProperty schemeIdUri="urn:x" value="https://x.example/"/>${variant}`),
    "a shared address": set(`<SegmentList><Initialization sourceURL="i.mp4"/></SegmentList><Representation id="a" bandwidth="1"><BaseURL>a/</BaseURL></Representation>`),
    "segments named twice": set(`<SegmentTemplate media="a"/><SegmentTemplate media="b"/>${variant}`),
    "an endless address": set(`<Representation id="a" bandwidth="1"><BaseURL>${"a".repeat(5000)}</BaseURL></Representation>`),
    "too many variants": set(`<Representation/>`.repeat(2001)),
    "depth": `${"<Period>".repeat(40)}${"</Period>".repeat(40)}`,
    "broken XML": "<Period>",
  })) assert.throws(() => rewrite(body), ManifestRefused, why);
  assert.throws(() => rewriteDashManifest(`<MPD type="dynamic">${set(variant)}</MPD>`, SOURCE, PREFIX), ManifestRefused);
  assert.throws(() => rewriteDashManifest(`<!DOCTYPE MPD [<!ENTITY a "b">]><MPD>${set(variant)}</MPD>`, SOURCE, PREFIX), ManifestRefused);
  assert.throws(() => rewriteDashManifest("<html/>", SOURCE, PREFIX), ManifestRefused);
  assert.throws(() => rewriteDashManifest("", SOURCE, PREFIX), ManifestRefused);
});

test("an address standing where DASH has none does not reach the player", () => {
  const hidden = `<BaseURL>https://hidden.example/?token=T</BaseURL>`;
  const manifest = rewrite(set(`<ContentComponent id="1">${hidden}</ContentComponent><Role schemeIdUri="urn:x" value="main">${hidden}</Role>
    <Representation id="a" bandwidth="1"><BaseURL>a.mp4</BaseURL><SegmentURL media="loose.m4s?token=T"/>
      <Representation id="inner">${hidden}<SegmentTemplate media="inner.m4s?token=T"/></Representation></Representation>`)
    + `<AdaptationSet>${hidden}</AdaptationSet>`);
  assert.doesNotMatch(manifest.xml, /hidden|token|loose|inner/);
  assert.match(manifest.xml, /<Role schemeIdUri="urn:x" value="main"\/>/);
});

test("a variant builds on one of its own period", () => {
  const period = set(`<Representation id="base" bandwidth="1"><BaseURL>a.mp4</BaseURL></Representation><Representation id="more" bandwidth="2" dependencyId="base"><BaseURL>b.mp4</BaseURL></Representation>`);
  assert.deepEqual([...rewrite(period + period).xml.matchAll(/dependencyId="([^"]+)"/g)].map((match) => match[1]), ["r0", "r2"]);
});

test("a long film written out segment by segment is accepted", () => {
  const manifest = rewrite(set(Array.from({ length: 6 }, (_, variant) => `<Representation id="${variant}" bandwidth="1"><BaseURL>${variant}/</BaseURL><SegmentList>${
    Array.from({ length: 2000 }, (_, part) => `<SegmentURL media="${part}.m4s"/>`).join("")}</SegmentList></Representation>`).join("")));
  const last = [...manifest.xml.matchAll(/<SegmentURL media="([^"]+)"/g)].at(-1)![1];
  assert.equal(reach(manifest, last), "https://cdn.example/films/one/5/1999.m4s");
});

test("a description made to exhaust the server is dealt with at once", () => {
  const before = process.memoryUsage().rss;
  const startedAt = performance.now();
  const variants = `<Representation bandwidth="1"><BaseURL>a/</BaseURL></Representation>`;
  assert.throws(() => rewrite(set(`<SegmentTemplate media="a"/>`.repeat(4900) + variants.repeat(5000))), ManifestRefused);
  assert.throws(() => rewrite(set(`<SegmentTemplate/>`.repeat(8000) + variants.repeat(8000))), ManifestRefused);
  // As much as is allowed: every level names a template and every variant many pieces.
  rewrite(set(`<SegmentTemplate media="$Number$.m4s" initialization="i" index="x"/>${variants.repeat(1999)}<Representation bandwidth="1"><SegmentList>${`<SegmentURL media="m" index="i"/>`.repeat(90_000)}</SegmentList></Representation>`));
  assert.ok(performance.now() - startedAt < 5_000, `${performance.now() - startedAt} ms`);
  assert.ok(process.memoryUsage().rss - before < 600 * 1024 * 1024);
});

test("a description without a protected picture is refused, clear parts beside one are not", () => {
  const variant = (id: string) => `<Representation id="${id}" bandwidth="1"><BaseURL>${id}.mp4</BaseURL></Representation>`;
  const group = (type: string, body: string) => `<AdaptationSet mimeType="${type}">${body}</AdaptationSet>`;
  const other = '<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"/>';
  for (const [why, body] of Object.entries({
    "nothing marked": group("video/mp4", variant("a")),
    "only the sound marked": group("video/mp4", variant("a")) + group("audio/mp4", MARK + variant("b")),
    "only another protection": group("video/mp4", other + variant("a")),
  })) assert.throws(() => rewrite(`<Period>${body}</Period>`), { message: "The description names no protection." }, why);
  rewrite(`<Period>${group("video/mp4", variant("intro"))}</Period><Period>${group("video/mp4", MARK + variant("a")) + group("audio/mp4", variant("b")) + group("text/vtt", variant("c"))}</Period>`);
  rewrite(`<Period><AdaptationSet contentType="video"><Representation id="a" bandwidth="1">${MARK}<BaseURL>a.mp4</BaseURL></Representation></AdaptationSet></Period>`);
});

test("a template cannot be made to grow without end", () => {
  const long = "x".repeat(2_000);
  assert.throws(() => rewrite(set(`<SegmentTemplate media="$Number$"/><Representation id="${long}" bandwidth="1"/>`)), ManifestRefused);
  assert.throws(() => rewrite(set(`<SegmentTemplate media="$Number$"/><Representation id="a" bandwidth="${long}"/>`)), ManifestRefused);
  assert.throws(() => rewrite(set(`<SegmentTemplate media="${"$RepresentationID$".repeat(300)}"/><Representation id="a" bandwidth="1"/>`)), ManifestRefused);
});
