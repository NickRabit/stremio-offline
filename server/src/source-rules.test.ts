import assert from "node:assert/strict";
import test from "node:test";
import {
  parseDownloadRules,
  rulesPolicy,
  type DownloadRules,
} from "./download-rules.js";
import type { MediaInfo } from "./probe.js";
import {
  materializeSourceAdmissionPolicy,
  parseSourceAdmissionSnapshotV1,
  type SourceAdmissionSnapshotV1,
} from "./source-admission.js";
import {
  inspectedAddonSourceEvidence,
  listedAddonSourceEvidence,
} from "./source-addon-evidence.js";
import { evaluateSourceCandidate, type SourceEvidenceCandidateV1 } from "./source-evidence.js";
import { rulesForPreset } from "./source-profiles.js";
import { verifyRulesAddonStreams } from "./source-rules-execution.js";
import {
  parseRulesContinuationCursorV1,
  RULES_INSPECTION_BUDGET,
  verifyRulesCandidates,
  type RulesContinuationCursorV1,
} from "./source-rules.js";
import type { StreamItem } from "./types.js";

const baseRules = (overrides: Partial<DownloadRules> = {}): DownloadRules => parseDownloadRules({
  addons: { scope: "all", order: "viewer" },
  torrents: false,
  resolution: { min: null, max: null },
  audio: { mode: "prefer", language: "mine", fallback: null },
  subtitles: "off",
  subtitleLanguage: "mine",
  sizeGb: {
    episode: { min: null, max: null },
    movie: { min: null, max: null },
  },
  skipCinema: false,
  preference: ["language"],
  ...overrides,
});

const snapshot = (
  overrides: Partial<DownloadRules> = {},
  providerKeys = ["addon:one"],
): SourceAdmissionSnapshotV1 => parseSourceAdmissionSnapshotV1({
  schemaVersion: 1,
  profile: { id: "rules-test", revision: 1, template: "rules" },
  operation: "downloadToLibrary",
  providerKeys,
  policy: materializeSourceAdmissionPolicy(
    rulesPolicy(baseRules(overrides), "episode"),
    providerKeys,
    { audioLanguage: "en", subtitleLanguage: "en" },
  ),
});

const stream = (
  title: string,
  input: {
    readonly url?: string;
    readonly size?: number;
    readonly infoHash?: string;
    readonly fileIdx?: number;
  } = {},
): StreamItem => ({
  addonKey: "one",
  ...(input.url === undefined && input.infoHash === undefined
    ? { url: `https://media.example/${encodeURIComponent(title)}.mkv` }
    : input.url === undefined ? {} : { url: input.url }),
  name: title,
  ...(input.size === undefined ? {} : { behaviorHints: { videoSize: input.size } }),
  ...(input.infoHash === undefined ? {} : { infoHash: input.infoHash }),
  ...(input.fileIdx === undefined ? {} : { fileIdx: input.fileIdx }),
});

const candidate = (
  item: StreamItem,
  providerKey = "addon:one",
  debridReady?: (infoHash: string) => boolean,
): SourceEvidenceCandidateV1 => {
  const value = listedAddonSourceEvidence({
    providerKey,
    stream: item,
    providerResponseIndex: 0,
    available: true,
    ...(debridReady === undefined ? {} : { debridReady }),
  });
  assert.ok(value);
  return value;
};

const media = (
  height: number,
  audio: readonly (string | undefined)[] = ["en"],
): MediaInfo => ({
  container: "matroska",
  duration: 3_600,
  video: { codec: "h264", height },
  audioTracks: audio.map((language, index) => ({
    index,
    codec: "aac",
    ...(language === undefined ? {} : { language }),
  })),
  subtitleTracks: [],
});

const inspectWith = (height: number, calls: string[] = []) =>
  async (source: SourceEvidenceCandidateV1) => {
    calls.push(source.sourceId);
    return { status: "ok" as const, candidate: inspectedAddonSourceEvidence(source, media(height)) };
  };

