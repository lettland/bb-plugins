import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildReviewPrompt, MAX_SCOPE_ENTRIES, renderScope, type BuildPromptInput } from "./prompt.js";
import type { ReviewMode } from "./prompt.js";

/**
 * The full-review prompt as it was before the commit-only prompt shared its step
 * text (captured from the unrefactored builder). Every case below must keep
 * producing these exact bytes while code review is on: auto-review's agents
 * recognise these turns by their text, so a refactor of the shared wording must
 * not move a character. A change that is meant to alter the prompt updates the
 * hashes in the same commit.
 */
const SHA_A = "0123456789abcdef0123456789abcdef01234567";
const SHA_B = "89abcdef0123456789abcdef0123456789abcdef";
const SHA_C = "fedcba9876543210fedcba9876543210fedcba98";
const SHA_D = "1111111222222233333334444444555555566666";

const scope = renderScope(["src/a.ts", "src/b.ts"]);
const oddScope = renderScope(["src/a.ts", "weird name.ts"]);
const overflowScope = renderScope(Array.from({ length: MAX_SCOPE_ENTRIES + 3 }, (_, i) => `f${i}.ts`));
const committed = { committedSince: SHA_A, commitScanFrom: SHA_A, ownCommits: [SHA_B] };
const priorFindings = [
  { key: "src-a-ts:null-check", severity: "blocker", status: "open", file: "src/a.ts", line: 4, title: "Null check", reason: "kept" },
  { key: "src-b-ts:style", severity: "nit", status: "fixed", file: "src/b.ts", title: "Style" },
];
const codeBaseline = [
  { path: "src/a.ts", kind: "delta" as const, diff: "@@ -1 +1 @@\n-a\n+b\n" },
  { path: "src/b.ts", kind: "unchanged" as const, diff: "" },
];

const CASES: Record<string, Omit<BuildPromptInput, "reviewMode">> = {
  commit: { decision: { commit: true, merge: false }, scope },
  merge: { decision: { commit: true, merge: true }, scope },
  "no-commit": { decision: { commit: false, merge: false }, scope },
  overflow: { decision: { commit: true, merge: true }, scope: overflowScope },
  "missing-plan": { decision: { commit: true, merge: true }, scope, changeSize: { trivial: false, blocker: true } },
  "sized-plan-ok": { decision: { commit: true, merge: true }, scope, changeSize: { trivial: false, blocker: false } },
  committed: { decision: { commit: true, merge: true }, scope, ...committed },
  "committed-no-merge": { decision: { commit: true, merge: false }, scope, ...committed },
  "committed-others": {
    decision: { commit: true, merge: true },
    scope,
    ...committed,
    foreignCommits: [SHA_C],
    upstreamCommits: [SHA_D],
    parkedCommits: [SHA_D],
  },
  "scan-only-foreign": {
    decision: { commit: true, merge: true },
    scope,
    commitScanFrom: SHA_A,
    foreignCommits: [SHA_C],
  },
  "odd-names": { decision: { commit: true, merge: true }, scope: oddScope },
  "aislop-findings-baseline": {
    decision: { commit: true, merge: true },
    scope,
    aislopScan: true,
    priorFindings,
    priorFindingsOmitted: 2,
    codeBaseline,
  },
  "no-commit-baseline": {
    decision: { commit: false, merge: false },
    scope,
    aislopScan: true,
    codeBaseline,
    changeSize: { trivial: false, blocker: true },
  },
};

