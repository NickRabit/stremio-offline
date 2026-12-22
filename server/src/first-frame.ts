/** A second output of the same FFmpeg run: one copied packet whose timestamp goes to stdout. */
export const firstFrameArgs = (video: string) =>
  ["-map", video, "-c:v", "copy", "-frames:v", "1", "-flush_packets", "1", "-f", "framecrc", "pipe:1"];

/**
 * Reads where a copied picture really starts. After -ss it starts on the keyframe before the wanted
 * place, and make_zero then hides by how much; the framecrc output of `firstFrameArgs` still has it
 * as a negative timestamp. Its lines share stdout with `-progress`.
 */
export class FirstFrameReader {
  /** Seconds from the wanted place to the first frame, zero or less for a frame before it. */
  seconds?: number;
  private rest = "";
  private base?: number;

  push(chunk: string) {
    if (this.seconds !== undefined) return;
    const lines = `${this.rest}${chunk}`.split("\n");
    this.rest = lines.pop() ?? "";
    for (const line of lines) {
      const base = /^#tb 0: (\d+)\/(\d+)\s*$/.exec(line);
      if (base) this.base = Number(base[1]) / Number(base[2]);
      // stream, dts, pts, duration, size, checksum
      const pts = /^0,\s*(?:-?\d+|NOPTS),\s*(-?\d+),/.exec(line)?.[1];
      if (pts === undefined || !this.base) continue;
      this.seconds = Number(pts) * this.base;
      return;
    }
  }
}
