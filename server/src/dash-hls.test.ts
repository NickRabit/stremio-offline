import assert from "node:assert/strict";
import test from "node:test";
import { DashHlsFilm, piecesOf } from "./dash-hls.js";
import { rewriteDashManifest } from "./dash-manifest.js";

const KEYS = ["01007f44922051faf544dfae6afc2594", "02007f44922051faf544dfae6afc2594"];
const mark = (key: string) => `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cbcs" cenc:default_KID="${key.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-").toUpperCase()}"/>`;
const file = (name: string) => `<BaseURL>${name}</BaseURL><SegmentBase indexRange="700-755"><Initialization range="0-699"/></SegmentBase>`;
const picture = (inside = "", attrs = "") => `<AdaptationSet contentType="video" ${attrs}><Representation id="v" codecs="avc1.64001f" bandwidth="4000000" width="1280" height="720" frameRate="24000/1001">${mark(KEYS[0])}${inside || file("v.mp4")}</Representation></AdaptationSet>`;
const sound = (lang: string, codecs: string, bandwidth: number, more = "") => `<AdaptationSet contentType="audio" lang="${lang}"><Representation id="${lang}-${codecs}" codecs="${codecs}" bandwidth="${bandwidth}">${more}${mark(KEYS[1])}${file("a.mp4")}</Representation></AdaptationSet>`;
const words = (lang: string, role: string, label: string) => `<AdaptationSet contentType="text" lang="${lang}"><Label>${label}</Label><Role schemeIdUri="urn:mpeg:dash:role:2011" value="${role}"/><Representation id="${label}" mimeType="text/vtt" bandwidth="0">
  <SegmentTemplate timescale="1000" startNumber="1" media="${lang}/$Number%03d$.vtt"><SegmentTimeline><S t="0" d="6000"/><S d="2000" r="1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet>`;
const film = (inside: string, before = "") => new DashHlsFilm(rewriteDashManifest(
  `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">${before}<Period duration="PT10S">${inside}</Period></MPD>`,
  "https://cdn.example/one/manifest.mpd", "../media", "fairplay"));

function index(pieces: Array<[size: number, time: number]>, { long = false, gap = 0, from = 0 } = {}): Buffer {
  const head = Buffer.alloc(long ? 40 : 32);
  head.writeUInt32BE(head.length + pieces.length * 12, 0);
  head.write("sidx", 4, "latin1");
  head.writeUInt8(long ? 1 : 0, 8);
  head.writeUInt32BE(1000, 16);
  if (long) { head.writeBigUInt64BE(BigInt(from), 20); head.writeBigUInt64BE(BigInt(gap), 28); } else { head.writeUInt32BE(from, 20); head.writeUInt32BE(gap, 24); }
  head.writeUInt16BE(pieces.length, head.length - 2);
  return Buffer.concat([head, ...pieces.map(([size, time]) => { const one = Buffer.alloc(12); one.writeUInt32BE(size, 0); one.writeUInt32BE(time, 4); return one; })]);
}
const listOf = (made: DashHlsFilm, line: RegExp) => /playlist\/(\d+)\.m3u8/.exec(line.exec(made.text)![0])![1];

test("a film of several sounds and subtitles is listed with its own languages and forms of sound", () => {
  const made = film(picture() + sound("cs", "mp4a.40.2", 128_000, '<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2"/>')
    + sound("en", "mp4a.40.2", 96_000) + sound("en", "ec-3", 384_000) + words("cs", "subtitle", "cs") + words("cs", "forced-subtitle", "cs Forced"),
  `<Period duration="PT30S"><AdaptationSet contentType="video"><Representation id="t" codecs="avc1.64001f" bandwidth="1">${file("trailer.mp4")}</Representation></AdaptationSet></Period>`);
  assert.equal(made.text, `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a0",NAME="cs",LANGUAGE="cs",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="./playlist/1.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a0",NAME="en",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="./playlist/2.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="cs",LANGUAGE="cs",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="./playlist/1.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="en",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="./playlist/3.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="cs",LANGUAGE="cs",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,URI="./playlist/4.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="cs Forced",LANGUAGE="cs",DEFAULT=NO,AUTOSELECT=YES,FORCED=YES,URI="./playlist/5.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4128000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=23.976,AUDIO="a0",SUBTITLES="s"
./playlist/0.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4384000,CODECS="avc1.64001f,mp4a.40.2,ec-3",RESOLUTION=1280x720,FRAME-RATE=23.976,AUDIO="a1",SUBTITLES="s"
./playlist/0.m3u8
`);
});