const GOLDEN: Record<string, string> = {
  "aislop-findings-baseline/auto": "8f091ef8c9f4f154b06add3dd884e9805bc3cd5eaf1cd0a8d973eddb62c786ab",
  "aislop-findings-baseline/devkit": "479b3d3c44cdfb385e9a287b29b910f23ad1837c2ae2f169668552ebaaa3e193",
  "aislop-findings-baseline/self": "2798486aa056e208744832b81342c138099cf30d1c366ffb8d4179dc1e889973",
  "commit/auto": "5c2ea146b24bd7be843394fb0ed09c129c2bf782dc54815224ad9245d20b14a6",
  "commit/devkit": "d7b5c6e4f4ee071aece5d78caa56e8d6e859f1f4382b441a6ecda126de74a745",
  "commit/self": "3afbc7de68e42021dd5069cc1f26d4ef163eb36d7ce4b5def043bbfb1d70f00e",
  "committed-no-merge/auto": "79e690ba4a1ddbad49b23efaf71d1a4d80121cb266a1913a80a3bf3ac52b5861",
  "committed-no-merge/devkit": "14b16b2b78114ce19f36f8000409d87e38c772925654685a19cd4c2e8e7b9e16",
  "committed-no-merge/self": "507b74c2e62b0749be600fb9d512d8f24641abc45ee4cfd28b8f76fceb257f74",
  "committed-others/auto": "70b40db81e645a6f06967219a8fb0d0f05874444fa57d7117f02dab958beea88",
  "committed-others/devkit": "380afcb9d5cd73faa5c1665647366480c476a5b7b8c76034ea44617867530606",
  "committed-others/self": "e2eb6160476f8e5b3a5319c2419840dfe256cde5148962b97c05711ca455b856",
  "committed/auto": "c057ab17a5c1779120cbc52ebfb31ffad8cb64725d0585400060ac8f537b793e",
  "committed/devkit": "dfbb294422b9ecf6effc0dc21ed0e865609b1039fcb19069d8034bcb129eee6a",
  "committed/self": "c34993ae72b71150f70f6f11d3399c6e35be75584255f079704454c1b90b42b7",
  "merge/auto": "2682c3589c52b035c94fc225f58bdb8de68098e4cc1ed7447a1881e21f76b408",
  "merge/devkit": "d3a20d52d523774795051a6f48d4bf9f28401c3b76a5177fe45642d5a1df09b9",
  "merge/self": "bc6bb850f10272b3a5f489990662810cd88c3168ca5362fdcf3f637381c4e507",
  "missing-plan/auto": "3ad3833ffa884c3838cb6fda837e7c58fcb68e8742d3365eb117b5e78b369e63",
  "missing-plan/devkit": "2b58cef20eb15b2d02e315e1a81402f55fad5cbc4fde326a7b2e25a02eff1eeb",
  "missing-plan/self": "88876af1906161935acc641d8642fc61196f05df718e6b0ddb1291b242e8be86",
  "no-commit-baseline/auto": "8e0823e62534a8e6f957d603ca76d0cdfe15ad6c87cc9a3bb8fd6e47fd6f5dfa",
  "no-commit-baseline/devkit": "9937a604033cfddfc3f7acd58a60371bfac552717c69206c4d732619e9834160",
  "no-commit-baseline/self": "5c29848327945e2cbfd823aa1e709ddf7f7f5c694a37157c0139dae2da3b3558",
  "no-commit/auto": "9177eb41a3819740234eb5cd5e47df4951a70300019f54e0495858898e90cda8",
  "no-commit/devkit": "3e637d73e2924ddcac335f16cd304aeb6874f0f3f4ec61191bc6ac18746ca1d0",
  "no-commit/self": "8f8c136818d190a6a863677f4fa21cb761d6bb689ef304f158f793c099809cbb",
  "odd-names/auto": "3943047be6eb08ece623a99717401ee177a16f04efc6ccd77b3d388e466cdebb",
  "odd-names/devkit": "a1f2fd4d8e9442a2faec7909abb77982ff8ce875bf524b11fdc35e94a4f82788",
  "odd-names/self": "81679a91070bd19bd5a476384bd3c6ed4f3576e3e7f4ca2a83f42075f106eb72",
  "overflow/auto": "6634f8d19b6628f27bbf99ac7aef2eea334f012b96406448f450970de11427cc",
  "overflow/devkit": "055de15df6c18731f63e83ca75347759413996797e2003b72819a4a0f49ae01d",
  "overflow/self": "a6481c4122ba08138a0403c5a7f20007efff493c2a1406a058dc8982fc624a07",
  "scan-only-foreign/auto": "81b288f9d4fef53132fb10e0447530698c37178c20ff65f23e7a02eb0318b7be",
  "scan-only-foreign/devkit": "7f6b856f5ee18c77d88c950138572e35ac755e0b9a470fd641713616e461a640",
  "scan-only-foreign/self": "f4ad63ee4fde09c95af40e14f11481c605bf8e33c9d3dd47350da54e7534fbc4",
  "sized-plan-ok/auto": "2682c3589c52b035c94fc225f58bdb8de68098e4cc1ed7447a1881e21f76b408",
  "sized-plan-ok/devkit": "d3a20d52d523774795051a6f48d4bf9f28401c3b76a5177fe45642d5a1df09b9",
  "sized-plan-ok/self": "bc6bb850f10272b3a5f489990662810cd88c3168ca5362fdcf3f637381c4e507",
};

const MODES: readonly ReviewMode[] = ["auto", "devkit", "self"];

describe("buildReviewPrompt with code review on (golden)", () => {
  for (const [name, input] of Object.entries(CASES)) {
    for (const reviewMode of MODES) {
      it(`${name} / ${reviewMode} is byte-identical to the captured prompt`, () => {
        const text = buildReviewPrompt({ ...input, reviewMode });
        expect(createHash("sha256").update(text).digest("hex")).toBe(GOLDEN[`${name}/${reviewMode}`]);
      });
    }
  }
});
