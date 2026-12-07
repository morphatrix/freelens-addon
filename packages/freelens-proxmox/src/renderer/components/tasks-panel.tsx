import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { IPC } from "../../common/types";
import { errorMessage, formatTaskType } from "../format";
import { readLogPages } from "../task-log";

import type { PveTask, TaskLogLine, TaskStatus } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Table, TableCell, TableHead, TableRow } = Renderer.Component;

export interface TaskTarget {
  hostId: string;
  node: string;
  upid: string;
}

const mono = { fontFamily: "var(--font-monospace)" };
const POLL_MS = 1000;
const MAX_ERRORS = 5;

/** Log of a task: polls incrementally every second while it runs, then stops. */
export function TaskLog({ ipc, target }: { ipc: IpcLike; target: TaskTarget }) {
  const [lines, setLines] = useState<TaskLogLine[]>([]);
  const [status, setStatus] = useState<TaskStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [gaveUp, setGaveUp] = useState(false);
  const received = useRef(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    received.current = 0;
    setLines([]);
    setStatus(null);
    setError(null);
    setGaveUp(false);
    let errors = 0;
    const tick = async () => {
      let running = true;
      try {
        const st: TaskStatus = await ipc.invoke(IPC.taskStatus, target.hostId, target.node, target.upid);
        const { lines: more, next } = await readLogPages(
          (start) => ipc.invoke(IPC.taskLog, target.hostId, target.node, target.upid, start),
          received.current,
        );
        if (!live) return;
        if (more.length > 0) {
          received.current = next;
          setLines((cur) => [...cur, ...more]);
        }
        setStatus(st);
        errors = 0;
        setError(null);
        running = st.status === "running";
      } catch (e) {
        if (!live) return;
        setError(errorMessage(e));
        if (++errors >= MAX_ERRORS) {
          setGaveUp(true);
          return;
        }
      }
      if (live && running) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [ipc, target.hostId, target.node, target.upid, attempt]);

  const exit = status?.exitstatus;
  const exitColor = exit === undefined ? undefined : exit === "OK" ? "var(--colorSuccess)" : "var(--colorError)";
  return (
    <div>
      <pre style={{ ...mono, margin: 0, maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap" }}>
        {lines.map((l) => l.t).join("\n")}
      </pre>
      {status?.status === "running" && <div>En cours…</div>}
      {status?.status === "stopped" && <div style={{ color: exitColor }}>{status.exitstatus ?? "terminée"}</div>}
      {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
      {gaveUp && <Button outlined label="Réessayer" onClick={() => setAttempt((n) => n + 1)} />}
    </div>
  );
}

export interface TasksPanelProps {
  ipc: IpcLike;
  hostId: string;
  tasks: PveTask[];
  /** The task whose log is open. */
  active: TaskTarget | null;
  onOpen: (t: TaskTarget | null) => void;
}

export const TasksPanel = observer(({ ipc, hostId, tasks, active, onOpen }: TasksPanelProps) => (
  <div style={{ borderTop: "1px solid var(--borderFaintColor)", padding: "var(--padding) calc(var(--padding) * 2)" }}>
    <h5 style={{ margin: "0 0 8px" }}>Tâches</h5>
    <div style={{ display: "flex", gap: 16 }}>
      <div style={{ flex: 1, minWidth: 0, maxHeight: 260, overflow: "auto" }}>
        <Table selectable scrollable={false}>
          <TableHead>
            <TableCell>Début</TableCell>
            <TableCell style={{ flex: 2 }}>Type</TableCell>
            <TableCell>ID</TableCell>
            <TableCell>Nœud</TableCell>
            <TableCell>État</TableCell>
          </TableHead>
          {tasks.map((t) => (
            <TableRow
              key={t.upid}
              selected={active?.upid === t.upid}
              onClick={() => onOpen({ hostId, node: t.node, upid: t.upid })}
            >
              <TableCell>{new Date(t.starttime * 1000).toLocaleString("fr-FR")}</TableCell>
              <TableCell style={{ flex: 2 }}>{formatTaskType(t.type)}</TableCell>
              <TableCell>{t.id}</TableCell>
              <TableCell>{t.node}</TableCell>
              <TableCell>{t.status || "En cours"}</TableCell>
            </TableRow>
          ))}
        </Table>
      </div>
      {active && (
        <div style={{ flex: 1, minWidth: 0 }}>
          <TaskLog ipc={ipc} target={active} />
        </div>
      )}
    </div>
  </div>
));
