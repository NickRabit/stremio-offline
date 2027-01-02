import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";

const boot = fileURLToPath(new URL("./boot.mjs", import.meta.url));

async function withServer(t, source) {
  const directory = await mkdtemp(path.join(tmpdir(), "offline-mac-boot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entry = path.join(directory, "server.mjs");
  await writeFile(entry, source);
  const child = spawn(process.execPath, [boot], {
    env: { ...process.env, SERVER_ENTRY: entry },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  const waiters = [];
  let stdout = "";
  let stderr = "";
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    pending += chunk;
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line) {
        messages.push(JSON.parse(line));
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
          if (waiters[index].predicate(messages)) {
            waiters.splice(index, 1)[0].resolve();
          }
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const waitFor = (predicate) => {
    if (predicate(messages)) return Promise.resolve();
    return new Promise((resolve) => waiters.push({ predicate, resolve }));
  };
  return { child, messages, exited, waitFor, output: () => ({ stdout, stderr }) };
}

test("messages go both ways and the server's own stdout goes to stderr", async (t) => {
  const server = await withServer(t, `
    process.parentPort.on("message", (event) => {
      process.parentPort.postMessage({ type: "echo", received: event.data.value });
    });
    process.parentPort.postMessage({ type: "ready" });
    console.log("not a parent message");
  `);
  await server.waitFor((messages) => messages.some((message) => message.type === "ready"));
  server.child.stdin.write('{"value":42}\n');
  await server.waitFor((messages) => messages.some((message) => message.type === "echo"));
  assert.deepEqual(server.messages.find((message) => message.type === "echo"), { type: "echo", received: 42 });
  assert.equal(server.output().stdout.match(/^\{.*\}$/gm)?.length, 2);
  assert.match(server.output().stderr, /not a parent message/);
  server.child.stdin.end();
  await server.exited;
});

test("a message posted immediately before exit still arrives", async (t) => {
  const server = await withServer(t, `
    process.parentPort.postMessage({ type: "last" });
    process.exit(0);
  `);
  assert.deepEqual(await server.exited, { code: 0, signal: null });
  assert.deepEqual(server.messages, [{ type: "last" }]);
});

test("an import error has its code and exits with status one", async (t) => {
  const server = await withServer(t, `
    const error = new Error("broken");
    error.code = "E_BROKEN";
    throw error;
  `);
  assert.deepEqual(await server.exited, { code: 1, signal: null });
  assert.deepEqual(server.messages, [{ type: "error", code: "E_BROKEN" }]);
});

test("an import error without a code still reports the error", async (t) => {
  const server = await withServer(t, `throw new Error("broken");`);
  assert.deepEqual(await server.exited, { code: 1, signal: null });
  assert.deepEqual(server.messages, [{ type: "error" }]);
});

test("closing stdin ends a child with no SIGTERM listener at once", async (t) => {
  const server = await withServer(t, `
    process.parentPort.postMessage({ type: "ready" });
    setInterval(() => {}, 1000);
  `);
  await server.waitFor((messages) => messages.length > 0);
  server.child.stdin.end();
  assert.deepEqual(await server.exited, { code: null, signal: "SIGTERM" });
});

test("a SIGTERM listener may finish its work before the child exits", async (t) => {
  const server = await withServer(t, `
    process.on("SIGTERM", async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      process.parentPort.postMessage({ type: "finished" });
      process.exit(0);
    });
    process.parentPort.postMessage({ type: "ready" });
    setInterval(() => {}, 1000);
  `);
  await server.waitFor((messages) => messages.length > 0);
  server.child.stdin.end();
  assert.deepEqual(await server.exited, { code: 0, signal: null });
  assert.deepEqual(server.messages.at(-1), { type: "finished" });
});

test("SERVER_ENTRY is absent when the server module runs", async (t) => {
  const server = await withServer(t, `
    process.parentPort.postMessage({ type: "entry", present: process.env.SERVER_ENTRY !== undefined });
  `);
  await server.waitFor((messages) => messages.length > 0);
  server.child.stdin.end();
  await server.exited;
  assert.deepEqual(server.messages, [{ type: "entry", present: false }]);
});
