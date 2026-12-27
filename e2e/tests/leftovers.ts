import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import { appUrl } from "../../playwright.config";

/** What the tests of one file make on the server all files share. */
interface Leftovers {
  accounts?: (username: string) => boolean;
  /** Folders their libraries and grants lie in. */
  roots?: string[];
}

const clear = async (request: APIRequestContext, { accounts, roots = [] }: Leftovers) => {
  const list = async <T>(url: string) => await (await request.get(url)).json() as T[];
  const remove = async (url: string) => expect((await request.delete(url)).ok(), `DELETE ${url}`).toBe(true);
  const ours = (folder?: string) => roots.some((root) => folder === root || folder?.startsWith(`${root}/`));

  if (roots.length) {
    for (const { id, root } of await list<{ id: string; root?: string }>("/api/libraries")) {
      if (ours(root)) await remove(`/api/libraries/${id}?forget=1`);
    }
    for (const { path } of await list<{ path: string }>("/api/libraries/grants")) {
      if (ours(path)) await remove(`/api/libraries/grants?path=${encodeURIComponent(path)}`);
    }
  }
  if (accounts) {
    for (const { id, username } of await list<{ id: string; username: string }>("/api/users")) {
      if (accounts(username)) await remove(`/api/users/${id}`);
    }
  }
};

/** Called once at the top of a file: takes its accounts and libraries off the server around every
 *  test. A `finally` in the test cannot, because a test that ran out of time does nothing more, and
 *  what it left would fail its own retry and the files after it. The accounts and folders are found
 *  by name, so nothing has to be remembered by the test that hung. */
export function clearLeftovers(left: Leftovers): void {
  // As the administrator, whoever the file or the test is signed in as.
  const clean = async ({ playwright }: Pick<PlaywrightWorkerArgs, "playwright">) => {
    const request = await playwright.request.newContext({ baseURL: appUrl, storageState: "e2e/.tmp/session.json" });
    try { await clear(request, left); } finally { await request.dispose(); }
  };
  test.beforeEach(clean);
  test.afterEach(clean);
}
