import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { formatBytes, formatPercent, formatUptime, stateColor, stateLabel } from "../format";
import { StatusPill } from "./ui";
import styles from "./ui.module.scss";

import type { MouseEvent } from "react";

import type { PveResource } from "../../common/types";

const { Icon, Table, TableCell, TableHead, TableRow } = Renderer.Component;

export interface ResourceTableProps {
  resources: PveResource[];
  selectedId: string | null;
  onOpen: (r: PveResource) => void;
}

export const TYPE_LABEL: Record<PveResource["type"], string> = {
  node: "Nœud",
  qemu: "VM",
  lxc: "CT",
  storage: "Stockage",
};

const TYPE_ICON: Record<PveResource["type"], string> = {
  node: "dns",
  qemu: "computer",
  lxc: "view_in_ar",
  storage: "storage",
};

/** Fixed width: the cell keeps its label whatever the room left beside the drawer. */
const STATE_CELL = { flex: "0 0 130px" } as const;

export const ResourceTable = observer(({ resources, selectedId, onOpen }: ResourceTableProps) => (
  <Table selectable scrollable={false}>
    <TableHead>
      <TableCell>Type</TableCell>
      <TableCell>ID</TableCell>
      <TableCell style={{ flex: 2 }}>Nom</TableCell>
      <TableCell>Nœud</TableCell>
      <TableCell style={STATE_CELL}>État</TableCell>
      <TableCell>CPU</TableCell>
      <TableCell>Mémoire</TableCell>
      <TableCell>Disque</TableCell>
      <TableCell>Uptime</TableCell>
    </TableHead>
    {resources.map((r) => {
      // Freelens' Drawer closes on a window click that is not default-prevented.
      const open = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(r);
      };
      return (
        <TableRow key={r.id} className={styles.denseRow} selected={r.id === selectedId} onClick={open}>
          <TableCell>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Icon material={TYPE_ICON[r.type]} size={14} />
              {TYPE_LABEL[r.type]}
            </span>
          </TableCell>
          <TableCell>{r.vmid ?? ""}</TableCell>
          <TableCell style={{ flex: 2 }}>
            {r.name}
            {r.template ? " (modèle)" : ""}
          </TableCell>
          <TableCell>{r.node}</TableCell>
          <TableCell style={STATE_CELL}>
            <StatusPill label={stateLabel(r.status)} color={stateColor(r.status)} />
          </TableCell>
          <TableCell>{formatPercent(r.cpu)}</TableCell>
          <TableCell>{r.maxmem ? `${formatBytes(r.mem)} / ${formatBytes(r.maxmem)}` : "-"}</TableCell>
          <TableCell>{r.maxdisk ? `${formatBytes(r.disk)} / ${formatBytes(r.maxdisk)}` : "-"}</TableCell>
          <TableCell>{formatUptime(r.uptime)}</TableCell>
        </TableRow>
      );
    })}
  </Table>
));