test("listing height hints order preferred rows before unknown heights without treating them as proof", async () => {
  const low = candidate(stream("English 720p"));
  const high = candidate(stream("English 1080p"));
  const unknown = candidate(stream("English"));
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: null }, preference: ["resolutionHigher"] }),
    candidates: [unknown, low, high],
    inspect: async (source) => {
      calls.push(source.facts.heightPixels.evidence === "unknown"
        ? "unknown"
        : String(source.facts.heightPixels.value));
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(source, media(
          source.facts.heightPixels.evidence === "unknown" ? 720 : source.facts.heightPixels.value,
        )),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "height-order",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(calls, ["1080", "720", "unknown"]);
  if (result.status === "selected") assert.equal(result.selection.heightPixels, 1080);
});

test("strict audio probes claimed preferred language first", async () => {
  const other = candidate(stream("Czech release 1080p"));
  const preferred = candidate(stream("English release 720p"));
  const noClaim = candidate(stream("Episode 720p"));
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "only", language: "mine", fallback: null },
      preference: ["resolutionHigher", "language"],
    }),
    candidates: [noClaim, other, preferred],
    inspect: async (source) => {
      calls.push(source.facts.audio.listed.evidence !== "unknown"
        ? source.facts.audio.listed.value[0] ?? "none"
        : "none");
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(source, media(720, ["en"])),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "strict-order",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(calls, ["en", "cs", "none"]);
});

test("an explicit only language excludes a verified source in another language", async () => {
  const source = candidate(stream("Czech release 1080p"));
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "only", language: "en", fallback: null },
      preference: ["resolutionHigher"],
    }),
    candidates: [source],
    inspect: async (value) => ({
      status: "ok",
      candidate: inspectedAddonSourceEvidence(value, media(1080, ["cs"])),
    }),
    shouldContinue: () => true,
    scopeStamp: "explicit-only",
    hasRealDebrid: false,
  });
  assert.equal(result.status, "noMatch");
  assert.equal(result.observations.confirmedRejections, 1);
});

test("any audio stops after a verified English 1080p source", async () => {
  const english = candidate(stream("English release 1080p"), "addon:one");
  const possibleCzech = candidate(stream("Czech release"), "addon:two");
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "any", language: "mine", fallback: null },
      preference: ["resolutionHigher"],
    }, ["addon:one", "addon:two"]),
    candidates: [possibleCzech, english],
    inspect: async (source) => {
      calls.push(source.providerKey);
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(
          source,
          media(1080, [source.providerKey === "addon:one" ? "en" : "cs"]),
        ),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "any-audio-stop",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(calls, ["addon:one"]);
  if (result.status === "selected") {
    assert.equal(result.selection.candidate.providerKey, "addon:one");
  }
});

test("preferred audio does not treat a lower-ranked listing claim as a ceiling", async () => {
  const listedPreferred = candidate(stream("English release 1080p", { size: 100 }));
  const listedOther = candidate(stream("Czech release 1080p", { size: 200 }));
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "prefer", language: "mine", fallback: null },
      preference: ["language", "smaller"],
    }),
    candidates: [listedOther, listedPreferred],
    inspect: async (source) => {
      const actualAudio = source.sourceId === listedPreferred.sourceId ? "cs" : "en";
      calls.push(actualAudio);
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(source, media(1080, [actualAudio])),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "preferred-audio-ceiling",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(calls, ["cs", "en"]);
  if (result.status === "selected") {
    assert.equal(result.selection.candidate.sourceId, listedOther.sourceId);
    assert.equal(result.selection.audioTier, "preferred");
  }
});

test("a grace-strict snapshot rejects fallback audio that the original preferred snapshot accepts", async () => {
  const source = candidate(stream("Czech release 720p"));
  const inspect = async (value: SourceEvidenceCandidateV1) => ({
    status: "ok" as const,
    candidate: inspectedAddonSourceEvidence(value, media(720, ["cs"])),
  });
  const strict = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "only", language: "mine", fallback: null },
      preference: ["resolutionHigher"],
    }),
    candidates: [source],
    inspect,
    shouldContinue: () => true,
    scopeStamp: "grace-audio",
    hasRealDebrid: false,
  });
  assert.equal(strict.status, "noMatch");

  const preferred = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "prefer", language: "mine", fallback: "cs" },
      preference: ["resolutionHigher"],
    }),
    candidates: [source],
    inspect,
    shouldContinue: () => true,
    scopeStamp: "grace-audio",
    hasRealDebrid: false,
  });
  assert.equal(preferred.status, "selected");
  if (preferred.status === "selected") assert.equal(preferred.selection.audioTier, "fallback");
});

