import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { formatBytes, formatPercent, formatUptime, stateColor, stateLabel } from "../format";

import type { MouseEvent } from "react";

import type { PveResource } from "../../common/types";

const { Table, TableCell, TableHead, TableRow } = Renderer.Component;

export interface ResourceTableProps {
  resources: PveResource[];
  selectedId: string | null;
  onOpen: (r: PveResource) => void;
}

const TYPE_LABEL: Record<PveResource["type"], string> = { node: "Nœud", qemu: "VM", lxc: "CT", storage: "Stockage" };

export const ResourceTable = observer(({ resources, selectedId, onOpen }: ResourceTableProps) => (
  <Table selectable scrollable={false}>
    <TableHead>
      <TableCell>Type</TableCell>
      <TableCell>ID</TableCell>
      <TableCell style={{ flex: 2 }}>Nom</TableCell>
      <TableCell>Nœud</TableCell>
      <TableCell>État</TableCell>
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
        <TableRow key={r.id} selected={r.id === selectedId} onClick={open}>
          <TableCell>{TYPE_LABEL[r.type]}</TableCell>
          <TableCell>{r.vmid ?? ""}</TableCell>
          <TableCell style={{ flex: 2 }}>
            {r.name}
            {r.template ? " (modèle)" : ""}
          </TableCell>
          <TableCell>{r.node}</TableCell>
          <TableCell>
            <span style={{ color: stateColor(r.status) }}>{stateLabel(r.status)}</span>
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
