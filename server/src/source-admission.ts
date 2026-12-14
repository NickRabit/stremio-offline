import { isDeepStrictEqual } from "node:util";
import { allowedAddons, orderedForUser } from "./addons.js";
import { mayDownloadToDevice, mayDownloadToLibrary } from "./downloads.js";
import { LANGUAGE_NAMES, normalizeLanguage } from "./language.js";
import { visibleLibraries, type LibraryRecord } from "./libraries.js";
import { remoteLibraryVisibleTo } from "./media-server-access.js";
import type { MediaConnectionRecord, RemoteLibraryRecord } from "./media-server-types.js";
import {
  buildTemplatePolicy,
  isExecutableDownloadProfile,
  parseTemplateParameters,
  SOURCE_PROFILE_IDS,
  type SourceOperation,
  type ProviderPriorityParameters,
  type SourceProfileTemplate,
  type SourceProfileViewer,
  type TravelParameters,
} from "./source-profiles.js";
import {
  parseDownloadRules,
  rulesFromPolicy,
  rulesPolicy,
  type DownloadRules,
} from "./download-rules.js";
import {
  parseSourcePolicyV1,
  type LanguageRef,
  type SourcePolicyCriterion,
  type SourcePolicyV1,
} from "./source-policy.js";
import type { StoredSourceProfile } from "./store.js";
import type { AddonRecord } from "./types.js";

export interface SourceProfileReference {
  profileId: string;
  revision: number;
}

export interface SourceProfileSnapshot extends SourceProfileReference {
  template?: SourceProfileTemplate;
  parameters?: DownloadRules | TravelParameters | ProviderPriorityParameters;
}

export interface SourceAdmissionPreferences {
  audioLanguage?: string;
  subtitleLanguage?: string;
}

export interface SourceAdmissionContext {
  viewer: SourceProfileViewer;
  profiles: readonly StoredSourceProfile[];
  addons: readonly AddonRecord[];
  libraries: readonly LibraryRecord[];
  remoteLibraries: readonly RemoteLibraryRecord[];
  mediaConnections: readonly MediaConnectionRecord[];
  addonOrder?: readonly string[];
  onlyProviderKeys?: readonly string[];
  preferences: SourceAdmissionPreferences;
  operation: SourceOperation;
  mediaKind: "episode" | "movie";
}

export interface SourceAdmissionSnapshotV1 {
  schemaVersion: 1;
  profile: { id: string; revision: number; template: SourceProfileTemplate };
  operation: SourceOperation;
  providerKeys: string[];
  policy: SourcePolicyV1;
}

export type SourceAdmissionRejectionCode =
  | "profileUnknown"
  | "profileRevisionStale"
  | "operationUnsupported"
  | "operationForbidden"
  | "providerScopeUnavailable"
  | "languagePreferenceUnavailable"
  | "languagePreferenceDuplicate";

const REJECTION_MESSAGES: Record<SourceAdmissionRejectionCode, string> = {
  profileUnknown: "The source profile is unavailable.",
  profileRevisionStale: "The source profile revision is unavailable.",
  operationUnsupported: "The source profile does not support this operation.",
  operationForbidden: "This account may not use this source profile operation.",
  providerScopeUnavailable: "No authorized source provider is available for this operation.",
  languagePreferenceUnavailable: "The source language preference is unavailable.",
  languagePreferenceDuplicate: "The source language preferences conflict.",
};

export class SourceAdmissionRejected extends Error {
  readonly code: SourceAdmissionRejectionCode;

  constructor(code: SourceAdmissionRejectionCode) {
    super(REJECTION_MESSAGES[code]);
    this.name = "SourceAdmissionRejected";
    this.code = code;
  }
}

export class SourceAdmissionValidationError extends Error {
  constructor() {
    super("Invalid source admission data.");
    this.name = "SourceAdmissionValidationError";
  }
}

const failValidation = (): never => {
  throw new SourceAdmissionValidationError();
};

const dataProperty = (value: object, key: PropertyKey): PropertyDescriptor | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor && descriptor.enumerable ? descriptor : undefined;
};

