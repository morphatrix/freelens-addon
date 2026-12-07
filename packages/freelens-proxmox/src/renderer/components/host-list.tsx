import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { hostStatusColor, uiError } from "../format";

import type { HostConfig, HostState } from "../../common/types";
import type { ProxmoxStore } from "../store";

const { Icon, Menu, MenuItem, ConfirmDialog, Notifications } = Renderer.Component;

export interface HostListProps {
  store: ProxmoxStore;
  onAdd: () => void;
  onEdit: (host: HostConfig) => void;
}

interface HostItemProps {
  host: HostConfig;
  state?: HostState;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

const domId = (id: string) => `proxmox-host-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** Discreet suffix shown while a fallback node answers in place of the entered one. */
export function ViaNode({ via }: { via?: string }) {
  if (!via) return null;
  return <span style={{ fontSize: "0.85em", opacity: 0.8, whiteSpace: "nowrap" }}>{`· via ${via}`}</span>;
}

function HostItem({ host, state, selected, onSelect, onEdit, onDelete }: HostItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const id = domId(host.id);
  // A certificate change seen on another node: the host serves, but the user must know.
  const warned = state?.status === "up" && !!state.warning;
  return (
    <>
      <div
        id={id}
        onClick={onSelect}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "var(--padding) calc(var(--padding) * 2)",
          cursor: "pointer",
          background: selected ? "var(--blue)" : undefined,
          color: selected ? "var(--textColorAccent)" : undefined,
        }}
      >
        <Icon
          material="circle"
          size={10}
          style={{ color: warned ? "var(--colorWarning)" : hostStatusColor(state?.status) }}
          tooltip={state?.error ?? (warned ? state.warning : undefined) ?? state?.status ?? "connecting"}
        />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.name}</span>
        <ViaNode via={state?.via} />
      </div>
      <Menu
        usePortal
        htmlFor={id}
        toggleEvent="contextmenu"
        isOpen={menuOpen}
        open={() => setMenuOpen(true)}
        close={() => setMenuOpen(false)}
      >
        <MenuItem onClick={onEdit}>Modifier</MenuItem>
        <MenuItem onClick={onDelete}>Supprimer</MenuItem>
      </Menu>
    </>
  );
}

export const HostList = observer(({ store, onAdd, onEdit }: HostListProps) => {
  const remove = (host: HostConfig) =>
    ConfirmDialog.open({
      message: `Supprimer l'hôte ${host.name} et son secret ?`,
      labelOk: "Supprimer",
      labelCancel: "Annuler",
      ok: () => store.deleteHost(host.id).catch((e: unknown) => Notifications.error(uiError(e))),
    });

  return (
    <div
      style={{
        width: 240,
        flexShrink: 0,
        height: "100%",
        overflow: "auto",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", padding: "var(--padding) calc(var(--padding) * 2)" }}>
        <h5 style={{ flex: 1, margin: 0 }}>Hôtes</h5>
        <Icon material="add" interactive tooltip="Ajouter" onClick={onAdd} />
      </div>
      {store.hosts.map((host) => (
        <HostItem
          key={host.id}
          host={host}
          state={store.states.get(host.id)}
          selected={store.selectedHostId === host.id}
          onSelect={() => store.select(host.id)}
          onEdit={() => onEdit(host)}
          onDelete={() => remove(host)}
        />
      ))}
    </div>
  );
});
