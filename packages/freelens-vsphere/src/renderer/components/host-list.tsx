import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useState } from "react";
import { hostStatusColor, hostStatusLabel, uiError } from "../format";

import type { HostConfig, HostState } from "../../common/types";
import type { VsphereStore } from "../store";

const { Icon, Menu, MenuItem, ConfirmDialog, Notifications } = Renderer.Component;

export interface HostListProps {
  store: VsphereStore;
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

const domId = (id: string) => `vsphere-host-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

function HostItem({ host, state, selected, onSelect, onEdit, onDelete }: HostItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const id = domId(host.id);
  const auth = state?.status === "auth";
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
          tooltip={uiError(state?.error ?? hostStatusLabel(state))}
        />
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{host.name}</span>
        {auth && (
          <span style={{ color: "var(--colorError)", fontSize: "smaller", whiteSpace: "nowrap" }}>
            {hostStatusLabel(state)}
          </span>
        )}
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
      message: `Supprimer le vCenter ${host.name} et son mot de passe ?`,
      labelOk: "Supprimer",
      labelCancel: "Annuler",
      ok: () => store.deleteHost(host.id).catch((e: unknown) => Notifications.error(uiError(e))),
    });

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", padding: "var(--padding) calc(var(--padding) * 2)" }}>
        <h5 style={{ flex: 1, margin: 0 }}>vCenter</h5>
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
