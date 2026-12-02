import { AppError } from "./errors.js";
import { type log } from "./logger.js";
import type { UtilityParentPort } from "./server-start.js";
import type { Store } from "./store.js";
import { listenForDesktopRecoveryChecks } from "./desktop-recovery.js";
import type { SecurityNotifier } from "./notifications/security-events.js";
import type { SignInPolicy } from "./sign-in-policy.js";
import { applyPendingPolicyCleanups } from "./policy-cleanup.js";
import { findUser } from "./users.js";

export interface EnvResetDeps {
  store: Pick<Store, "resetPasswordFromEnv" | "users" | "pendingPolicyCleanups" | "update">;
  env: NodeJS.ProcessEnv;
  log: typeof log;
  parentPort: UtilityParentPort | null;
  security?: SecurityNotifier;
  policy?: SignInPolicy;
}

export async function applyEnvPasswordReset({ store, env, log, parentPort, security, policy }: EnvResetDeps): Promise<void> {
  listenForDesktopRecoveryChecks(parentPort, store, env);
  const force = env.DESKTOP_ACCOUNT_RECOVERY === "1" && env.DESKTOP_LOCAL_BACKEND === "1";
  let cleanupFailed = false;
  // Set once this request's own reset is in state.json: the password is changed and the key spent.
  let resetUser: string | undefined;
  const applyCleanups = async () => {
    try {
      await applyPendingPolicyCleanups({ store: store as Store, policy: policy!, log });
    } catch (error) {
      cleanupFailed = true;
      throw error;
    }
  };
  try {
    if (policy?.available) {
      await applyCleanups();
    }
    const resetValue = env.ADMIN_PASSWORD_RESET;
    if (!resetValue) return;
    if (env.DESKTOP_ACCOUNT_RECOVERY === "1" && !force) return;
    const reset = () => store.resetPasswordFromEnv(env.ADMIN_USERNAME, resetValue, {
      force,
      policyCleanup: policy?.available === true,
      ...(force ? { recoveryKey: env.DESKTOP_RECOVERY_KEY } : {}),
    });
    const target = findUser([...store.users()], env.ADMIN_USERNAME ?? "");
    const result = security && target
      ? await security.around({ change: force ? "desktopRecovery" : "envReset", accountId: target.id }, reset)
      : await reset();
    if (result.outcome === "reset") resetUser = result.user.username;
    if (result.outcome === "reset" && result.cleanup) {
      await applyCleanups();
    }
    if (force) {
      parentPort?.postMessage(result.outcome === "reset"
        ? { type: "account-recovery", outcome: "recovered", username: result.user.username }
        : result.outcome === "unknown-account"
          ? { type: "account-recovery", outcome: "unknown-account" }
          : { type: "account-recovery", outcome: "recovery-failed" });
    }
    if (result.outcome === "reset") {
      log("WARN", "The account password was reset from the environment", { username: result.user.username });
      if (result.hadTwoFactor) {
        log("WARN", "Two-factor sign-in was turned off from the environment", { username: result.user.username });
      }
    } else if (result.outcome === "unknown-account") {
      log("WARN", "ADMIN_PASSWORD_RESET names no account", { username: env.ADMIN_USERNAME });
    } else {
      log("INFO", "ADMIN_PASSWORD_RESET was already applied; set a different value to reset again", {
        username: result.user.username,
      });
    }
  } catch (error) {
    if (!force && error instanceof AppError && error.messageKey.startsWith("auth.")) {
      // Nothing changed, and the operator is locked out until they act: say so as an error,
      // naming the account and the rule, rather than as a warning nobody reads.
      log("ERROR", "ADMIN_PASSWORD_RESET was refused; choose a password that meets the rule and restart", {
        username: env.ADMIN_USERNAME, reason: error.message, rule: error.messageKey,
      });
      return;
    }
    if (!force) throw error;
    log("ERROR", "Account recovery failed", { username: env.ADMIN_USERNAME, error });
    // After this request saved the new password, "failed" would send the user back to a key that
    // no longer works: the password is changed and only the cleanup is left for the next start.
    parentPort?.postMessage(resetUser !== undefined && cleanupFailed
      ? { type: "account-recovery", outcome: "restart-required", username: resetUser }
      : { type: "account-recovery", outcome: "recovery-failed" });
    if (cleanupFailed) throw error;
  }
}
