import { open, stat } from "node:fs/promises";
import path from "node:path";

/** A font carried by a Matroska file. */
export interface FontAttachment {
  /** N in FFmpeg's `t:N`. */
  index: number;
  size: number;
}

export const FONT_LIMIT = 64;
export const FONT_MAX_BYTES = 32 * 1024 * 1024;
export const FONTS_MAX_BYTES = 64 * 1024 * 1024;

const FONT_TYPE = /^(?:font\/(?:ttf|otf|sfnt|collection)|application\/(?:x-truetype-font|x-font-(?:ttf|otf|truetype|opentype)|vnd\.ms-opentype|font-sfnt))$/i;
const FONT_NAME = /\.(?:ttf|otf|ttc|otc)$/i;

interface AttachmentStream { codec_type?: string; extradata_size?: number; tags?: Record<string, string> }

/** The fonts among a file's attachments, as many as a browser is asked to hold. */
export function fontAttachments(streams: readonly AttachmentStream[]): FontAttachment[] {
  const fonts: FontAttachment[] = [];
  let total = 0;
  streams.filter((stream) => stream.codec_type === "attachment").forEach((stream, index) => {
    const size = Number(stream.extradata_size);
    if (!FONT_TYPE.test(stream.tags?.mimetype ?? "") && !FONT_NAME.test(stream.tags?.filename ?? "")) return;
    if (!(size > 4) || size > FONT_MAX_BYTES || total + size > FONTS_MAX_BYTES || fonts.length === FONT_LIMIT) return;
    total += size;
    fonts.push({ index, size });
  });
  return fonts;
}

const fontFile = (folder: string, font: FontAttachment) => path.join(folder, `${font.index}.font`);

/** FFmpeg's options that write the fonts before it reads the first subtitle. The name an
 *  attachment carries is never used as a path. */
export const dumpFonts = (folder: string, fonts: readonly FontAttachment[]): string[] =>
  fonts.flatMap((font) => [`-dump_attachment:t:${font.index}`, fontFile(folder, font)]);

export const fontsWritten = async (folder: string, fonts: readonly FontAttachment[]): Promise<boolean> =>
  (await Promise.all(fonts.map((font) => stat(fontFile(folder, font)).then((info) => info.size === font.size, () => false)))).every(Boolean);

const SIGNATURES = new Set(["\0\x01\0\0", "OTTO", "true", "ttcf"]);

/** The path of a font that is whole and really is one. */
export async function writtenFont(folder: string, font: FontAttachment): Promise<{ file: string; size: number } | undefined> {
  const file = fontFile(folder, font);
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    if ((await handle.stat()).size !== font.size) return undefined;
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    return SIGNATURES.has(head.toString("latin1")) ? { file, size: font.size } : undefined;
  } finally {
    await handle.close();
  }
}
