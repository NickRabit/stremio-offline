import path from "node:path";

const SEPARATORS: ReadonlySet<string> = new Set(["/", path.sep]);

/** Whether a title has a stored position: under its id, or in a file at or below its key. The
 *  positions are read once, since Home asks this for every title of every library. */
export function startedTitles(
  progress: ReadonlyArray<readonly [string, { path?: string; series?: { id: string } }]>,
): (key: string, id: string) => boolean {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const [key, value] of progress) {
    if (value.series) ids.add(value.series.id);
    if (key.startsWith("movie:")) ids.add(key.slice("movie:".length));
    if (!value.path) continue;
    paths.add(value.path);
    for (let index = 1; index < value.path.length; index += 1) {
      if (SEPARATORS.has(value.path[index]!)) paths.add(value.path.slice(0, index));
    }
  }
  return (key, id) => ids.has(id) || paths.has(key);
}
