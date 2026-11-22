import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { formatMemory, portsCell, stateColor, uptimeOf } from "../format";

import type { MouseEvent } from "react";

import type { ContainerAction, ContainerStats, ContainerSummary } from "../../common/types";

const { Icon, Spinner, Table, TableCell, TableHead, TableRow } = Renderer.Component;

export interface ContainersTableProps {
  containers: ContainerSummary[];
  stats?: Map<string, ContainerStats>;
  /** Ids of the containers with an action in progress. */
  busy: ReadonlySet<string>;
  onOpenDetail: (container: ContainerSummary) => void;
  onAction: (container: ContainerSummary, action: ContainerAction) => void;
  onExec: (container: ContainerSummary) => void;
  /** Opens the detail on its Logs tab. */
  onLogs: (container: ContainerSummary) => void;
}

const mono = { fontFamily: "var(--font-monospace)" };

/** An icon's click runs its action only: the row under it must not open the detail. */
const only = (run: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  run();
};

export const ContainersTable = observer(
  ({ containers, stats, busy, onOpenDetail, onAction, onExec, onLogs }: ContainersTableProps) => (
    <Table selectable scrollable={false}>
      <TableHead>
        <TableCell style={{ flex: 2 }}>Nom</TableCell>
        <TableCell style={{ flex: 2 }}>Image</TableCell>
        <TableCell>État</TableCell>
        <TableCell>Uptime</TableCell>
        <TableCell>CPU</TableCell>
        <TableCell>Mémoire</TableCell>
        <TableCell style={{ flex: 2 }}>Ports</TableCell>
        <TableCell>Actions</TableCell>
      </TableHead>
      {containers.map((c) => {
        const s = stats?.get(c.id);
        const running = c.state === "running";
        const act = (action: ContainerAction) => only(() => onAction(c, action));
        // Freelens' Drawer closes on a window click outside it that is not default-prevented,
        // and the click that opens it is one: without this, it closed at once. Stopped as well,
        // so the click never reaches window listeners.
        const open = (e: MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenDetail(c);
        };
        return (
          <TableRow key={c.id} onClick={open}>
            <TableCell style={{ flex: 2 }}>{c.name}</TableCell>
            <TableCell style={{ flex: 2, ...mono }}>{c.image}</TableCell>
            <TableCell>
              <span style={{ color: stateColor(c.state) }}>{c.state}</span>
            </TableCell>
            <TableCell>{uptimeOf(c)}</TableCell>
            <TableCell>{running && s ? `${s.cpuPercent.toFixed(1)} %` : ""}</TableCell>
            <TableCell>{running && s ? formatMemory(s.memBytes) : ""}</TableCell>
            <TableCell style={{ flex: 2, ...mono }}>{portsCell(c)}</TableCell>
            <TableCell>
              <Icon material="subject" interactive tooltip="Logs" onClick={only(() => onLogs(c))} />
              {busy.has(c.id) ? (
                <Spinner />
              ) : running ? (
                <>
                  <Icon material="stop" interactive tooltip="Stop" onClick={act("stop")} />
                  <Icon material="restart_alt" interactive tooltip="Restart" onClick={act("restart")} />
                  <Icon material="terminal" interactive tooltip="Exec" onClick={only(() => onExec(c))} />
                </>
              ) : (
                <Icon material="play_arrow" interactive tooltip="Start" onClick={act("start")} />
              )}
            </TableCell>
          </TableRow>
        );
      })}
    </Table>
  ),
);
