import assert from "node:assert/strict";
import test from "node:test";
import { assignRoles, mayInLibrary, roleAfterEdit, roleForPermissions, roleRights, type LibraryRight } from "./account-roles.js";
import { mayDownloadToDevice, mayDownloadToLibrary } from "./downloads.js";
import type { UserPermissions, UserRecord } from "./users.js";

const user = (patch: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_00000001", username: "anna", passwordHash: "hash", secret: "secret", role: "user",
  createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: false, downloadToDevice: true },
  permissionsVersion: 3, ...patch,
});
const pairs: UserPermissions[] = [true, false].flatMap((downloadToLibrary) =>
  [true, false].map((downloadToDevice) => ({ downloadToLibrary, downloadToDevice })));
const libraryRights: LibraryRight[] = ["editMetadata", "manageFiles"];

test("every pair of download permissions gets a role with exactly those rights", () => {
  for (const permissions of pairs) {
    for (const account of [user({ permissions }), user({ permissions, child: true }), user({ permissions, role: "admin" })]) {
      const [after] = assignRoles([account]).users;
      assert.deepEqual(roleRights(after!.roleId), { ...permissions, editMetadata: false, manageFiles: false });
      assert.deepEqual({ ...after, roleId: undefined }, { ...account, roleId: undefined });
      assert.equal(mayDownloadToLibrary(after!), mayDownloadToLibrary(account));
      assert.equal(mayDownloadToDevice(after!), mayDownloadToDevice(account));
    }
  }
});

test("assigning roles a second time changes nothing", () => {
  const first = assignRoles(pairs.map((permissions, index) => user({ id: `usr_0000000${index}`, permissions })));
  const second = assignRoles(first.users);
  assert.deepEqual(second, { users: first.users, replaced: [] });
  assert.ok(second.users.every((account, index) => account === first.users[index]));
});

test("permissions an older server changed win over the role", () => {
  const revoked = user({ roleId: "library-manager", permissions: { downloadToLibrary: false, downloadToDevice: true } });
  assert.deepEqual(assignRoles([revoked]), { users: [{ ...revoked, roleId: "viewer" }], replaced: [revoked.id] });
  const kept = user({ roleId: "library-manager", permissions: { downloadToLibrary: true, downloadToDevice: true } });
  assert.deepEqual(assignRoles([kept]), { users: [kept], replaced: [] });
});

test("an unknown role is replaced by the one the permissions name", () => {
  for (const roleId of ["role_deadbeef", "constructor", "__proto__", ""]) {
    assert.equal(roleRights(roleId), undefined);
    assert.deepEqual(assignRoles([user({ roleId })]).users[0]!.roleId, "viewer");
  }
});

test("a role with library rights does not outlive becoming an administrator", () => {
  const permissions = { downloadToLibrary: true, downloadToDevice: true };
  const manager = user({ roleId: "library-manager", permissions });
  assert.equal(roleAfterEdit(manager, { role: "admin", permissions }), "downloader");
  // Promoted by an older server, which knows nothing about roles.
  assert.equal(assignRoles([{ ...manager, role: "admin" }]).users[0]!.roleId, "downloader");
});

test("an edit keeps the role unless the download permissions change", () => {
  const permissions = { downloadToLibrary: true, downloadToDevice: true };
  const manager = user({ roleId: "library-manager", permissions });
  assert.equal(roleAfterEdit(manager, { role: "user", permissions: { ...permissions } }), "library-manager");
  for (const next of pairs.slice(1)) assert.equal(roleAfterEdit(manager, { role: "user", permissions: next }), roleForPermissions(next));
});

test("library rights need a visible library and a role that has them", () => {
  const manager = user({ roleId: "library-manager" });
  const viewer = user({ roleId: "viewer" });
  for (const right of libraryRights) {
    assert.equal(mayInLibrary(manager, right, { visible: true }), true);
    assert.equal(mayInLibrary(manager, right, { visible: false }), false);
    assert.equal(mayInLibrary(manager, right, undefined), false);
    assert.equal(mayInLibrary(viewer, right, { visible: true }), false);
    assert.equal(mayInLibrary(viewer, right, { visible: true, roleId: "library-manager" }), true);
    assert.equal(mayInLibrary(manager, right, { visible: true, roleId: "viewer" }), false);
    assert.equal(mayInLibrary(manager, right, { visible: true, roleId: "role_deadbeef" }), false);
    assert.equal(mayInLibrary(user(), right, { visible: true }), false);
    assert.equal(mayInLibrary({ ...manager, child: true }, right, { visible: true }), false);
    assert.equal(mayInLibrary({ ...manager, disabled: true }, right, { visible: true }), false);
    assert.equal(mayInLibrary({ ...manager, mustChangePassword: true }, right, { visible: true }), false);
    assert.equal(mayInLibrary(user({ role: "admin" }), right, { visible: false }), true);
    assert.equal(mayInLibrary(user({ role: "admin", disabled: true }), right, { visible: true }), false);
  }
});
