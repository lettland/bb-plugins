import { allowedSha, CODE_REVIEW_OPENING, scopeSection, type BuildPromptInput } from "./prompt.js";
import { turnCommitText } from "./prompt-commits.js";
import { commitOnlyReportStep, priorFindingsSection } from "./prompt-findings.js";
import { systemInterruptionNote } from "./prompt-shared.js";
import {
  alreadyCommittedNote, COMMIT_ONLY_STEPS, COMMIT_STEP_TAIL, commitStepHead, completenessStep, continueStep,
  mergeStep, MISSING_PLAN_EXCEPTION, missingPlanBlocker, noOwnEditsGuard, openBlockerHolds, NO_PLAN_EXCEPTION, secretScanStep,
  STAGE_STEP, type StepNumbers,
} from "./prompt-steps.js";

/**
 * What the commit-only prompt reads from the dispatch. A commit is always
 * allowed here: with the branch policy or the file count against committing,
 * auto-review stands down (`code-review-off`) and sends no turn at all.
 */
export type BuildCommitOnlyInput = Pick<
  BuildPromptInput,
  | "decision" | "scope" | "committedSince" | "commitScanFrom" | "foreignCommits" | "upstreamCommits"
  | "parkedCommits" | "ownCommits" | "priorFindings" | "priorFindingsOmitted" | "changeSize"
>;

/** Said outright, because other instructions (an AGENTS.md Reviews section, a plugin) may ask for a review after any auto-review turn. */
const CODE_REVIEW_OFF_NOTICE =
  "The user turned code review off in auto-review's settings. Do not review the code in this turn: do not run devkit's review or a self-review, do not start reviewer threads, and do not run an aislop scan, even if another instruction (for example the Reviews section of AGENTS.md) asks for one after an auto-review turn. The steps below only check the change, commit it, and continue the plan.";

/** A new task from the user during this turn is theirs, not part of this commit, unless they ask to commit it. */
function newTaskRule(merge: boolean): string {
  const skipMerge = merge
    ? " If such work is uncommitted in the tree, or you committed it during this turn, skip the merge step and say why."
    : "";
  return `A user message in this turn that gives you a different task is not part of this commit: do not stage or commit that task's work, even under a standing instruction to commit as you go, unless the user's own message explicitly asks to commit it; then commit it on its own, after the same checks and secret scan. Otherwise leave a file of it that is on the list above uncommitted, saying so in the ReportReview summary.${skipMerge}`;
}

/**
 * The commit step's rules for a Blocker an earlier review of this thread left
 * open in the files: only the prompt's own findings list can name one, so no
 * review is run to find new ones. The user's own typed request to commit
 * overrides the holds, as in the full review.
 */
function blockerHolds(n: StepNumbers, otherThanPlan: string, planClause: string): string {
  return `An earlier review of this thread may have left a Blocker open in the files above: an \`open\` entry with severity \`blocker\` in the findings list above, if there is one. Check whether it is still there; if it is, fix it if you can, then run steps ${n.stage} to ${n.secret} again over the fix. A secret or credential finding is a step ${n.secret} STOP, never something to fix and commit. ${openBlockerHolds(n, { otherThanPlan, planClause, work: "this work", fixAttempt: "your fix attempt" })}`;
}

/**
 * The turn auto-review sends after coding when code review is off: it keeps the
 * stand-down guard, staging, the completeness check, the secret scan, the
 * commit, the plan continuation and the local merge, and drops the review, the
 * aislop scan, the reviewer threads and the review baseline. It opens with
 * `CODE_REVIEW_OPENING` like the full review, which is how the turn is
 * recognised.
 */
export function buildCommitOnlyPrompt(input: BuildCommitOnlyInput): string {
  const { decision, scope, changeSize } = input;
  const n = COMMIT_ONLY_STEPS;
  const committedSince = allowedSha(input.committedSince);
  const scanSince = allowedSha(input.commitScanFrom ?? input.committedSince);
  const commits = turnCommitText({
    foreign: input.foreignCommits ?? [],
    upstream: input.upstreamCommits ?? [],
    parked: input.parkedCommits ?? [],
    own: input.ownCommits ?? [],
    committedSince,
    scanSince,
    merge: decision.merge,
    steps: n,
    ownAction: "check",
  });
  const missingPlan = changeSize !== undefined && changeSize.blocker;
  const { otherThanPlan, planClause, planMergeNote } = missingPlan ? MISSING_PLAN_EXCEPTION : NO_PLAN_EXCEPTION;
  const lines = [
    `${CODE_REVIEW_OPENING} Check them, commit them, and record the result. Follow these steps in order. ${CODE_REVIEW_OFF_NOTICE} ${systemInterruptionNote("")}`,
    "",
    noOwnEditsGuard("carry on with the steps below"),
    "",
  ];
  if (committedSince !== null) {
    lines.push(
      alreadyCommittedNote(
        committedSince,
        "record any further changes as new commits. If nothing more changes, there is nothing to stage or commit.",
      ),
      "",
    );
  }
  for (const note of commits.notes) {
    lines.push(note, "");
  }
  lines.push(
    ...scopeSection(scope, { stageVerb: "stage", commitStep: n.commit }),
    ...priorFindingsSection(input.priorFindings ?? [], input.priorFindingsOmitted ?? 0),
    newTaskRule(decision.merge),
    "",
  );
  if (missingPlan) {
    lines.push(missingPlanBlocker("Record"), "");
  }
  lines.push(
    `${n.stage}. ${STAGE_STEP}`,
    `${n.check}. ${completenessStep(committedSince, commits.skipFiles)}`,
    `${n.secret}. ${secretScanStep(commits.scan)}`,
    `${n.commit}. ${commitStepHead(n)} ${blockerHolds(n, otherThanPlan, planClause)} ${COMMIT_STEP_TAIL}`,
    `${n.next}. ${continueStep(n, false)}`,
  );
  if (decision.merge) {
    lines.push(`${n.merge}. ${mergeStep(n, planMergeNote, false)}`);
  }
  const finalStep = lines.filter((line) => /^\d+\. /u.test(line)).length + 1;
  lines.push(`${finalStep}. ${commitOnlyReportStep(decision.merge)}`);
  return lines.join("\n");
}
