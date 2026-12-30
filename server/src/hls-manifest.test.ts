import assert from "node:assert/strict";
import { test } from "node:test";
import { ManifestRefused } from "./dash-manifest.js";
import { HlsFilm } from "./hls-manifest.js";

const SOURCE = "https://cdn.example/films/one/master.m3u8?signed=secret";
const PREFIX = "/api/online/abc";
const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-SESSION-DATA:DATA-ID="com.example",URI="https://reports.example/x.json"
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAAAAAAAAAAAABI49yVmwY=",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Čeština (5.1), původní",LANGUAGE="cs",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="6",URI="audio/cs.m3u8?signed=secret"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="https://reports.example/",LANGUAGE="cs",URI="subs/cs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="a",SUBTITLES="s",PROGRAM-ID=1
video/1080.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="trick.m3u8"
`;
const LIST = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-DATERANGE:ID="ad",X-ASSET-URI="https://reports.example/ad"
#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",IV=0x01,KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:6.006,https://reports.example/title
seg-1.m4s?signed=secret
#EXTINF:4,
https://other.example/seg-2
#EXT-X-ENDLIST
`;
const KEY = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"';
const film = (text = MASTER) => new HlsFilm(text, SOURCE, PREFIX);
const reads = (text: string, address = "https://cdn.example/films/one/video/1080.m3u8") => async () => ({ text, address });