test("an unknown-height row is probed while it can beat a verified 720p", async () => {
  const known = candidate(stream("English 720p"));
  const unknown = candidate(stream("English episode"));
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 }, preference: ["resolutionHigher"] }),
    candidates: [unknown, known],
    inspect: async (source) => {
      calls.push(source.facts.heightPixels.evidence === "unknown" ? "unknown" : "720");
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(
          source,
          media(source.facts.heightPixels.evidence === "unknown" ? 1080 : 720),
        ),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "optimistic-height",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.deepEqual(calls, ["720", "unknown"]);
  if (result.status === "selected") assert.equal(result.selection.heightPixels, 1080);
});

test("a temporary failure keeps an unknown-height row in the search and preserves the incumbent", async () => {
  const incumbent = candidate(stream("Czech release 720p"));
  const unknown = candidate(stream("Czech episode"));
  const calls: string[] = [];
  const input = {
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      audio: { mode: "prefer", language: "mine", fallback: "cs" },
      preference: ["resolutionHigher"],
    }),
    candidates: [incumbent, unknown],
    inspect: async (source: SourceEvidenceCandidateV1) => {
      calls.push(source.sourceId);
      if (source.sourceId === unknown.sourceId) return { status: "temporaryFailure" as const };
      return {
        status: "ok" as const,
        candidate: inspectedAddonSourceEvidence(source, media(720, ["cs"])),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "temporary-height-retry",
    hasRealDebrid: false,
  };

  const first = await verifyRulesCandidates(input);
  assert.equal(first.status, "temporaryFailure");
  assert.deepEqual(calls, [incumbent.sourceId, unknown.sourceId]);
  if (first.status !== "temporaryFailure") return;
  assert.equal(first.cursor.verified.length, 1);
  assert.equal(first.cursor.verified[0]?.heightPixels, 720);

  const finalAttempt = await verifyRulesCandidates({
    ...input,
    cursor: first.cursor,
    finalTemporaryAttempt: true,
  });
  assert.equal(finalAttempt.status, "selected");
  if (finalAttempt.status === "selected") {
    assert.equal(finalAttempt.selection.candidate.sourceId, incumbent.sourceId);
  }
});

test("the opening of a film that says the length of the whole one is passed over", async () => {
  const opening = stream("English 2160p", { size: 144_248_197 });
  const whole = stream("English 1080p", { size: 2_000_000_000 });
  const result = await verifyRulesAddonStreams({
    snapshot: snapshot({ resolution: { min: 720, max: 2160 }, preference: ["resolutionHigher", "larger"] }),
    streams: [opening, whole], externalSubtitles: [], episode: true,
    inspect: async (item) => item === opening ? { ...media(2160), excerpt: true } : media(1080),
    shouldContinue: () => true, scopeStamp: "opening", hasRealDebrid: false,
  });
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.stream.url, whole.url);
});

test("a worse size hint is not probed after the verified height reaches the maximum", async () => {
  const best = candidate(stream("English 1080p", { size: 100 }));
  const unknown = candidate(stream("English episode", { size: 200 }));
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      preference: ["resolutionHigher", "smaller"],
    }),
    candidates: [unknown, best],
    inspect: inspectWith(1080, calls),
    shouldContinue: () => true,
    scopeStamp: "stop-on-bound",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.equal(calls.length, 1);
});

test("listing maximum size, range, release kind and source kind can exclude with zero probes", async () => {
  const tooLarge = candidate(stream("English 720p", { size: 2_000_000_000 }));
  const tooLow = candidate(stream("English 360p"));
  const cinema = candidate(stream("English 720p HDCAM"));
  const calls = 0;
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      resolution: { min: 720, max: 1080 },
      sizeGb: {
        episode: { min: null, max: 1 },
        movie: { min: null, max: null },
      },
      skipCinema: true,
    }),
    candidates: [tooLarge, tooLow, cinema],
    inspect: async (source) => {
      void calls;
      throw new Error(`unexpected probe ${source.sourceId}`);
    },
    shouldContinue: () => true,
    scopeStamp: "listing-exclusions",
    hasRealDebrid: true,
  });

  assert.equal(result.status, "noMatch");
  assert.equal(result.observations.probesUsed, 0);
});

