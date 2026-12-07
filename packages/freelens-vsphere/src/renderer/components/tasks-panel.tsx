import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { IPC } from "../../common/types";
import { formatDate, formatTaskName, formatTaskState, taskStateColor, uiError } from "../format";
import { ConsolePanel } from "./console-panel";
import { TransfersPanel } from "./transfers-panel";

import type { VsEvent, VsTask } from "../../common/types";
import type { IpcLike, VsphereStore } from "../store";

const { Button, DrawerItem, Icon, Spinner, Tab, Table, TableCell, TableHead, TableRow, Tabs } = Renderer.Component;

const POLL_MS = 1000;
const MAX_ERRORS = 5;
const EVENTS_POLL_MS = 30_000;

const EVENT_COLOR: Record<VsEvent["kind"], string | undefined> = {
  info: undefined,
  warning: "var(--colorWarning)",
  error: "var(--colorError)",
};

/** Events of the vCenter (entityId null) or of one object: read on open, every 30 s, and on demand. */
export function EventList({ ipc, hostId, entityId }: { ipc: IpcLike; hostId: string; entityId: string | null }) {
  const [events, setEvents] = useState<VsEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const list: VsEvent[] = await ipc.invoke(IPC.events, hostId, entityId);
        if (!live) return;
        setEvents(list);
        setError(null);
      } catch (e) {
        if (!live) return;
        setError(uiError(e));
      }
      if (live) timer = setTimeout(() => void load(), EVENTS_POLL_MS);
    };
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [ipc, hostId, entityId, attempt]);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Icon material="refresh" interactive tooltip="Rafraîchir" onClick={() => setAttempt((n) => n + 1)} />
      </div>
      {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
      {events === null && error === null && <Spinner />}
      {events?.length === 0 && <div style={{ color: "var(--textColorSecondary)" }}>Aucun événement</div>}
      {events && events.length > 0 && (
        <Table scrollable={false}>
          <TableHead>
            <TableCell>Date</TableCell>
            <TableCell>Utilisateur</TableCell>
            <TableCell style={{ flex: 3 }}>Message</TableCell>
          </TableHead>
          {events.map((ev) => (
            <TableRow key={ev.key}>
              <TableCell>{formatDate(ev.created)}</TableCell>
              <TableCell>{ev.user ?? "-"}</TableCell>
              <TableCell style={{ flex: 3, color: EVENT_COLOR[ev.kind], whiteSpace: "normal" }}>{ev.message}</TableCell>
            </TableRow>
          ))}
        </Table>
      )}
    </div>
  );
}

const finished = (t: VsTask) => t.state === "success" || t.state === "error";

/** Detail of a task: read every second while it is queued or running, then stops. */
export function TaskDetail({
  ipc,
  hostId,
  taskKey,
  onUpdate,
}: {
  ipc: IpcLike;
  hostId: string;
  taskKey: string;
  onUpdate: (t: VsTask) => void;
}) {
  const [task, setTask] = useState<VsTask | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let errors = 0;
    setTask(null);
    setError(null);
    setGaveUp(false);
    const tick = async () => {
      let again = true;
      try {
        const t: VsTask = await ipc.invoke(IPC.taskInfo, hostId, taskKey);
        if (!live) return;
        setTask(t);
        onUpdate(t);
        setError(null);
        errors = 0;
        again = !finished(t);
      } catch (e) {
        if (!live) return;
        setError(uiError(e));
        if (++errors >= MAX_ERRORS) {
          setGaveUp(true);
          return;
        }
      }
      if (live && again) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [ipc, hostId, taskKey, attempt]);

  return (
    <div>
      {task === null && error === null && <Spinner />}
      {task && (
        <>
          <DrawerItem name="Tâche">{formatTaskName(task.descriptionId)}</DrawerItem>
          <DrawerItem name="Objet">{task.entityName ?? task.entityId ?? "-"}</DrawerItem>
          <DrawerItem name="Utilisateur">{task.user ?? "-"}</DrawerItem>
          <DrawerItem name="État">
            <span style={{ color: taskStateColor(task.state) }}>{formatTaskState(task)}</span>
          </DrawerItem>
          <DrawerItem name="En file">{formatDate(task.queued)}</DrawerItem>
          <DrawerItem name="Début">{formatDate(task.started)}</DrawerItem>
          <DrawerItem name="Fin">{formatDate(task.completed)}</DrawerItem>
          {task.error !== undefined && (
            <div style={{ color: "var(--colorError)", marginTop: 8 }}>Erreur : {task.error}</div>
          )}
        </>
      )}
      {error !== null && <div style={{ color: "var(--colorError)" }}>{error}</div>}
      {gaveUp && <Button outlined label="Réessayer" onClick={() => setAttempt((n) => n + 1)} />}
    </div>
  );
}

