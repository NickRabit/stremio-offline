import type express from "express";
import {
  BUILT_IN_ROLES, CUSTOM_ROLES_MAX, filterOverrides, newRoleId, permissionsOfRole, RIGHTS, ROLE_NAME_MAX, roleRights,
  type RoleOverrides, type RoleRecord, type RoleRights,
} from "../account-roles.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { ResourceError } from "../media-resources.js";
import { assertStillAdmin } from "../roles.js";
import type { State } from "../store.js";
import { bumpPermissions, findUserById, type UserRecord } from "../users.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface AccountRolesDeps extends RouteContext {
  permissionsChanged(before: UserRecord, after: UserRecord): Promise<void>;
}

interface RoleSource {
  users(): UserRecord[];
  libraries(): Array<{ id: string; name: string; roleOverrides?: RoleOverrides }>;
  remoteLibraries(): Array<{ id: string; name: string; roleOverrides?: RoleOverrides }>;
}

const invalid = (message: string) => new AppError(message, "err.invalidRequest", 400);
export const unknownRole = () => new AppError("That role does not exist.", "err.unknownRole", 404);

/** Who holds a role: accounts by their own, and accounts in one library. An administrator's
 *  stored role is not in use. */
const usageOf = (source: RoleSource, roleId: string) => {
  const users = new Map(source.users().filter((user) => user.role !== "admin").map((user) => [user.id, user]));
  return {
    accounts: [...users.values()].filter((user) => user.roleId === roleId).map(({ id, username }) => ({ id, username })),
    libraries: [...source.libraries(), ...source.remoteLibraries()].flatMap((library) => Object.entries(library.roleOverrides ?? {})
      .filter(([userId, held]) => held === roleId && users.has(userId))
      .map(([userId]) => ({ id: library.id, name: library.name, userId, username: users.get(userId)!.username }))),
  };
};

const sourceOf = (state: State): RoleSource => ({
  users: () => state.users ?? [],
  libraries: () => state.libraries ?? [],
  remoteLibraries: () => state.remoteLibraries ?? [],
});

