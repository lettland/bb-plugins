# Auto review

Server-side plugin. When an agent changes files during a turn, auto-review runs a
code review, applies fixes, and commits only the paths that turn touched — and, on a
personal mainline (e.g. `master`), merges the feature branch into it locally, in a
worktree or the primary checkout alike. It replaces provider-specific Stop hooks with
one provider-neutral implementation driven by bb's `thread.idle` event.

## How it works

- Fires on `thread.idle` for top-level, git-branch, user coding threads only.
- At most one code review per user message: after one is sent, only a message you send earns
  another. Wake-ups, tasks other threads tell it and the review's own fix commits stand down as
  `already-reviewed`. Work from wake-ups after the review ends (including review fixes committed
  in one) is carried into the review your next message earns; fixes made inside the review turn
  or its continuation are covered by that review itself. `bb auto-review reset` or a stop by you
  drops the carried cursor.
- Fires only at the end of work: a turn that changed nothing since the last idle that kept the
  carried cursor (a question, a reply to a steer, a CI status check) stands down as
  `no-new-work`. A question after a stop starts a fresh window and stands down as `no-authorship`,
  since a stop drops the carried window (a reply that edits fires normally). The carried work
  waits for the next turn that changes something; nothing reviews it if none comes, and
  `bb auto-review reset` discards it. After a question has stood down, a later wake-up that
  commits fires the review, because your message is still unspent. A turn that ran a command that
  can write files (or anything whose writes can't be read) in a tree of more than 200 uncommitted
  files, or with a file whose content could not be read, reviews, since a same-size edit to such
  a file cannot be seen.
  Carried work that was pushed meanwhile drops out of scope (only dirty or ahead paths are
  reviewed).
- Claims only the thread's own changes (itself plus its bb children and owned threads; a
  thread created top-level and later attached under it, by an `ownership_change` event, is
  not one of them, and adds only its own tool edits; a child that ran `bb thread update` itself
  stays in). In
  exact mode, when everything the family ran was read-only or named every file it wrote, only
  the files it named count and the rest stands down as `unclaimed-changes`; when it ran
  something whose writes cannot be listed (a build, codegen, a script, an unknown command) the
  turn is a sweep, as described next (`bb` commands that change only bb's state, such as
  `bb thread spawn --parent-self`, are not such things; `bb thread update` is, since it can change
  who reviews a thread). A sweep leaves out a path that changed only while a
  reviewable sibling's opaque command ran and none of the family's commands that can write
  did, with the file's content checked on disk; any missing evidence keeps the path, and the
  README lists the rule. A sweep keeps every commit that is not a sibling's or
  upstream (pulled from the remote base or from the checkout branch's own remote-tracking
  ref); only exact mode drops one nothing of the family could have made. A thread's shell
  keeps its directory between rows, and a relative path whose directory is a guess claims
  every changed path that ends in it. See the README for the classes and the commit rule.
- Leaves out what changed while a parked turn waited: on release, an uncommitted path or a
  commit that appeared after the turn's latest park snapshot and that the turn had not touched
  before it is not the turn's. It is not reviewed (a commit is still scanned for secrets,
  never rewritten, and it rides along when the turn's work is merged); a file or commit the turn
  already touched stays, and untracked harness output is never counted. When only such changes
  are left the turn stands down as `changed-while-parked`, scanning nothing, and something you
  commit while a turn waits is not reviewed by that turn. Nothing is left out after any family
  activity since the park (checked again after the files are read) or work that may still be
  writing: a shell command mentioning a lone `&`, `nohup`, `setsid`, `disown`, `daemon`, `coproc`,
  `systemd-run`, `systemctl`, `service`, `launchctl`, `crontab`, `pm2`, `batch`, any `tmux` or
  `screen`, `brew services`, `at` followed by a time or an option, or `docker`/`podman`/`nerdctl`/`compose` with `-d`,
  `--detach`, `start`, `restart` or `up`; a background agent or harness background command; an
  unfinished workflow task; any extension (MCP) call or tool not known to be read-only (a tool
  can start a detached process the timeline cannot show). Nor after a HEAD that does not
  descend from the park head, a capped commit list, park-snapshot commit lists that do not reach
  back to the turn-start head, or a failed read; a row opened over 30 minutes before the turn
  started is not seen, and neither is one the host has not yet recorded when the timelines are
  read. A turn parked again takes a new snapshot.
