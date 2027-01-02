// Prints the words of the desktop app in all its languages, for the menus and dialogs of the Mac app.
import { pathToFileURL } from "node:url";

const { catalogue } = await import(pathToFileURL(process.argv[2]));
const languages = ["en", "cs", "sk", "de", "es", "fr", "it", "pl", "pt-BR", "ru"];
process.stdout.write(JSON.stringify(Object.fromEntries(languages.map((language) => [language, catalogue(language, "darwin")]))));
