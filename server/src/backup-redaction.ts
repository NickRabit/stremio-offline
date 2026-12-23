import { type SettingsBackup } from "./backup.js";

/** A format of its own, so no version mistakes the file for a backup and restores blanks. */
export const REDACTED_FORMAT = "stremio-offline-settings-redacted";
const HIDDEN = "[hidden]";

const hide = (value: string | undefined) => value ? HIDDEN : value;

/** An addon's address often is the account: the token sits in the path as often as in the
 *  query. The host is what a question about an addon needs, so it alone stays. */
function redactAddress(address: string): string {
  try {
    const { protocol, host, pathname, search, username } = new URL(address);
    const plain = pathname === "/manifest.json" && !search && !username;
    return `${protocol}//${host}/${plain ? "" : `${HIDDEN}/`}manifest.json`;
  } catch {
    return HIDDEN;
  }
}

/** The name of a person's own folder on macOS, Linux and Windows. */
const redactRoot = (root: string) => root.replace(/^((?:[a-z]:)?\/(?:users|home)\/)[^/]+/i, `$1${HIDDEN}`);

/** The export for a forum or a bug report: how the server is set up, without what opens an
 *  account, says where it runs or names its owner. */
export function redactSettingsBackup(backup: SettingsBackup): Record<string, unknown> {
  const { settings, mediaServers } = backup;
  return {
    ...structuredClone(backup),
    format: REDACTED_FORMAT,
    settings: {
      ...structuredClone(settings),
      realDebridToken: hide(settings.realDebridToken),
      tmdbApiKey: hide(settings.tmdbApiKey),
      ...(settings.mdblistApiKey === undefined ? {} : { mdblistApiKey: hide(settings.mdblistApiKey) }),
      ...(settings.traktClientId === undefined ? {} : { traktClientId: hide(settings.traktClientId) }),
      ...(settings.homeNetworks === undefined ? {} : { homeNetworks: settings.homeNetworks.map(() => HIDDEN) }),
    },
    libraries: backup.libraries.map((library) => ({ ...library, root: redactRoot(library.root) })),
    addons: backup.addons.map((addon) => ({ ...structuredClone(addon), manifestUrl: redactAddress(addon.manifestUrl) })),
    ...(mediaServers === undefined ? {} : {
      mediaServers: {
        ...structuredClone(mediaServers),
        connections: mediaServers.connections.map((connection) => ({
          ...connection, name: HIDDEN, baseUrl: HIDDEN, serverId: HIDDEN, accountId: HIDDEN,
        })),
      },
    }),
  };
}