- Attributes work to the turn however it was made: the thread's own `file-change` rows
  after the turn's start cursor, plus whatever the working tree shows changed since the
  turn started (a fingerprint per uncommitted path and the commits ahead of the base,
  snapshotted on `thread.active`) — so shell redirects, `sed -i`, scripts and generators
  count too, as do commits the turn made — on a branch ahead of its base, or straight onto
  the mainline (read back from the turn-start head); the review then covers the committed
  range and records its fixes as new commits. A path another thread in the same
  checkout changed through its own tools during the turn, or only while its opaque command ran,
  is left to that thread; files
  already dirty and left untouched are never claimed; untracked files appearing under
  harness state dirs (`.claude/`, `.codex/`, `.bb/` — edit backups, logs) are harness
  output, not the turn's work. A commit a sibling thread made with git from its shell
  during the turn (`commit`, `merge`, `revert` or `pull`) is left to that thread, and its
  own auto-review covers it: the commit's time must fall in that command's run, nothing of
  this thread's family (itself, its bb children and owned threads) may have been running
  then, and the commit may touch none of the files that family edited with tools; any
  doubt keeps the commit with this thread. A commit that arrived with a pull is not this
  thread's work either: it is reachable from `origin/<mainline>` or from `origin/<the
  checkout's own branch>`, was authored outside every window of this thread's family, and
  touches none of the files that family edited with tools. Nothing is dropped as upstream,
  from either ref, when a family row since the turn start (or since the earliest such
  commit's author date, when that is earlier) may have pushed or moved a remote-tracking
  ref (`push`, `update-ref`, `git remote add` or `rename`, a `fetch` with a refspec, and the
  like), or a tool edited `refs/remotes/`, `packed-refs` or `.git/config`, so a backdated
  commit of its own that it pushed stays with the thread; once the family has pushed,
  pulled older work stays in review too. A push made through a script, an alias or a
  non-shell tool, or a push in an earlier turn of a commit whose author date is later than
  that push, is not detected. A commit someone made by hand in the same checkout and
  pushed to the branch counts as upstream too, as on the mainline. Only `origin/<branch>`
  is checked, not another configured upstream remote. A sibling's
  uncommitted shell edit, or a human's edit, made in the same checkout during the turn
  cannot be told apart and is claimed, and this thread's own shell edits (no tool row)
  swept into a sibling's `git add -A` commit are left to the sibling.
- Chooses commit / merge from a branch policy keyed on the mainline name: a feature
  branch (name contains a `/`; a top-level branch such as `develop` is never merged)
  merges into a personal mainline (e.g. `master`) whether the thread runs in a
  dedicated worktree or the primary checkout; a non-personal mainline (e.g. `main`) is
  never a merge target, and on it auto-review commits only on a feature branch (worktree
  or primary checkout alike), never on the mainline, a top-level branch, or a detached HEAD.
- Holds the turn while any child the thread spawned (`bb thread spawn --parent-self`), in
  any turn, directly or transitively, is still running: bb wakes the parent with a new turn
  each time one ends, but a wake-up with another child still running just re-parks. Only
  the turn after the last one ends reviews its work, instead of a tree snapshot a running
  child is about to overwrite. Released only by its own wake-up idle or the 5-minute sweep,
  never by an unrelated same-provider release.
- Runs one review at a time per provider, across all projects, since reviews on one
  provider share its usage limits: a turn ending while another thread on the same provider
  has its review queued or running is deferred, not dropped — never because another thread
  is merely active (other than a spawned child, above), never behind a different provider,
  never behind the thread itself. The turn-start cursor is kept and the full review fires
  when the blocking review ends, one deferred turn per provider released per review end. A
  question sent while the turn is parked does not fire it: the parked work becomes carried
  work for the next turn that changes something.
  In-flight reviews and parked turns are indexed in plugin storage, and parked turns are
  swept every 5 minutes, so a release whose event was missed still happens.
- Yields to the user: a turn ending with a user message queued (or its turn already
  started) is carried, not reviewed — its cursor is kept, and the review fires at the
  first idle of a turn that changes something with nothing of the user's waiting, covering
  every turn since. A queued question changes nothing, so it leaves the work carried.
  Scheduled, failed, agent and plugin rows do not count.
- Injects one review-and-commit turn into the same thread, guarded by a per-thread
  latch (persisted in plugin metadata) so it never reviews its own review turn. When that
  turn commits, it judges from the thread's plan whether work remains and continues any
  genuinely-unfinished planned work instead of halting mid-plan (never inventing work).
- Later reviews are delta-scoped: plan reviews, and code reviews of every commit policy
  (no commit on a non-eligible mainline, over-400-files, and the ordinary commit path), review only what changed
  since the last clean review. The plugin keeps those baselines itself (plugin KV, per thread:
  `baseline:plan:<thread>:<sha256(path)>`, `baseline:code:<thread>`), computes each delta with
  `diff` (jsdiff) and embeds it in the prompt as a ```diff block, so the agent runs no shell
  command for it. Arming a review stages what it reads as `pending`; a review that ran and left
  no open Blocker (plan) or Blocker/security
  Concern (code) promotes it, else it is dropped; a plan review that spans several turns promotes
  it too, since child-thread reviewers end the turn and bb wakes the agent later. A code copy is
  compared by content, so it stays valid whatever HEAD did (a branch switch or pull only makes
  the next delta larger); a failed read keeps a file's copy; a finding flagged `security` on a
  file ends that file's baseline; files over 256 KB, more than 200 files, and deltas over 40 KB
  (plan) / 80 KB (code, total) fall back to a full review; records untouched for 7 days are
  dropped. The reply states `delta vs baseline` or `full (no baseline)`; an auto-approval, a redo
  and a thread deletion clear a plan's baseline.
- Reviews plans too, on every provider, through two paths kept strictly separate by
  provider capability so one plan is never reviewed twice. On Claude Code (and its
  `claude-code-<slug>` profile providers), whose ExitPlanMode routes to a real
  `interaction.pending` with `subject.kind: "plan"` the native gate can hold, it fires on that event, holds the first presentation back (queues
  a review-plan turn, then denies the approval), and releases the revised plan on its
  re-presentation. If the agent reacts to the deny (which carries auto-review's own hold
  text) by asking the user what to change, auto-review auto-answers that one question itself (reason
  `plan-hold-answered`) so the user is never asked to explain a rejection they never made.
  Every other provider's plan approvals never reach that gate, so instead those threads
  get the `PresentPlan` agent tool via `bb.agents.configure`: the agent writes its plan to
  a file and calls `PresentPlan(planFilePath)`; the first call arms a review and returns
  the review instructions, and the second call (after the agent applies the findings)
  releases it — the agent then ends its turn and waits for the user's own, explicit
  approval, since a tool result is never the user's approval (except when a project opts in
  to auto-approve and the plan completed the review cycle, or when the plan approval form,
  below, collected the user's approval). Claude Code and its profile
  providers never get `PresentPlan`, and no other provider gets the native gate's instructions, so the two
  paths never compete for the same plan.
- The global setting `planApprovalForm` (off by default; a toggle applies to threads started
  after it; a thread keeps the mode it started with, stored in its metadata at the first
  configure, because `PresentPlan` follows the mode the thread's instructions describe) makes the
  second `PresentPlan` call open a form with `bb.ui.requestInput`, after the thread lock is
  released and with `experimental_holdToolCall` and `experimental_requireAppAnswer`, on a bb build that
  supports holding a tool call for a form and refusing answers that did not come from the app, and
  with `experimental_detachOnAbort`, so a form that outlives the turn stays open and its answer is
  delivered as a message. The form shows the plan text (read once at the release, from a path inside
  the thread's workspace or `<bb data dir>/plans/<thread id>/`; cut to a 60 KiB payload budget), the
  plan path and whether the review completed (Approve, Request changes with feedback, Cancel); an
  approval counts only if the plan file still has the hash it had when the form opened (`planChanged`
  otherwise, which counts as a denial; the re-read resolves the path again and stays inside the roots),
  a plan file that is missing or unreadable on the server opens no form and returns an error (the plan
  stays armed), and only a thread whose workspace path is not on the server (a remote host) shows the
  path only, unbound. The agent's turn stays blocked, and the answer becomes the
  tool result: approved (implement now; overrides a "plan only" request or plan line, and the form is closed; use Cancel to keep a plan without implementing it), changes requested (revise and call `PresentPlan` again; the
  feedback is quoted as data), cancelled (not approved; end the turn, ask again later), or "Answer
  not readable" (a value that fails the strict shape, e.g. feedback past the form's length cap, is
  discarded and never credited; not approved, the agent tells the user their answer was not read). The
  form waits 60 minutes, under the fork daemon's 65-minute ceiling on forwarded tool calls. The
  plugin cannot detect the hold, so after the form settles it reads the lifecycle events: a
  form whose resolution is neither turn-scoped nor carries core's `heldTurnId` (a host without the
  hold), and a form that cannot be
  opened or read, return a "form unavailable" text (not approved; end the turn and tell the user)
  whatever was clicked. One form is open per thread: `presentPlanFormOpenAt` marks it, a release
  that would open a second one returns an error and stays armed, and the form's `finally` clears the
  mark (a mark younger than 30 seconds always blocks, since its form may still be registering; a mark older than the form timeout plus 60 seconds no longer blocks; an older mark with no pending `plan-approval` interaction behind it is stale and replaced at the next release, and a release that cannot list the interactions is refused with its own text). If the plugin restarts while a form is open, bb closes that form, and the next release finds the open marker stale and replaces it. If a form is still pending in the app (for example after a bb crash), answer or dismiss it there first. The missing-plan Blocker (`approvedPlanSince`), the turn-end approvals
  and the user-turn bookkeeping credit only a held (turn-scoped, or thread-scoped with `heldTurnId`
  after a detach; the detached one counts only in the first turn to end after it), resolved `plan-approval` form whose
  row says `approved: true` and whose resolution says `answeredVia: "app"` (`planFormResolution`;
  the field is fork-only, read by narrowing); the row keeps no feedback. The form is opened with
  `experimental_requireAppAnswer`, so bb core refuses a CLI or plain API answer and records how
  each answer arrived. Self-approval of the form is deterred, not prevented: `answeredVia` rests on
  the self-declared `x-bb-app-surface` header, so a process that sends it, or an agent driving the
  app UI, can still approve (a detached form widens that window), and native ExitPlanMode
  approvals stay self-approvable with `bb thread interactions approve --self`. An auto-approved
  `PresentPlan` leaves no interaction, so the
  gate reads `presentPlanAutoApprovedSeq` from the thread state instead; `bb auto-review reset`
  keeps that key. A held form approval also counts as the user's turn for review continuation,
  the same as a native plan approval.
- Per project and off by default (the Plan auto-approve section on the settings page, or
  `bb auto-review auto-approve on --project <id>`), a plan is approved automatically once it completed the review cycle (reason `plan-approved`);
  anything the gate cannot show was reviewed still goes to the user. The CLI validates the
  project and refuses `on` from inside a bb thread (an accident guard keyed off the
  thread context, not a security boundary); the agent mentions that the approval may have
  come from auto-review rather than from the user. On the native path a turn that ended since
  the review was delivered (a `turn/completed` event) voids the evidence, unless, since the
  plan was held, only reviewer wake-ups (bb waking the agent for a child-thread reviewer that
  completed, failed or needs attention) and auto-review's own messages reached the agent
  (`onlyReviewWakesSince`): child-thread reviewers end the turn and bb wakes the agent once per
  reviewer, so a review that spans turns is still auto-approved. A user, plugin or agent
  message (including a reviewer's result relayed through `bb thread tell` when its parent
  notifications are stuck), a manual stop of the thread, or a stopped reviewer
  (`child-interrupted`, or an interrupted outcome in a batch) leaves the plan with the user. On
  both native arms, an `ExitPlanMode` the agent approved by itself after the delivery
  (`agentApprovedPlanSince`, a completed call of the agent's own; the gate's own deny is a
  failed one) blocks the auto-approve, and a read that fails counts as an approval. `PresentPlan`
  keeps the same-turn rule. Within the same turn (no turn end
  and no delivered message since), a plan that the gate left with the user, that was approved,
  and that is re-presented byte-identically is approved once more instead of being held for
  another review round (reason `plan-already-approved`).
- In `devkit` mode, and in `auto` mode while the devkit plugin runs, both plan paths also check
  that the agent itself loaded `review-code` after the review was sent (an anti-shortcut check,
  not proof a review ran; a turn ending does not void it, unlike the auto-approve proof). A plan
  whose review never loaded it is sent back once for a full re-review (reason `plan-review-redo`);
  a second miss is released without an auto-approve (`plan-review-incomplete`), and a check that
  cannot be made releases it without a redo or an auto-approve (`plan-review-unverified`). The
  same requirement (decided at dispatch and latched) covers code reviews: `ReportReview` reads
  the agent's own load from the cursor captured before the send (`lastCodeReviewSeq`), never the
  delivery cursor, and records the review `incomplete` — an incident, and no clean baseline —
  when it was not; `blocked` and the exact stand-down are exempt, and `"unknown"` never records
  `incomplete`.
- The review turn ends by calling the `ReportReview` agent tool (offered to every top-level,
  non-plugin thread on every provider, whatever the global switch says; inert outside a review)
  with an outcome (`committed`, `merged`, `uncommitted`, `blocked`, `no-changes`), a summary,
  structured findings and the parts of the review the agent skipped (`skipped`). Findings
  persist per thread as chains with stable keys (plugin KV, `findings:<thread id>`): the
  next review is told what is still open, a repeat is marked re-raised (severity keeps its
  maximum), and dismissing a finding as a false positive a second time needs a new reason. The
  last report of a review replaces earlier ones. Outcomes are agent-reported, not verified
  against git; a review that ran but never reported is recorded as `not-reported`, one the user
  stopped or cancelled as `stopped`, one that could not be sent as `unavailable`, and one that
  did not run as asked (its `skipped` steps, or the `review-code` check finding no load) as
  `incomplete` — none of these ever reads as a pass, and a passing re-report for the same
  review replaces an `incomplete` record and clears its incident. A session started before
  the plugin update does not have the tool until restarted, so its reviews show "Review not
  reported". Recording an outcome is best-effort and never blocks the latch reset; the orphan
  sweep deletes a thread's findings only on a deleted thread or a structured
  `thread_not_found` / 404.
- The global setting `codeReview` (on by default; no per-project override, no CLI command) turns
  off the review of code changes only. With it off, the turn sent after coding keeps the
  "not my edits" guard, staging only the turn's own files, the completeness check, typecheck/build
  and tests, the secret scan (which still stops the commit), the commit, the plan continuation and
  the local merge, and drops the review, the reviewer threads, the aislop scan, the review baseline
  and the `Done:` condition on the merge. Two holds stay: a sizeable change with no approved plan
  is committed but not merged, and an earlier open `blocker` or security finding in the turn's
  files holds the commit (other findings are not listed); a stored missing-plan finding holds only
  the merge, until the user approves. The turn starts with the same
  `CODE_REVIEW_OPENING`, so `detect-events` still finds it; its step text is shared with the full
  review through step-number parameters, and the full prompt stays byte-identical (a golden test
  compares it). A turn that cannot commit (branch policy, or over 400 files) sends nothing and
  stands down as `code-review-off`. `codeReviewOff` is latched at dispatch (a latch key, cleared
  on every reset and on a failed or refused send), and `ReportReview` reads it: no `review-code`
  check, `skipped` ignored, never `incomplete`, the summary prefixed `Code review off:` (not on a
  stand-down, which is detected on the agent's own summary first) and the baseline recorded as
  not clean. Plan gates and `PresentPlan` never read it.
- Ships enabled (opt-out). Turn it off globally or per project with `bb auto-review`;
  there is no per-thread skip.

## Surfaces

- Settings: global `enabled`, default `mergeEligibleMainlines`, default `reviewMode`, `codeReview` (on by default), `planApprovalForm` (off by default), plus a
  Plan auto-approve section listing each project with its own switch (Tools → Auto review).
- Per-project overrides live in the plugin's own storage.
- CLI: `bb auto-review status|show|enable|disable|auto-approve|findings|reset` (all `--json`). `status`
  adds the last review's outcome and open-finding counts, including how many the next prompt
  cannot list (`reviewResult`, `omittedFromPrompt`); `findings [thread-id]
  [--clear]` lists a thread's finding chains and incidents (`--clear` is terminal-only and needs
  an explicit thread id). The `threadReview` RPC and the realtime channel `auto-review:thread:<id>`
  serve the same state to the UI. `status`
  reports `planGate`: whether this thread is a top-level, enabled claude-code-family
  (`claude-code` or `claude-code-<slug>`) thread, so its plan review is owned here, by the native gate, rather than by another gate
  (e.g. agent-hooks). It does not reflect `PresentPlan`, which has no equivalent gate to hand
  off from on its own providers.

See `skills/auto-review/SKILL.md` for details.
