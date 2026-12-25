import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { LibraryRight, RoleRecord } from "./account-roles.js";
import { messageKeyOf } from "./errors.js";
import type { LibraryRecord } from "./libraries.js";
import { createLibraryRights, libraryOpAsks, targetMissing, withoutHostPath, type PathAsk } from "./library-rights.js";
import type { UserRecord } from "./users.js";

const ANNA = "usr_00000001";
const OUTER = "lib_00000001";
const INNER = "lib_00000002";
const OTHER = "lib_00000003";
const FILE = `${OUTER}/Heat.mkv`;

/** An outer library with another one inside it and a separate third, on a real disk. */
const world = async (t: TestContext, folds = false) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "stremio-rights-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "outer", "Kids"), { recursive: true });
  await mkdir(path.join(root, "other"));
  await writeFile(path.join(root, "outer", "Heat.mkv"), "video");
  await writeFile(path.join(root, "outer", "Kids", "Toy.mkv"), "video");
  await symlink(path.join(root, "outer", "Kids"), path.join(root, "outer", "Alias"), "junction");
  const library = (id: string, folder: string): LibraryRecord => ({
    id, name: folder, type: "mixed", root: path.join(root, folder), enabled: true, order: 0,
    addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false, visibleTo: [ANNA],
  });
  const state = {
    libraries: [library(OUTER, "outer"), library(INNER, "outer/Kids"), library(OTHER, "other")],
    roles: [] as RoleRecord[],
    anna: {
      id: ANNA, username: "anna", passwordHash: "hash", secret: "secret", role: "user", roleId: "viewer",
      createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: false, downloadToDevice: true }, permissionsVersion: 0,
    } as UserRecord,
  };
  const override = (id: string, roleId: string) => { state.libraries.find((entry) => entry.id === id)!.roleOverrides = { [ANNA]: roleId }; };
  const rights = createLibraryRights({
    libraries: () => state.libraries, users: () => [state.anna], roles: () => state.roles,
    realRootOf: (entry) => entry.root, caseInsensitive: () => folds,
  });
  const answer = async (asks: PathAsk[] | string, right: LibraryRight = "manageFiles"): Promise<number | string> => {
    try {
      await rights.require({ id: ANNA, secret: "secret" }, typeof asks === "string" ? [{ right, path: asks }] : asks);
      return 200;
    } catch (error) { return (error as { status?: number }).status ?? messageKeyOf(error) ?? "?"; }
  };
  return { state, override, rights, answer, root };
};

test("no visibility reads as not there, and visibility without the right as refused", async (t) => {
  const { state, override, answer } = await world(t);
  assert.equal(await answer(FILE), 403);
  override(OUTER, "library-manager");
  assert.equal(await answer(FILE), 200);
  assert.equal(await answer(FILE, "editMetadata"), 200);
  assert.equal(await answer(`${OTHER}/Heat.mkv`), 403);
  state.libraries[2]!.visibleTo = [];
  assert.equal(await answer(`${OTHER}/Heat.mkv`), 404);
  assert.equal(await answer("lib_99999999/Heat.mkv"), 404);
  assert.equal(await answer(""), 404);
  state.libraries[0]!.enabled = false;
  assert.equal(await answer(FILE), 404);
});

test("a library role replaces the account's own, up and down", async (t) => {
  const { state, override, answer } = await world(t);
  state.anna.roleId = "library-manager";
  assert.equal(await answer(FILE), 200);
  override(OUTER, "viewer");
  assert.equal(await answer(FILE), 403);
  state.roles = [{ id: "role_0000000a", name: "Curator", rights: { downloadToLibrary: false, downloadToDevice: false, editMetadata: true, manageFiles: false } }];
  override(OUTER, "role_0000000a");
  assert.equal(await answer(FILE, "editMetadata"), 200);
  assert.equal(await answer(FILE), 403);
  override(OUTER, "role_0000000b");
  assert.equal(await answer(FILE, "editMetadata"), 403, "an unknown role gives nothing");
});

