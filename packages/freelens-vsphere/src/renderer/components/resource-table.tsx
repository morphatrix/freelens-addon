import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { formatBytes, formatMhz, formatMiB, formatUptime, KIND_LABEL, objectState, usage } from "../format";
import { KIND_ICON } from "./inventory-tree";
import { StatusPill } from "./ui";
import styles from "./ui.module.scss";

import type { MouseEvent } from "react";

import type { VsObject } from "../../common/types";

const { Icon, Table, TableCell, TableHead, TableRow } = Renderer.Component;

export interface ResourceTableProps {
  objects: VsObject[];
  selectedId: string | null;
  locationOf: (id: string) => string;
  onOpen: (o: VsObject) => void;
}

const badge = {
  marginLeft: 6,
  padding: "0 6px",
  borderRadius: 8,
  fontSize: "smaller",
  border: "1px solid var(--borderFaintColor)",
  color: "var(--textColorSecondary)",
} as const;

/** Fixed width: the cell keeps its label whatever the room left beside the drawer. */
const STATE_CELL = { flex: "0 0 130px" } as const;

export const cpuText = (o: VsObject): string =>
  o.kind === "host"
    ? usage(formatMhz(o.cpuUsageMhz), o.cpuMhzTotal === undefined ? undefined : formatMhz(o.cpuMhzTotal))
    : o.kind === "vm"
      ? o.cpuUsageMhz === undefined
        ? "-"
        : formatMhz(o.cpuUsageMhz)
      : "-";

export const memText = (o: VsObject): string =>
  o.kind === "vm" || o.kind === "host"
    ? usage(formatMiB(o.memUsedMiB), o.memTotalMiB === undefined ? undefined : formatMiB(o.memTotalMiB))
    : "-";

export const storageText = (o: VsObject): string =>
  o.storageUsed === undefined && o.storageTotal === undefined
    ? "-"
    : usage(formatBytes(o.storageUsed), o.storageTotal === undefined ? undefined : formatBytes(o.storageTotal));

export const ResourceTable = observer(({ objects, selectedId, locationOf, onOpen }: ResourceTableProps) => (
  <Table selectable scrollable={false}>
    <TableHead>
      <TableCell>Type</TableCell>
      <TableCell style={{ flex: 2 }}>Nom</TableCell>
      <TableCell>Emplacement</TableCell>
      <TableCell style={STATE_CELL}>État</TableCell>
      <TableCell>CPU</TableCell>
      <TableCell>Mémoire</TableCell>
      <TableCell>Stockage</TableCell>
      <TableCell>Uptime</TableCell>
    </TableHead>
    {objects.map((o) => {
      // Freelens' Drawer closes on a window click that is not default-prevented.
      const open = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(o);
      };
      const state = objectState(o);
      return (
        <TableRow key={o.id} className={styles.denseRow} selected={o.id === selectedId} onClick={open}>
          <TableCell>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Icon material={KIND_ICON[o.kind] ?? "label"} size={14} />
              {KIND_LABEL[o.kind]}
            </span>
          </TableCell>
          <TableCell style={{ flex: 2 }}>
            {o.name}
            {o.template && <span style={badge}>modèle</span>}
          </TableCell>
          <TableCell>{locationOf(o.id) || "-"}</TableCell>
          <TableCell style={STATE_CELL}>
            <StatusPill label={state.label} color={state.color} />
          </TableCell>
          <TableCell>{cpuText(o)}</TableCell>
          <TableCell>{memText(o)}</TableCell>
          <TableCell>{storageText(o)}</TableCell>
          <TableCell>{formatUptime(o.uptimeSec)}</TableCell>
        </TableRow>
      );
    })}
  </Table>
));
