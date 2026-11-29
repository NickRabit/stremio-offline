import { de } from "./i18n/de.js";
import { es } from "./i18n/es.js";
import { fr } from "./i18n/fr.js";
import { it } from "./i18n/it.js";
import { pl } from "./i18n/pl.js";
import { ptBR } from "./i18n/ptBR.js";
import { ru } from "./i18n/ru.js";
import { sk } from "./i18n/sk.js";
import type { ShellLocale } from "./shell-prefs.js";

// Strings the main process itself needs: the window title and the native dialogs and
// notifications. Everything the shell's own pages render is translated in web/src/i18n.
export const en = {
  "window.thisMac": "This Mac",
  "window.thisPC": "This PC",
  "window.thisComputer": "This computer",
  "download.saveTitle": "Save to this device",
  "folder.pickTitle": "Choose a library folder",
  "notify.downloadDone": "Saved {file}",
  "notify.downloadFailed": "Saving {file} did not finish",
  "menu.file": "File",
  "menu.settings": "Settings…",
  "menu.view": "View",
  "menu.reload": "Reload",
  "menu.devTools": "Developer tools",
  "menu.server": "Server",
  "menu.reconnect": "Reconnect",
  "menu.serverSettings": "Server settings…",
  "menu.recoverAccount": "Recover an account…",
  "menu.exit": "Exit",
  "menu.help": "Help",
  "menu.project": "Stremio Offline on GitHub",
  "settings.title": "Settings",
  "quit.title": "Quit Stremio Offline?",
  "quit.detail": "Something is still downloading or playing on this Mac. Quitting stops it; unfinished downloads carry on the next time the app starts.",
  "quit.confirm": "Quit",
  "quit.cancel": "Cancel",
  "reset.title": "Reset this Mac?",
  "reset.detail": "The server on this Mac stops and you are signed out of it. Its accounts, library records, history and settings move to the Trash, the app's own settings are deleted, and the app starts again with the welcome screen.",
  "reset.detailDownloads": "The download folder {dir} moves to the Trash too.",
  "reset.confirm": "Reset",
  "reset.cancel": "Cancel",
  "reset.downloadsKept": "The download folder stayed where it is: {dir}",
  "reset.detailServers": "The saved servers and the sign-ins to them are forgotten as well.",
  "reset.detailKeepsFilms": "Downloaded films stay where they are.",
  "reset.trashFailed": "The data could not be moved to the Trash, and nothing was deleted: {reason}",
  "reset.leftovers": "The reset is done, but part of the old sign-ins or settings could not be removed: {reason}",
  "tray.open": "Open Stremio Offline",
  "tray.settings": "Settings…",
  "tray.quit": "Quit",
  "tray.stillRunningTitle": "Stremio Offline is still running",
  "tray.stillRunningBody": "Downloads carry on in the background. Open or quit it from the icon in the notification area.",
};

export const cs: typeof en = {
  "window.thisMac": "Tento Mac",
  "window.thisPC": "Tento počítač",
  "window.thisComputer": "Tento počítač",
  "download.saveTitle": "Uložit do tohoto zařízení",
  "folder.pickTitle": "Vyberte složku knihovny",
  "notify.downloadDone": "Uloženo {file}",
  "notify.downloadFailed": "Ukládání {file} nedoběhlo",
  "menu.file": "Soubor",
  "menu.settings": "Nastavení…",
  "menu.view": "Zobrazení",
  "menu.reload": "Znovu načíst",
  "menu.devTools": "Vývojářské nástroje",
  "menu.server": "Server",
  "menu.reconnect": "Připojit znovu",
  "menu.serverSettings": "Nastavení serverů…",
  "menu.recoverAccount": "Obnovit účet…",
  "menu.exit": "Ukončit",
  "menu.help": "Nápověda",
  "menu.project": "Stremio Offline na GitHubu",
  "settings.title": "Nastavení",
  "quit.title": "Ukončit Stremio Offline?",
  "quit.detail": "Na tomto Macu se ještě něco stahuje nebo přehrává. Ukončením se to zastaví; nedokončená stahování pokračují po příštím spuštění aplikace.",
  "quit.confirm": "Ukončit",
  "quit.cancel": "Zrušit",
  "reset.title": "Obnovit tento Mac?",
  "reset.detail": "Server na tomto Macu se zastaví a odhlásíte se z něj. Jeho účty, záznamy knihoven, historie a nastavení se přesunou do Koše, nastavení aplikace se smaže a aplikace začne znovu úvodní obrazovkou.",
  "reset.detailDownloads": "Do Koše se přesune i složka pro stahování {dir}.",
  "reset.confirm": "Obnovit",
  "reset.cancel": "Zrušit",
  "reset.downloadsKept": "Složka pro stahování zůstala na místě: {dir}",
  "reset.detailServers": "Zapomenou se i uložené servery a přihlášení k nim.",
  "reset.detailKeepsFilms": "Stažené filmy zůstanou na místě.",
  "reset.trashFailed": "Data se nepodařilo přesunout do Koše a nic se nesmazalo: {reason}",
  "reset.leftovers": "Obnovení proběhlo, ale část starých přihlášení nebo nastavení se nepodařilo odstranit: {reason}",
  "tray.open": "Otevřít Stremio Offline",
  "tray.settings": "Nastavení…",
  "tray.quit": "Ukončit",
  "tray.stillRunningTitle": "Stremio Offline dál běží",
  "tray.stillRunningBody": "Stahování pokračuje na pozadí. Aplikaci otevřete nebo ukončíte ikonou v oznamovací oblasti.",
};