test("the lists lead back here and keep what the player chooses by", async () => {
  const one = film();
  assert.match(one.text, /BANDWIDTH=4500000,CODECS="avc1\.640028,mp4a\.40\.2",RESOLUTION=1920x1080,AUDIO="a",SUBTITLES="s"\n\/api\/online\/abc\/playlist\/2\.m3u8/);
  assert.match(one.text, /URI="\/api\/online\/abc\/playlist\/0\.m3u8",GROUP-ID="a",LANGUAGE="cs",NAME="Čeština \(5\.1\), původní"/);
  assert.match(one.text, /#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd:\/\/key-1",KEYFORMAT="com\.apple\.streamingkeydelivery"/);
  const asked: string[] = [];
  const list = await one.list("2", async (address) => { asked.push(address); return { text: LIST, address }; });
  assert.deepEqual(asked, ["https://cdn.example/films/one/video/1080.m3u8"]);
  assert.equal(list, `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="/api/online/abc/media/0/f.mp4",BYTERANGE="100@0"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",IV=0x01,KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:6.006,
/api/online/abc/media/1/f.m4s
#EXTINF:4,
/api/online/abc/media/2/f
#EXT-X-ENDLIST
`);
  assert.equal(one.addressOf("1", ["f.m4s"]), "https://cdn.example/films/one/video/seg-1.m4s?signed=secret");
  assert.equal(one.addressOf("2", ["f"]), "https://other.example/seg-2");
  for (const text of [one.text, list]) assert.doesNotMatch(text!, /example|secret|edef8ba9|trick/);
});

test("sound keeps an ending the player knows, whatever the service calls it", () => {
  for (const [ending, name] of [["mp4a", "f.m4a"], ["mp4v", "f.m4v"], ["M4A", "f.m4a"], ["cmfa", "f.cmfa"], ["xyz", "f"]]) {
    const one = film(`#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\nsound.${ending}?signed=secret\n#EXT-X-ENDLIST\n`);
    assert.ok(one.addressOf("0", [name]), ending);
  }
});

test("a list is read once, however many ask, and again only after a failure", async () => {
  const one = film();
  let asked = 0;
  const failing = async () => { asked += 1; throw new Error("down"); };
  await assert.rejects(one.list("2", failing)!);
  const read = async () => { asked += 1; return { text: LIST, address: SOURCE }; };
  const both = await Promise.all([one.list("2", read), one.list("2", read)]);
  assert.equal(both[0], both[1]);
  await one.list("2", read);
  assert.equal(asked, 2);
  assert.equal(one.addressOf("3", ["f"]), undefined, "the pieces are not numbered twice");
});

test("only what the lists named is answered", async () => {
  const one = film();
  for (const index of ["3", "-1", "x", "", "1e1"]) assert.equal(one.list(index, reads(LIST)), undefined, index);
  assert.equal(one.addressOf("0", ["f.mp4"]), undefined, "nothing before the list was read");
  await one.list("2", reads(LIST));
  for (const [index, rest] of [["0", ["f"]], ["0", ["f.mp4", "x"]], ["0", ["../x"]], ["0", []], ["9", ["f"]], ["x", ["f"]]] as const) {
    assert.equal(one.addressOf(index, rest), undefined, `${index}/${rest.join("/")}`);
  }
});

test("a film without a list of variants plays from its one list", () => {
  const one = film(LIST);
  assert.equal(one.addressOf("0", ["f.mp4"]), "https://cdn.example/films/one/init.mp4");
});

test("what cannot be carried safely is refused", async () => {
  const list = (body: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${body.includes("EXT-X-KEY") ? "" : `${KEY}\n`}${body}\n#EXT-X-ENDLIST\n`;
  for (const text of [
    "<html>", "#EXTM3U\n#EXTINF:4,\na.ts\n",
    list("#EXTINF:4,\nhttp://cdn.example/a.ts"), list("#EXTINF:4,\nfile:///etc/passwd"), list("#EXTINF:4,\n{$base}/a.ts"),
    list("#EXTINF:x,\na.ts"),
    list('#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/key"\n#EXTINF:4,\na.ts'),
    list('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://cdn.example/key",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts'),
    list('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n#EXTINF:4,\na.ts'),
  ]) assert.throws(() => film(text), ManifestRefused, text);
  await assert.rejects(film().list("2", reads(MASTER))!, ManifestRefused, "a list of variants inside another");
});

test("clear pieces between protected ones stay marked as clear", () => {
  const one = film('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\na.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n');
  assert.match(one.text, /#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\n.*0\/f\.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd:\/\/k"/);
});

test("a picture without a key is refused, clear sound and subtitles are not", async () => {
  const clear = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n";
  const unkeyed = { message: "The list has no key for FairPlay." };
  assert.throws(() => film(clear), unkeyed);
  assert.throws(() => film(clear.replace("#EXTINF", "#EXT-X-KEY:METHOD=NONE\n#EXTINF")), unkeyed);
  const key = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n';
  assert.throws(() => film(clear.replace("#EXTINF", `${key}#EXT-X-KEY:METHOD=NONE\n#EXTINF`)), unkeyed, "taken back before the first piece");
  assert.throws(() => film(clear.replace("#EXT-X-ENDLIST", `${key}#EXT-X-ENDLIST`)), unkeyed, "after the last one");
  assert.throws(() => film(clear.replace("#EXT-X-ENDLIST", `${key}#EXT-X-GAP\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST`)), unkeyed, "only on a piece that is missing");
  film(clear.replace("#EXT-X-ENDLIST", `${key}#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST`));
  await assert.rejects(film().list("2", reads(clear))!, unkeyed);
  await film().list("0", reads(clear));
  await film().list("1", reads(clear));
  const sound = film('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2"\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nb.m3u8\n');
  await sound.list("0", reads(clear));
  await assert.rejects(sound.list("1", reads(clear))!, unkeyed);
});

test("a name that holds an address is left out", () => {
  const { text } = film('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="//cdn.example/x?token=T",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nb.m3u8\n');
  assert.equal(text.includes("cdn.example"), false);
});

test("a clear stretch does not carry the address of a key", () => {
  const one = film(LIST.replace("#EXTINF:4,", '#EXT-X-KEY:METHOD=NONE,URI="https://keys.example/k?token=T",KEYFORMAT="https://keys.example/"\n#EXTINF:4,'));
  assert.match(one.text, /\n#EXT-X-KEY:METHOD=NONE\n/);
  assert.doesNotMatch(one.text, /keys\.example|token/);
  assert.doesNotMatch(film(MASTER.replace('SAMPLE-AES,URI="skd://key-1"', 'NONE,URI="https://keys.example/k"')).text, /SESSION-KEY|keys\.example/);
});

test("a list that is refused leaves none of its pieces behind", async () => {
  const one = film();
  await assert.rejects(one.list("2", reads(LIST.replace("https://other.example/seg-2", "http://other.example/seg-2")))!, ManifestRefused);
  assert.equal(one.addressOf("0", ["f.mp4"]), undefined);
  await one.list("2", reads(LIST));
  assert.equal(one.addressOf("0", ["f.mp4"]), "https://cdn.example/films/one/video/init.mp4");
});

test("ranges of one file stay ranges of one file", () => {
  const one = film(`#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="f.mp4",BYTERANGE="100@0"\n${KEY}\n#EXTINF:4,\n#EXT-X-BYTERANGE:50@100\nf.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:60\nf.mp4\n#EXT-X-ENDLIST\n`);
  assert.deepEqual([...one.text.matchAll(/media\/\d+\/f\.mp4/g)].map(([path]) => path), Array(3).fill("media/0/f.mp4"));
});

test("one film cannot fill the memory with lists", async () => {
  const one = film(`#EXTM3U\n${"#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n".repeat(40)}`);
  const large = `${LIST}#${"x".repeat(4_000_000)}\n`;
  let read = 0;
  await assert.rejects(async () => { for (; read < 40; read += 1) await one.list(String(read), reads(large)); }, ManifestRefused);
  assert.ok(read > 5 && read < 20, String(read));
});

test("a film under Widevine keeps that key and no other", async () => {
  const PSSH = "AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAAAAAAAAAAAABI49yVmwY=";
  const WIDEVINE = `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1",URI="data:text/plain;base64,${PSSH}"`;
  const altered = (change: (box: Buffer) => Buffer) => change(Buffer.from(PSSH, "base64")).toString("base64");
  const PLAYREADY = '#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,KEYFORMAT="com.microsoft.playready",KEYFORMATVERSIONS="1",URI="data:text/plain;charset=UTF-16;base64,AAAA"';
  const body = (keys: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${keys}\n#EXTINF:6,\nseg.mp4\n#EXT-X-DISCONTINUITY\n#EXTINF:6,\nseg-2.mp4\n#EXT-X-ENDLIST\n`;
  const one = new HlsFilm(MASTER, SOURCE, PREFIX, PREFIX, "widevine");
  assert.doesNotMatch(one.text, /skd:/);
  const list = await one.list("2", reads(body(`${PLAYREADY}\n${WIDEVINE}`)));
  assert.ok(list!.includes(WIDEVINE.replace(`KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1",URI="data:text/plain;base64,${PSSH}"`, `URI="data:text/plain;base64,${PSSH}",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1"`)), list);
  assert.doesNotMatch(list!, /playready/);
  const capitals = await new HlsFilm(MASTER, SOURCE, PREFIX, PREFIX, "widevine").list("2", reads(body(WIDEVINE.replace(/edef8ba9[^"]*/, (id) => id.toUpperCase()))));
  assert.match(capitals!, /KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/);
  for (const [keys, reason] of [
    [PLAYREADY, /no key for Widevine/],
    [KEY, /no key for Widevine/],
    ["", /no key for Widevine/],
    // A player would take the address for the key itself.
    [WIDEVINE.replace("SAMPLE-AES-CTR", "AES-128"), /not Widevine/],
    [WIDEVINE.replace(/data:[^"]*/, "https://licence.example/key?token=secret"), /not Widevine/],
    [WIDEVINE.replace(/data:[^"]*/, "data:text/html;base64,AAAAAAAAAAAAAAAAAAAA"), /not Widevine/],
    // The key itself, a request of another protection, one cut short and one with something behind it.
    [WIDEVINE.replace(PSSH, Buffer.alloc(16, 7).toString("base64")), /not Widevine/],
    [WIDEVINE.replace(PSSH, altered((box) => box.fill(1, 12, 28))), /not Widevine/],
    [WIDEVINE.replace(PSSH, altered((box) => box.subarray(0, 40))), /not Widevine/],
    [WIDEVINE.replace(PSSH, altered((box) => Buffer.concat([box, Buffer.alloc(16, 7)]))), /not Widevine/],
    [WIDEVINE.replace(PSSH, altered((box) => box.fill(255, 28, 32))), /not Widevine/],
  ] as const) await assert.rejects(new HlsFilm(MASTER, SOURCE, PREFIX, PREFIX, "widevine").list("2", reads(body(keys)))!, reason);
  await assert.rejects(film().list("2", reads(body(WIDEVINE)))!, /no key for FairPlay/, "nor is it taken for the other protection");
});
