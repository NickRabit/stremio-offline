import { type SettingsBackup } from "./backup.js";
import { HOME_BUILTIN_ROWS } from "./home.js";
import type { AddonDownloadSettings } from "./types.js";

/** A format of its own, so no version mistakes the file for a backup and restores blanks. */
export const REDACTED_FORMAT = "stremio-offline-settings-redacted";
const HIDDEN = "[hidden]";

const hide = <T extends string | undefined>(value: T) => (value ? HIDDEN : value) as T;
const hideAll = (values: readonly unknown[]) => values.map(() => HIDDEN);

/** An addon's address often is the account: the token sits in the path, in the query or in
 *  front of the domain. The domain is what a question about an addon needs, so it alone stays,
 *  and an address at home does not. */
function redactAddress(address: string): string {
  try {
    const { protocol, hostname } = new URL(address);
    const labels = hostname.split(".");
    const local = labels.length < 2 || hostname.includes(":") || /^[\d.]+$/.test(hostname) || /\.(local|lan|home|internal|localhost|arpa)$/i.test(hostname);
    if (local) return `${protocol}//${HIDDEN}/manifest.json`;
    return `${protocol}//${labels.length > 2 ? `${HIDDEN}.` : ""}${labels.slice(-2).join(".")}/${HIDDEN}/manifest.json`;
  } catch {
    return HIDDEN;
  }
}

const redactFolders = ({ movie, series }: AddonDownloadSettings): AddonDownloadSettings => ({
  movie: { ...movie, subfolder: hide(movie.subfolder) },
  series: { ...series, subfolder: hide(series.subfolder) },
});

/** A row an addon, a list or a filter added carries that thing's own id. */
const redactRows = (rows: readonly string[]) => rows.map((row) => (HOME_BUILTIN_ROWS as readonly string[]).includes(row) ? row : HIDDEN);

/** The export for a forum or a bug report: how the server is set up, without what opens an
 *  account, says where it runs or names its owner. Ids this server made up stay, so it still
 *  shows which rule points at which library. */
export function redactSettingsBackup(backup: SettingsBackup): Record<string, unknown> {
  const { settings, mediaServers, sourceProfiles } = structuredClone(backup);
  const { homeLayout } = settings;
  return {
    format: REDACTED_FORMAT,
    version: backup.version,
    exportedAt: backup.exportedAt,
    settings: {
      ...settings,
      realDebridToken: hide(settings.realDebridToken),
      tmdbApiKey: hide(settings.tmdbApiKey),
      ...(settings.mdblistApiKey === undefined ? {} : { mdblistApiKey: hide(settings.mdblistApiKey) }),
      ...(settings.traktClientId === undefined ? {} : { traktClientId: hide(settings.traktClientId) }),
      ...(settings.homeNetworks === undefined ? {} : { homeNetworks: hideAll(settings.homeNetworks) }),
      ...(homeLayout ? {
        homeLayout: {
          order: redactRows(homeLayout.order),
          hidden: redactRows(homeLayout.hidden),
          feeds: hideAll(homeLayout.feeds),
          ...(homeLayout.filters ? { filters: homeLayout.filters.map((filter) => ({ ...filter, name: HIDDEN })) } : {}),
          ...(homeLayout.spotlight ? { spotlight: redactRows(homeLayout.spotlight) } : {}),
        },
      } : {}),
    },
    libraries: backup.libraries.map(({ id, type }) => ({ id, name: HIDDEN, type, root: HIDDEN })),
    addons: backup.addons.map((addon) => ({
      ...addon,
      manifestUrl: redactAddress(addon.manifestUrl),
      ...(addon.homeCatalogs ? { homeCatalogs: hideAll(addon.homeCatalogs) } : {}),
      downloadSettings: redactFolders(addon.downloadSettings),
    })),
    ...(mediaServers ? {
      mediaServers: {
        version: mediaServers.version,
        connections: mediaServers.connections.map((connection) => ({
          ...connection, name: HIDDEN, baseUrl: HIDDEN, serverId: HIDDEN, accountId: HIDDEN,
        })),
        libraries: mediaServers.libraries.map((library) => ({
          ...library, name: HIDDEN, remoteId: HIDDEN,
          ...(library.remoteUuid ? { remoteUuid: HIDDEN } : {}),
          ...(library.downloadSettings ? { downloadSettings: redactFolders(library.downloadSettings) } : {}),
        })),
      },
    } : {}),
    ...(sourceProfiles ? {
      sourceProfiles: { ...sourceProfiles, profiles: sourceProfiles.profiles.map((profile) => ({ ...profile, ...(profile.name ? { name: HIDDEN } : {}) })) },
    } : {}),
  };
}
