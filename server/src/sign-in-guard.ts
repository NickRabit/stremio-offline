import { canonicalAddress, type ClientAddress } from "./client-address.js";
import type { SignInAlertKind } from "./notifications/security-events.js";
import type { RouteContext } from "./routes/context.js";
import type { PreparedAttempt, SignInRecordInput } from "./sign-in-history.js";
import {
  SignInPolicyError,
  type BanVerdict,
  type Crossing,
  type LockKey,
  type PolicyView,
} from "./sign-in-policy.js";
import { StorageError, type Statement } from "./storage/app-database.js";

const SEEN_RETENTION_MS = 30 * 24 * 60 * 60_000;

export interface SignInGate {
  sourceBan(address: ClientAddress): Promise<BanVerdict>;
  isLocked(key: LockKey): Promise<boolean>;
  failure(record: SignInRecordInput, key: LockKey): Promise<string | undefined>;
  record(record: SignInRecordInput): Promise<string | undefined>;
  issuanceExists(id: string): Promise<boolean>;
  issue(record: SignInRecordInput, issuance: { id: string; at: number }, extra?: Statement[]): Promise<string | undefined>;
}

export interface SignInGuard {
  sourceBan(address: ClientAddress): Promise<BanVerdict>;
  run<T>(fn: (gate: SignInGate) => Promise<T>): Promise<T>;
  refusal(record: SignInRecordInput): Promise<void>;
}

export function signInGuard(
  ctx: Pick<RouteContext, "signInPolicy" | "signInHistory" | "store" | "security">,
): SignInGuard {
  const history = ctx.signInHistory;
  const policy = ctx.signInPolicy;
  const signInAlerts = (crossings: readonly Crossing[]): Statement[] =>
    crossings.flatMap((crossing): Statement[] => {
      const kind: SignInAlertKind | undefined = crossing.kind === "ban"
        ? "security.signInBan"
        : crossing.kind === "burst"
          ? "security.signInBurst"
          : undefined;
      if (!kind) return [];
      const eventId = crossing.kind === "ban" ? crossing.banId : crossing.kind === "burst" ? crossing.eventId : "";
      return ctx.security?.stageSignIn(kind, eventId) ?? [];
    });
  const newAddressAlerts = async (
    view: PolicyView,
    record: SignInRecordInput,
    prepared: PreparedAttempt,
  ): Promise<Statement[]> => {
    if (record.outcome !== "success" || !record.address.resolved || !record.userId || !prepared.id) return [];
    const address = canonicalAddress(record.address.address);
    if (!address) return [];
    const user = ctx.store.users().find((candidate) => candidate.id === record.userId);
    if (user?.role !== "admin") return [];
    // The same instant history measures `new_address` from, so the alert and the row agree.
    const since = prepared.at - SEEN_RETENTION_MS;
    if (!await view.isNewAddress(record.userId, address, since)) return [];
    return ctx.security?.stageSignIn("security.newAdminAddress", prepared.id) ?? [];
  };
  const refusal = async (record: SignInRecordInput): Promise<void> => {
    await history?.record(record);
  };

  if (!policy || !history?.available) {
    const gate: SignInGate = {
      sourceBan: async () => ({ banned: false }),
      isLocked: async () => false,
      failure: async (record) => history?.record(record),
      record: async (record) => history?.record(record),
      issuanceExists: async () => false,
      issue: async (record) => history?.record(record),
    };
    return {
      sourceBan: gate.sourceBan,
      run: (fn) => fn(gate),
      refusal,
    };
  }

  const policyCall = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof StorageError) {
        throw new SignInPolicyError("The sign-in policy operation failed.", error);
      }
      throw error;
    }
  };
  const gateOf = (view: PolicyView): SignInGate => ({
    sourceBan: (address) => policyCall(() => view.sourceBan(address)),
    isLocked: (key) => policyCall(() => view.isLocked(key)),
    failure: async (record, key) => {
      const prepared = history.prepare(record);
      await policyCall(() =>
        view.recordFailure({ address: record.address, key }, (crossings) => [
          ...prepared.statements,
          ...signInAlerts(crossings),
        ]));
      history.commitWith(prepared);
      return prepared.id;
    },
    record: async (record) => {
      const prepared = history.prepare(record);
      const alerts = await policyCall(() => newAddressAlerts(view, record, prepared));
      await policyCall(() => view.commit([...prepared.statements, ...alerts]));
      history.commitWith(prepared);
      return prepared.id;
    },
    issuanceExists: (id) => policyCall(() => view.issuanceExists(id)),
    issue: async (record, issuance, extra = []) => {
      const prepared = history.prepare(record, issuance);
      const alerts = await policyCall(() => newAddressAlerts(view, record, prepared));
      await policyCall(() => view.commit([
        ...prepared.statements,
        ...extra,
        ...alerts,
        {
          sql: "INSERT INTO sign_in_issuances (id, completed_at) VALUES (?, ?)",
          params: [issuance.id, issuance.at],
        },
      ]));
      history.commitWith(prepared);
      return prepared.id;
    },
  });

  return {
    sourceBan: (address) => policy.sourceBan(address),
    run: (fn) => policy.exclusive((view) => fn(gateOf(view))),
    refusal,
  };
}