test("unknown size passes, listed size within passes, and listed size over is excluded", async () => {
  const unknown = candidate(stream("English 720p"));
  const within = candidate(stream("English 720p copy", { size: 1_000_000_000 }));
  const over = candidate(stream("English 720p too large", { size: 1_000_000_001 }));
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      sizeGb: {
        episode: { min: null, max: 1 },
        movie: { min: null, max: null },
      },
    }),
    candidates: [over, within, unknown],
    inspect: async () => {
      throw new Error("sizes and unknown height without a height policy need no probe");
    },
    shouldContinue: () => true,
    scopeStamp: "approximate-size",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.equal(result.observations.probesUsed, 0);
  if (result.status === "selected") {
    assert.notEqual(result.selection.candidate.sourceId, over.sourceId);
  }
});

test("a download rule skips a known HEVC candidate and selects the next source", async () => {
  const blocked = candidate(stream("English 1080p HEVC"));
  const accepted = candidate(stream("English 1080p copy", {
    url: "https://media.example/accepted.mkv",
  }));
  const downloadSnapshot = snapshot({
    videoAvoid: ["hevc"],
  });
  assert.equal(evaluateSourceCandidate(downloadSnapshot, blocked).status, "excluded");
  assert.equal(evaluateSourceCandidate(downloadSnapshot, accepted).status, "eligible");
  const result = await verifyRulesCandidates({
    snapshot: downloadSnapshot,
    candidates: [blocked, accepted],
    inspect: async () => {
      throw new Error("known video rules need no inspection");
    },
    shouldContinue: () => true,
    scopeStamp: "video-avoid",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.equal(result.observations.probesUsed, 0);
  if (result.status === "selected") {
    assert.equal(result.selection.candidate.sourceId, accepted.sourceId);
    assert.notEqual(result.selection.candidate.sourceId, blocked.sourceId);
  }
});

test("listed sizes below a rule minimum are excluded while unknown size still passes", async () => {
  const tooSmall = candidate(stream("English copy", { size: 500_000_000 }));
  const undefinedSize = candidate(stream("English release"));
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      sizeGb: {
        episode: { min: 1, max: null },
        movie: { min: null, max: null },
      },
    }),
    candidates: [tooSmall, undefinedSize],
    inspect: async () => {
      throw new Error("a rules source with no height bound needs no probe");
    },
    shouldContinue: () => true,
    scopeStamp: "approximate-minimum-size",
    hasRealDebrid: false,
  });

  assert.equal(result.status, "selected");
  assert.equal(result.observations.probesUsed, 0);
  if (result.status === "selected") {
    assert.equal(result.selection.candidate.sourceId, undefinedSize.sourceId);
  }
});

test("the sixteenth probe returns a cursor and the next attempt can select its 1080p", async () => {
  const streams = Array.from({ length: 16 }, (_entry, index) =>
    stream(`English 720p row ${index}`, { url: `https://media.example/row-${index}.mkv?token=${index}` }));
  const candidates = streams.map((item) => candidate(item));
  const firstCalls: string[] = [];
  const first = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 }, preference: ["resolutionHigher"] }),
    candidates,
    inspect: inspectWith(720, firstCalls),
    shouldContinue: () => true,
    scopeStamp: "budget",
    hasRealDebrid: false,
  });
  assert.equal(first.status, "budgetExhausted");
  assert.equal(firstCalls.length, RULES_INSPECTION_BUDGET);
  if (first.status !== "budgetExhausted") return;
  assert.equal(first.cursor.nextIndex, RULES_INSPECTION_BUDGET);

  const secondCalls: string[] = [];
  const second = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 }, preference: ["resolutionHigher"] }),
    candidates,
    inspect: async (source) => {
      secondCalls.push(source.sourceId);
      return {
        status: "ok",
        candidate: inspectedAddonSourceEvidence(source, media(1080)),
      };
    },
    shouldContinue: () => true,
    scopeStamp: "budget",
    hasRealDebrid: false,
    cursor: first.cursor,
  });
  assert.equal(second.status, "selected");
  assert.equal(secondCalls.length, 1);
  if (second.status === "selected") assert.equal(second.selection.heightPixels, 1080);
});

