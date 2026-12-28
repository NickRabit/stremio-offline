/** What Shaka hands over for one line of subtitles. */
export interface TimedText { startTime: number; endTime: number; payload: string; lineBreak?: boolean; nestedCues?: TimedText[] }

const plain = (cue: TimedText): string =>
  cue.lineBreak ? "\n" : cue.nestedCues?.length ? cue.nestedCues.map(plain).join("") : cue.payload;
const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const own = new WeakMap<HTMLVideoElement, TextTrack>();

/**
 * One text track on the element for the subtitles inside an online film. The player draws from it
 * exactly as it does from its other tracks, so the viewer's own subtitle style applies. An element
 * cannot give a track back, hence one per element, emptied after each film.
 */
export class TextTrackCues {
  readonly track: TextTrack;
  private shift = 0;
  private shown = false;

  constructor(video: HTMLVideoElement) {
    const kept = own.get(video) ?? video.addTextTrack("subtitles");
    own.set(video, kept);
    this.track = kept;
    // A disabled track gives its cues to nobody.
    if (kept.mode === "disabled") kept.mode = "hidden";
    this.clear();
  }

  private all(): VTTCue[] { return Array.from(this.track.cues ?? []) as VTTCue[]; }

  get visible(): boolean { return this.shown; }
  set visible(on: boolean) {
    this.shown = on;
    if (!on) this.clear();
  }

  append(items: readonly TimedText[]): void {
    const known = new Set(this.all().map((cue) => `${cue.startTime}|${cue.endTime}|${cue.text}`));
    for (const item of items) {
      const text = escaped(plain(item)).replace(/^\n+|\n+$/g, "");
      const start = Math.max(0, item.startTime + this.shift), end = Math.max(0, item.endTime + this.shift);
      const key = `${start}|${end}|${text}`;
      // Safari repeats a line every time it comes up.
      if (!text.trim() || end <= start || known.has(key)) continue;
      known.add(key);
      this.track.addCue(new VTTCue(start, end, text));
    }
  }

  remove(start: number, end: number): void {
    for (const cue of this.all()) if (cue.startTime - this.shift < end && cue.endTime - this.shift > start) this.track.removeCue(cue);
  }

  setDelay(seconds: number): void {
    const by = seconds - this.shift;
    this.shift = seconds;
    if (!by) return;
    for (const cue of this.all()) { cue.startTime = Math.max(0, cue.startTime + by); cue.endTime = Math.max(0, cue.endTime + by); }
  }

  clear(): void { for (const cue of this.all()) this.track.removeCue(cue); }
}
