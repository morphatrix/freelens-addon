import { observer } from "mobx-react";
import { useState } from "react";
import { UiScope } from "../ui";
import { AlarmsSection } from "./alarms";
import { HealthSection } from "./health";
import { LicensesSection } from "./licenses";
import { PermissionsSection } from "./permissions";
import { RolesSection } from "./roles";

import type { ReactNode } from "react";

import type { IpcLike, VsphereStore } from "../../store";

export interface AdminTabProps {
  store: VsphereStore;
  ipc: IpcLike;
  hostId: string;
}

/** Sub-tabs of the « Administration » tab. */
export const ADMIN_TABS: { id: string; label: string; render: (p: AdminTabProps) => ReactNode }[] = [
  { id: "roles", label: "Rôles", render: (p) => <RolesSection {...p} /> },
  { id: "permissions", label: "Permissions", render: (p) => <PermissionsSection {...p} /> },
  { id: "alarms", label: "Alarmes", render: (p) => <AlarmsSection {...p} /> },
  { id: "licenses", label: "Licences", render: (p) => <LicensesSection {...p} /> },
  { id: "health", label: "Santé", render: (p) => <HealthSection {...p} /> },
];

/** Administration of the selected vCenter: one sub-tab at a time, mounted only when shown. */
export const AdminPage = observer(({ store, ipc, hostId }: AdminTabProps) => {
  const [tab, setTab] = useState(ADMIN_TABS[0]?.id ?? "");
  const active = ADMIN_TABS.find((t) => t.id === tab) ?? ADMIN_TABS[0];
  return (
    <UiScope>
      <div data-testid="admin-page">
        <div role="tablist" style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          {ADMIN_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === active?.id}
              style={{ fontWeight: t.id === active?.id ? "bold" : undefined }}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {active?.render({ store, ipc, hostId })}
      </div>
    </UiScope>
  );
});
