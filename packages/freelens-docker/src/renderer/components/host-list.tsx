import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { errorMessage, hostStatusColor } from "../format";
import { isHostKeyMismatch } from "../host-wizard";

import type { HostConfig, HostState } from "../../common/types";
import type { DockerStore } from "../store";

const { Icon, Menu, MenuItem, ConfirmDialog, Notifications } = Renderer.Component;

export interface HostListProps {
  store: DockerStore;
  onAdd: () => void;
  onEdit: (host: HostConfig) => void;
  /** Opens the connection test of a host refused for a changed host key. */
  onReview: (host: HostConfig) => void;
}

interface HostItemProps {
  host: HostConfig;
  state?: HostState;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onReview: () => void;
  onDelete: () => void;
}

const domId = (id: string) => `docker-host-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

function HostItem({ host, state, selected, onSelect, onEdit, onReview, onDelete }: HostItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const id = domId(host.id);
  const mismatch = isHostKeyMismatch(state);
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
          style={{ color: hostStatusColor(state?.status) }}
          tooltip={state?.error ?? state?.status ?? "connecting"}
        />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.name}</span>
        {mismatch && (
          <Icon
            material="key"
            small
            interactive
            tooltip="Revoir l'empreinte"
            onClick={(e) => {
              e.stopPropagation();
              onReview();
            }}
          />
        )}
        <small>{state ? `${state.running}/${state.total}` : ""}</small>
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
        {mismatch && <MenuItem onClick={onReview}>Revoir l'empreinte</MenuItem>}
        <MenuItem onClick={onDelete}>Supprimer</MenuItem>
      </Menu>
    </>
  );
}

export const HostList = observer(({ store, onAdd, onEdit, onReview }: HostListProps) => {
  const remove = (host: HostConfig) =>
    ConfirmDialog.open({
      message: `Supprimer l'hôte ${host.name} et sa clé ?`,
      labelOk: "Supprimer",
      ok: () => store.deleteHost(host.id).catch((e: unknown) => Notifications.error(errorMessage(e))),
    });

  return (
    <div
      style={{
        width: 260,
        flexShrink: 0,
        height: "100%",
        overflow: "auto",
        borderRight: "1px solid var(--borderFaintColor)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", padding: "var(--padding) calc(var(--padding) * 2)" }}>
        <h5 style={{ flex: 1, margin: 0 }}>Hôtes</h5>
        <Icon material="add" interactive tooltip="Ajouter un hôte" onClick={onAdd} />
      </div>
      {store.hosts.map((host) => (
        <HostItem
          key={host.id}
          host={host}
          state={store.states.get(host.id)}
          selected={store.selected === host.id}
          onSelect={() => store.select(host.id)}
          onEdit={() => onEdit(host)}
          onReview={() => onReview(host)}
          onDelete={() => remove(host)}
        />
      ))}
    </div>
  );
});