for (const count of [15, 20, 61]) {
  test(`${count} temporary language claims cannot starve an unlabelled playable source`, async () => {
    const failing = Array.from({ length: count }, (_, index) => candidate(stream(`English 1080p temporary ${index}`)));
    const playable = candidate(stream("1080p playable"));
    const calls: string[] = [];
    const input = {
      snapshot: snapshot({
        resolution: { min: 720, max: 2160 },
        audio: { mode: "only", language: "mine", fallback: null },
        preference: ["resolutionHigher"],
      }),
      candidates: [...failing, playable],
      inspect: async (source: SourceEvidenceCandidateV1) => {
        calls.push(source.sourceId);
        return source === playable
          ? { status: "ok" as const, candidate: inspectedAddonSourceEvidence(source, media(1080)) }
          : { status: "temporaryFailure" as const };
      },
      shouldContinue: () => true,
      scopeStamp: "language-starvation",
      hasRealDebrid: false,
    };
    let cursor: RulesContinuationCursorV1 | undefined;
    for (let pass = 0; pass <= 1; pass++) {
      calls.length = 0;
      for (let batch = 0; batch <= Math.floor(count / RULES_INSPECTION_BUDGET); batch++) {
        const outcome = await verifyRulesCandidates({
          ...input, ...(cursor ? { cursor } : {}), finalTemporaryAttempt: pass === 1,
        });
        if (outcome.status === "budgetExhausted") {
          cursor = parseRulesContinuationCursorV1(JSON.parse(JSON.stringify(outcome.cursor)));
          continue;
        }
        assert.equal(new Set(calls).size, calls.length);
        if (pass === 0) {
          assert.equal(calls.length, count + 1);
          assert.equal(calls.at(-1), playable.sourceId);
          assert.equal(outcome.status, "temporaryFailure");
          if (outcome.status === "temporaryFailure") cursor = outcome.cursor;
          break;
        }
        assert.equal(outcome.status, "selected");
        if (outcome.status === "selected") assert.equal(outcome.selection.candidate.sourceId, playable.sourceId);
        return;
      }
    }
    assert.fail("the final pass did not select the verified source");
  });
}

test("all temporary failures finish a full pass before consuming a retry", async () => {
  const input = {
    snapshot: snapshot({ resolution: { min: 720, max: 1080 } }),
    candidates: Array.from({ length: 16 }, (_, index) => candidate(stream(`English 1080p ${index}`))),
    inspect: async () => ({ status: "temporaryFailure" as const }),
    shouldContinue: () => true, scopeStamp: "all-temporary", hasRealDebrid: false,
  };
  const first = await verifyRulesCandidates(input);
  assert.equal(first.status, "budgetExhausted");
  if (first.status !== "budgetExhausted") return;
  assert.throws(() => parseRulesContinuationCursorV1({ ...first.cursor, deferredIndex: first.cursor.nextIndex }));
  const second = await verifyRulesCandidates({ ...input, cursor: first.cursor });
  assert.equal(second.status, "temporaryFailure");
  assert.equal(second.observations.probesUsed, 1);
  if (second.status === "temporaryFailure") assert.deepEqual(second.cursor.rejectedIndices, []);
});

test("a deferred source that recovers on the next pass is no longer deferred", async () => {
  const sources = Array.from({ length: 16 }, (_, index) => candidate(stream(`English 1080p ${index}`)));
  const input = {
    snapshot: snapshot({ resolution: { min: 720, max: 2160 }, preference: ["resolutionHigher"] }),
    candidates: sources,
    inspect: async (source: SourceEvidenceCandidateV1) => source === sources[0]
      ? { status: "temporaryFailure" as const }
      : { status: "ok" as const, candidate: inspectedAddonSourceEvidence(source, media(1080)) },
    shouldContinue: () => true, scopeStamp: "recover", hasRealDebrid: false,
  };
  const first = await verifyRulesCandidates(input);
  assert.equal(first.status, "budgetExhausted");
  if (first.status !== "budgetExhausted") return;
  const second = await verifyRulesCandidates({ ...input, cursor: first.cursor });
  assert.equal(second.status, "temporaryFailure");
  if (second.status !== "temporaryFailure") return;
  const recovered = await verifyRulesCandidates({ ...input, cursor: second.cursor, inspect: inspectWith(720, []) });
  assert.equal(recovered.status, "selected");
  if (recovered.status === "selected") assert.equal(recovered.selection.heightPixels, 1080);
});