const objectValue = (
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) {
    return failValidation();
  }
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !allowed.has(key) || !dataProperty(value, key))
    || required.some((key) => !Object.hasOwn(value, key))) {
    return failValidation();
  }
  return value as Record<string, unknown>;
};

const arrayValue = (value: unknown, min: number, max: number): unknown[] => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length < min || value.length > max) {
    return failValidation();
  }
  for (let index = 0; index < value.length; index++) {
    if (!dataProperty(value, index) || !Object.hasOwn(value, index)) return failValidation();
  }
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => key !== "length"
    && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
    return failValidation();
  }
  return Array.from(value);
};

const providerKey = (value: unknown): string => {
  if (typeof value !== "string") return failValidation();
  if (value === "local") return value;
  for (const prefix of ["remote:", "addon:"]) {
    if (value.startsWith(prefix) && value.length > prefix.length) return value;
  }
  return failValidation();
};

const providerKeys = (value: unknown): string[] => {
  const keys = arrayValue(value, 1, 64).map(providerKey);
  if (new Set(keys).size !== keys.length) return failValidation();
  return keys;
};

const sameKeys = (left: readonly string[], right: readonly string[]): boolean => {
  const wanted = new Set(left);
  return left.length === right.length && right.every((key) => wanted.has(key));
};

const operation = (value: unknown): SourceOperation => {
  if (value === "play" || value === "downloadToLibrary" || value === "downloadToDevice") return value;
  return failValidation();
};