export interface TasksPanelProps {
  ipc: IpcLike;
  /** Holds the active tab and the console tabs, which belong to every vCenter. */
  store: VsphereStore;
  hostId: string;
  tasks: VsTask[];
  /** Key of the task whose detail is open. */
  active: string | null;
  onOpen: (key: string | null) => void;
  onUpdate: (t: VsTask) => void;
}

/** Bottom panel: recent tasks and events of the selected vCenter, then one closable tab per console. */
export const TasksPanel = observer(({ ipc, store, hostId, tasks, active, onOpen, onUpdate }: TasksPanelProps) => {
  const consoles = store.consoleTabs;
  const tab = store.panelTab === "events" || consoles.some((t) => t.key === store.panelTab) ? store.panelTab : "tasks";
  return (
    <div
      style={{ borderTop: "1px solid var(--borderFaintColor)", padding: "0 calc(var(--padding) * 2) var(--padding)" }}
    >
      <Tabs<string> value={tab} onChange={(v) => store.setPanelTab(v)}>
        <Tab value="tasks" label="Tâches récentes" />
        <Tab value="events" label="Événements" />
        {consoles.map((t) => (
          <Tab
            key={t.key}
            value={t.key}
            label={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {t.title}
                <Icon
                  material="close"
                  small
                  interactive
                  tooltip="Fermer"
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    store.closeConsole(t.key);
                  }}
                />
              </span>
            }
          />
        ))}
      </Tabs>
      {tab === "tasks" && (
        <div style={{ display: "flex", gap: 16, marginTop: 8 }}>
          <div style={{ flex: 2, minWidth: 0, maxHeight: 260, overflow: "auto" }}>
            {tasks.length === 0 && <div style={{ color: "var(--textColorSecondary)" }}>Aucune tâche récente</div>}
            {tasks.length > 0 && (
              <Table selectable scrollable={false}>
                <TableHead>
                  <TableCell style={{ flex: 2 }}>Tâche</TableCell>
                  <TableCell style={{ flex: 2 }}>Objet</TableCell>
                  <TableCell>Utilisateur</TableCell>
                  <TableCell>Début</TableCell>
                  <TableCell>État</TableCell>
                </TableHead>
                {tasks.map((t) => (
                  <TableRow
                    key={t.key}
                    selected={active === t.key}
                    onClick={() => onOpen(active === t.key ? null : t.key)}
                  >
                    <TableCell style={{ flex: 2 }}>{formatTaskName(t.descriptionId)}</TableCell>
                    <TableCell style={{ flex: 2 }}>{t.entityName ?? t.entityId ?? "-"}</TableCell>
                    <TableCell>{t.user ?? "-"}</TableCell>
                    <TableCell>{formatDate(t.started ?? t.queued)}</TableCell>
                    <TableCell>
                      <span style={{ color: taskStateColor(t.state) }}>{formatTaskState(t)}</span>
                    </TableCell>
                  </TableRow>
                ))}
              </Table>
            )}
          </div>
          {active !== null && (
            <div style={{ flex: 1, minWidth: 0, maxHeight: 260, overflow: "auto" }}>
              <TaskDetail key={active} ipc={ipc} hostId={hostId} taskKey={active} onUpdate={onUpdate} />
            </div>
          )}
        </div>
      )}
      {tab === "events" && (
        <div style={{ maxHeight: 260, overflow: "auto", marginTop: 8 }}>
          <EventList ipc={ipc} hostId={hostId} entityId={null} />
        </div>
      )}
      <TransfersPanel ipc={ipc} />
      <ConsolePanel
        ipc={ipc}
        tabs={consoles}
        activeKey={tab}
        onEnd={(key, reason) => store.consoleEnded(key, reason)}
        onDetached={(key) => store.closeConsole(key)}
      />
    </div>
  );
});