/** The strings that name a Mac, said for Windows: the same words, a PC and a Recycle Bin. */
const win32En: Partial<typeof en> = {
  "window.thisMac": "This PC",
  "quit.detail": "Something is still downloading or playing on this PC. Quitting stops it; unfinished downloads carry on the next time the app starts.",
  "reset.title": "Reset this PC?",
  "reset.detail": "The server on this PC stops and you are signed out of it. Its accounts, library records, history and settings move to the Recycle Bin, the app's own settings are deleted, and the app starts again with the welcome screen.",
  "reset.detailDownloads": "The download folder {dir} moves to the Recycle Bin too.",
};

const win32Cs: Partial<typeof cs> = {
  "window.thisMac": "Tento počítač",
  "quit.detail": "Na tomto počítači se ještě něco stahuje nebo přehrává. Ukončením se to zastaví; nedokončená stahování pokračují po příštím spuštění aplikace.",
  "reset.title": "Obnovit tento počítač?",
  "reset.detail": "Server na tomto počítači se zastaví a odhlásíte se z něj. Jeho účty, záznamy knihoven, historie a nastavení se přesunou do Koše, nastavení aplikace se smaže a aplikace začne znovu úvodní obrazovkou.",
};

/** The strings that name a Mac or a PC said for Linux: a computer, and the Trash as it is. */
const linuxEn: Partial<typeof en> = {
  "window.thisMac": "This computer",
  "window.thisPC": "This computer",
  "quit.detail": "Something is still downloading or playing on this computer. Quitting stops it; unfinished downloads carry on the next time the app starts.",
  "reset.title": "Reset this computer?",
  "reset.detail": "The server on this computer stops and you are signed out of it. Its accounts, library records, history and settings move to the Trash, the app's own settings are deleted, and the app starts again with the welcome screen.",
};

const linuxCs: Partial<typeof cs> = {
  "window.thisMac": "Tento počítač",
  "window.thisPC": "Tento počítač",
  "quit.detail": "Na tomto počítači se ještě něco stahuje nebo přehrává. Ukončením se to zastaví; nedokončená stahování pokračují po příštím spuštění aplikace.",
  "reset.title": "Obnovit tento počítač?",
  "reset.detail": "Server na tomto počítači se zastaví a odhlásíte se z něj. Jeho účty, záznamy knihoven, historie a nastavení se přesunou do Koše, nastavení aplikace se smaže a aplikace začne znovu úvodní obrazovkou.",
};

const native: Record<Exclude<ShellLocale, "cs" | "en">, Record<string, string>> = { sk, de, es, fr, it, pl, "pt-BR": ptBR, ru };

/** The language's own strings with the platform's wording laid over them. The `.win` twins belong
 *  to Windows alone and never reach another platform. */
const forPlatform = (own: Record<string, string>, overrides: Partial<typeof en>): typeof en => {
  const strings: Record<string, string> = { ...own };
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") strings[key] = value;
  }
  for (const key of ["quit.detail.win", "reset.title.win", "reset.detail.win", "reset.detailDownloads.win"]) delete strings[key];
  return strings as typeof en;
};

export function catalogue(locale: ShellLocale, platform: NodeJS.Platform = process.platform): typeof en {
  const own: Record<string, string> = locale === "cs" ? cs : locale === "en" ? en : native[locale];
  if (platform === "win32") {
    if (locale === "en") return forPlatform(en, win32En);
    if (locale === "cs") return forPlatform(cs, win32Cs);
    return forPlatform(own, {
      "window.thisMac": own["window.thisPC"],
      "quit.detail": own["quit.detail.win"],
      "reset.title": own["reset.title.win"],
      "reset.detail": own["reset.detail.win"],
      "reset.detailDownloads": own["reset.detailDownloads.win"],
    });
  }
  if (platform === "linux") {
    if (locale === "en") return forPlatform(en, linuxEn);
    if (locale === "cs") return forPlatform(cs, linuxCs);
    // The other languages have no Linux wording of their own: their Windows one speaks of "this
    // computer" and of the Trash as their language calls it, which fits Linux; the download
    // folder's Trash line stays the macOS one, since Linux has no Recycle Bin quota to explain.
    return forPlatform(own, {
      "window.thisMac": own["window.thisComputer"],
      "window.thisPC": own["window.thisComputer"],
      "quit.detail": own["quit.detail.win"],
      "reset.title": own["reset.title.win"],
      "reset.detail": own["reset.detail.win"],
    });
  }
  return forPlatform(own, {});
}
