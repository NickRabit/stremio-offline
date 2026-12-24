import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { FolderBrowser } from "./FolderBrowser";
import { setLocale } from "./i18n";

let root: Root;
let host: HTMLDivElement;
let answers: Record<string, { done: (folders: string[]) => void; fail: () => void }>;

function Picker({ onError }: { onError: (message: string) => void }) {
  const [folder, setFolder] = useState("");
  return <><output>{folder}</output><FolderBrowser libraries={[]} folder={folder} onFolder={setFolder} onError={onError}/></>;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  answers = {};
  vi.spyOn(api, "libraryFolders").mockImplementation((folder = "") => new Promise((resolve, reject) => {
    answers[folder] = {
      done: (names) => resolve({ path: folder, folders: names.map((name) => ({ name, path: folder ? `${folder}/${name}` : name })) }),
      fail: () => reject(new Error("The server is not answering.")),
    };
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const row = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".move-list button")].find((button) => button.textContent?.trim() === name);
const answer = (run: () => void) => act(async () => { run(); await new Promise((done) => setTimeout(done, 0)); });

it("does not walk into a folder of the level before while the next one loads", async () => {
  await act(async () => { root.render(<Picker onError={() => undefined}/>); });
  await answer(() => answers[""]!.done(["Films", "Series"]));
  row("Films")!.focus();
  await act(async () => { row("Films")!.click(); });
  expect(host.querySelector(".move-list")!.contains(document.activeElement)).toBe(true);
  await act(async () => { row("Series")!.click(); });
  expect(host.querySelector("output")!.textContent).toBe("Films");
  await answer(() => answers.Films!.done(["Old"]));
  await act(async () => { row("Old")!.click(); });
  expect(host.querySelector("output")!.textContent).toBe("Films/Old");
});

it("offers a folder that could not be read again and does not call it empty", async () => {
  const onError = vi.fn();
  await act(async () => { root.render(<Picker onError={onError}/>); });
  await answer(() => answers[""]!.done(["Films", "Series"]));
  await act(async () => { row("Films")!.click(); });
  await answer(() => answers.Films!.fail());
  expect(onError).toHaveBeenLastCalledWith("The server is not answering.");
  expect(row("Series")).toBeUndefined();
  expect(host.querySelector(".identify-hint")).toBeNull();
  await act(async () => { row("Try again")!.click(); });
  await answer(() => answers.Films!.done(["Old"]));
  expect(row("Old")).toBeTruthy();
  expect(onError).toHaveBeenLastCalledWith("");
});