const referenceValue = (value: unknown): SourceProfileReference => {
  const reference = objectValue(value, ["profileId", "revision"]);
  const profileId = dataProperty(reference, "profileId")?.value;
  const revision = dataProperty(reference, "revision")?.value;
  if (typeof profileId !== "string" || profileId.length === 0
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {
    return failValidation();
  }
  return { profileId, revision };
};

export function parseSourceProfileReference(input: unknown): SourceProfileReference {
  try {
    return referenceValue(input);
  } catch (error) {
    if (error instanceof SourceAdmissionValidationError) throw error;
    throw new SourceAdmissionValidationError();
  }
}

export function parseSourceProfileSnapshot(input: unknown): SourceProfileSnapshot {
  try {
    const snapshot = objectValue(
      input,
      ["profileId", "revision"],
      ["template", "parameters"],
    );
    const profileId = dataProperty(snapshot, "profileId")?.value;
    const revision = dataProperty(snapshot, "revision")?.value;
    if (typeof profileId !== "string" || profileId.length === 0
      || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {
      return failValidation();
    }
    const suppliedTemplate = dataProperty(snapshot, "template")?.value;
    if (suppliedTemplate === undefined) {
      if (Object.hasOwn(snapshot, "parameters")) return failValidation();
      return { profileId, revision };
    }
    if (suppliedTemplate !== "recommended"
      && suppliedTemplate !== "travel"
      && suppliedTemplate !== "providerPriority"
      && suppliedTemplate !== "rules") {
      return failValidation();
    }
    const template = suppliedTemplate;
    const parameters = template === "rules"
      ? parseDownloadRules(dataProperty(snapshot, "parameters")?.value)
      : parseTemplateParameters(template, dataProperty(snapshot, "parameters")?.value);
    return {
      profileId,
      revision,
      template,
      ...(parameters === undefined ? {} : { parameters: structuredClone(parameters) }),
    };
  } catch (error) {
    if (error instanceof SourceAdmissionValidationError) throw error;
    throw new SourceAdmissionValidationError();
  }
}

export function sourceAdmissionProviderScope(
  scope: SourcePolicyV1["scope"],
  availableProviderKeys: readonly string[],
): string[] {
  if (scope.mode === "allAvailable") return [...availableProviderKeys];
  const selected = new Set(scope.providerKeys);
  return availableProviderKeys.filter((key) => selected.has(key));
}

const resolveLanguage = (
  reference: LanguageRef,
  preference: string | undefined,
): LanguageRef => {
  const raw = "code" in reference ? reference.code : preference;
  const code = normalizeLanguage(raw);
  if (!code || !Object.hasOwn(LANGUAGE_NAMES, code)) {
    throw new SourceAdmissionRejected("languagePreferenceUnavailable");
  }
  return { code };
};

const noDuplicateLanguage = (preferred: LanguageRef, fallback: LanguageRef | undefined): void => {
  if (fallback && "code" in preferred && "code" in fallback && preferred.code === fallback.code) {
    throw new SourceAdmissionRejected("languagePreferenceDuplicate");
  }
};

export function materializeSourceAdmissionPolicy(
  policy: SourcePolicyV1,
  selectedProviderKeys: readonly string[],
  preferences: SourceAdmissionPreferences,
): SourcePolicyV1 {
  if (selectedProviderKeys.length === 0 || selectedProviderKeys.length > 64) {
    throw new SourceAdmissionRejected("providerScopeUnavailable");
  }

  const concreteProviderKeys = [...selectedProviderKeys];
  const providerSet = new Set(concreteProviderKeys);
  const concreteCriteria = policy.criteria.map((criterion): SourcePolicyCriterion => {
    if (criterion.kind !== "providerOrder") return structuredClone(criterion);
    const listed = "keys" in criterion ? criterion.keys.filter((key) => providerSet.has(key)) : concreteProviderKeys;
    const seen = new Set(listed);
    return {
      kind: "providerOrder",
      keys: [...listed, ...concreteProviderKeys.filter((key) => !seen.has(key))],
    };
  });

  const audioPreferred = resolveLanguage(policy.constraints.audio.preferred, preferences.audioLanguage);
  let audioFallback = policy.constraints.audio.fallback === undefined
    ? undefined
    : resolveLanguage(policy.constraints.audio.fallback, preferences.audioLanguage);
  if ("preference" in policy.constraints.audio.preferred && "code" in audioPreferred
    && audioFallback && "code" in audioFallback && audioPreferred.code === audioFallback.code) {
    audioFallback = undefined;
  }
  noDuplicateLanguage(audioPreferred, audioFallback);

  let subtitles: SourcePolicyV1["constraints"]["subtitles"];
  if (policy.constraints.subtitles.mode === "off") {
    subtitles = { mode: "off" };
  } else {
    const preferred = resolveLanguage(policy.constraints.subtitles.preferred!, preferences.subtitleLanguage);
    const fallback = policy.constraints.subtitles.fallback === undefined
      ? undefined
      : resolveLanguage(policy.constraints.subtitles.fallback, preferences.subtitleLanguage);
    noDuplicateLanguage(preferred, fallback);
    subtitles = {
      mode: policy.constraints.subtitles.mode,
      preferred,
      ...(fallback === undefined ? {} : { fallback }),
    };
  }

  return parseSourcePolicyV1({
    schemaVersion: 1,
    scope: { mode: "selected", providerKeys: concreteProviderKeys },
    constraints: {
      ...structuredClone(policy.constraints),
      audio: {
        mode: policy.constraints.audio.mode,
        preferred: audioPreferred,
        ...(audioFallback === undefined ? {} : { fallback: audioFallback }),
      },
      subtitles,
    },
    criteria: concreteCriteria,
    nextEpisode: policy.nextEpisode,
    existingLocalCopy: policy.existingLocalCopy,
  });
}

const templateOfBuiltIn = (id: string): SourceProfileTemplate | undefined =>
  id === SOURCE_PROFILE_IDS.recommended
    ? "recommended"
    : id === SOURCE_PROFILE_IDS.travel
      ? "travel"
      : id === SOURCE_PROFILE_IDS.providerPriority
        ? "providerPriority"
        : ([SOURCE_PROFILE_IDS.balanced, SOURCE_PROFILE_IDS.best,
            SOURCE_PROFILE_IDS.smaller, SOURCE_PROFILE_IDS.myLanguage] as readonly string[]).includes(id)
          ? "rules"
          : undefined;

const parametersFromPolicy = (
  template: SourceProfileTemplate,
  policy: SourcePolicyV1,
): TravelParameters | ProviderPriorityParameters | undefined => {
  if (template === "recommended") return undefined;
  const audioMode = policy.constraints.audio.mode;
  const subtitleMode = policy.constraints.subtitles.mode;
  if (template === "travel") {
    const min = policy.constraints.heightPixels?.min;
    const max = policy.constraints.heightPixels?.max;
    if (min === undefined) return failValidation();
    const parameters: TravelParameters = {
      scope: { mode: "allAvailable" },
      providerOrder: { from: "viewer" },
      audioMode,
      subtitleMode,
      heightPixels: max === undefined ? { min } : { min, max },
    };
    return parameters;
  }
  const size = policy.criteria.find((criterion) => criterion.kind === "size");
  if (size?.kind !== "size") return failValidation();
  if (audioMode === "strict" || subtitleMode === "required") return failValidation();
  const parameters: ProviderPriorityParameters = {
    scope: { mode: "allAvailable" },
    providerOrder: { from: "viewer" },
    sizeDirection: size.direction,
    transfer: policy.constraints.sourceKinds.filter(
      (kind): kind is "http" | "torrent" => kind === "http" || kind === "torrent",
    ),
    audioMode,
    subtitleMode,
  };
  return parameters;
};

const validateTemplatePolicy = (
  template: SourceProfileTemplate,
  operation: SourceOperation,
  selectedProviderKeys: readonly string[],
  policy: SourcePolicyV1,
  mediaKind: "episode" | "movie",
): void => {
  let built: SourcePolicyV1;
  if (template === "rules") {
    built = rulesPolicy(parseDownloadRules(rulesFromPolicy(policy, mediaKind, {
      allowProviders: operation === "downloadToLibrary"
        ? { remote: true }
        : { remote: true, local: true },
    })), mediaKind);
  } else {
    const parameters = parametersFromPolicy(template, policy);
    parseTemplateParameters(template, parameters);
    built = buildTemplatePolicy(template, parameters);
  }
  const audioLanguage = "code" in policy.constraints.audio.preferred
    ? policy.constraints.audio.preferred.code
    : failValidation();
  const subtitleReference = policy.constraints.subtitles.preferred;
  const subtitleLanguage = policy.constraints.subtitles.mode === "off"
    ? undefined
    : subtitleReference && "code" in subtitleReference ? subtitleReference.code : failValidation();

  const expected = materializeSourceAdmissionPolicy(
    built,
    selectedProviderKeys,
    {
      audioLanguage,
      ...(subtitleLanguage === undefined ? {} : { subtitleLanguage }),
    },
  );
  if (!isDeepStrictEqual(policy, expected)) return failValidation();
};

const declaresStream = (addon: AddonRecord): boolean =>
  (addon.manifest.resources ?? []).some((resource) =>
    typeof resource === "string" ? resource === "stream" : resource.name === "stream");

const availableProviderKeys = (
  policy: SourcePolicyV1,
  context: SourceAdmissionContext,
  operation: SourceOperation,
  template: SourceProfileTemplate,
): string[] => {
  const kinds = new Set(policy.constraints.sourceKinds);
  const viewer = { id: context.viewer.id, role: context.viewer.role };
  const keys: string[] = [];

  if (kinds.has("localFile") && (operation === "play" || operation === "downloadToDevice")
    && visibleLibraries([...context.libraries], viewer).some((library) => library.enabled)) {
    keys.push("local");
  }

  if (kinds.has("mediaServerOriginal")
    && (operation === "play"
      || operation === "downloadToDevice"
      || (operation === "downloadToLibrary" && template === "rules" && mayDownloadToLibrary(context.viewer)))) {
    for (const library of [...context.remoteLibraries].sort((left, right) => left.order - right.order)) {
      if (remoteLibraryVisibleTo(context.mediaConnections, library, viewer)) {
        keys.push(`remote:${library.id}`);
      }
    }
  }

  if (kinds.has("http") || kinds.has("torrent")) {
    const addons = allowedAddons([...context.addons], viewer)
      .filter((addon) => addon.enabled && addon.role !== "catalog" && declaresStream(addon));
    const order = context.viewer.role === "admin" || context.addonOrder === undefined
      ? undefined
      : [...context.addonOrder];
    for (const addon of orderedForUser(addons, order)) {
      keys.push(`addon:${addon.key}`);
    }
  }

  return operation === "downloadToLibrary"
    ? keys.filter((key) => key.startsWith("addon:") || (template === "rules" && key.startsWith("remote:")))
    : keys;
};

const policyFor = (
  profile: StoredSourceProfile,
  mediaKind: "episode" | "movie",
): SourcePolicyV1 => buildTemplatePolicy(profile.template, profile.parameters, mediaKind);

const definitionFor = (
  reference: SourceProfileReference,
  profiles: readonly StoredSourceProfile[],
  mediaKind: "episode" | "movie",
): { profile: StoredSourceProfile; policy: SourcePolicyV1 } => {
  const profile = profiles.find((candidate) => candidate.id === reference.profileId);
  if (!profile) throw new SourceAdmissionRejected("profileUnknown");
  if (profile.revision !== reference.revision) throw new SourceAdmissionRejected("profileRevisionStale");
  return { profile, policy: policyFor(profile, mediaKind) };
};

const supportsOperation = (
  template: SourceProfileTemplate,
  context: SourceAdmissionContext,
): SourceOperation => {
  if (context.operation !== "play"
    && context.operation !== "downloadToLibrary"
    && context.operation !== "downloadToDevice") {
    throw new SourceAdmissionRejected("operationUnsupported");
  }
  if (context.operation === "downloadToLibrary" && !isExecutableDownloadProfile({ template })) {
    throw new SourceAdmissionRejected("operationUnsupported");
  }
  if (context.viewer.disabled) throw new SourceAdmissionRejected("operationForbidden");
  if (context.operation === "downloadToLibrary" && !mayDownloadToLibrary(context.viewer)) {
    throw new SourceAdmissionRejected("operationForbidden");
  }
  if (context.operation === "downloadToDevice" && !mayDownloadToDevice(context.viewer)) {
    throw new SourceAdmissionRejected("operationForbidden");
  }
  return context.operation;
};

const materializeAdmission = (
  profile: { profileId: string; revision: number; template: SourceProfileTemplate },
  storedPolicy: SourcePolicyV1,
  context: SourceAdmissionContext,
): SourceAdmissionSnapshotV1 => {
  const operation = supportsOperation(profile.template, context);
  const available = availableProviderKeys(storedPolicy, context, operation, profile.template);
  const scoped = sourceAdmissionProviderScope(storedPolicy.scope, available);
  const ordered = explicitProviderOrder(scoped, storedPolicy);
  const allowed = context.onlyProviderKeys === undefined ? undefined : new Set(context.onlyProviderKeys);
  const selected = allowed === undefined ? ordered : ordered.filter((key) => allowed.has(key));
  if (selected.length === 0) throw new SourceAdmissionRejected("providerScopeUnavailable");

  const policy = materializeSourceAdmissionPolicy(storedPolicy, selected, context.preferences);
  return parseSourceAdmissionSnapshotV1({
    schemaVersion: 1,
    profile: {
      id: profile.profileId,
      revision: profile.revision,
      template: profile.template,
    },
    operation,
    providerKeys: selected,
    policy,
  });
};

const explicitProviderOrder = (
  selected: readonly string[],
  policy: SourcePolicyV1,
): string[] => {
  const criterion = policy.criteria.find((candidate) =>
    candidate.kind === "providerOrder" && "keys" in candidate);
  if (!criterion || criterion.kind !== "providerOrder" || !("keys" in criterion)) return [...selected];
  const selectedSet = new Set(selected);
  const ordered = criterion.keys.filter((key) => selectedSet.has(key));
  const seen = new Set(ordered);
  return [...ordered, ...selected.filter((key) => !seen.has(key))];
};

export function materializeSourceAdmission(
  referenceInput: SourceProfileReference,
  context: SourceAdmissionContext,
): SourceAdmissionSnapshotV1 {
  const reference = parseSourceProfileReference(referenceInput);
  const { profile, policy: storedPolicy } = definitionFor(
    reference,
    context.profiles,
    context.mediaKind,
  );
  return materializeAdmission({
    profileId: profile.id,
    revision: profile.revision,
    template: profile.template,
  }, storedPolicy, context);
}

export function materializeSourceAdmissionDefinition(
  definitionInput: unknown,
  context: SourceAdmissionContext,
): SourceAdmissionSnapshotV1 {
  const definition = parseSourceProfileSnapshot(definitionInput);
  if (definition.template === undefined) throw new SourceAdmissionValidationError();
  return materializeAdmission({
    profileId: definition.profileId,
    revision: definition.revision,
    template: definition.template,
  }, buildTemplatePolicy(definition.template, definition.parameters, context.mediaKind), context);
}

export function parseSourceAdmissionSnapshotV1(input: unknown): SourceAdmissionSnapshotV1 {
  try {
    const snapshot = objectValue(input, ["schemaVersion", "profile", "operation", "providerKeys", "policy"]);
    if (snapshot.schemaVersion !== 1) return failValidation();

    const profile = objectValue(snapshot.profile, ["id", "revision"], ["template"]);
    const profileId = dataProperty(profile, "id")?.value;
    const profileRevision = dataProperty(profile, "revision")?.value;
    if (typeof profileId !== "string" || profileId.length === 0
      || typeof profileRevision !== "number" || !Number.isSafeInteger(profileRevision) || profileRevision <= 0) {
      return failValidation();
    }
    const suppliedTemplate = dataProperty(profile, "template")?.value;
    const inferredTemplate = profileRevision === 1 ? templateOfBuiltIn(profileId) : undefined;
    const profileTemplate = suppliedTemplate === undefined
      ? inferredTemplate ?? failValidation()
      : suppliedTemplate;
    if (profileTemplate !== "recommended" && profileTemplate !== "travel"
      && profileTemplate !== "providerPriority" && profileTemplate !== "rules") {
      return failValidation();
    }
    const parsedOperation = operation(snapshot.operation);
    const selectedProviderKeys = providerKeys(snapshot.providerKeys);
    const policy = parseSourcePolicyV1(snapshot.policy);
    if (policy.scope.mode !== "selected"
      || policy.scope.providerKeys.length !== selectedProviderKeys.length
      || policy.scope.providerKeys.some((key, index) => key !== selectedProviderKeys[index])) {
      return failValidation();
    }

    for (const reference of [
      policy.constraints.audio.preferred,
      policy.constraints.audio.fallback,
      policy.constraints.subtitles.preferred,
      policy.constraints.subtitles.fallback,
    ]) {
      if (reference && "preference" in reference) return failValidation();
    }
    for (const criterion of policy.criteria) {
      if (criterion.kind === "providerOrder") {
        if ("from" in criterion || !sameKeys(selectedProviderKeys, criterion.keys)) return failValidation();
      }
    }
    if (profileTemplate === "rules") {
      const valid = (["episode", "movie"] as const).some((mediaKind) => {
        try {
          validateTemplatePolicy(profileTemplate, parsedOperation, selectedProviderKeys, policy, mediaKind);
          return true;
        } catch {
          return false;
        }
      });
      if (!valid) return failValidation();
    } else {
      validateTemplatePolicy(profileTemplate, parsedOperation, selectedProviderKeys, policy, "episode");
    }

    return {
      schemaVersion: 1,
      profile: { id: profileId, revision: profileRevision, template: profileTemplate },
      operation: parsedOperation,
      providerKeys: selectedProviderKeys,
      policy,
    };
  } catch (error) {
    if (error instanceof SourceAdmissionValidationError) throw error;
    throw new SourceAdmissionValidationError();
  }
}

export function parseDownloadSourceAdmissionSnapshotV1(input: unknown): SourceAdmissionSnapshotV1 {
  const snapshot = parseSourceAdmissionSnapshotV1(input);
  if (snapshot.operation !== "downloadToLibrary") {
    throw new SourceAdmissionValidationError();
  }
  return snapshot;
}
