import type { HomeCard, HomeResponse } from "../../server/src/home";
import { transformVtt } from "../../server/src/vtt";
import type { Stream } from "./types";

/** What the phone app keeps in itself is one more library beside the server's. Its paths and
 *  identifiers begin with this mark, and whatever carries it is asked of the app, not of the server. */
export const DEVICE_ROOT = "--this-device--";

type Asked = { method: string; address: string; body?: string };
type Answered = { status: number; body?: string };
type DeviceWindow = Window & {
  webkit?: { messageHandlers?: { stremioPocket?: { postMessage(asked: Asked): Promise<Answered> } } };
};

const bridge = () => typeof window === "undefined" ? undefined : (window as DeviceWindow).webkit?.messageHandlers?.stremioPocket;

/** Whether the app answers for its films while the server's own pages are open. */
export const deviceAnswers = (): boolean => bridge() !== undefined;

/** Whether a path, an identifier or a key of a row belongs to the device. */
export const inDevice = (words: string | null | undefined): boolean => words !== null && words !== undefined
  && (words.startsWith(DEVICE_ROOT) || words.startsWith(`file:${DEVICE_ROOT}`) || words.startsWith(`local:${DEVICE_ROOT}`));
/** The app's own pages, open while no server answers. Everything they ask goes to the app and needs no mark. */
export const withoutServer = (): boolean => typeof location !== "undefined" && location.protocol === "pocket:";
export const devicePath = (path: string): string => inDevice(path) ? path : path ? `${DEVICE_ROOT}/${path}` : DEVICE_ROOT;
/** The same file by the path the server and the list of kept titles know it by. */
export const serverPath = (path: string): string =>
  path === DEVICE_ROOT ? "" : path.startsWith(`${DEVICE_ROOT}/`) ? path.slice(DEVICE_ROOT.length + 1) : path;

export const isDeviceStream = (stream: Stream): boolean => inDevice(stream.localPath) || inDevice(stream.sourceId);

export const forDevice = (url: string, body?: unknown): boolean =>
  deviceAnswers() && (url.includes(DEVICE_ROOT) || typeof body === "string" && body.includes(DEVICE_ROOT));

/** The app's answer in the shape of a server's, so that everything after it is the same. */
export async function askDevice(url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const handler = bridge();
  if (!handler) throw new TypeError("The app does not answer");
  const answer = await handler.postMessage({
    method: init.method ?? "GET", address: url, ...(typeof init.body === "string" ? { body: init.body } : {}),
  }).catch(() => { throw new TypeError("The app refused"); });
  const empty = answer.status === 204 || answer.body === undefined;
  return new Response(empty ? null : answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
}

async function deviceJson<T>(url: string): Promise<T | undefined> {
  if (!deviceAnswers()) return undefined;
  try {
    const response = await askDevice(url);
    return response.ok ? await response.json() as T : undefined;
  } catch { return undefined; }
}

/** The library's own row, or nothing while there is no film in it. */
export interface DeviceShelf { path: string; fileCount: number; titles: number; size: number; posters: string[] }
export const deviceShelf = async (): Promise<DeviceShelf | undefined> => {
  const shelf = await deviceJson<DeviceShelf>("/api/libraries?in=" + DEVICE_ROOT);
  return shelf?.fileCount ? shelf : undefined;
};

export const deviceCopies = async (type: string, id: string): Promise<Stream[]> =>
  await deviceJson<Stream[]>(`/api/local-streams/${encodeURIComponent(type)}/${encodeURIComponent(id)}`) ?? [];

export const deviceCards = async (): Promise<HomeCard[]> =>
  (await deviceJson<HomeResponse>("/api/home?rows=recent"))?.rows.recent?.items ?? [];

/** The text of a kept subtitle, moved as its address asks. A server moves it itself; the app only hands the file
 *  over, and a track cannot be read from the app's own address anyway. */
export async function keptSubtitle(address: string): Promise<string | undefined> {
  const asked = new URL(address, window.location.href).searchParams;
  const said = (name: string) => asked.has(name) ? { [name]: Number(asked.get(name)) } : {};
  try {
    const response = await (forDevice(address) ? askDevice(address) : fetch(address));
    return response.ok ? transformVtt(await response.text(), { ...said("offset"), ...said("delay"), ...said("sync"), ...said("stretch") }) : undefined;
  } catch { return undefined; }
}

/** The rows of a title with the copies the device holds now, which stand first. */
export const withDeviceCopies = (rows: Stream[], found: Stream[]): Stream[] =>
  found.length || rows.some(isDeviceStream) ? [...found, ...rows.filter((row) => !isDeviceStream(row))] : rows;
