import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { formatMemory, formatPorts, stateColor, uptimeOf } from "../format";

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
}

const mono = { fontFamily: "var(--font-monospace)" };

export const ContainersTable = observer(
  ({ containers, stats, busy, onOpenDetail, onAction, onExec }: ContainersTableProps) => (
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
        const act = (action: ContainerAction) => (e: MouseEvent) => {
          e.stopPropagation();
          onAction(c, action);
        };
        return (
          <TableRow key={c.id} onClick={() => onOpenDetail(c)}>
            <TableCell style={{ flex: 2 }}>{c.name}</TableCell>
            <TableCell style={{ flex: 2, ...mono }}>{c.image}</TableCell>
            <TableCell>
              <span style={{ color: stateColor(c.state) }}>{c.state}</span>
            </TableCell>
            <TableCell>{uptimeOf(c)}</TableCell>
            <TableCell>{running && s ? `${s.cpuPercent.toFixed(1)} %` : ""}</TableCell>
            <TableCell>{running && s ? formatMemory(s.memBytes) : ""}</TableCell>
            <TableCell style={{ flex: 2, ...mono }}>{formatPorts(c.ports)}</TableCell>
            <TableCell>
              {busy.has(c.id) ? (
                <Spinner />
              ) : running ? (
                <>
                  <Icon material="stop" interactive tooltip="Stop" onClick={act("stop")} />
                  <Icon material="restart_alt" interactive tooltip="Restart" onClick={act("restart")} />
                  <Icon
                    material="terminal"
                    interactive
                    tooltip="Exec"
                    onClick={(e: MouseEvent) => {
                      e.stopPropagation();
                      onExec(c);
                    }}
                  />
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
