import type { ClientAddress } from "./client-address.js";
import type { RouteContext } from "./routes/context.js";
import type { SignInRecordInput } from "./sign-in-history.js";
import { SignInPolicyError, type BanVerdict, type LockKey, type PolicyView } from "./sign-in-policy.js";
import { StorageError, type Statement } from "./storage/app-database.js";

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
  ctx: Pick<RouteContext, "signInPolicy" | "signInHistory">,
): SignInGuard {
  const history = ctx.signInHistory;
  const policy = ctx.signInPolicy;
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
        view.recordFailure({ address: record.address, key }, () => prepared.statements));
      history.commitWith(prepared);
      return prepared.id;
    },
    record: async (record) => {
      const prepared = history.prepare(record);
      await policyCall(() => view.commit(prepared.statements));
      history.commitWith(prepared);
      return prepared.id;
    },
    issuanceExists: (id) => policyCall(() => view.issuanceExists(id)),
    issue: async (record, issuance, extra = []) => {
      const prepared = history.prepare(record, issuance);
      await policyCall(() => view.commit([
        ...prepared.statements,
        ...extra,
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