export function registerAccountRolesRoutes(app: express.Application, deps: AccountRolesDeps): void {
  const { store, currentUser, permissionsChanged } = deps;

  const actorOf = (req: express.Request): UserRecord => {
    const actor = currentUser(req);
    if (!actor) throw new ResourceError(401, "AUTH_REQUIRED");
    return actor;
  };

  const audit = (action: string, actor: UserRecord, extra: Record<string, unknown>) =>
    log("INFO", action, { actor: actor.username, actorId: actor.id, ...extra });

  const view = (role: { id: string; name?: string; rights: RoleRights }, source: RoleSource = store) => ({
    id: role.id, ...(role.name === undefined ? { builtIn: true } : { name: role.name }), rights: { ...role.rights }, ...usageOf(source, role.id),
  });

  const nameOf = (value: unknown): string => {
    const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > ROLE_NAME_MAX) throw new AppError(`Give the role a name of at most ${ROLE_NAME_MAX} characters.`, "err.roleName", 400, { max: ROLE_NAME_MAX });
    return name;
  };

  /** The ticks a body names over the ones the role has. */
  const rightsOf = (value: unknown, held: RoleRights): RoleRights => {
    if (value === undefined) return held;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("The rights of a role are malformed.");
    const wanted = value as Record<string, unknown>;
    if (Object.entries(wanted).some(([key, on]) => !RIGHTS.includes(key as keyof RoleRights) || typeof on !== "boolean")) {
      throw invalid("The rights of a role are malformed.");
    }
    return { ...held, ...wanted };
  };

  const assertFreeName = (roles: readonly RoleRecord[], name: string, except?: string) => {
    if (roles.some((role) => role.id !== except && role.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new AppError("Another role already has that name.", "err.roleNameTaken", 409);
    }
  };

  const settle = async (before: Map<string, UserRecord>) => {
    for (const user of before.values()) {
      const after = findUserById(store.users(), user.id);
      if (after) await permissionsChanged(user, after);
    }
  };

  app.get("/api/roles", (_req, res) => {
    res.json([
      ...Object.entries(BUILT_IN_ROLES).map(([id, rights]) => view({ id, rights })),
      ...store.roles().map((role) => view(role)),
    ]);
  });

  app.post("/api/roles", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const name = nameOf(req.body?.name);
    const rights = rightsOf(req.body?.rights, BUILT_IN_ROLES["watch-only"]);
    let role!: RoleRecord;
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      const roles = state.roles ?? [];
      if (roles.length >= CUSTOM_ROLES_MAX) throw new AppError(`There can be at most ${CUSTOM_ROLES_MAX} roles of your own.`, "err.tooManyRoles", 409, { max: CUSTOM_ROLES_MAX });
      assertFreeName(roles, name);
      role = { id: newRoleId(roles.map((entry) => entry.id)), name, rights: { ...rights } };
      state.roles = [...roles, role];
    });
    audit("Role created", actor, { role: role.id, name, rights: role.rights });
    res.status(201).json(view(role));
  }));

  app.patch("/api/roles/:id", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    if (Object.hasOwn(BUILT_IN_ROLES, id)) throw new AppError("A built-in role cannot be changed.", "err.roleBuiltIn", 409);
    const name = req.body?.name === undefined ? undefined : nameOf(req.body.name);
    rightsOf(req.body?.rights, BUILT_IN_ROLES["watch-only"]);
    let role!: RoleRecord;
    const affected = new Map<string, UserRecord>();
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      const roles = state.roles ?? [];
      const current = roles.find((entry) => entry.id === id);
      if (!current) throw unknownRole();
      if (name !== undefined) assertFreeName(roles, name, id);
      const rights = rightsOf(req.body?.rights, current.rights);
      role = { id, name: name ?? current.name, rights: { ...rights } };
      state.roles = roles.map((entry) => entry.id === id ? role : entry);
      if (RIGHTS.every((right) => rights[right] === current.rights[right])) return;
      const used = usageOf(sourceOf(state), id);
      for (const userId of [...used.accounts.map((entry) => entry.id), ...used.libraries.map((entry) => entry.userId)]) {
        affected.set(userId, findUserById(state.users ?? [], userId)!);
      }
      state.users = bumpPermissions(state.users ?? [], affected.keys())
        .map((user) => user.role !== "admin" && user.roleId === id ? { ...user, permissions: permissionsOfRole(rights) } : user);
    });
    await settle(affected);
    audit("Role changed", actor, { role: id, name: role.name, rights: role.rights, accounts: affected.size });
    res.json(view(role));
  }));

  app.delete("/api/roles/:id", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    if (Object.hasOwn(BUILT_IN_ROLES, id)) throw new AppError("A built-in role cannot be changed.", "err.roleBuiltIn", 409);
    let name = "";
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      const current = (state.roles ?? []).find((entry) => entry.id === id);
      if (!current) throw unknownRole();
      const used = usageOf(sourceOf(state), id);
      const holders = [...used.accounts.map((entry) => entry.username), ...used.libraries.map((entry) => `${entry.username} (${entry.name})`)];
      if (holders.length) {
        const where = holders.length > 10 ? `${holders.slice(0, 10).join(", ")}, …` : holders.join(", ");
        throw new AppError(`This role is still in use: ${where}. Give them another one first.`, "err.roleInUse", 409, { where });
      }
      name = current.name;
      state.roles = (state.roles ?? []).filter((entry) => entry.id !== id);
    });
    audit("Role deleted", actor, { role: id, name });
    res.status(204).end();
  }));

  /** The role of one account in one library; `null` gives back the account's own. */
  const libraryRole = (kind: "libraries" | "remoteLibraries") => asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    const userId = String(req.params.userId);
    const roleId = req.body?.roleId as unknown;
    if (roleId !== null && typeof roleId !== "string") throw invalid("Name a role, or null for the one of the account.");
    const affected = new Map<string, UserRecord>();
    let library!: { name: string };
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      const user = findUserById(state.users ?? [], userId);
      if (!user) throw new AppError("That account does not exist.", "err.unknownUser", 404);
      if (roleId !== null && !roleRights(roleId, state.roles)) throw unknownRole();
      const change = <T extends { id: string; name: string; roleOverrides?: RoleOverrides }>(entries: T[], seenBy: (entry: T) => readonly string[]): T[] => {
        const current = entries.find((entry) => entry.id === id);
        if (!current) throw new AppError("The library was not found.", "err.libraryNotFound", 404);
        library = current;
        if (roleId !== null && user.role === "admin") throw new AppError("An administrator already sees every library.", "err.adminAlwaysSees", 409);
        if (roleId !== null && !seenBy(current).includes(userId)) throw new AppError("Let the account see the library first.", "err.libraryRoleNeedsAccess", 409);
        const held = current.roleOverrides && Object.hasOwn(current.roleOverrides, userId) ? current.roleOverrides[userId] : undefined;
        if ((held ?? null) === roleId) return entries;
        affected.set(userId, user);
        const next = roleId === null
          ? filterOverrides(current, (entry) => entry !== userId)
          : { ...current, roleOverrides: { ...current.roleOverrides, [userId]: roleId } };
        return entries.map((entry) => entry.id === id ? next : entry);
      };
      if (kind === "libraries") state.libraries = change(state.libraries ?? [], (entry) => entry.visibleTo ?? []);
      else state.remoteLibraries = change(state.remoteLibraries ?? [], (entry) => entry.allowedUsers);
      if (!affected.size) return false;
      state.users = bumpPermissions(state.users ?? [], affected.keys());
      return undefined;
    });
    await settle(affected);
    if (affected.size) audit("Library role changed", actor, { userId, username: affected.get(userId)!.username, library: id, name: library.name, role: roleId });
    res.json({ libraryId: id, userId, roleId });
  });
  app.put("/api/libraries/:id/roles/:userId", libraryRole("libraries"));
  app.put("/api/remote-libraries/:id/roles/:userId", libraryRole("remoteLibraries"));
}
