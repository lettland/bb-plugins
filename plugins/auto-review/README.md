# bb-plugin-auto-review

Provider-neutral post-turn code review for bb. When an agent changes files during a turn,
auto-review injects one review-and-commit turn into the same thread: it reviews the
changes, applies fixes, commits only the paths that turn touched, and on a personal
mainline (e.g. `master`) merges the feature branch into it locally. It never pushes.

It also reviews plans, on every provider, through one of two paths kept strictly separate
by provider so a plan is never reviewed twice. On Claude Code (and its `claude-code-<slug>` profile providers), whose ExitPlanMode
routes to a real plan approval the gate can hold, the first presentation of a plan is held back
(queued, reviewed, revised) before the user sees it. Every other provider's plan approvals
never reach that gate, so instead a thread instruction tells those agents to write the
plan to a file and call the `PresentPlan` tool before substantial work, even outside plan
mode; `PresentPlan` holds the first call back for review and releases it on the second,
after the agent applies the review's findings to the plan file — the agent then ends its
turn and waits for the user's own, explicit approval, since a tool result is never
treated as that approval (unless the project opted in to auto-approve, or the plan approval form is on; both below). If the
agent's very next tool call after an ExitPlanMode hold is the native `AskUserQuestion` (an MCP one, such as the bb-bridge tool of the same name, does
not count) asking the user what to change, auto-review answers that one question itself
(marked `[bb auto-review]`) so the queued review still reaches it instead of the user
being asked to explain a rejection they never made.

A project can opt in (Tools → Auto review → Per-project settings, or
`bb auto-review auto-approve on --project <id>`, which refuses to run inside a bb thread as
a guard against accidental agent use, not a security boundary; off by default) to have a
plan approved automatically once it has completed the review cycle; anything the gate
cannot show was reviewed still goes to the user. The agent mentions that the approval may
have come from auto-review rather than from the user.

In `devkit` mode, and in `auto` mode while the devkit plugin is running, the plan gate also
checks that the agent itself loaded `review-code` (`devkit_load_skill`) after the review was
sent, in whatever turn. It is an anti-shortcut check against running the review
from memory, not proof that a review ran: it does not count reviewers. A plan whose review
never loaded the skill is sent back once for a full re-review (its baseline is cleared, so
the whole plan is reviewed; reason `plan-review-redo`), whether or not the project
auto-approves. If the second round misses too, the plan is released to the user without an
auto-approve (`plan-review-incomplete`; the log names the thread and the plan file) and the
agent is told to say so; on Claude Code the only disclosure that reaches the approval dialog
is the first line the agent was asked to put in the plan text (`> auto-review: the calibrated
review did not run for this plan.`). When the check cannot be made (the plugin list, the
event log or the timeline cursor is unreadable, or more rows than the scan reads came
first) the plan is released with no auto-approve and no redo (`plan-review-unverified`).
`self` mode, and `auto` without a running devkit, check nothing. If the redo cannot be sent,
or is cancelled, the plan stays with the user as for any failed hold, with no disclosure
line. A review that has been delivered runs as long as it needs: its arm expires only past
the 2-hour continuation cap (the same bound a code review gets), so the re-presented plan
is still released as reviewed. An arm past its window — a review still queued 30 minutes
after it was armed, a delivery this plugin never saw, or an arm past the cap — re-presents
into a new cycle rather than releasing a plan auto-review never touched. The same
requirement also applies to code reviews: when the dispatch latched it as required,
`ReportReview` verifies the agent itself loaded `review-code` since the cursor captured
before the send, and records the review `incomplete` when it was not.
Upgrading: in `devkit` and `auto` (with devkit) modes every plan whose review never loaded
`review-code` now gets one redo, auto-approve or not, and with auto-approve on such a plan
is no longer approved automatically. Set the review mode to `self` to opt out.

It ships enabled (opt-out).

## How it works

- Fires on `thread.idle` for top-level, git-branch, user coding threads.
- At most one code review per user message. Once a review is sent, no further code review fires
  for the thread until you send a new message of your own. Wake-up turns (child thread or
  background-task completions, bb system messages), tasks other threads tell it, worker
  completions and the review's own fix commits never trigger another; they stand down as
  `already-reviewed`. Work from wake-ups after the review ends (including review fixes committed
  in such a wake-up) is carried into the next review your message earns; fixes made inside the
  review turn or its continuation are covered by that review itself. A stop by you or
  `bb auto-review reset` drops the carried cursor, and reset also lifts the rule. Plan reviews
  are separate and do not count.
