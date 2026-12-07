import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { UiScope } from "../ui";
import { AccessTab } from "./access-tab";
import { FirewallTab } from "./firewall-tab";
import { HaTab } from "./ha-tab";
import { NodeTab } from "./node-tab";

import type { ReactNode } from "react";

import type { IpcLike } from "../../store";

const { Button, Drawer } = Renderer.Component;

export interface AdminTabProps {
  ipc: IpcLike;
  hostId: string;
  /** Token id of the connection (user@realm!name). */
  hostTokenId: string;
  /** Names of the nodes of the host. */
  nodes: string[];
  /** Opens the log of a task started by the tab. */
  onTask?: (upid: string, node: string) => void;
}

export interface AdminTabDef {
  key: string;
  label: string;
  render: (p: AdminTabProps) => ReactNode;
}

/** Tab container: later tasks append their tab here (firewall, HA, node). */
export const ADMIN_TABS: AdminTabDef[] = [
  { key: "access", label: "Accès", render: (p) => <AccessTab {...p} /> },
  { key: "firewall", label: "Pare-feu", render: (p) => <FirewallTab {...p} /> },
  { key: "ha", label: "HA", render: (p) => <HaTab {...p} /> },
  { key: "node", label: "Nœud", render: (p) => <NodeTab {...p} /> },
];

export interface AdminPageProps {
  ipc: IpcLike;
  hostId: string | undefined;
  hostTokenId: string | undefined;
  nodes: string[];
  onTask?: (upid: string, node: string) => void;
  open: boolean;
  onClose: () => void;
}

/** Administration of the selected host, in a drawer. */
export function AdminPage({ ipc, hostId, hostTokenId, nodes, onTask, open, onClose }: AdminPageProps) {
  const [active, setActive] = useState(ADMIN_TABS[0]?.key ?? "");
  const tab = ADMIN_TABS.find((t) => t.key === active) ?? ADMIN_TABS[0];
  return (
    <Drawer open={open} title="Administration" onClose={onClose} size="1000px">
      {open && hostId !== undefined && tab && (
        <UiScope>
          <div style={{ padding: "var(--padding)" }}>
            <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
              {ADMIN_TABS.map((t) => (
                <Button
                  key={`admin-tab:${t.key}`}
                  primary={t.key === tab.key}
                  label={t.label}
                  onClick={() => setActive(t.key)}
                />
              ))}
            </div>
            <div key={`${hostId}:${tab.key}`}>
              {tab.render({ ipc, hostId, hostTokenId: hostTokenId ?? "", nodes, ...(onTask ? { onTask } : {}) })}
            </div>
          </div>
        </UiScope>
      )}
    </Drawer>
  );
}
