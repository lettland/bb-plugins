import { useCallback, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS,
  experimental_THREAD_INFO_SECTION_GROUPS,
  experimental_useSidebarThreads,
  experimental_useRpcQuery,
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSidebarThreadDraftIds,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status-dot";
import { BoardSkeleton, ToolbarSkeleton } from "@/components/triage/board-skeleton";
import { BoardToolbar, type TaskFilter } from "@/components/triage/board-toolbar";
import { TaskComposerDialog } from "@/components/triage/task-composer-dialog";
import { TriageHeaderActions } from "@/components/triage/header-actions";
import { ThreadTriageAction } from "@/components/triage/thread-triage-action";
import { TaskCard } from "@/components/triage/task-card";
import { TriageThreadsSection } from "@/components/triage/thread-context-section";
import { NewThreadContextOverlay } from "@/components/triage/new-thread-context";
import { mountNewThreadAnchors } from "@/lib/new-thread-context";
import {
  isTaskRunning,
  keepsFailedCardVisible,
  supportsTaskRead,
  stageTone,
} from "@/lib/triage-format";
import { claimTriageRefresh } from "@/lib/triage-mounts";
import { reminderContract } from "@/lib/reminder-contract";
import { patchTaskRead, patchTaskStage, useOpenTaskRequests, useTriage } from "@/lib/triage-store";
import { REMINDER_STAGE_ID, type NotificationLevel, type Stage, type Task } from "@/lib/triage-types";
import type { rpcContract } from "./server";
import "./app.css";

interface RealtimePayload {
  kind?: string;
  notification?: {
    taskNumber: number | null;
    action: string;
    taskTitle: string | null;
    title: string;
    body: string;
    level: NotificationLevel;
  };
}

/** Toast plus, when BB is in the background, a browser notification. */
function showNotification(payload: RealtimePayload["notification"]): void {
  if (!payload) return;
  const subject =
    payload.taskNumber === null
      ? payload.body
      : `#${payload.taskNumber}${payload.taskTitle ? ` · ${payload.taskTitle}` : ""}`;
  const options = { description: subject };
  if (payload.level === "attention") toast.error(payload.action, options);
  else if (payload.level === "success") toast.success(payload.action, options);
  else toast.info(payload.action, options);

  if (
    typeof Notification !== "undefined" &&
    Notification.permission === "granted" &&
    document.visibilityState !== "visible"
  ) {
    new Notification(payload.action, {
      body: subject,
      tag: `triage-${payload.taskNumber ?? "general"}`,
    });
  }
}

const NO_DRAFTS: ReadonlySet<string> = new Set();
let warnedAboutDrafts = false;

/**
 * Ids of the top-level threads that have an unsent draft on this client. A draft
 * on a sub-thread counts for its top-level thread, found through the sidebar's
 * parentThreadId. Only ids are read: draft text is never read, stored or sent.
 * A host without these hooks, or one where they throw, shows no drafts; both
 * hooks run on every render in this order so the hook order stays stable.
 */
function useDraftRootIds(): ReadonlySet<string> {
  try {
    const draftIds = useSidebarThreadDraftIds();
    const sidebar = experimental_useSidebarThreads();
    const parents = new Map(sidebar.threads.map((thread) => [thread.id, thread.parentThreadId]));
    const roots = new Set<string>();
    for (const draftId of draftIds) {
      const seen = new Set([draftId]);
      let current = draftId;
      for (let parent = parents.get(current); parent && !seen.has(parent); parent = parents.get(current)) {
        seen.add(parent);
        current = parent;
      }
      roots.add(current);
    }
    return roots;
  } catch (error) {
    if (!warnedAboutDrafts) {
      warnedAboutDrafts = true;
      console.warn("Triage could not read sidebar drafts; the board shows none.", error);
    }
    return NO_DRAFTS;
  }
}

/**
 * A card with an unsent draft shows in To Do when the board would otherwise hide it.
 * Unsettled failed cards in In Progress, Human Review or custom stages remain in their stored column.
 */
function isDraftedCard(task: Task, draftRoots: ReadonlySet<string>, stages: readonly Stage[]): boolean {
  return (
    task.stageId !== REMINDER_STAGE_ID &&
    task.threadId !== null &&
    draftRoots.has(task.threadId) &&
    !isTaskRunning(task) &&
    (task.settledAt !== null || (task.runState === "failed" && !keepsFailedCardVisible(task, stages)))
  );
}

function matchesFilter(task: Task, filter: TaskFilter, drafted: boolean, stages: readonly Stage[]): boolean {
  if (task.runState === "failed" && !drafted && task.stageId !== REMINDER_STAGE_ID && !keepsFailedCardVisible(task, stages)) return false;
  const open = drafted || task.settledAt === null;
  switch (filter) {
    case "live":
      return (open || task.stageId === REMINDER_STAGE_ID) && isTaskRunning(task);
    case "unread":
      return open && supportsTaskRead(task) && task.readAt === null;
    case "settled":
      return !open;
    default:
      return open || task.stageId === REMINDER_STAGE_ID;
  }
}

function TriageBoard() {
  const { snapshot, error, loading, rpc, refresh } = useTriage();
  const stages = snapshot?.stages ?? [];
  const { projectId: routeProjectId } = useBbContext();
  const navigate = useBbNavigate();
  const [projectFilter, setProjectFilter] = useState("all");
  const [machineFilter, setMachineFilter] = useState("all");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [draggedNumber, setDraggedNumber] = useState<number | null>(null);
  const [dropStageId, setDropStageId] = useState<string | null>(null);
  const [editingNumber, setEditingNumber] = useState<number | null>(null);
  const draftRoots = useDraftRootIds();

  useRealtime("triage", (payload) => {
    showNotification((payload as RealtimePayload).notification);
    // The thread action hears the same signal; only one of them needs to fetch.
    if (claimTriageRefresh(payload)) void refresh();
  });

  const openTask = useCallback(
    (taskNumber: number) => {
      const task = snapshot?.tasks.find((item) => item.number === taskNumber);
      if (!task) return;
      if (supportsTaskRead(task) && task.readAt === null) {
        patchTaskRead(task.number, true);
        void rpc.call("setTaskRead", { number: task.number, read: true }).then(refresh, refresh);
      }
      if (task.threadId) navigate.toThread(task.threadId);
      else setEditingNumber(task.number);
    },
    [navigate, refresh, rpc, snapshot],
  );

  // Notification rows ask to open a card by number. Existing threads win;
  // cards without one fall back to the shared editor.
  useOpenTaskRequests(openTask);

  /** Cards inside the current project and machine scope, before the lens. */
  const scopedTasks = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.tasks.filter(
      (task) =>
        (projectFilter === "all" || task.projectId === projectFilter) &&
        (machineFilter === "all" ||
          (task.machineId ?? snapshot.projects.find((project) => project.id === task.projectId)?.defaultMachineId) === machineFilter),
    );
  }, [machineFilter, projectFilter, snapshot]);

  const counts = useMemo(
    () => {
      const countOf = (filter: TaskFilter) =>
        scopedTasks.filter((task) => matchesFilter(task, filter, isDraftedCard(task, draftRoots, stages), stages)).length;
      return { all: countOf("all"), live: countOf("live"), unread: countOf("unread"), settled: countOf("settled") };
    },
    [draftRoots, scopedTasks, stages],
  );

  const visibleTasks = useMemo(
    () => scopedTasks.filter((task) => matchesFilter(task, taskFilter, isDraftedCard(task, draftRoots, stages), stages)),
    [draftRoots, scopedTasks, stages, taskFilter],
  );

  const taskAction = async (operation: () => Promise<unknown>, message: string) => {
    try {
      await operation();
      toast.success(message);
      await refresh();
    } catch (actionError) {
      toast.error(actionError instanceof Error ? actionError.message : String(actionError));
    }
  };

  /**
   * A drafted card shows in To Do while its stored stage says otherwise, so a move
   * to another column always writes, even to the stored stage, and also reopens a
   * settled card unless it moves to Reminder; a move to To Do changes nothing the
   * user can see. A failed drafted card can move to Completed or Reminder; other
   * moves are refused while the draft remains.
   */
  const move = async (task: Task, stageId: string, drafted = false, intakeId = "") => {
    if (drafted ? stageId === intakeId : task.stageId === stageId) return;
    if (stageId === REMINDER_STAGE_ID && !task.threadId) {
      toast.error("Only unarchived threads can move to Reminder");
      return;
    }
    if (drafted && stageId !== REMINDER_STAGE_ID && task.runState === "failed" && snapshot?.stages.find((stage) => stage.id === stageId)?.systemRole !== "done") {
      toast.error("Send or clear the draft before moving this failed card to that column.");
      return;
    }
    patchTaskStage(task.number, stageId);
    try {
      await rpc.call("moveTask", { number: task.number, stageId });
      if (drafted && stageId !== REMINDER_STAGE_ID && task.settledAt !== null) await rpc.call("setTaskSettled", { number: task.number, settled: false });
      await refresh();
    } catch (moveError) {
      toast.error(moveError instanceof Error ? moveError.message : String(moveError));
      await refresh();
    }
  };

  if (!snapshot && loading) {
    return (
      <div className="triage-shell">
        <ToolbarSkeleton />
        <div className="triage-board-viewport">
          <BoardSkeleton />
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="triage-error">
        <Icon name="AlertTriangle" className="size-6 text-destructive" aria-hidden="true" />
        <div>
          <p className="font-semibold">Triage could not load</p>
          <p className="mt-1 text-sm text-muted-foreground">{error}</p>
        </div>
        <Button variant="outline" onClick={() => void refresh()}>
          Try again
        </Button>
      </div>
    );
  }

  const editingTask = snapshot.tasks.find((task) => task.number === editingNumber) ?? null;
  const defaultProjectId = projectFilter !== "all" ? projectFilter : routeProjectId;
  // The server always keeps an intake stage.
  const intakeId = snapshot.stages.find((stage) => stage.systemRole === "intake")!.id;
  const draftedTask = (task: Task) => isDraftedCard(task, draftRoots, stages);

  return (
    <div className="triage-shell">
      <BoardToolbar
        projects={snapshot.projects}
        machines={snapshot.machines}
        stages={snapshot.stages}
        projectFilter={projectFilter}
        machineFilter={machineFilter}
        taskFilter={taskFilter}
        counts={counts}
        defaultProjectId={defaultProjectId}
        rpc={rpc}
        onProjectFilterChange={(value) => {
          setProjectFilter(value);
          const defaultMachineId = snapshot.projects.find((project) => project.id === value)?.defaultMachineId;
          setMachineFilter(defaultMachineId && snapshot.machines.some((machine) => machine.id === defaultMachineId) ? defaultMachineId : "all");
        }}
        onMachineFilterChange={setMachineFilter}
        onTaskFilterChange={setTaskFilter}
        onCreated={refresh}
      />

      <div className="triage-board-viewport">
        <div className="triage-board">
          {snapshot.stages.map((stage) => {
            const cards = visibleTasks.filter((task) => (draftedTask(task) ? intakeId : task.stageId) === stage.id);
            const dragging = draggedNumber !== null;
            return (
              <section
                key={stage.id}
                className="triage-column"
                data-dropping={dropStageId === stage.id ? "" : undefined}
                onDragOver={(event) => {
                  if (!dragging) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropStageId !== stage.id) setDropStageId(stage.id);
                }}
                onDragLeave={(event) => {
                  // Ignore the events fired while crossing this column's children.
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropStageId((current) => (current === stage.id ? null : current));
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const task = scopedTasks.find((item) => item.number === draggedNumber);
                  setDraggedNumber(null);
                  setDropStageId(null);
                  if (task) void move(task, stage.id, draftedTask(task), intakeId);
                }}
              >
                <header className="triage-column-header">
                  <StatusDot tone={stageTone(stage)} size="sm" />
                  <h2 className="triage-column-name">{stage.name}</h2>
                  <span className="triage-column-count tabular-nums">{cards.length}</span>
                </header>
                <div className="triage-column-scroll">
                  {cards.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      stages={snapshot.stages}
                      showMachine={snapshot.machines.length > 1}
                      onOpen={() => openTask(task.number)}
                      onToggleSidebar={() => void taskAction(
                        () => rpc.call("setThreadSidebar", { number: task.number, visible: !task.sidebarVisible }),
                        task.sidebarVisible ? "Session hidden from sidebar" : "Session shown in sidebar",
                      )}
                      onMove={(stageId) => void move(task, stageId, draftedTask(task), intakeId)}
                      onRun={() =>
                        void taskAction(
                          () => rpc.call("runTask", { number: task.number }),
                          `Started Triage #${task.number}`,
                        )
                      }
                      onStop={() =>
                        void taskAction(
                          () => rpc.call("stopTask", { number: task.number }),
                          `Stopped Triage #${task.number}`,
                        )
                      }
                      onSetSettled={(settled) =>
                        void taskAction(
                          () => rpc.call("setTaskSettled", { number: task.number, settled }),
                          settled ? `Settled Triage #${task.number}` : `Reopened Triage #${task.number}`,
                        )
                      }
                      onRemoveReminder={() => void taskAction(
                        () => rpc.call("removeThreadReminder", { threadId: task.threadId! }),
                        "Removed Reminder",
                      )}
                      onSetRead={(read) => {
                        patchTaskRead(task.number, read);
                        void rpc.call("setTaskRead", { number: task.number, read }).then(refresh, refresh);
                      }}
                      onDelete={() =>
                        void taskAction(
                          () => rpc.call("deleteTask", { number: task.number }),
                          `Deleted Triage #${task.number}`,
                        )
                      }
                      onDragStart={() => setDraggedNumber(task.number)}
                      onDragEnd={() => {
                        setDraggedNumber(null);
                        setDropStageId(null);
                      }}
                    />
                  ))}
                  {cards.length === 0 ? (
                    <p className="triage-column-empty" data-dragging={dragging ? "" : undefined}>
                      {dragging
                        ? `Drop in ${stage.name}`
                        : taskFilter === "all"
                          ? "No cards yet"
                          : "Nothing matches this filter"}
                    </p>
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      <TaskComposerDialog
        mode="edit"
        task={editingTask}
        stages={snapshot.stages}
        rpc={rpc}
        open={editingTask !== null}
        onOpenChange={(next) => {
          // v8 ignore else -- @preserve the edit-mode composer has no open trigger (app.tsx:318 open={editingTask !== null}), so Radix only reports closes and onOpenChange(true) can never fire.
          if (!next) setEditingNumber(null);
        }}
        onSaved={refresh}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadAction({
    id: "mark-reminder",
    title: "Mark as Reminder",
    icon: "Bell",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: () => ({
      rpc: useRpc<typeof rpcContract>(),
      reminderQuery: experimental_useRpcQuery({ contract: reminderContract, method: "reminderThreadIds", input: null }),
    }),
    item: ({ thread, data }) => {
      const { data: reminderThreadIds, error, isFetching, refetch } = data.reminderQuery;
      if (thread.archivedAt !== null || !reminderThreadIds || error || isFetching) return null;
      const reminder = reminderThreadIds.includes(thread.id);
      return {
        label: reminder ? "Remove Reminder" : "Mark as Reminder",
        icon: "Bell",
        async run() {
          try {
            await data.rpc.call(reminder ? "removeThreadReminder" : "markThreadReminder", { threadId: thread.id });
            await refetch();
            toast.success(reminder ? "Removed Reminder" : "Marked as Reminder");
          } catch (error) {
            toast.error(error instanceof Error ? error.message : reminder ? "Could not remove the reminder" : "Could not mark the thread as a reminder");
          }
        },
      };
    },
  });
  app.slots.experimental_threadHeaderAction({
    id: "triage-thread-action",
    title: "Triage",
    component: ThreadTriageAction,
  });
  app.contentScripts.register({ id: "triage-new-thread-context", mount: ({ signal }) => mountNewThreadAnchors(signal) });
  app.slots.experimental_appOverlay({ id: "triage-new-thread-overlay", component: NewThreadContextOverlay });
  app.slots.experimental_threadContextCardSection({
    id: "triage-threads",
    title: "Triage",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 20,
    component: TriageThreadsSection,
  });
  app.slots.navPanel({
    id: "triage-board",
    title: "Triage",
    icon: "ListTodo",
    path: "triage",
    component: TriageBoard,
    headerContent: TriageHeaderActions,
  });
});
