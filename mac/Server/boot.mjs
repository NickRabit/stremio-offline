import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

if (typeof process.stdout._handle?.setBlocking === "function") {
  process.stdout._handle.setBlocking(true);
}

const say = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

const port = new EventEmitter();
port.postMessage = (message) => {
  say(`${JSON.stringify(message)}\n`);
};
process.parentPort = port;

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  try {
    port.emit("message", { data: JSON.parse(line) });
  } catch {
    // A malformed line is not a message from the app.
  }
});
input.on("close", () => {
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(1), 6_000).unref();
});

const entry = process.env.SERVER_ENTRY;
delete process.env.SERVER_ENTRY;

try {
  await import(pathToFileURL(entry));
} catch (error) {
  const message = { type: "error" };
  if (error && typeof error.code === "string") message.code = error.code;
  say(`${JSON.stringify(message)}\n`);
  process.exit(1);
}
