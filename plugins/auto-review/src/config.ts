import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ReviewMode } from "./prompt.js";
import { createKeyedLock } from "./keyed-lock.js";

export const REVIEW_MODES = ["auto", "devkit", "self"] as const;

export const DEFAULT_MERGE_ELIGIBLE_MAINLINES = ["master"];

// "skipped" and "commit-plan" are legacy: accepted from old stored state, never written.
export const FIRE_REASONS = [
  "fired",
  "deferred",
  "no-authorship",
  "unclaimed-changes",
  "changed-while-parked",
  "empty-scope",
  "no-turn-start",
  "user-stopped",
  "user-queued",
  "dispatch-not-ready",
  "dispatch-wait-expired",
  "disabled",
  "skipped",
  "sibling-active",
  "children-active",
  "send-failed",
  "not-a-branch",
  "status-unavailable",
  "plan-review",
  "plan-in-review",
  "plan-reviewed",
  "plan-hold-expired",
  "plan-hold-answered",
  "plan-approved",
  "plan-already-approved",
  "plan-review-redo",
  "plan-reopened",
  "plan-review-incomplete",
  "plan-review-unverified",
  "already-reviewed",
  "no-new-work",
  "stale-park",
  "already-pushed",
  "code-review-off",
  "commit-plan",
] as const;
export type FireReason = (typeof FIRE_REASONS)[number];

export const projectConfigSchema = z.object({
  enabled: z.boolean().optional(),
  mergeEligibleMainlines: z.array(z.string()).optional(),
  reviewMode: z.enum(REVIEW_MODES).optional(),
  autoApprovePlans: z.boolean().optional(),
});
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export const lastFireSchema = z.object({
  at: z.number(),
  outcome: z.enum(["fired", "deferred", "stood-down"]),
  reason: z.enum(FIRE_REASONS),
  commit: z.boolean(),
  merge: z.boolean(),
  base: z.string().nullable(),
  isWorktree: z.boolean(),
  scopePaths: z.array(z.string()),
  /** How many changes stood unclaimed by the thread's family; a count, never the paths. */
  unclaimedCount: z.number().int().nonnegative().optional(),
  /** How many changes were made while the turn waited in the review queue and left out; with the commits that arrived then and up to five example paths. */
  parkedCount: z.number().int().nonnegative().optional(),
  parkedCommits: z.array(z.string()).optional(),
  parkedPaths: z.array(z.string()).optional(),
  /** The turn's commits a parked stand-down left unreviewed and unscanned. */
  skippedCommits: z.array(z.string()).optional(),
  /** How many non-plugin bb child threads a plan review spawned since its arm. */
  planReviewerCount: z.number().int().nonnegative().optional(),
  // Historical fire records may include the retired tier.
  planReviewTier: z.enum(["light", "standard"]).optional(),
});
export type LastFire = z.infer<typeof lastFireSchema>;

export interface GlobalDefaults {
  enabled: boolean;
  mergeEligibleMainlines: string[];
  reviewMode: ReviewMode;
  planApprovalForm: boolean;
  codeReview: boolean;
}

export interface EffectiveConfig {
  enabled: boolean;
  mergeEligibleMainlines: string[];
  reviewMode: ReviewMode;
  /** Per project only, off by default: approve a plan that completed the review cycle. */
  autoApprovePlans: boolean;
  /** Global only, off by default: `PresentPlan` asks for approval in a form that holds the turn. */
  planApprovalForm: boolean;
  /** Global only, on by default: off sends only the check, commit and merge turn after coding, with no code review. */
  codeReview: boolean;
}

export function parseMainlines(csv: string): string[] {
  return csv
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

export function defineAutoReviewSettings(bb: BbPluginApi) {
  return bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Enabled",
      description:
        "Global kill switch. When off, auto-review never fires in any project.",
      default: true,
    },
    mergeEligibleMainlines: {
      type: "string",
      label: "Merge-eligible mainlines",
      description:
        "Comma-separated branch names treated as personal mainlines a feature branch may be merged into locally (in a worktree or the primary checkout). Default: master.",
      default: "master",
    },
    reviewMode: {
      type: "select",
      label: "Review mode",
      description:
        "How plans and code changes are reviewed. auto: devkit's calibrated review when its devkit_load_skill tool is available, else self-review. devkit: require devkit's review. self: always self-review.",
      options: [...REVIEW_MODES],
      default: "auto",
    },
    planApprovalForm: {
      type: "boolean",
      label: "Plan approval form",
      description:
        "PresentPlan asks for plan approval in a form that holds the agent's turn until you answer. Needs a bb build that supports holding a tool call for a form (experimental_holdToolCall) and refusing answers that did not come from the app (experimental_requireAppAnswer); leave off otherwise. If the agent keeps working while the form is open, your bb doesn't support this; turn it off. If Approve is never accepted, your bb lacks experimental_requireAppAnswer: rebuild bb. Only an answer given in the app counts as approval. A toggle applies to threads started after it; a thread keeps the mode it started with.",
      default: false,
    },
    codeReview: {
      type: "boolean",
      label: "Review code changes",
      description:
        "When off, the turn auto-review sends after the agent changes code only checks, commits and merges it: no code review, no reviewer threads, no aislop scan. Plan review, the secret scan, the missing-plan merge hold and an earlier open Blocker's commit hold stay. Applies to every project. Not covered: the advisor plugin's own request for an advisor_review after coding.",
      default: true,
    },
  });
}

