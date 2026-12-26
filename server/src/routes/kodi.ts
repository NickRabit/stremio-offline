import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import type express from "express";
import { addonBaseUrl, requestBase } from "./tv-addon.js";

const ADDON = "script.stremio.offline";
const REPOSITORY = "repository.stremio.offline";
const REPOSITORY_VERSION = "1.0.0";

interface KodiAddon { version: string; manifest: string; zip: Buffer; icon: Buffer; sha256: string }

const escapeXml = (value: string): string =>
  value.replace(/[&<>"]/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[one] as string);

/** A zip of a few small files, stored without compression. */
export const storedZip = (files: Array<[name: string, body: Buffer]>): Buffer => {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of files) {
    const label = Buffer.from(name);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(0x21, 8);
    about.writeUInt32LE(crc32(body), 10);
    about.writeUInt32LE(body.length, 14);
    about.writeUInt32LE(body.length, 18);
    about.writeUInt16LE(label.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    parts.push(Buffer.from("PK\x03\x04"), about, label, body);
    directory.push(Buffer.from("PK\x01\x02\x14\x00"), about, place, label);
    offset += 30 + label.length + body.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, index, end]);
};

/** The address Kodi reached us at. A proxy may have changed the host on the way; then only
 *  PUBLIC_URL knows it. */
const kodiBase = (req: express.Request): string | undefined =>
  req.get("x-forwarded-proto") || req.get("x-forwarded-host") || req.get("x-forwarded-for") ? addonBaseUrl(req) : requestBase(req);

/** The add-on the image was built with, or undefined in a build that has none. */
const readAddon = async (folder: string): Promise<KodiAddon | undefined> => {
  try {
    const manifest = (await readFile(path.join(folder, ADDON, "addon.xml"), "utf8")).replace(/^<\?xml[^>]*\?>\s*/, "").trim();
    const version = /<addon [^>]*version="([\w.+~-]+)"/.exec(manifest)?.[1];
    if (!version) return undefined;
    const zip = await readFile(path.join(folder, `${ADDON}-${version}.zip`));
    const icon = await readFile(path.join(folder, ADDON, "resources/media/icon.png"));
    return { version, manifest, zip, icon, sha256: createHash("sha256").update(zip).digest("hex") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/** The repository names the address it was fetched from, so Kodi keeps asking this server. */
const repositoryManifest = (base: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<addon id="${REPOSITORY}" name="Stremio Offline Repository" version="${REPOSITORY_VERSION}" provider-name="NickRabit">
  <extension point="xbmc.addon.repository" name="Stremio Offline Repository">
    <dir>
      <info compressed="false">${escapeXml(base)}/kodi/addons.xml</info>
      <checksum>${escapeXml(base)}/kodi/addons.xml.md5</checksum>
      <datadir zip="true">${escapeXml(base)}/kodi/</datadir>
      <hashes>sha256</hashes>
    </dir>
  </extension>
  <extension point="xbmc.addon.metadata">
    <summary lang="en_GB">Updates from your own Stremio Offline server</summary>
    <summary lang="cs_CZ">Aktualizace z vašeho vlastního serveru Stremio Offline</summary>
    <description lang="en_GB">Installs the Stremio Offline add-on and keeps it as new as your server.</description>
    <description lang="cs_CZ">Nainstaluje doplněk Stremio Offline a udržuje ho stejně nový jako váš server.</description>
    <platform>all</platform>
    <assets><icon>icon.png</icon></assets>
  </extension>
</addon>
`;

/** Kodi reads a zip on a server piece by piece, starting with the index at its end, and cannot
 *  install one that only comes whole. */
const sendZip = (req: express.Request, res: express.Response, zip: Buffer): void => {
  res.setHeader("cache-control", "no-cache").setHeader("accept-ranges", "bytes").type("zip");
  const ranges = req.range(zip.length);
  if (ranges === -1) return void res.status(416).setHeader("content-range", `bytes */${zip.length}`).end();
  const range = Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1 ? ranges[0] : undefined;
  if (!range) return void res.send(zip);
  res.status(206).setHeader("content-range", `bytes ${range.start}-${range.end}/${zip.length}`).send(zip.subarray(range.start, range.end + 1));
};

/** The Kodi add-on and a repository for it, open to anyone who reaches the server: Kodi has no
 *  session, and the files hold nothing but the program. */
export const registerKodiRoutes = (app: express.Express, folder: string, limit: express.RequestHandler): void => {
  let reading: Promise<KodiAddon | undefined> | undefined;
  const held = async (): Promise<KodiAddon | undefined> => {
    const addon = await (reading ??= readAddon(folder));
    if (!addon) reading = undefined;
    return addon;
  };
  const serve = (type: string, body: (addon: KodiAddon, base: string) => string | Buffer): express.RequestHandler =>
    async (req, res, next) => {
      try {
        const addon = await held();
        const base = kodiBase(req);
        if (!addon || !base) return void res.status(404).setHeader("cache-control", "no-store").type("text").send("Not found");
        const answer = body(addon, base);
        if (Buffer.isBuffer(answer) && type === "zip") return void sendZip(req, res, answer);
        res.setHeader("cache-control", "no-cache").type(type).send(answer);
      } catch (error) {
        reading = undefined;
        next(error);
      }
    };
  const repositoryZip = `${REPOSITORY}-${REPOSITORY_VERSION}.zip`;
  const index = (addon: KodiAddon): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<addons>\n${addon.manifest}\n</addons>\n`;
  // Kodi lists the links of this page when the address is added as a source of files, but only those
  // whose address is the very name they show. Such a link needs the slash at the end of the page's own.
  // It remembers the list and never asks for a file of this folder that is missing there, so the
  // repository's own files are on it too.
  const listing = serve("html", () => `<!doctype html><title>Stremio Offline</title>
${[repositoryZip, "addons.xml", "addons.xml.md5"].map((name) => `<a href="${name}">${name}</a><br>\n`).join("")}`);
  app.get("/kodi", limit, (req, res, next) => req.path.endsWith("/") ? listing(req, res, next) : res.redirect("kodi/"));
  app.get("/kodi/repository.stremio.offline-1.0.0.zip", limit, serve("zip", (addon, base) =>
    storedZip([[`${REPOSITORY}/addon.xml`, Buffer.from(repositoryManifest(base))], [`${REPOSITORY}/icon.png`, addon.icon]])));
  app.get("/kodi/addons.xml", limit, serve("xml", index));
  app.get("/kodi/addons.xml.md5", limit, serve("text", (addon) => createHash("md5").update(index(addon)).digest("hex")));
  app.get("/kodi/script.stremio.offline/resources/media/icon.png", limit, serve("png", (addon) => addon.icon));
  app.get("/kodi/script.stremio.offline/:file", limit, async (req, res, next) => {
    try {
      const addon = await held();
      const name = `${ADDON}-${addon?.version}.zip`;
      if (addon && req.params.file === name) return void sendZip(req, res, addon.zip);
      if (addon && req.params.file === `${name}.sha256`) return void res.setHeader("cache-control", "no-cache").type("text").send(`${addon.sha256}  ${name}\n`);
      res.status(404).setHeader("cache-control", "no-store").type("text").send("Not found");
    } catch (error) {
      reading = undefined;
      next(error);
    }
  });
};