test("a changed listing resets the continuation cursor", async () => {
  const first = candidate(stream("English 720p one"));
  const second = candidate(stream("English 720p two"));
  const cursor: RulesContinuationCursorV1 = {
    schemaVersion: 1,
    scopeFingerprint: "a".repeat(64),
    listingFingerprint: "b".repeat(64),
    nextIndex: 1,
    rejectedIndices: [],
    verified: [],
  };
  const calls: string[] = [];
  const result = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 } }),
    candidates: [first, second],
    inspect: inspectWith(720, calls),
    shouldContinue: () => true,
    scopeStamp: "changed-listing",
    hasRealDebrid: false,
    cursor,
  });
  assert.equal(result.status, "selected");
  assert.equal(calls[0], first.sourceId);
});

test("rules cursors round-trip strictly without accepting extra fields or invalid tiers", () => {
  const cursor: RulesContinuationCursorV1 = {
    schemaVersion: 1,
    scopeFingerprint: "a".repeat(64),
    listingFingerprint: "b".repeat(64),
    nextIndex: 2,
    rejectedIndices: [0, 1],
    verified: [{
      continuationKey: "c".repeat(64),
      audioTier: "preferred",
      heightPixels: 720,
      subtitleTier: "unknown",
    }],
  };
  assert.deepEqual(parseRulesContinuationCursorV1(cursor), cursor);
  assert.throws(() => parseRulesContinuationCursorV1({ ...cursor, extra: true }));
  assert.throws(() => parseRulesContinuationCursorV1({
    ...cursor,
    verified: [{ ...cursor.verified[0], audioTier: "invalid" }],
  }));
});

test("temporary failures stay in the pool and cancellation is explicit", async () => {
  const source = candidate(stream("English 720p"));
  const temporary = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 } }),
    candidates: [source],
    inspect: async () => ({ status: "temporaryFailure" }),
    shouldContinue: () => true,
    scopeStamp: "temporary",
    hasRealDebrid: false,
  });
  assert.equal(temporary.status, "temporaryFailure");
  if (temporary.status === "temporaryFailure") {
    assert.deepEqual(temporary.cursor.rejectedIndices, []);
  }

  const cancelled = await verifyRulesCandidates({
    snapshot: snapshot({ resolution: { min: 720, max: 1080 } }),
    candidates: [source],
    inspect: inspectWith(720),
    shouldContinue: () => false,
    scopeStamp: "cancelled",
    hasRealDebrid: false,
  });
  assert.equal(cancelled.status, "cancelled");
});

test("torrents open only after an HTTP pool has no verified source and Real-Debrid is configured", async () => {
  const http = candidate(stream("English 720p"));
  const torrentStream = stream("English 1080p", {
    infoHash: "a".repeat(40),
    fileIdx: 1,
  });
  const torrent = candidate(torrentStream);
  const rules = snapshot({ torrents: true, resolution: { min: 720, max: 1080 } });

  const selected = await verifyRulesCandidates({
    snapshot: rules,
    candidates: [torrent, http],
    inspect: async () => ({ status: "temporaryFailure" }),
    shouldContinue: () => true,
    scopeStamp: "torrent-after-http",
    hasRealDebrid: true,
  });
  assert.equal(selected.status, "temporaryFailure");

  const noHttp = await verifyRulesCandidates({
    snapshot: rules,
    candidates: [torrent],
    inspect: async () => {
      throw new Error("a torrent is chosen from its listing");
    },
    shouldContinue: () => true,
    scopeStamp: "torrent-after-http",
    hasRealDebrid: true,
  });
  assert.equal(noHttp.status, "selected");
  if (noHttp.status === "selected") {
    assert.equal(noHttp.selection.candidate.sourceKind, "torrent");
    assert.equal(noHttp.selection.audioTier, "preferred");
  }

  const verifiedHttp = candidate(stream("English 720p verified"));
  const verified = await verifyRulesCandidates({
    snapshot: rules,
    candidates: [torrent, verifiedHttp],
    inspect: async (source) => ({
      status: "ok",
      candidate: inspectedAddonSourceEvidence(source, media(720)),
    }),
    shouldContinue: () => true,
    scopeStamp: "torrent-after-http",
    hasRealDebrid: true,
  });
  assert.equal(verified.status, "selected");
  if (verified.status === "selected") {
    assert.equal(verified.selection.candidate.sourceKind, "http");
  }
});