export function globalDefaultsFrom(values: {
  enabled: boolean;
  mergeEligibleMainlines: string;
  reviewMode: string;
  planApprovalForm: boolean;
  codeReview: boolean;
}): GlobalDefaults {
  const mainlines = parseMainlines(values.mergeEligibleMainlines);
  const reviewMode = (REVIEW_MODES as readonly string[]).includes(
    values.reviewMode,
  )
    ? (values.reviewMode as ReviewMode)
    : "auto";
  return {
    enabled: values.enabled,
    mergeEligibleMainlines:
      mainlines.length > 0 ? mainlines : [...DEFAULT_MERGE_ELIGIBLE_MAINLINES],
    reviewMode,
    planApprovalForm: values.planApprovalForm,
    codeReview: values.codeReview,
  };
}

export function effectiveConfig(
  globals: GlobalDefaults,
  project: ProjectConfig,
  skipAutoReview = false,
): EffectiveConfig {
  return {
    enabled: !skipAutoReview && (project.enabled ?? globals.enabled),
    mergeEligibleMainlines:
      project.mergeEligibleMainlines ?? globals.mergeEligibleMainlines,
    reviewMode: project.reviewMode ?? globals.reviewMode,
    autoApprovePlans: project.autoApprovePlans ?? false,
    planApprovalForm: globals.planApprovalForm,
    codeReview: globals.codeReview,
  };
}

const PROJECT_PREFIX = "project:";
const projectReviewOverrides = new WeakMap<BbPluginApi, Map<string, boolean>>();

function projectKey(projectId: string): string {
  return `${PROJECT_PREFIX}${projectId}`;
}

function lastFireKey(projectId: string, threadId: string): string {
  return `lastfire:${projectId}:${threadId}`;
}

export async function readProjectConfig(
  bb: BbPluginApi,
  projectId: string,
): Promise<ProjectConfig> {
  const raw = await bb.storage.kv.get<unknown>(projectKey(projectId));
  const parsed = projectConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

/** Load the project overrides before the synchronous agent configuration callback is registered. */
export async function loadProjectReviewOverrides(bb: BbPluginApi): Promise<ReadonlyMap<string, boolean>> {
  const keys = await bb.storage.kv.list(PROJECT_PREFIX);
  const overrides = new Map<string, boolean>();
  for (const key of keys) {
    const projectId = key.slice(PROJECT_PREFIX.length);
    const { enabled } = await readProjectConfig(bb, projectId);
    if (enabled !== undefined) overrides.set(projectId, enabled);
  }
  projectReviewOverrides.set(bb, overrides);
  return overrides;
}

const passthroughProjectConfigSchema = projectConfigSchema.passthrough();

type StoredProjectConfig =
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "ok"; config: z.infer<typeof passthroughProjectConfigSchema> };

/**
 * The raw stored record, parsed with its unknown keys kept. Writers read through
 * this, never `readProjectConfig`, which strips unknown keys and reads a malformed
 * record as `{}`.
 */
async function readStoredProjectConfig(
  bb: BbPluginApi,
  projectId: string,
): Promise<StoredProjectConfig> {
  const raw = await bb.storage.kv.get<unknown>(projectKey(projectId));
  if (raw === undefined || raw === null) return { kind: "absent" };
  const parsed = passthroughProjectConfigSchema.safeParse(raw);
  return parsed.success ? { kind: "ok", config: parsed.data } : { kind: "malformed" };
}

/** The config and whether a stored record failed the schema (then `config` is `{}`), from one read. */
export async function readProjectConfigStatus(
  bb: BbPluginApi,
  projectId: string,
): Promise<{ config: ProjectConfig; malformed: boolean }> {
  const stored = await readStoredProjectConfig(bb, projectId);
  return { config: stored.kind === "ok" ? stored.config : {}, malformed: stored.kind === "malformed" };
}

