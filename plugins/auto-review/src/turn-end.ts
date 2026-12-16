import type { FireReason } from "./config.js";
import {
  recordFire,
  type EffectiveConfig,
  type FireExtra,
  type GateThreadLike,
  type ReviewContext,
} from "./context.js";
import type { Decision } from "./decide.js";
import { removeDeferral } from "./deferrals.js";
import { isNoCommit, renderScope } from "./prompt.js";
import { resetToIdlePatch, writeState, type ThreadState } from "./state.js";

/**
 * End the turn without a review. A turn that had been deferred is unparked
 * here too — otherwise a deferral that later turns out to have nothing to
 * review would latch the thread in `deferred` and freeze its cursor.
 */
export async function standDown(
  ctx: ReviewContext,
  thread: GateThreadLike,
  state: ThreadState,
  reason: FireReason,
  extra: FireExtra = {},
): Promise<void> {
  const { bb } = ctx;
  if (state.phase === "deferred") {
    const { set, remove } = resetToIdlePatch();
    await writeState(bb, thread.id, set, remove);
    await removeDeferral(bb, thread.id);
  }
  await recordFire(ctx, thread.projectId, thread.id, "stood-down", reason, extra);
}

/**
 * With code review off, a turn that cannot commit (the branch policy, or more
 * files than a commit boundary holds) has nothing left to do, so no turn is
 * sent. It asks `isNoCommit`, the prompt's own commit/no-commit split, so the
 * file limit is read in one place. True when it stood the turn down.
 */
export async function standDownCodeReviewOff(
  ctx: ReviewContext,
  thread: GateThreadLike,
  state: ThreadState,
  config: EffectiveConfig,
  { decision, base, scope }: { decision: Decision; base: string; scope: string[] },
): Promise<boolean> {
  if (config.codeReview || !isNoCommit(decision, renderScope(scope))) {
    return false;
  }
  await standDown(ctx, thread, state, "code-review-off", {
    commit: decision.commit,
    merge: decision.merge,
    base,
    scopePaths: scope,
  });
  return true;
}

/**
 * Leaves the thread idle with its turn cursor kept and the turn undecided, so
 * the next `thread.active` keeps the earlier cursor and the review that
 * eventually fires covers this turn's work too. A parked turn is unparked.
 */
export async function keepCursor(ctx: ReviewContext, thread: GateThreadLike, state: ThreadState): Promise<void> {
  const { bb } = ctx;
  await writeState(bb, thread.id, { phase: "idle" }, [
    "deferredSince",
    "dispatchWaitSince",
    "turnDecided",
    "heldBy",
  ]);
  if (state.phase === "deferred") {
    await removeDeferral(bb, thread.id);
  }
}