test("a child, a disabled account, an owed password and another secret are refused", async (t) => {
  const { state, rights, answer } = await world(t);
  state.anna.roleId = "library-manager";
  const held = state.anna;
  for (const patch of [{ child: true }, { disabled: true }, { mustChangePassword: true }, { secret: "other" }]) {
    state.anna = { ...held, ...patch };
    assert.equal(await answer(FILE), 403, JSON.stringify(patch));
  }
  state.anna = { ...held, role: "admin", secret: "other" };
  assert.equal(await answer(FILE), 403);
  await rights.require({ id: ANNA }, [{ right: "manageFiles", path: FILE }]);
  await assert.rejects(rights.require(undefined, []), { status: 403 });
});

test("the library inside another one decides, however its files are addressed", async (t) => {
  const { state, override, answer } = await world(t, true);
  override(OUTER, "library-manager");
  for (const spelling of ["Kids/Toy.mkv", "kids/TOY.mkv", "Alias/Toy.mkv", "Alias/New folder", "Kids", "Kids/New folder"]) {
    assert.equal(await answer(`${OUTER}/${spelling}`), 403, spelling);
  }
  state.libraries[1]!.visibleTo = [];
  for (const spelling of ["Kids/Toy.mkv", "Alias/Toy.mkv"]) assert.equal(await answer(`${OUTER}/${spelling}`), 404, spelling);
  state.libraries[1]!.visibleTo = [ANNA];
  override(INNER, "library-manager");
  assert.equal(await answer(`${OUTER}/Kids/Toy.mkv`), 200);
  // The right in the inner library alone is no way in through the outer one.
  override(OUTER, "viewer");
  assert.equal(await answer(`${INNER}/Toy.mkv`), 200);
  assert.equal(await answer(`${OUTER}/Kids/Toy.mkv`), 403);
});

test("a copy only has to see its source, a move needs both ends", async (t) => {
  const { state, override, answer } = await world(t);
  override(OTHER, "library-manager");
  const transfer = (op: "copy" | "move") => libraryOpAsks({ op, items: [FILE], target: OTHER }, FILE)!;
  assert.equal(await answer(transfer("copy")), 200);
  assert.equal(await answer(transfer("move")), 403);
  override(OUTER, "library-manager");
  assert.equal(await answer(transfer("move")), 200);
  state.libraries[2]!.roleOverrides = undefined;
  assert.equal(await answer(transfer("move")), 403);
  state.libraries[2]!.visibleTo = [];
  assert.equal(await answer(transfer("move")), 404, "an invisible destination reads as a missing one");
  assert.equal(messageKeyOf(targetMissing()), "err.targetMissing");
});

test("a right withdrawn after the paths were resolved refuses at the change", async (t) => {
  const { state, override, rights } = await world(t);
  override(OUTER, "library-manager");
  const ask: PathAsk[] = [{ right: "manageFiles", path: FILE }];
  const stillMay = await rights.require({ id: ANNA, secret: "secret" }, ask);
  stillMay();
  state.libraries[0] = { ...state.libraries[0]!, roleOverrides: undefined };
  assert.throws(stillMay, { status: 403 });
  state.libraries[0] = { ...state.libraries[0]!, visibleTo: [] };
  assert.throws(stillMay, { status: 404 });
});

test("operations that stay with administrators have nothing to ask for", () => {
  assert.equal(libraryOpAsks({ op: "favorite", items: [FILE], favorite: true }, FILE), undefined);
  assert.equal(libraryOpAsks({ op: "forget", items: [FILE] }, FILE), undefined);
});

test("a failure of the disk loses the path on the host", () => {
  const disk = Object.assign(new Error("EACCES: permission denied, unlink '/volume1/films/Heat.mkv'"), { code: "EACCES" });
  const shown = withoutHostPath(disk) as Error;
  assert.equal(shown.message.includes("/volume1"), false);
  assert.ok(messageKeyOf(shown));
  const known = targetMissing();
  assert.equal(withoutHostPath(known), known);
});