test("a remembered-ready torrent wins an otherwise equal download tie", async () => {
  const unreadyHash = "a".repeat(40);
  const readyHash = "b".repeat(40);
  const unready = candidate(stream("English 1080p", { infoHash: unreadyHash, fileIdx: 1 }));
  const remembered = candidate(
    stream("English 1080p", { infoHash: readyHash, fileIdx: 1 }),
    "addon:one",
    (hash) => hash === readyHash,
  );
  assert.deepEqual(remembered.facts.debridReady, { evidence: "listed", value: true });
  assert.deepEqual(unready.facts.debridReady, { evidence: "unknown" });

  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      torrents: true,
      resolution: { min: 720, max: 1080 },
      preference: ["resolutionHigher"],
    }),
    candidates: [unready, remembered],
    inspect: async () => {
      throw new Error("a torrent is chosen from its listing");
    },
    shouldContinue: () => true,
    scopeStamp: "ready-tie",
    hasRealDebrid: true,
  });

  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.selection.candidate.sourceId, remembered.sourceId);
});

test("remembered readiness does not beat a higher-resolution torrent", async () => {
  const readyHash = "c".repeat(40);
  const low = candidate(
    stream("English 720p", { infoHash: readyHash, fileIdx: 1 }),
    "addon:one",
    (hash) => hash === readyHash,
  );
  const high = candidate(stream("English 1080p", { infoHash: "d".repeat(40), fileIdx: 1 }));
  assert.deepEqual(low.facts.debridReady, { evidence: "listed", value: true });

  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      torrents: true,
      resolution: { min: 720, max: 1080 },
      preference: ["resolutionHigher"],
    }),
    candidates: [low, high],
    inspect: async () => {
      throw new Error("a torrent is chosen from its listing");
    },
    shouldContinue: () => true,
    scopeStamp: "ready-resolution",
    hasRealDebrid: true,
  });

  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.selection.candidate.sourceId, high.sourceId);
});

test("strict torrents need a listed preferred language and episodes need fileIdx", async () => {
  const unclaimed = stream("1080p", { infoHash: "b".repeat(40), fileIdx: 1 });
  const claimed = stream("English 1080p", { infoHash: "c".repeat(40), fileIdx: 1 });
  const result = await verifyRulesAddonStreams({
    snapshot: snapshot({
      torrents: true,
      resolution: { min: 720, max: 1080 },
      audio: { mode: "only", language: "mine", fallback: null },
    }),
    streams: [unclaimed, claimed],
    externalSubtitles: [],
    episode: true,
    inspect: async () => undefined,
    shouldContinue: () => true,
    scopeStamp: "strict-torrent",
    hasRealDebrid: true,
  });
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.stream, claimed);

  const missingFile = await verifyRulesAddonStreams({
    snapshot: snapshot({ torrents: true }),
    streams: [stream("English 1080p", { infoHash: "d".repeat(40) })],
    externalSubtitles: [],
    episode: true,
    inspect: async () => undefined,
    shouldContinue: () => true,
    scopeStamp: "episode-file",
    hasRealDebrid: true,
  });
  assert.equal(missingFile.status, "noMatch");
});

test("strict torrents do not treat a blank field filled from the title as a language claim", async () => {
  const torrent: StreamItem = {
    infoHash: "e".repeat(40),
    fileIdx: 1,
    name: "1080p",
    behaviorHints: { bingeGroup: "Torrentio||1080p|" },
  };
  const value = listedAddonSourceEvidence({
    providerKey: "addon:one",
    stream: torrent,
    providerResponseIndex: 0,
    available: true,
    titleLanguage: "en",
  });
  assert.ok(value);
  const result = await verifyRulesCandidates({
    snapshot: snapshot({
      torrents: true,
      resolution: { min: 720, max: 1080 },
      audio: { mode: "only", language: "mine", fallback: null },
    }),
    candidates: [value],
    inspect: async () => {
      throw new Error("a torrent does not get inspected");
    },
    shouldContinue: () => true,
    scopeStamp: "strict-torrent-title-fallback",
    hasRealDebrid: true,
  });
  assert.equal(result.status, "noMatch");
});