test("the pieces of a file lie where its index says, each track under its own key", async () => {
  const made = film(picture() + sound("cs", "mp4a.40.2", 1));
  const asked: string[] = [];
  const read = async (address: string, range: string) => { asked.push(`${address} ${range}`); return index([[5000, 6000], [2000, 4004]]); };
  const list = await made.list("0", read)!;
  assert.match(list, new RegExp(`METHOD=SAMPLE-AES,URI="skd://${KEYS[0]}"`));
  assert.match(list, /BYTERANGE="700@0"/);
  assert.deepEqual(list.match(/BYTERANGE:.*/g), ["BYTERANGE:5000@756", "BYTERANGE:2000@5756"]);
  await made.list("0", read);
  assert.deepEqual(asked, ["https://cdn.example/one/v.mp4 bytes=700-755"], "read once");
  assert.match(await made.list("1", read)!, new RegExp(KEYS[1]));
  assert.equal(made.list("2", read), undefined);
  assert.equal(made.list("x", read), undefined);
});

test("an index that could not be read is read again the next time", async () => {
  const made = film(picture());
  await assert.rejects(made.list("0", async () => { throw new Error("away"); })!);
  assert.match(await made.list("0", async () => index([[1, 1000]]))!, /#EXTINF:1\.00000/);
});

test("numbered pieces lead to the addresses the description names", async () => {
  const made = film(picture() + words("cs", "subtitle", "cs"));
  const list = await made.list(listOf(made, /TYPE=SUBTITLES.*/), async () => { throw new Error("nothing to read"); })!;
  assert.deepEqual(list.match(/#EXTINF:.*/g), ["#EXTINF:6.00000,", "#EXTINF:2.00000,", "#EXTINF:2.00000,"]);
  assert.doesNotMatch(list, /EXT-X-KEY|EXT-X-MAP/);
  const [entry, ...rest] = list.match(/^\.\.\/media\/.*$/gm)![2].split("/").slice(2);
  assert.equal(made.addressOf(entry, rest), "https://cdn.example/one/cs/003.vtt");
});

test("pieces of one length fill the film and no more", async () => {
  const made = film(picture('<SegmentTemplate timescale="10" duration="40" startNumber="5" initialization="i.mp4" media="$Time$.m4s"/>'));
  const list = await made.list("0", async () => index([]))!;
  assert.deepEqual(list.match(/#EXTINF:.*/g), ["#EXTINF:4.00000,", "#EXTINF:4.00000,", "#EXTINF:2.00000,"]);
  const [entry, ...rest] = list.match(/^\.\.\/media\/.*$/gm)![1].split("/").slice(2);
  assert.equal(made.addressOf(entry, rest), "https://cdn.example/one/40.m4s");
});

test("a part without a length of its own ends where the next begins, or with the film", async () => {
  const cut = picture('<SegmentTemplate duration="4" media="$Number$.m4s"/>');
  const lengthOf = async (periods: string, attrs = "") => {
    const made = new DashHlsFilm(rewriteDashManifest(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static" ${attrs}>${periods}</MPD>`, "https://cdn.example/one/manifest.mpd", "../media", "fairplay"));
    return (await made.list("0", async () => index([]))!).match(/#EXTINF:.*/g);
  };
  const trailer = (attrs: string) => `<Period ${attrs}><AdaptationSet contentType="video"><Representation id="t" codecs="avc1.64001f" bandwidth="1">${file("t.mp4")}</Representation></AdaptationSet></Period>`;
  const expected = ["#EXTINF:4.00000,", "#EXTINF:2.00000,"];
  assert.deepEqual(await lengthOf(`${trailer('duration="PT10S"')}<Period start="PT10S">${cut}</Period>`, 'mediaPresentationDuration="PT16S"'), expected);
  assert.deepEqual(await lengthOf(`<Period>${cut}</Period>${trailer('start="PT6S"')}`), expected);
  assert.deepEqual(await lengthOf(`${trailer('duration="PT4S"')}${trailer('duration="PT6S"')}<Period>${cut}</Period>`, 'mediaPresentationDuration="PT16S"'), expected, "each part begins where the one before it ends");
  await assert.rejects(lengthOf(`<Period>${cut}</Period>`), /no length/);
});

test("the lists of one film cannot fill the memory", async () => {
  const long = picture('<SegmentTemplate timescale="10000" media="$Number$.m4s"><SegmentTimeline><S t="0" d="1" r="99998"/></SegmentTimeline></SegmentTemplate>');
  const made = film(long.repeat(20));
  await assert.rejects((async () => { for (let nth = 0; nth < 20; nth++) await made.list(String(nth), async () => index([])); })(), /too long/);
});

test("subtitles are left out where the picture does not begin at zero", () => {
  const made = film(picture('<BaseURL>v.mp4</BaseURL><SegmentBase presentationTimeOffset="90000" indexRange="700-755"><Initialization range="0-699"/></SegmentBase>') + words("cs", "subtitle", "cs"));
  assert.doesNotMatch(made.text, /SUBTITLES/);
});

const none = async () => index([]);
const lengths = (list: string) => list.match(/#EXTINF:.*/g);

test("pieces that lie outside the film are left out and the others keep their numbers", async () => {
  const cut = film(picture('<SegmentTemplate presentationTimeOffset="4" media="$Number$.m4s"><SegmentTimeline><S t="0" d="4" r="5"/></SegmentTimeline></SegmentTemplate>'));
  const list = await cut.list("0", none)!;
  assert.deepEqual(lengths(list), ["#EXTINF:4.00000,", "#EXTINF:4.00000,", "#EXTINF:4.00000,"]);
  const [entry, ...rest] = list.match(/^\.\.\/media\/.*$/gm)![0].split("/").slice(2);
  assert.equal(cut.addressOf(entry, rest), "https://cdn.example/one/2.m4s");

  const whole = film(picture('<BaseURL>v.mp4</BaseURL><SegmentBase timescale="1000" presentationTimeOffset="4000" indexRange="700-755"><Initialization range="0-699"/></SegmentBase>'));
  const read = async () => index([[1, 4000], [2, 4000], [3, 4000], [4, 4000], [5, 4000]]);
  assert.deepEqual((await whole.list("0", read)!).match(/BYTERANGE:.*/g), ["BYTERANGE:2@757", "BYTERANGE:3@759", "BYTERANGE:4@762"]);
});

test("a length that is no round number of ticks adds no piece of nothing", async () => {
  const made = new DashHlsFilm(rewriteDashManifest(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static"><Period duration="PT4104.1S">${picture('<SegmentTemplate timescale="1000" duration="4004" media="$Number$.m4s"/>')}</Period></MPD>`, "https://cdn.example/one/manifest.mpd", "../media", "fairplay"));
  const found = lengths(await made.list("0", none)!)!;
  assert.equal(found.length, 1025);
  assert.equal(found.at(-1), "#EXTINF:4.00400,");
});

test("picture and sound name the same longest piece", async () => {
  const target = async (attrs: string, seconds: number) => {
    const made = new DashHlsFilm(rewriteDashManifest(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static" ${attrs}><Period duration="PT60S">${picture()}${sound("cs", "mp4a.40.2", 1)}</Period></MPD>`, "https://cdn.example/one/manifest.mpd", "../media", "fairplay"));
    return Promise.all(["0", "1"].map(async (nth) => /TARGETDURATION:(\d+)/.exec(await made.list(nth, async () => index([[1, nth === "0" ? seconds * 1000 : seconds * 1000 + 16]]))!)![1]));
  };
  assert.deepEqual(await target("", 6), ["10", "10"]);
  assert.deepEqual(await target('maxSegmentDuration="PT6.016S"', 6), ["7", "7"]);
  assert.deepEqual(await target('maxSegmentDuration="PT2S"', 12), ["12", "13"], "a description that is wrong about it");
});

test("the beginning of a file may lie in another one", async () => {
  const made = film(picture('<BaseURL>v.mp4</BaseURL><SegmentBase indexRange="700-755"><Initialization sourceURL="init.mp4" range="0-699"/></SegmentBase>'));
  const list = await made.list("0", async () => index([[1, 1000]]))!;
  const [, entry, rest] = /MAP:URI="\.\.\/media\/(\d+)\/(f)",BYTERANGE="700@0"/.exec(list)!;
  assert.equal(made.addressOf(entry, [rest]), "https://cdn.example/one/init.mp4");
  const bare = film(picture('<BaseURL>v.mp4</BaseURL><SegmentBase indexRange="700-755"><Initialization sourceURL="init.mp4"/></SegmentBase>'));
  assert.match(await bare.list("0", async () => index([[1, 1000]]))!, /MAP:URI="\.\.\/media\/\d+\/f"\n/);
});

test("a short description cannot grow into lists that fill the memory", async () => {
  const label = "x".repeat(100_000);
  const texts = Array.from({ length: 500 }, (_, nth) => `<Representation id="t${nth}" mimeType="text/vtt" bandwidth="0"><BaseURL>${nth}.vtt</BaseURL></Representation>`).join("");
  assert.ok(film(`${picture()}<AdaptationSet contentType="text" lang="cs"><Label>${label}</Label>${texts}</AdaptationSet>`).text.length < 1_000_000);
  assert.throws(() => film(`${picture()}<AdaptationSet contentType="text" lang="${label}">${texts}</AdaptationSet>`), /too long/);
  const wide = film(picture(`<SegmentTemplate timescale="10000" media="${"$Number%099d$".repeat(290)}"><SegmentTimeline><S t="0" d="1" r="99998"/></SegmentTimeline></SegmentTemplate>`));
  const before = process.memoryUsage().heapUsed;
  await assert.rejects(wide.list("0", none)!, /too long/);
  assert.ok(process.memoryUsage().heapUsed - before < 400 * 1024 * 1024);
});

test("a wide picture says its range", () => {
  assert.match(film(picture(`${file("v.mp4")}<SupplementalProperty schemeIdUri="urn:mpeg:mpegB:cicp:TransferCharacteristics" value="16"/>`)).text, /VIDEO-RANGE=PQ/);
});

test("a film that cannot be listed whole is refused", () => {
  const two = `<Period duration="PT5S">${picture()}</Period>`;
  assert.throws(() => film(picture(), two), /one part/);
  assert.throws(() => film(picture().replace(/ cenc:default_KID="[^"]*"/, "")), /names no key/);
  assert.throws(() => film(picture("<BaseURL>v.mp4</BaseURL>")), /nothing to play/);
  return assert.rejects(film(picture('<SegmentTemplate timescale="0" media="$Number$.m4s"><SegmentTimeline><S t="0" d="5"/></SegmentTimeline></SegmentTemplate>')).list("0", async () => index([]))!, /not valid/);
});

test("an index is read in both its forms, and a broken one is refused", () => {
  assert.deepEqual(piecesOf(index([[10, 500]], { long: true, gap: 7, from: 1500 }), 100), [{ length: 10, at: 107, time: 1.5, seconds: 0.5 }]);
  const free = Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]);
  assert.deepEqual(piecesOf(Buffer.concat([free, index([[10, 500]]), free]), 100), [{ length: 10, at: 92, time: 0, seconds: 0.5 }]);
  const nested = index([[10, 500]]);
  nested.writeUInt32BE(0x8000_000a, 32);
  const longer = index([[10, 500]]);
  longer.writeUInt32BE(100, 0);
  for (const bad of [longer, Buffer.alloc(0), Buffer.from("not an index at all"), index([]), index([[10, 1]]).subarray(0, 36), nested]) assert.throws(() => piecesOf(bad, 100), /index of a file/);
});