function malformedConfigError(projectId: string): Error {
  return new Error(
    `stored auto-review config for project ${projectId} is malformed; not overwriting. Run \`bb auto-review enable|disable --project ${projectId}\` to replace it (this discards the stored record).`,
  );
}

const withProjectLock = createKeyedLock();

/** Refresh the prompt's view after persistence, while the caller still holds the project lock. */
async function saveProjectConfig(bb: BbPluginApi, projectId: string, config: ProjectConfig): Promise<void> {
  await bb.storage.kv.set(projectKey(projectId), config);
  const overrides = projectReviewOverrides.get(bb);
  if (config.enabled === undefined) overrides?.delete(projectId);
  else overrides?.set(projectId, config.enabled);
}

/** The read-merge-write itself; callers hold the project's lock. */
async function mergeProjectConfig(
  bb: BbPluginApi,
  projectId: string,
  patch: ProjectConfig,
  replaceMalformed: boolean,
): Promise<ProjectConfig> {
  const stored = await readStoredProjectConfig(bb, projectId);
  if (stored.kind === "malformed") {
    if (!replaceMalformed) throw malformedConfigError(projectId);
    bb.log.warn(`replacing malformed stored auto-review config for project ${projectId}`);
  }
  const next: ProjectConfig = { ...(stored.kind === "ok" ? stored.config : {}), ...patch };
  await saveProjectConfig(bb, projectId, next);
  return next;
}

/**
 * Serialized per project, so concurrent writers (CLI and settings page) cannot drop each other's keys.
 * Only the CLI `enable|disable --project` uses it: an explicit repair, so it replaces a malformed record.
 */
export function writeProjectConfig(
  bb: BbPluginApi,
  projectId: string,
  patch: ProjectConfig,
): Promise<ProjectConfig> {
  return withProjectLock(projectId, () => mergeProjectConfig(bb, projectId, patch, true));
}

/**
 * The one writer of `autoApprovePlans`, so every flip is logged whichever
 * surface made it. `source` says who flipped it (`cli (thread <id>)`, `cli (terminal)`, `rpc`).
 */
export function setAutoApprovePlans(
  bb: BbPluginApi,
  projectId: string,
  value: boolean,
  source: string,
): Promise<void> {
  return withProjectLock(projectId, async () => {
    const stored = await readStoredProjectConfig(bb, projectId);
    const before = (stored.kind === "ok" ? stored.config.autoApprovePlans : undefined) ?? false;
    await mergeProjectConfig(bb, projectId, { autoApprovePlans: value }, false);
    bb.log.info(
      `plan auto-approve for project ${projectId}: ${before} -> ${value} (via ${source})`,
    );
  });
}

export type ProjectReviewOverride = "default" | "on" | "off";

export function describeReviewOverride(config: ProjectConfig): ProjectReviewOverride {
  if (config.enabled === undefined) return "default";
  return config.enabled ? "on" : "off";
}

/**
 * The settings page's writer of the per-project `enabled` override: `default`
 * clears it (follow the global switch), `on` and `off` set it. Unlike
 * `readProjectConfig` it keeps unknown keys and rejects a malformed stored record
 * instead of reading it as `{}`, so the write cannot drop the record's other keys.
 */
export function setProjectReview(
  bb: BbPluginApi,
  projectId: string,
  review: ProjectReviewOverride,
  source: string,
): Promise<ProjectConfig> {
  return withProjectLock(projectId, async () => {
    const stored = await readStoredProjectConfig(bb, projectId);
    if (stored.kind === "malformed") throw malformedConfigError(projectId);
    const current = stored.kind === "ok" ? stored.config : {};
    const before = describeReviewOverride(current);
    const next: ProjectConfig = { ...current };
    if (review === "default") delete next.enabled;
    else next.enabled = review === "on";
    if (review !== "default" || stored.kind === "ok") {
      await saveProjectConfig(bb, projectId, next);
    }
    if (before !== review) {
      bb.log.info(`auto-review for project ${projectId}: ${before} -> ${review} (via ${source})`);
    }
    return next;
  });
}

export async function readLastFire(
  bb: BbPluginApi,
  projectId: string,
  threadId: string,
): Promise<LastFire | null> {
  const raw = await bb.storage.kv.get<unknown>(lastFireKey(projectId, threadId));
  const parsed = lastFireSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeLastFire(
  bb: BbPluginApi,
  projectId: string,
  threadId: string,
  fire: LastFire,
): Promise<void> {
  await bb.storage.kv.set(lastFireKey(projectId, threadId), fire);
}