test("a torrent without a listed resolution is not selected under a resolution range", async () => {
  const torrent = candidate(stream("English", {
    infoHash: "f".repeat(40),
    fileIdx: 1,
  }));
  const result = await verifyRulesCandidates({
    snapshot: snapshot({ torrents: true, resolution: { min: 720, max: 1080 } }),
    candidates: [torrent],
    inspect: async () => {
      throw new Error("a torrent is chosen from its listing");
    },
    shouldContinue: () => true,
    scopeStamp: "unknown-torrent-resolution",
    hasRealDebrid: true,
  });
  assert.equal(result.status, "noMatch");
});

for (const torrent of [false, true]) {
  for (const bounded of [false, true]) {
    test(`required subtitles survive ${torrent ? "torrent" : "HTTP"} selection with resolution bounds ${bounded}`, async () => {
      const subtitle = { lang: "en", url: "https://subs.example/episode.vtt" };
      const item = stream("English 1080p", torrent ? { infoHash: "a".repeat(40), fileIdx: 1 } : {});
      const result = await verifyRulesAddonStreams({
        snapshot: snapshot({
          torrents: true, subtitles: "required",
          ...(bounded ? { resolution: { min: 720, max: 2160 } } : {}),
        }),
        streams: [torrent ? item : { ...item, subtitles: [subtitle] }],
        externalSubtitles: torrent ? [subtitle] : [],
        episode: true,
        inspect: async () => media(1080),
        shouldContinue: () => true,
        scopeStamp: "subtitle-links",
        hasRealDebrid: true,
      });
      assert.equal(result.status, "selected");
      if (result.status !== "selected" || "remoteDownload" in result) return assert.fail();
      assert.equal(result.resolution.subtitleStatus, "ready");
      assert.equal(result.resolution.subtitleSource, "addon");
      assert.equal(result.resolution.audioEvidence, bounded && !torrent ? "probe" : "listing");
      assert.deepEqual(result.subtitle, subtitle);
    });
  }
}

test("My language only keeps SD dub tracks and still prefers matching HD over SD", async () => {
  const preset = rulesForPreset("myLanguage");
  const sd = stream("Czech", { size: 43_651_782 });
  const hd = stream("Czech 1080p", { size: 80_325_617 });
  for (const language of ["eng", "cze"]) {
    const result = await verifyRulesAddonStreams({
      snapshot: snapshot({ ...preset, audio: { ...preset.audio, language: "cs" } }),
      streams: [hd, sd], externalSubtitles: [], episode: true,
      inspect: async (item) => item === hd ? media(1078, [language]) : media(416, ["cze"]),
      shouldContinue: () => true, scopeStamp: "language", hasRealDebrid: false,
    });
    assert.equal(result.status, "selected");
    if (result.status === "selected") assert.equal(result.stream.url, language === "cze" ? hd.url : sd.url);
  }
});

test("4K Maximum considers embedded subtitles before resolution and resolution before size", async () => {
  const rows = [
    ["English 2160p", 90, "cs", true],
    ["English 2160p", 80, "en", false],
    ["English 2160p", 20, "en", true],
    ["English 1080p", 35, "en", true],
    ["English 2160p", 25, "en", true],
  ] as const;
  const streams = rows.map(([name, size], index) => stream(name, { url: `https://cdn.example/${index}`, size: size * 1e9 }));
  const result = await verifyRulesAddonStreams({
    snapshot: snapshot({
      resolution: { min: 1080, max: 2160 }, subtitles: "ifAvailable",
      preference: ["language", "subtitles", "resolutionHigher", "larger", "addonOrder"],
    }),
    streams, externalSubtitles: [], episode: true,
    inspect: async (item) => {
      const [name, , audio, subtitles] = rows[streams.indexOf(item)]!;
      return {
        ...media(name.includes("2160") ? 2160 : 1080, [audio]),
        subtitleTracks: subtitles ? [{ index: 1, codec: "srt", language: "en" }] : [],
      };
    },
    shouldContinue: () => true, scopeStamp: "maximum", hasRealDebrid: true,
  });
  assert.equal(result.status, "selected");
  if (result.status !== "selected") return;
  assert.equal(result.stream.url, streams[4]!.url);
  assert.equal(result.resolution.subtitleSource, "embedded");
});