- Fires only at the end of work: a turn that changed nothing since the last idle that kept the
  carried cursor never fires. A question, a reply to a steer or a turn that only reads CI
  status stands down as `no-new-work`, and the carried work stays carried.
  It waits for the next turn that changes something, and nothing reviews it if no such turn
  comes; `bb auto-review reset` discards it. After a question has stood down as `no-new-work`,
  a later wake-up that commits fires the review, because your message is still unspent. Carried
  work that was pushed in the meantime drops out of scope, since only dirty or ahead paths are
  reviewed. A stop by you still drops the carried window: a question after a stop starts a fresh
  window and stands down as `no-authorship` (a reply that edits fires normally). A turn that ran
  a command that can write files (or anything whose writes can't be read) in a tree of more than
  200 uncommitted files, or with a file whose content could not be read, reviews, since a
  same-size edit to such a file cannot be seen.
- Claims only this thread's own changes. Own means this thread plus the bb children and
  owned threads it spawned, transitively. A thread created top-level and later attached under
  this one (`bb thread update --parent-thread`) is not own: see "An attached thread" below.
  An edit made outside them (your IDE, a formatter or
  watcher, a commit nobody of the family made) neither triggers nor widens a review. Text
  cannot say exactly which files a command wrote, so a turn is decided in one of two modes:
  - **Exact**: everything the family ran was read-only or named every file it writes. The
    turn's own changes are exactly the files its file-change rows record, the files its targeted
    commands and tool rows name, and the commits it made. Any other change is `unclaimed`. A
    path a sibling thread changed through its own tools stays the sibling's unless the family's own
    file-change rows or targeted commands name it too; a tool row that only names it does not
    take it.
  - **Sweep**: the family ran something whose writes cannot be listed, so every working-tree
    change that nothing else accounts for is the turn's, as it was before this rule existed, and
    the sibling rules below still apply. When the evidence cannot be read in full (this thread's
    or a related thread's timeline is truncated or unreadable, the checkout path is unknown when
    a command wrote by name, the turn start time is unknown) the turn is a sweep too, with a log
    line naming the read that failed. When in doubt it is a sweep: losing a review of own work,
    or its secret scan, is the worse failure.

    A sweep does leave out an uncommitted path that **only a sibling's command changed**, when
    all of this holds. Any missing or incomplete evidence keeps the path with this thread:
    1. The path's local `lstat` change time (ctime) and modification time (mtime) both fall inside
       a window of an opaque command of a sibling thread that was read in full (a `chmod` moves
       only the ctime, and `touch` can set the mtime to anything). An opaque command makes that sibling's own turn
       a sweep, so its own review still claims the path. The sibling, or the root of its family,
       must be reviewable (top-level, visible, not archived, not from a plugin, with an
       environment), and the sibling must be in that root's family (an attached thread is not).
       The window is the command's start and end, one second wider on each side (git's author
       date has whole seconds); a command with no recorded end gives no window, even while it still
       runs, since until it ends nothing of the sibling's own review covers its write. A done
       `tool` or `file-change` row of a sibling records no end (the SDK's `file-change` row has no
       `completedAt`, and a tool row's can be null), so it ends when the next row of its thread
       began; a sibling row with no next row gives no window. This bound only narrows the
       evidence. A sibling row of another turn than its newest work row's (work rows carry a
       `turnId`) is stale and gives no window, since its own review claims nothing from it; when
       no row has a turn id, a row that began before its newest turn row is stale, and with no
       turn row either, one that began before this thread's own turn.
    2. Neither time falls inside any window of a row of this thread's family that could
       write (an opaque command, a targeted write, a tool that is not read-only, a file-change
       row), each one second wider again on both sides, two in total. A row with no recorded end
       runs until now. That includes a done `tool` row whose `completedAt` is null: a parallel row can
       start before its work is over, so it is not ended by the next row. Only a `file-change`
       row, which records no end at all, ends when the next row of its thread began (and runs
       until now when there is none). Read-only rows (`Read`, `Grep`, `bb thread wait`) do not count. The family's
       timelines are read back to 30 minutes before the turn.
    3. The evidence is complete: the turn start is known, the family's timelines and the
       sibling's were read in full, this thread's turn rows are not truncated, the checkout path
       is known, and every family row that could write has a window.
    4. The file is a regular file below the checkout root (its directory resolves under the real
       root), not a symlink (it is opened without following links, and the open handle must be a
       regular file), and the sha256 of its bytes (16 hex characters) equals the hash of
       the content the working tree shows (the read the turn-start snapshot makes). A deleted,
       binary, unreadable or changed-since file keeps the path. A directory entry is expanded to
       its files, and is left out only if every file passes; the walk stops, and the path stays,
       after 200 entries (files and directories alike) or at more than 32 levels of directories
       below the entry. At most 200 paths are checked; the rest stay. Where the platform has no
       `O_NOFOLLOW`, nothing is read and the path stays.

    A path left out this way is `unclaimed`, and the log says so with paths only:
    `auto-review: left out of the sweep, changed only while another thread's command ran: <paths>`
    (at most five, then a count). Residuals and known gaps:
    - A write that lands while a family command that can write and a sibling's command both run
      is kept.
    - Only the last change to a file is seen. A file this thread wrote and a sibling's command
      rewrote later goes to the sibling, whose review covers the whole diff. A later writer moves
      a file's times in general (an editor's format on save, a sibling's `git checkout`), and the
      file then follows that writer's window.
    - A time inside a sibling's window cannot tell the sibling's write from an outside writer's
      (a hand edit, a formatter) that landed during the same command: it is left to the sibling.
      A hand edit outside every sibling window is kept.
    - A deletion is always kept, so a sibling script's deletion of a file nothing names still
      triggers this thread.
    - `O_NOFOLLOW` guards only the last path component. A directory swapped for a link between
      `realpath` and `open` is followed, so this is a race for someone who can already write the
      checkout.
    - A repo where the `diffFile` content is not byte-identical to the file on disk (a CRLF
      conversion, a `.gitattributes` filter) keeps every path.
    - A detached write of this thread's own family (a forked child, `run_in_background`, a hook)
      stays with this thread unless a reviewable sibling's opaque command window covers it; if one
      does, the sibling reviews it, not this thread.

  What the family ran is classified from the text of its commands, looking through `bash -c`,
  `env`, `timeout`, subshells, `$( )` and the other wrappers listed under the family side below:
  - **Inert**, claims nothing: `cd`, `pushd`, `popd`, `echo`, `printf`, `pwd`, `true`, `false`,
    `test`, `[`, `sleep`, `which`, `command -v`, `type`, `export`, `set`, `date`, `read`; `cat`, `head`,
    `tail`, `less`, `wc`, `ls`, `grep`, `rg`, `cut`, `tr`, `sort`, `uniq`, `diff`, `jq`; `sed`
    without `-i` and without a `w`, `W` or `e` command; `awk` whose program has no `>`, `|` or
    `system` and that is given no `-i…`, `-E`, `-f…` or their long forms; `find` without `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint*` or `-fls`;
    read-only git (`log`, `show`, `diff`, `status`, `grep`, `blame`, `rev-parse`, `ls-files`,
    `fetch`, `branch` with no argument or with `--show-current`, `-a`, `-v`, `--list`,
    `config --get`, `stash list`, `remote -v`) and git that only touches the index, the history or
    a remote (`add`, `commit`, `push`, `tag`, `reset` without `--hard`, `rm --cached`); `gh pr|issue|run
    view|list|diff|checks`; `bb status|guide`, `bb thread show|log|output|wait|list|tell|archive|unarchive|stop`
    and `bb thread interactions list` (they change bb's state, never a file in the checkout),
    `bb thread spawn` only with `--parent-self` and neither `--parent-thread` nor `--promote`
    (the child is then this thread's own; any other spawn makes a thread that no review of this
    one covers, and `--promote` switches the checkout's branch), `bb memory search|get`, `bb project list|show`, `bb devkit commands` and
    `bb devkit skills list|find|show`, `bb auto-review status|show`; `ripwire` in a read mode (`--for`, `--grep`, `--expand`,
    `--callers`, `--impact`, `--uses`, `--exemplar`, `--pack-task`, `--plan-lanes`, `--from-trace`,
    `--quality-delta`); and check runs with no fix, update, output or report flag (`npm test`,
    `npm run lint`, `npm run typecheck` and `test:*` variants, also through `pnpm`, `yarn` and
    `bun`; `vitest`, `jest`, `tsc --noEmit`, `go test`, `go vet`, `cargo test|check|clippy`,
    `pytest`, `eslint`, `mypy`, `pyright`). A check run is opaque when it is given `-u`, `-w`,
    `--fix`, `--write`, any `--update*` (`--updateSnapshot`, `--update-snapshots`), a single-dash
    `-update*` (`go test -update`), `--snapshot-update`, `--force-regen`, `-o`, any `--output*`
    (`--outputFile`, `--output-file`), `--junit*`, any `--cov*` (`--coverage`), `--createstub`,
    `-o` (except for `jest`, where it means only-changed, and `pytest`, an ini override), the
    `go test` profile and output flags (`-coverprofile`, `-cpuprofile`, `-memprofile`, `-trace`,
    `-outputdir`), `pytest --basetemp` and `--html`, or `tsc --noEmit false`; `npm run tsc` is opaque. Read tools given an option that writes
    (`sort -o`, `rg --pre`, `git diff --output`) are not inert. So are the `cmd` of file-read and
    search rows, rows that were denied or never approved (they never ran), comments, heredoc bodies
    no interpreter reads, and a redirect into scratch space (`$TMPDIR`, `/tmp`, `/private/tmp`,
    `/var/folders`, `/dev`), unless the checkout itself lies there: a write whose path is under the
    checkout counts, and one through a variable sweeps.
  - **Targeted**, claims what it names: `>` and `>>` redirects, `tee`, `sed -i`, `perl -i`, `cp`,
    `install`, `mv`, `rm`, `rmdir`, `touch`, `mkdir`, `git rm`, `git mv`,
    `git checkout -- <paths>`, `git restore <paths>`. What each claims:
    - everything under a path (or under a directory a glob matches) only for `rm`, `rmdir`,
      `git rm`, a `mv` or `git mv` source and a `git checkout --` or `git restore` path;
    - `mkdir`, `touch`, `install -d`, `tee`, redirects and `sed -i` claim exactly the paths they
      name;
    - a `cp`, `install`, `mv` or `git mv` destination claims itself and `<dest>/<basename of each
      source>` (the destination may be an existing directory), never the whole directory; `cp -r`
      and `cp -a` claim what is beneath those too; `sed -i.bak`, `perl -pi.bak` and
      `--in-place=.bak` also claim each `<file>.bak`; unless every `mv` source is itself a
      changed file, what it moved is a directory, or something nothing of the turn's rows knew
      (made by file-change rows or by commands, then moved), so the destination claims itself and
      everything beneath it, and the moved files are kept;
    - `git rm --cached` only changes the index and claims nothing.

    A targeted command whose target is built from a variable, a substitution or a brace, that
    names nothing, that uses `-t` or `--target-directory`, or that writes after a `cd` that did not
    return to the checkout root, is opaque. A thread's shell keeps its directory from one row to
    the next (and across turns), as Claude Code's does, so a `cd` in an earlier row counts for the
    rows after it (a `cd` in a subshell, a `-c` string or a denied row does not). Each thread has
    its own shell, and so does a delegation. Where a relative path's directory is a guess, because a
    row records no `cwd` and no `cd` was seen, or its absolute `cwd` is not under the checkout
    (`/var` for `/private/var` is read as the same place), the command claims every changed path
    that equals the path or ends in `/<path>`, and with what is beneath it for a command that
    claims directories. A write is never dropped silently. A `cd` from before the lookback
    window (30 minutes) is not carried, so the write is a guess again. In Claude Code, a `cd`
    into a subdirectory makes later relative writes sweep for the lookback window, because its
    shell keeps the directory and the rows record none.
  - **Opaque**, forces a sweep: interpreters and script runs (`node`, `python`, `perl -e`, `bash x.sh`,
    `make`), `perl -i` given a script file instead of `-e` code, a `-M` module, or code that calls
    `system`, `exec`, `open`, `unlink`, `rename`, `mkdir`, `rmdir`, `truncate`, `symlink`, `link` or
    `chmod`, package scripts other than check runs (`npm run build`, `npm install`), formatters
    and fixers, `ripwire` outside its read modes (`--replace-symbol-body`, `--html`, …), text cut
    at the lexer limit, a heredoc with no terminator, process substitution (`<(…)`), a delegation
    row that shows nothing of what its subagent ran (no nested work rows and no readable child
    thread; the row is given a window like any opaque one), and any command not listed above,
    such as `bb aislop scan` or `gh pr create`. The log names only the basename of the first
    one's program, never an argument or an environment prefix.
  - **Tool rows**: a tool on the read-only list claims nothing. That list is closed: `Read`,
    `fetch`, `Grep`, `Glob`, `ToolSearch`, `Skill`, `WebSearch`, `WebFetch`, the bookkeeping
    tools `TodoWrite`, `Task*`, `SendMessage`, `ListAgents`, `Cron*`, `PushNotification`, the
    read-only Chrome tools, and these bridge tools by exact name, bare, as `bb:<name>`, or as
    `mcp__bb-bridge__<name>`: `advisor_review`, `devkit_find_skills`, `devkit_load_skill`,
    `devkit_docs`, `agent_checklist_get`, `agent_checklist_update`, `progressive_skill_list`,
    `progressive_skill_used`, `runtime_search`, `runtime_thread`, `runtime_skill_resource`
    (and their `platform_*` aliases), `ReportReview`, `PresentPlan`,
    `update_environment_directory`, `bb_keep_checkout`, `change_size`, `typesafe_decide`. The
    tools that run commands or git (`runtime_container`, `runtime_git`, `runtime_ops`) and
    `Monitor` are not on it. The read-only Chrome tools also match in their
    `claude-in-chrome:<name>` form. A tool with any other `server:` prefix is not matched and
    counts as a writer. A tool that is not on the list claims the changed paths its argument
    strings name exactly (or as the end of an absolute path), and a string it is given as a
    `command`, `cmd`, `script` or `code` field (an array of words is joined into one line) is
    classified as shell as above. Any other string with whitespace is prose or content, unless it
    opens with a program that is opaque by name (a package manager not running a check, `npx`,
    `node`, `python`, `make`, a shell, a formatter or other rewriter), which makes the tool
    opaque; so does file content that happens to open that way. It is opaque when it has no
    argument string, and the turn is a sweep, naming the tool, when it names no changed path and
    has no command field read as shell (an `edit_symbol {symbol: "Foo.bar"}` or a prompt "fix the
    imports" may have written anything). Work rows of other kinds (web search and fetch, images
    viewed, plan steps, questions) are inert; image generation, extensions and workflows are
    opaque.
  - **Open rows from before the turn**: an opaque row that began before the turn and was still
    pending or unended at its idle (a background `npm run dev`) does not force a sweep. It is
    logged, and writes it makes are not claimed in exact mode.

  Commits, in a sweep, are all kept after the sibling and upstream filtering below, whatever
  their author date: an opaque script can `cherry-pick` or `commit -C` and keep an old one. In exact
  mode, after that filtering, a commit is the thread's when any of these holds; a commit none of
  them holds for is left out and logged with its sha:
  the family ran git that writes history during the turn, read through wrappers (`commit`,
  `merge`, `revert`, `pull`, `rebase`, `cherry-pick`, `am`, `stash pop|apply`, `filter-branch`,
  `reset`); it was authored while an opaque command or a tool of the family ran; its author date
  or its paths are unknown; or it touches a file the family claims.

  Limitations: in a turn that ran something opaque (a build, codegen, a script, an unknown
  command) an outside edit made during that turn is swept into the review, since the code cannot
  tell it apart, unless it changed only while a reviewable sibling's opaque command ran (see
  the sweep bullet above); your own edit in an IDE is still swept in. A test, lint or typecheck run counts as read-only, so "run the tests and tell me"
  while you edit in your IDE fires nothing; the miss this accepts is a file such a run writes on
  its own (a snapshot), such as `cargo test` or `cargo check` rewriting `Cargo.lock`, and a
  `lint` or `test` package script that itself runs a fixer (the script's name says it only
  checks). Writes a background process makes after the turn started are not claimed in exact
  mode. A hook that rewrites files when `git commit` runs is not seen.

  An attached thread: a thread created top-level and later attached under this one is not part
  of this thread's family. The signal is the child's own `system/operation` event with
  `operation: "ownership_change"`, read from its event log (never matched on message text). A
  child is attached when its lifecycle owner is not in the family, its earliest ownership change
  has no previous parent, and its latest one names its current parent. A read that fails or is
  partial (including the page cap) keeps the child in the family; so does a child that was
  spawned, moved away and back, or spawned, detached and attached elsewhere. So does a child that
  moved itself: if the child, or a thread below it, has a work row that runs `bb thread update`
  (read as a command, never as text; global options before the subcommand do not hide it, and a
  shell string nested past the depth cap counts as running it) from 30 minutes before the latest
  ownership change on (or earlier, when that row was still running at the change), or a row that
  can write (opaque, or a tool that is not read-only: a script or a tool can run the update with
  no `bb` in its text) that was running at the moment of that change, it stays in the family.
  Only the timeline pages read back to 30 minutes before the change are seen. An opaque row that ran
  only before or after that moment does not count, so a daemon started after the attach leaves
  the child attached. The subtree is walked through the thread list (`parentThreadId`, hidden
  threads included, any environment) up to 200 threads; a row, a list or a subtree that cannot
  be read in full counts as a yes. What hangs below an
  attached child is not family either, unless a family member owns it too. An attached thread
  adds nothing to the family's commands, windows or completeness, and it does not hold this
  thread's turn; only the files its own tool edits (`file-change` rows) changed are still
  claimed here. Its script and shell writes that no row names are reviewed by neither thread,
  since an attached child is not top-level and gets no review of its own, and a turn can end
  while it still edits. The log has a line for each attached child found (parent, child, seq; the
  line can repeat across walks in one evaluation) and one per failed read (child, error class).

  When changes exist and none were claimed, the turn stands down with the reason
  `unclaimed-changes` (`no-authorship` still means nothing changed), and `bb auto-review status`
  shows how many in `lastFire`, as a count; the log lists at most five example paths. A review
  that fires with some changes left unclaimed records the count in `lastFire` as well.
- Leaves out what changed while a parked turn waited. A turn parked behind another review
  takes a snapshot of the tree when it is parked, and on release anything that appeared after the
  latest such snapshot and that the turn had not touched before it (an uncommitted path, or a
  commit that arrived meanwhile, such as a fast-forward merge or your own commit) is not the
  turn's: it is not reviewed, and a commit among it is scanned for secrets but never rewritten.
  Such a commit is still in the branch, so it rides along when the turn's work is merged: it is
  scanned, not reviewed. A file or commit the turn already touched stays, whoever changed it
  again. Untracked harness output (`.claude/`, `.codex/`, `.bb/`) is never counted. When only such
  changes are left the turn stands down as `changed-while-parked` and scans nothing;
  `lastFire` and the log name the commits and up to five example paths. Something you commit
  while a turn waits is not reviewed by that turn: ask in a later turn to have it reviewed.
  A turn released from a provider park that nothing ran on since stands down as `stale-park` when
  it waited 15 minutes or more since its last park, and as `already-pushed` when its HEAD is on
  `origin/<branch>`, none of its own paths is dirty again and no local merge would run (see
  "Runs one review at a time per provider" below).
  Nothing is left out after any activity of the thread or its children since the park (checked
  again after the files are read), or work that may still be writing: a shell command that
  mentions a lone `&`, `nohup`, `setsid`, `disown`, `daemon`, `coproc`, `systemd-run`, `systemctl`,
  `service`, `launchctl`, `crontab`, `pm2`, `batch`, any `tmux` or `screen`, `brew services`,
  `at` followed by a time or an option, or `docker`, `podman`, `nerdctl` or `compose` with `-d`, `--detach`, `start`, `restart`
  or `up` (even inside quotes or `$( )`); a background agent; a harness background command or a
  workflow task not finished before the park; any extension (MCP) call or tool not known to be
  read-only, since a tool can start a detached process the timeline cannot show. Nor is it left
  out when HEAD does not descend from the head at the park (an amend, a rebase, a reset), when
  the turn's commit list is capped, a commit's paths cannot be read, or the park snapshot's
  commit lists do not reach back to the turn-start head, or after a failed read. A turn parked
  again takes a new snapshot, so changes between two parks stay with the turn. Limits: a row of
  the thread opened more than 30 minutes before the turn started is not seen, and a row the host
  has not yet recorded when the timelines are read is not seen either (a small race).
- Attributes work to the turn from the thread's own file-change rows plus a working-tree
  snapshot taken at turn start, so shell edits, generators and commits made during the
  turn all count in a sweep. Files another thread changed, files already dirty and left untouched,
  and harness state under `.claude/`, `.codex/` and `.bb/` are not claimed. Nor is a file that
  changed only while a reviewable sibling's opaque command ran (see the sweep bullet above).
  Commits replayed by a rebase with the same patches as the turn started with do not
  count as new work; changed replayed patches still count.
  A commit a sibling thread made with git from its shell during the turn (`commit`,
  `merge`, `revert` or `pull`) is left to that thread, and its own auto-review covers it. It
  is only left to the sibling when nothing of this thread's own family (this thread, its
  bb children and owned threads) was running at the commit's time and the commit touches
  none of the files that family edited with tools; any doubt keeps the commit with this
  thread. A commit that arrived with a pull is left out the same way, as upstream: it is
  reachable from `origin/<mainline>` or from the remote-tracking ref of the checkout's own
  branch (`origin/<branch>`), was authored outside every window of this thread's family, and
  touches none of the files that family edited with tools. The log names the ref that held
  each such commit. If a row of the family may have pushed or moved a remote-tracking ref
  from the turn start, or from the earliest such commit's author date when that is earlier,
  nothing is dropped as upstream, from either ref, and the log says so and names the
  thread(s): a commit of the thread's own, even backdated, would otherwise look pulled once
  pushed. Once the family has pushed, pulled older work stays in review too. The same
  holds when a tool edited a file under `refs/remotes/`, `packed-refs` or `.git/config`;
  the log names the file and the thread, never file content. The row matches loosely, in
  shell text of any length: the word `push` (not after a `.`, so `git stash push` counts
  and `.push(` does not), `update-ref`, `send-pack`, `set-url`, `insteadOf`, `packed-refs`,
  `refs/remotes/`, `remotes/origin/`, a `remote.<name>.url` key, `git remote add` or
  `rename`, `gh repo sync`, or a `git fetch` with a refspec (`a:b`) or a local source (`.`,
  `./`, `$PWD`, `$(pwd)`); a row that was denied or never ran does not count. A push made
  through a script, an alias or a tool that is not a shell row, or a push in an earlier
  turn of a commit whose author date is later than that push, is not detected, so a
  deliberately backdated commit pushed that way can still be dropped. A commit someone
  made by hand in the same checkout and pushed to the branch counts as upstream too, as on
  the mainline. Only `origin/<branch>` is checked, not another configured upstream remote.
  Uncommitted paths a sibling's shell command wrote to by name during the turn (a
  redirect or `tee` target, the last argument of `cp`/`mv`/`install`, `rm`, `sed -i`, `perl -i`,
  `git checkout --` and `git restore` paths, and the paths in a `python`, `node`, `ruby` or `perl`
  script that writes a file) are left to it the same way, when no tool edit or kept commit of
  this thread's family accounts for them and nothing the family ran names them. The match is
  strict on the sibling side and generous on the family side; any doubt keeps the path with this
  thread. Nothing moves when this thread's or a related thread's timeline cannot be read in
  full, or the checkout path is unknown. The log names every credited path, in lines of at most
  20 paths that each name the sibling, never the command. What each side reads:
  - Sibling side (strict). Only the first 8,192 characters of a text are read; the command the cut
    touched and a heredoc body cut mid-way are dropped, so a cut word is never a target. The part
    past the cut (up to 1,000,000 characters) is scanned, not lexed, for a `cd`, `pushd`, `popd`,
    `builtin cd`, `command cd` or `export GIT_DIR=`/`GIT_WORK_TREE=` at the start of a line or
    after `;`, `&`, `|`, `(` or `{`; only a match, or a remainder longer than that, makes the
    shell's directory unknown for the sibling's later rows, so a long heredoc body with no such
    line leaves it known.
    Comments and heredoc bodies (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<\EOF`, tags such as `END-X`,
    `EOF.1` or `1EOF`, and a quoted tag may hold blanks, `<<'END TEXT'`) are not commands, and a
    `<<` or `#` in single quotes, or in double quotes outside a `$(…)`, is plain text; a `<<TAG`
    inside a `$(…)` is a heredoc even in double quotes (`git commit -m "$(cat <<'EOF' … EOF)"`), so
    its body is never read as commands. It belongs to the command inside the `$(…)` (`cat`), never
    to the command around it, so `python3 tools/post.py --body "$(cat <<'EOF' … EOF)"` credits
    nothing. Nothing after a `cd`, `pushd`, `popd`, `builtin cd` or `command cd` in the same text
    counts. A sibling's relative targets resolve only
    while its shell is known to be at the checkout root: an empty or unknown row `cwd` is the root
    until an earlier row of the same sibling `cd`s or `pushd`s anywhere else (`cd src`, `cd ..`,
    `cd -`, `cd` alone, `popd`, a variable); from then on only absolute targets under the root
    count, until a `cd` to the root by an absolute path. A `cd` inside a subshell `( … )`, a
    `$(…)` or `bash -c '…'` moves nothing for later rows. A row whose own `cwd` is a non-empty
    absolute path resolves against it, and a relative `cwd` resolves against the checkout root.
    `git -C`, `--git-dir`, `--work-tree` and a `GIT_DIR=`, `GIT_WORK_TREE=` or `GIT_INDEX_FILE=`
    prefix give no targets, and neither does any `git` after an `export GIT_DIR=…` or
    `export GIT_WORK_TREE=…` (or the bare assignment) in the same text or an earlier row of that
    sibling. `perl -i` counts as a short-flag cluster with `i` (`-pi`, `-i.bak`, `-0pi`), not
    `-Mstrict` or `-Ilib`. A script credits only when it contains a file-writing call:
    `open(…, 'w'|'a'|'x'|'w+')` (also `Path(…).open('w')`), `writeFile`, `writeFileSync`,
    `appendFile*`, `createWriteStream` (also `fs.promises.writeFile`), `write_text` or
    `write_bytes`. A bare `.write(` (`sys.stdout.write`, `process.stdout.write`, `res.write`) is
    not one, so `python3 -c "import sys; sys.stdout.write(open('README.md').read())"` credits
    nothing, while `f=open(p,'w'); f.write(s)` still credits `p`'s literal. A script whose every
    write call has a string-literal path credits only those paths. An `open(` call's mode is read
    only inside that call's own parentheses, so `open(x, encoding='utf8')` and
    `open('src/a.ts', 'r')` are reads, not writes. If one write call builds its path, every
    path-like word in the script counts, and a glob counts when it has a directory and a literal in
    its last segment.
  - Family side (generous). Its command text, the path and query of its reads and searches and every
    string in its tool arguments, object keys included, all count. Only command text is read as
    shell; the others only name things (exactly, as a suffix, by an absolute path or by a glob), so
    a tool called with `{ path: "src/x.ts" }` names `src/x.ts` and nothing else. A tool string
    that contains whitespace is lexed as shell text as well as names, whatever its first word
    (`{ command: "cd web && npm run format" }`, `FOO=1 npm run fix`, `./scripts/gen.sh --all`, a
    multi-line string starting with a comment), so the commands rule below applies to it; a prose
    note such as `"see notes"` names nothing but its own words. A string that is a single token
    stays names-only. All of them count, as does any glob that matches (a glob
    without a `/` only inside a command that writes), a quoted word with a blank taken whole
    (`"dir/my file.ts"`), any directory in the same simple command when it writes (a write target,
    `rm -r`, or `--fix`, `--write`, `-u`, `--update`, `--update-snapshot` outside a reader such as
    `grep` or `sort`) and the directory before a `*` or `{` in one of its words (`src/*`,
    `src/{a,b}.ts`). A text over 65,536 characters and a heredoc with no terminator line name
    every path. So does a command that rewrites files without naming them:
    - git that rewrites the tree (`stash`, `merge`, `pull`, `rebase`, `cherry-pick`, `revert`,
      `am`, `switch`, `clean`, `checkout <branch>`, `apply` without `--cached`, `reset --hard`,
      `submodule update`, `submodule foreach`) and dependency changes (`npm install`, `add`, `remove`, …)
    - a fixer flag with no path (`eslint --fix`, `jest -u`, `prettier --write`) and a whole-tree
      formatter (`go fmt`, `cargo fmt`, `deno fmt`, `gofmt -w`, `black`, `isort`, `autopep8`, `yapf`,
      `ruff format`); `python -m black .` and the other formatters run through `python -m` count
      the same way
    - a package script or make target whose name contains `fix`, `format`, `fmt`, `codemod`,
      `generate`, `gen`, `update`, `sync` or `prettier`, or `make` with no target; a plain `lint`,
      `test` or `build` script does not count, nor do tests, `git reset <paths>` or
      `git apply --cached`. A package manager's own options before the script name are skipped,
      with their values, so these count like the bare forms: `pnpm --filter web run format`,
      `pnpm -C web fix`, `pnpm -r --filter x lint:fix`, `yarn workspace web fix`,
      `yarn workspaces foreach run fix`, `npm --prefix web run fix`, `npm -w web run format`, and the
      same before `install` or `add`
    - a script file (`python x.py`, `node build.js`, `bash x.sh`, `tsx`, `ts-node`, `bun x.ts`,
      `bun run x.ts`, `deno run x.ts`, `./x.sh`), `jscodeshift` and `go generate`. For `bash`, `sh`, `zsh`, `dash`
      and `ksh`, `-e`, `-u`, `-x` and `-o <opt>` are options, so `bash -e scripts/gen.sh` and
      `bash -euo pipefail x.sh` run a script file; only `-c` (or a cluster ending in `c`, such as
      `-lc`) takes a command string. For `node`, `python`, `ruby` and `perl`, `-e` and `-c` take
      the code itself. Options that take a value (`node --import x`, `--require x`, `-r x`,
      `--loader x`, `--env-file .env`, `--conditions x`, `--input-type x`) are skipped when looking
      for the script path, so `node --env-file .env x.js` counts. A script `bun run` names
      counts like one `bun` is given directly (`bun run build` is a package script and does not)
    - an `eval` whose string is built from `$…` or a backtick (`eval "$VAR"`, `eval $(ssh-agent -s)`),
      which cannot be read; an `eval` of plain words is read as the shell text it runs
    - `python -m <module>`: a formatter (`black`, `isort`, `ruff`, `autopep8`, `yapf`) given no path
      or `.`, a module whose name contains one of the rewriting words above, and any dotted module
      (project code, which can do anything); `pip` (so `pip install`), `pytest` and other plain
      module names do not count
    - `xargs` and `parallel`, `find` with `-exec`, `-execdir`, `-ok` or `-delete`, `fd` with `-x` or
      `-X`, and `patch`, `rsync`, `unzip` and `tar` with `x` in its mode
    - a writing command whose write target is built with `$`, a backtick or `$(…)`
      (`sed -i … $(git ls-files)`, `echo x > $p/a.ts`)

    A `$(…)` does not split the command around it: its inner commands are read on their own, and
    the outer command goes on after the `)` with a `$()` word, so `mv $(git ls-files '*.ts') lib/`
    names `lib/`.

    The command is read through its wrappers: `env` and its `VAR=x` arguments, `cross-env` and its
    `VAR=x` arguments, `timeout <dur>`, `nohup`, `nice`, `exec`, `command`, `sudo`, `time`,
    `stdbuf`, `npx`, `bunx`, `uvx`, `pnpm exec|dlx`, `yarn dlx`, `uv run`, `poetry run`,
    `pipenv run`, `bundle exec` and `deno run`, so `timeout 300 npm install` and
    `env CI=1 npm run format` count like the bare forms. The string a `sh`, `bash`, `zsh`, `dash`
    or `ksh` runs with `-c` or `-lc`, and the words an `eval` runs, are read as commands too.

  Known gaps:
  - a sibling write that names no path, builds it from variables or brace expansion, or uses a
    pattern the strict rules reject (a bare `*`, a glob without a directory or a literal in its last
    segment, anything after a `cd`) stays with this thread, so it is reviewed one extra time
  - a command of this thread's family that rewrites a file without naming it through something the
    family side does not know (a custom codegen binary, an alias, a make target without one
    of the words above) lets a sibling's write to that file go to the sibling
  - a script that writes one file while reading another through a variable, or through `.write(`
    alone, credits every path it names
  - a path left to a sibling is covered by that sibling's own review only if its write changed the
    content during the sibling's turn; otherwise neither review covers it (content-neutral targets
    such as `touch` and `git restore --staged` are excluded to keep this rare)
  - a family row that began more than 30 minutes before the turn and is still running is not seen
  - the real fix for a shared checkout is one checkout per session (BB's "Checkout, then worktree")
  - this thread's own shell edits (no tool row) swept into a sibling's `git add -A` commit
    are left to the sibling
  - a sibling's `rebase`, `cherry-pick` and `am` commits keep their author date, so they are
    still credited to this turn
  - an amend or `-C` reuse of a sibling's commit keeps the sibling's author date and can be
    left to the sibling
  - a commit left to a sibling is reviewed and secret-scanned only by that sibling's own
    auto-review; if that one stands down (for example user-stopped), nothing reviews it
- Fixes and commits valid pre-existing issues the review finds in the files the turn touched,
  except unrelated ones when the work is a named feature (a user-named `/` branch, not the
  tool-generated branches such as `bb/…`, or a cited ticket). A pre-existing fix lands in the same
  commit as the turn's other changes to that file, named in the commit message.
- Chooses commit and merge from a branch policy keyed on the mainline name. A feature
  branch (name contains a `/`, e.g. `fix/x`, `bb/<slug>`) merges into an eligible mainline;
  a top-level branch such as `develop` is never merged; a non-eligible (protected) mainline such as
  `main` is never a merge target, and on it auto-review commits only on a feature branch — in a
  dedicated worktree or the primary checkout alike — never on the mainline itself, a top-level
  branch, or a detached HEAD. The local
  merge is skipped unless the final `Done:` line of the turn's devkit review starts with
  `Done: Yes` or `Done: n/a`, and the work is still committed. When that happens, read what the
  reply says remains, then finish it or merge the branch yourself. With a devkit older than this
  check, whose review has no `Done:` step, the check does not apply and the reply says devkit needs
  an update.
- Commits on request. Where the branch policy commits, a commit you type in your own message
  (during a review or after it reports an open Blocker) is carried out: the agent commits the work you
  name, with the secret scan and checks still applying and the merge still held. A commit made
  past an open Blocker leaves that Blocker open in the findings, and the reply and summary
  say so. Where the branch policy does not commit (a root outside the eligible list, such as `main` on a
  non-feature branch), a typed "commit" stays held by that policy.
- Holds the turn while any child it spawned, in any turn, is still running (directly or
  transitively): bb wakes it with a new turn each time one ends, but only the turn after
  the last one ends reviews its work — an earlier wake-up with another child still running
  just re-parks.
- A review that hands its work to child threads stays in flight while one of them is
  running or a due wake-up from one is queued, until the first idle 2 hours after the review
  was delivered. The wake-up turns that apply its fixes are part of that review and are not
  reviewed again. A message you send during the hold does not end it: the agent answers
  while the reviewers keep running, and only an explicit request to stop the review ends it
  (reported as `blocked`, "Stopped by the user."). A stop pressed in a review or wake-up turn
  ends it too, and drops the follow-up review of your own edits, which then stay uncommitted
  and unreviewed; pressed during your own turn it stops that turn only. Your own turns that
  changed files are reviewed together once the children finish, and not if you stopped one of
  them; a message steered into the review or a wake-up turn counts as part of the review.
  A plan you approve during the hold counts as your own turn wherever it lands: in a turn the
  review waited behind, in the review's own turn before the review prompt was delivered there, or
  in any turn after the review's own. Only a plan requested after the review was delivered and
  resolved inside the review's own turn, and one auto-review approves itself, does not count: work under such a
  plan is covered by the review itself and gets no follow-up review, and each set-aside approval
  is logged as an `auto-review:` info line with the interaction id, visible with `bb plugin logs
  auto-review` (`bb plugin list` shows the plugin's id). An approval whose request came before the
  delivery, or when bb cannot tell when it was requested or when the review was delivered, counts
  too — the rule errs toward more review. Everything from your approval on, including reviewer
  fixes that land after it, is reviewed once the children finish, and nothing the review does
  later cancels that. If you approve a fix plan from a later wake-up turn of the
  review, those fixes get a follow-up review too; each such round needs your approval. A stop
  pressed in a review or wake-up turn ends the review and also drops the follow-up review of work
  under a plan you approved.
  Other reviews on the provider wait behind the hold, up to that cap. Residual race: if a
  child goes idle before bb queues its wake-up, the hold ends one idle early and that wake-up
  turn's fixes get one more review.
- Runs one review at a time per provider across all projects, since those reviews share
  the provider's usage limits. A turn ending behind another review is deferred and fires
  when the blocking review ends, unless it has gone stale or its work is already pushed.
  It stands down as `stale-park` if it waited 15 minutes or more since it was last parked
  (a release that loses a race re-parks it and restarts the clock). It stands down as
  `already-pushed` if its HEAD is on `origin/<branch>`, nothing of its own is uncommitted, and
  no local merge would run. Both apply only to a released provider park that nothing ran on
  since it was parked: a turn you, a wake-up or a message started meanwhile is reviewed as
  before. A turn behind a long review hold (child reviewers can hold up to 2 hours) will
  usually go stale. A full review with reviewer threads often runs past 15 minutes, so a turn
  parked behind one often goes stale. To keep its work under review, message the thread before
  the cutoff: the parked work then becomes carried work. After a `stale-park` stand-down nothing
  reviews the work automatically. A stale turn leaves behind: its commits are not reviewed and not
  secret-scanned before you push; a feature branch it would have merged into a personal
  mainline stays unmerged; and its uncommitted edits stay in the tree, where no later review
  counts them because the next turn's snapshot already contains them, so ask the agent to
  commit them, or touch them in a new turn. The stand-down record names the commits it skipped:
  `bb auto-review status` lists them under `lastFire.skippedCommits` (and says `merge skipped`
  when a merge was); in `bb auto-review status --json`, `lastFire.scopePaths` lists the turn's
  files, uncommitted ones included, and `lastFire.merge` is true when a merge was skipped;
  the agent can be asked in a new turn to review or merge them. An already-pushed turn leaves
  behind commits that are already public and are not reviewed or scanned afterwards. A question
  you send while the turn is parked does not fire it: the parked work becomes carried work, and
  the next turn that changes something reviews it.
  When nothing disables it, a released turn leaves out what changed while it was parked (see
  `changed-while-parked` above).
- Never fires alongside a message you queued. If a user message is waiting when the turn ends, or
  its turn has already started (also one you send while auto-review is still working out what the
  turn changed), the review is carried into that turn. It fires once a turn that changes something
  ends with nothing of yours queued, covering every turn since; if your message only asks a
  question, the work stays carried (`no-new-work`).
- No code review fires while a plan review holds the thread (`deferred` reason `plan-in-review`,
  shown by `bb auto-review status`). The thread's own changes made meanwhile are carried: they are
  reviewed with the next turn that changes something, once the gate releases or expires — unless
  they are committed and pushed past the merge base in the meantime (the existing `already-pushed`
  carve-out). Working-tree changes the thread did not author are never swept into its reviews; a
  commit someone else made mid-hold may still be claimed as the turn's own by the review prompt's
  attribution check, which the agent answers there.
- Commits only a complete, working change. The review turn gets the full list of files the
  turn authored, checks that nothing the staged change depends on is left out, and runs the
  project's typecheck/build and tests. If the work is unfinished, broken, or could only be
  committed in part, it leaves it uncommitted and reports what is missing. When the work
  separates cleanly, it commits it as small focused commits, one per logical change,
  rather than one large commit. Each commit is checked to carry what it depends on, but
  only the full set is built and tested. If one of those commits fails, the earlier ones
  stay, the rest is left uncommitted, and the branch is not merged. A turn that changed
  more than 400 files is reviewed but left for the user to commit.
- After committing, the review turn checks the thread's plan and continues genuinely
  unfinished planned work. It never invents work.
- Records what each review reported. The review turn ends by calling the `ReportReview` tool
  with an outcome (`committed`, `merged`, `uncommitted`, `blocked`, `no-changes`), a summary,
  its findings and the parts of the review it skipped (`skipped`). Findings persist per thread
  as chains with stable keys: the next review is told what is still open, a repeat is marked
  re-raised, and dismissing a false positive a second time needs a new reason. A review that
  never reported shows as `not-reported`, a stopped or cancelled one as `stopped`, one that
  could not be sent as `unavailable`; none reads as a pass. A review that did not run as asked
  — the agent declares the parts it skipped in `skipped`, or the `review-code` check finds no
  load since the pre-send cursor — is recorded as `incomplete`: never as a pass, with no
  baseline promotion, and a passing re-report for the same review replaces it. Code reviews
  keep a private per-thread copy of the files each review read, for up to 7 days, dropped when
  the thread is deleted. Outcomes are agent-reported, not verified against git. A session
  started before this plugin version does not have the tool until restarted and shows
  "Review not reported". See `bb auto-review status` and `bb auto-review findings`.

The full behavior, including the branch policy table and every `status` reason, is in
[`skills/auto-review/SKILL.md`](skills/auto-review/SKILL.md). The skill ships with the
plugin, so agents can read it too.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Enabled | on | Global kill switch |
| Merge-eligible mainlines | `master` | Comma-separated branch names a feature branch may be merged into locally |
| Review mode | `auto` | `auto` uses devkit's calibrated review when `devkit_load_skill` is available, else self-review; `devkit` requires it; `self` always self-reviews |
| Review code changes | on | Global only, for every project. Off sends only the check, commit, continue and merge turn after the agent changes code: no code review, reviewer threads or aislop scan (see below) |
| Plan approval form | off | `PresentPlan` asks for plan approval in a form that shows the plan text and holds the agent's turn until you answer (needs a bb build with `experimental_holdToolCall` and `experimental_requireAppAnswer`; the form also survives the end of the turn on a build with `experimental_detachOnAbort`); only an answer given in the app counts, and only for a plan file that did not change after the form opened; a toggle applies to threads started after it; a thread keeps the mode it started with |

Under bb, `auto` (when devkit is available) and `devkit` modes hand the five lens reviews — and
the closure review — to bb child threads when the thread can spawn children (otherwise provider
subagents, or sequentially in the same thread); `self` mode and the no-devkit case in `auto`
still review in the same thread. A full calibrated review costs about six sessions on the
provider (five lenses plus closure).

A plan of at most 40 lines (computed by the plugin from the plan's length when the review is
armed; a plan whose file cannot be read is never light) gets the light tier instead: the initial
review runs two bb child threads — `review: senior-dev` (architecture and feasibility) and
`review: security` (its full charter, CVE check included) — and the fixes are verified by the
agent itself, with no closure reviewer. Both light reviewers flag a plan too thin for the change
it describes as an open Blocker, which stops the presentation and reaches the user with the plan.
A fuller plan gets the five lenses only in a fresh review cycle — after the hold expires, or in
a later task — when its own length sizes it standard. The presented plan discloses the tier:
`reviewed light-tier: senior-dev + security, closures self-verified`. Standard plan reviews are
allowed one closure
round at most for the plan. Write a fuller plan and it gets the five-lens review. The plugin
counts the thread's non-plugin bb child threads created since the review was armed and warns
past the tier's budget (light: 3, standard: 7), carrying the count and tier into the fire
record — including when the hold expires instead of releasing.

Per-project overrides are stored in the plugin's own storage. bb's settings page for this
plugin (Tools → Auto review) also has a Per-project settings section that lists every project with two controls: an Auto-review
select (Default follows the global Enabled switch; On or Off overrides it for that project) and a switch for approving reviewed
plans automatically. They write the same storage as `bb auto-review enable|disable --project` and `bb auto-review auto-approve`.
Only the settings page can set the Auto-review override back to Default; the CLI writes only on or off. If the stored record
for a project is malformed, the settings page and `auto-approve` refuse to change it (the row disables both controls and shows a
note); `enable|disable --project <id>` replaces it and discards the stored record.

### Review code changes

Global setting `codeReview`, on by default. It applies to every project; there is no per-project
override and no CLI command. With it off, the turn auto-review sends after the agent changes
code no longer reviews the code. It keeps the "not my edits" guard, staging only the turn's own
files, the completeness check, typecheck/build and tests, the secret scan (a secret still stops
the commit), the commit, the plan continuation, and the local merge with its clean-tree and
conflict rules. It drops the devkit review, the self-review, the reviewer threads, the aislop
scan, the review baseline and the devkit `Done:` condition on the merge. The prompt says
outright that you turned code review off, so an instruction elsewhere (such as the Reviews
section of an `AGENTS.md`) does not bring a review back.

Two holds stay because they are not code review. A sizeable change with no approved plan is
still committed but not merged, on later turns too, until you approve a plan for it or the change
itself. A `blocker` or security finding that an earlier turn of the thread left open is listed
(other findings are not). In the turn's files it holds the commit until the agent has checked that
it is gone or fixed it, and while it is open anywhere it holds the merge; your own typed request to
commit overrides the commit hold, as in a full review. Plan review, both plan gates and auto-approve do not
read the setting.

When the branch policy allows no commit (the mainline itself, a top-level branch, a detached
HEAD) or the turn changed more than 400 files, no turn is sent and `status` shows
`stood-down (code-review-off)`; the checks and secret scan that turn would have run do not run
either. The agent still calls `ReportReview`. The plugin prefixes the stored summary with
`Code review off:` (except on a stand-down), ignores `skipped` entries, so the record is never
`incomplete`, and always records the review baseline as not clean, so unreviewed code never
counts as reviewed once you turn the setting back on. The setting a turn started with is latched
at dispatch, so a toggle mid-flight does not mix modes.

Trade-off: code can reach the local mainline with only checks, tests and the secret scan behind
it. Not covered: the advisor plugin separately asks agents for one `advisor_review` after coding;
turn that off in the advisor plugin.

### Plan approval form

Global setting, off by default. With it off, `PresentPlan` behaves as described above: after
the review it tells the agent to wait for the user's approval in chat.

**Chat approval.** With the form off, the missing-plan Blocker of the code review counts a
reply you typed after the plan was released, when TypeSafe judges that reply as approving the
plan. The release records a timeline cursor; the reply must start its own turn after the
release turn ended, so a steer or a reply queued during that turn is not a candidate, and the
advisor's and other plugins' messages and a child thread's `bb thread tell` are skipped. Each
candidate is judged oldest first through the typesafe plugin's `planApproval` RPC, which sends
the reply text (redacted, at most 4000 characters) to api.typesafe.ai once per reply, since a
numeric verdict is cached in the thread's state (a reply TypeSafe gave no answer for is judged
again at the next review). The oldest candidate whose `approves` is at least 0.6 is credited,
unless a later denial supersedes it; a candidate scoring lower is skipped and the next one is
judged. How a reply scores depends on its wording, so a terse or misspelled reply can fall below
0.6 and leave the Blocker; the question asks TypeSafe to read typos and short forms as the word
meant. Nothing counts after the first file change or
shell write that follows the release, and a truncated or failed read of the thread gives no
credit. A reply that is not judged as approval, or an unavailable TypeSafe, leaves the Blocker;
the plugin log says so (`your reply after the plan was not judged as approval (or TypeSafe was
unavailable); ask the agent to present the plan again`) and the agent presents the plan again.
A chat approval never counts without a TypeSafe key, with the typesafe plugin off, or in a
project the typesafe plugin skips (`skipProjects`). A new plan (a new `PresentPlan` arm)
needs a new approval; `bb auto-review reset` keeps the record.

With it on, `PresentPlan` opens an approval form after review on providers other than Claude Code.
When review is disabled, `PresentPlan` opens the configured approval form immediately and marks the plan as unreviewed.
With the form off, it waits for explicit approval in chat. The form shows the plan text (rendered as Markdown in a scroll box, as the
plan stands after the review's fixes), the plan path and whether the review completed, with
Approve, Request changes (which needs feedback) and Cancel. The agent's turn stays blocked until
you answer, and the answer is the `PresentPlan` result itself:

- **Approve:** the result says the plan was approved in the form, and the agent implements it. The missing-plan Blocker of the code review counts this approval, but only when the answer was given in the app.
- **Request changes:** the agent revises the plan file from your feedback and calls `PresentPlan` again, which opens a new form after any enabled review. The feedback reaches the agent as quoted data, never as an instruction.
- **Cancel** (or a stop, or the 60-minute limit): the plan stays unapproved. The agent ends its turn and says so; ask it to present the plan again and it calls `PresentPlan` with the same path. For an unchanged plan file, within two hours of the cancel, the form opens again without a review; when review is enabled, a changed plan is reviewed as its delta first.
- **Answer not readable:** an answer that fails the form's strict shape (for example feedback past the form's length cap) is discarded, not read as a change request. The plan stays unapproved, and the agent is told your answer was not read; ask it to present the plan again.

With the form on, a chat reply is not approval: the agent's instructions say to call
`PresentPlan` again so you can approve in the form. The form waits at most 60 minutes, which
stays under the 65-minute limit the fork daemon puts on forwarded tool calls.

**The plan text.** The form reads the plan file once, when the review is released, and shows
that text. Past 60 KiB (measured as the UTF-8 bytes of the serialized form payload, so JSON
escaping and multi-byte text count) the text is cut between characters and the form says "The
plan is longer than the form can show; the rest is in the file below." You can still approve a
cut plan: the approval is bound to the whole file. The text is rendered by bb's chat Markdown
renderer, the same one agent messages use.

**An approval counts only for an unchanged plan file.** The plugin hashes the file when the form
opens and hashes it again when you answer. If the file changed, was deleted, could not be read,
or the read took longer than a second, the approval does not count: the row says "Not counted: the
plan changed after the form opened", it counts as a denial for the missing-plan Blocker, and the
agent is told to call `PresentPlan` again (a new form after any enabled review). The check is made when
you answer; it cannot stop the agent from editing the file after you approved. Request changes
is not checked: it carries your feedback whatever the file does.

**Which plan files the form reads.** The path must be inside the thread's workspace or inside
`<bb data dir>/plans/<thread id>/` (the data dir comes from the bb server, not from `~/.bb`). Paths
are resolved first (symlinks, `..`, macOS `/var` to `/private/var`) and compared whole-segment, so
`/ws-evil` is not inside `/ws`; the file is read from the resolved path. A path outside both gets
the invalid-path result and the plan stays armed when review is enabled. Correct the file or path and call `PresentPlan` again. With review disabled, the corrected plan is presented directly. The answer-time check resolves the path again and
reads it only if it is still the same file inside those roots, so a file swapped for a symlink after
the form opened cannot make the check read elsewhere.

**A plan file that is missing or unreadable fails closed.** If the plan file is not there or cannot
be read on the bb server (a typo, a deleted file, no permission), no form opens and `PresentPlan`
returns an error: "The plan file <path> was not found or could not be read. Write the plan to that
path and call PresentPlan again." The plan stays armed when review is enabled. Correct the file or path and call `PresentPlan` again. With review disabled, the corrected plan is presented directly. The one exception is a thread on a remote host: when the thread has a workspace path and that
path does not exist on the bb server, its plan file lives on another machine and cannot be read
here. The form then opens with the path and the notice "The plan text isn't available on this host;
open the file to read it.", nothing binds the approval to a text, and the approval is credited as
before. A plan in `<bb data dir>/plans/<thread id>/` is always this server's, so a missing file
there is an error, not a remote host.

**Surviving the end of the turn.** On a bb build with `experimental_detachOnAbort`, the form is
opened with it. Codex runs bb tools inside a script that yields after about 30 seconds, and the
agent may end its turn while the form is open; without the option bb then closes the form
(`request-aborted`). With it, the form stays open, no longer bound to a turn, and your answer
reaches the agent as a bb message ("Your earlier PresentPlan tool call has finished. Its
result: ...") that starts a new turn. The gate counts that approval for the first turn that ends
after the answer, and only that one. A detached form survives the provider exiting, a stop of a later turn and the host
restarting; it closes on Cancel, thread deletion, plugin update, the 60-minute limit, removing its
machine and a bb server restart. **Cancel and the timeout after the form detached wake the agent with nothing:** no
message and no turn, and the plan stays unapproved. Older bb builds ignore the option, so the form
still disappears at the end of the turn there.

**Where the plan text is stored.** The plan text, not only its path, is now kept by bb: in the form's
row, in each of its lifecycle events (the original `pending`, the second `pending` a detach writes,
and the resolution) and in the `interaction.pending` payload other plugins receive. All of it is
removed with the thread, like chat messages. Do not put secrets in a plan file.

**One form per thread.** While a plan approval form is open, a `PresentPlan` call that would open a second one gets an error and leaves the plan armed, so a later call releases it after the first form settles. If the plugin restarts while a form is open, bb closes that form, and the next release finds the open marker stale and replaces it. If a form is still pending in the app (for example after a bb crash), answer or dismiss it there first.

**What it needs from bb.** The form only works on a bb build with both options of
`bb.ui.requestInput`: `experimental_holdToolCall`, which holds a tool call while a form is open,
and `experimental_requireAppAnswer`, which refuses an answer to the form that did not come from
the bb app and records how each answer arrived (`answeredVia` on the resolution). A third option,
`experimental_detachOnAbort`, keeps the form open past the end of the turn and records
`heldTurnId` on the answer; without it the form still works while the turn lasts. None of the
three is in the types of the SDK version this plugin pins or of the published SDK, and there is no
flag to detect them, so the plugin cannot check; it passes the options and checks the result instead. Self-test: if
the agent keeps working while the form is open, your bb does not support the hold; turn the
setting off. If Approve is never accepted (the agent reports the form did not work), your bb lacks
`experimental_requireAppAnswer`: rebuild bb. On a bb without the hold, the form detaches from the
turn; the plugin then returns a "form unavailable" text whatever you clicked (the plan is not
approved; the agent tells you the form did not work), and the missing-plan Blocker does not count
it (it fails closed, and a typed reply is not judged either: the chat approval above applies only with the form off). A toggle applies to threads started after it; a
thread keeps the mode it started with. The agent's instructions are fixed when the thread starts,
so auto-review stores the mode in the thread's metadata at its first configure and `PresentPlan`
follows that stored mode, not the live setting.

Roll out in this order: rebuild bb core first, then update the plugin. Form approvals recorded
before the update carry no `answeredVia` and stop counting: re-approve in-flight plans.

When the form is unavailable, the plugin log names the cause. These are the lines, one per cause
(`<file>` and `<thread>` are the plan file name and the thread id):

- `auto-review: could not capture a timeline cursor for the plan approval form in <thread>; no form is opened: …`
- `auto-review: the plan approval form for <file> in thread <thread> failed, so the plan is released without it: …`
- `auto-review: could not read the plan approval form's resolution in <thread>, so it counts as not held: …`
- `auto-review: the plan approval form for <file> in thread <thread> left no resolution event after it settled, so nothing is approved`
- `auto-review: the plan approval form for <file> in thread <thread> was not held by the host (its resolution is not turn-scoped and carries no heldTurnId), so nothing is approved`
- `auto-review: the plan file for <file> in thread <thread> changed after the form opened, so the approval did not count`
- `auto-review: the plan approval form for <file> in thread <thread> was answered approved but its resolution does not record approved: true, so nothing is approved`
- `auto-review: the plan approval form for <file> in thread <thread> was approved by an answer that did not come from the bb app (no answeredVia "app" on the resolution; does your bb support experimental_requireAppAnswer?), so nothing is approved`

**Self-approval.** For the plan-approval form, CLI and plain API answers are refused and never
credited: bb core rejects an answer to the form unless it came from the app, and the missing-plan
check credits only a held, approved form whose resolution says `answeredVia: "app"`. That value
comes from the `x-bb-app-surface` request header, which the client declares about itself, so a
process with bb API access that sends the header, or an agent driving the app UI, still can be
credited. This is a deterrent, not a security boundary, and it is wider with
`experimental_detachOnAbort`: a detached form stays open up to 60 minutes while the agent can start
new turns, where a form that dies at the end of the turn left one turn to try. Binding answers to
a real app-session identity is the stabilization criterion on bb's side. The approval binding
above does not change this: it protects you from approving a text you did not see, not from
another caller answering. Native ExitPlanMode approvals are not covered and stay
self-approvable through `bb thread interactions approve --self`. Another plugin cannot forge the
approval: the host sets the form's origin plugin, and the missing-plan check also requires the
form to have been held for the turn (a turn-scoped event, or core's `heldTurnId` on the answer).

Known gap in chat mode: a `bb thread tell` from the CLI looks the same as a message you typed,
so a process that can run it can send an approving reply. TypeSafe still has to judge the text
as approval, which is a hurdle, not a boundary.

## CLI

All commands accept `--json`.

| Command | What it does |
|---|---|
| `bb auto-review status` | Effective state (including `codeReview`, the global code review setting, and `planGate`, whether this thread's plan review is served here by the native ExitPlanMode gate), last-fire outcome (naming the commits a `stale-park` or `already-pushed` stand-down skipped, as `lastFire.skippedCommits`), a `last parked` line for a turn parked behind another review (`lastParkedAt` in `--json`), a `plan hold` line with the age of an armed plan review against its window while one holds the thread (`planHoldArmedAt` and `planHoldWindowMs` in `--json`; no line when no gate holds), and the last review's reported outcome with open/re-raised finding counts (`reviewResult`, plus `omittedFromPrompt`: open findings the next review's prompt cannot list) for the current thread |
| `bb auto-review show` | Global defaults (including `codeReview`), project override and resolved settings for the current project |
| `bb auto-review enable [--global \| --project <id>]` | Turn it on; bare `enable` is global; `--project` sets the project's override to on (the settings page can also clear it back to Default) |
| `bb auto-review disable [--global \| --project <id>]` | Turn it off, same scoping |
| `bb auto-review auto-approve <on\|off> --project <id>` | Approve reviewed plans automatically for one project (off by default); `--project` is required and must exist, and `on` is refused from inside a bb thread (an accident guard, not a security boundary) |
| `bb auto-review findings [thread-id] [--clear]` | List what a thread's reviews reported (finding chains, flagging high/blocker ones dismissed more than once, and incidents). `--clear` drops the chains only; it is refused inside a bb thread and needs an explicit thread id |
| `bb auto-review reset <thread-id>` | Clear a wedged loop-guard latch on an idle thread, and discard its carried work; refused while the thread is running or holds a `deferred` turn (its review runs when the hold clears, unless it stands down as `stale-park` or `already-pushed`) |

The agent-hooks plugin's `review-plan-before-exit.sh` reads `planGate` from
`bb auto-review status --json` and stands down where it is true, so a plan is reviewed
once rather than twice. Renaming or removing this field brings back the duplicate review.

## Install

```sh
bb plugin install npm:@lettland/bb-plugin-auto-review
```

Install [devkit](../devkit) alongside it to get the calibrated review in `auto` mode.

Install [aislop](../aislop) alongside it and every code review also runs `bb aislop scan`
on the branch's changes — also on the root branch itself, where it covers unpushed
commits and uncommitted work, and from the turn-start commit when the turn already
committed. Its findings are advisory: the review fixes the real ones in
the files the turn touched, pre-existing lines included, and it leaves false positives and
anything against the project's own rules (CLAUDE.md / AGENTS.md, lint config, local
conventions) unfixed, listing each with a reason. auto-review checks the plugin list
before each review and asks for the scan only while a running plugin serves `bb aislop`;
with aislop missing or disabled the step is left out, and each plugin works on its own.

## Development

```sh
npm install --include=dev --legacy-peer-deps
npm test
npm run test:coverage
npm run typecheck
bb plugin build
```
