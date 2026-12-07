// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const confirmOpen = vi.fn();
const notifyError = vi.fn();
const notifyOk = vi.fn();

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({
        label,
        disabled,
        title,
        onClick,
      }: {
        label?: string;
        disabled?: boolean;
        title?: string;
        onClick?: () => void;
      }) => (
        <button type="button" disabled={disabled} title={title} onClick={onClick}>
          {label}
        </button>
      ),
      Notifications: { error: (m: string) => notifyError(m), ok: (m: string) => notifyOk(m) },
      ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
    },
  },
}));

import { IPC, PERMISSION_PRIVILEGE } from "../../../common/types";
import { filterPermissions, PermissionsSection, validPrincipal } from "./permissions";

import type { VsPermission, VsRole } from "../../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const ROLES: VsRole[] = [
  { id: -1, name: "Admin", summary: "", system: true, privileges: [] },
  { id: -2, name: "ReadOnly", summary: "", system: true, privileges: ["System.Read"] },
];
const SVC = "VSPHERE.LOCAL\\vpxd-87dee64f-9b2d-4cec-a817-c5268a254e68";
const P = (
  principal: string,
  roleId: number,
  entity = "group-d1",
  extra: Partial<VsPermission> = {},
): VsPermission => ({
  entity,
  entityName: entity === "group-d1" ? "Datacenters" : "web",
  principal,
  group: false,
  roleId,
  propagate: true,
  ...extra,
});
const PERMS = [P("CORP\\jdoe", -1), P(SVC, -1), P("CORP\\bob", -2, "vm-5")];

function setup(opts: { missing?: boolean; fail?: string; entity?: boolean; perms?: VsPermission[] } = {}) {
  const invoke = vi.fn(async (ch: string, ..._a: unknown[]) => {
    if (ch === IPC.permissionsAll || ch === IPC.permissionsOf) return opts.perms ?? PERMS;
    if (ch === IPC.rolesList) return ROLES;
    if (ch === IPC.adminRoot) return "group-d1";
    if (ch === IPC.privileges)
      return Object.fromEntries(["group-d1", "vm-5"].map((id) => [id, { [PERMISSION_PRIVILEGE]: !opts.missing }]));
    if (opts.fail) throw new Error(opts.fail);
    return undefined;
  });
  const store = { selectedHostId: "h", selectedHost: { id: "h", username: "jdoe@corp.local" } };
  render(
    <PermissionsSection
      store={store as never}
      ipc={{ invoke, listen: () => () => undefined }}
      hostId="h"
      {...(opts.entity ? { entity: { id: "vm-5", name: "web" } } : {})}
    />,
  );
  return { invoke };
}

describe("helpers", () => {
  it("filters on account, role and object, hiding service accounts by default", () => {
    const name = (id: number) => ROLES.find((r) => r.id === id)?.name ?? "";
    expect(filterPermissions(PERMS, name, "", false)).toHaveLength(2);
    expect(filterPermissions(PERMS, name, "", true)).toHaveLength(3);
    expect(filterPermissions(PERMS, name, "readonly", false).map((p) => p.principal)).toEqual(["CORP\\bob"]);
    expect(filterPermissions(PERMS, name, "datacenters", false)).toHaveLength(1);
    expect(filterPermissions(PERMS, name, "vpxd", false)).toHaveLength(0);
    expect(filterPermissions(PERMS, name, "vpxd", true)).toHaveLength(1);
  });
  it("validates principals", () => {
    expect(validPrincipal("CORP\\jdoe")).toBe(true);
    expect(validPrincipal(" ")).toBe(false);
    expect(validPrincipal("a\nb")).toBe(false);
    expect(validPrincipal("x".repeat(257))).toBe(false);
  });
});

describe("PermissionsSection", () => {
  it("hides service accounts until asked", async () => {
    setup();
    await screen.findByText("CORP\\jdoe");
    expect(screen.queryByText(SVC)).toBeNull();
    fireEvent.click(screen.getByLabelText(/afficher les comptes de service/));
    expect(screen.getByText(SVC)).toBeTruthy();
  });

  it("disables the actions with the missing privilege in the tooltip", async () => {
    setup({ missing: true });
    await screen.findByText("CORP\\jdoe");
    const add = screen.getByText("Ajouter") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe(`droit manquant : ${PERMISSION_PRIVILEGE}`);
    expect((screen.getAllByText("Retirer")[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows inherited permissions of an object without actions", async () => {
    setup({ entity: true, perms: [P("CORP\\bob", -2, "vm-5"), P("CORP\\jdoe", -1, "group-d1", { inherited: true })] });
    await screen.findByText("hérité de Datacenters");
    expect(screen.getAllByText("Retirer")).toHaveLength(1);
  });

  it("adds a permission after local validation", async () => {
    const t = setup();
    fireEvent.click(await screen.findByText("Ajouter"));
    const input = await screen.findByLabelText(/Utilisateur ou groupe/);
    fireEvent.change(input, { target: { value: "CORP\\new" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    expect(t.invoke.mock.calls.find((c) => c[0] === IPC.permissionSet)?.slice(1)).toEqual([
      "h",
      "group-d1",
      "CORP\\new",
      false,
      -2,
      true,
      false,
    ]);
  });

  it("shows the vCenter refusal of an unknown principal", async () => {
    setup({ fail: "faute vCenter UserNotFound: inconnu" });
    fireEvent.click(await screen.findByText("Ajouter"));
    fireEvent.change(await screen.findByLabelText(/Utilisateur ou groupe/), { target: { value: "CORP\\nobody" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(notifyError.mock.calls[0]?.[0]).toContain("UserNotFound");
  });

  it("asks before removing, and names the lockout risk on the own permission", async () => {
    const t = setup();
    await screen.findByText("CORP\\jdoe");
    fireEvent.click(screen.getAllByText("Retirer")[1] as HTMLElement);
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(confirmOpen.mock.calls[0]?.[0].message.props.children).not.toContain("risquez");
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.permissionRemove)).toBe(false);
    confirmOpen.mockReset();
    fireEvent.click(screen.getAllByText("Retirer")[0] as HTMLElement);
    expect(confirmOpen.mock.calls[0]?.[0].message.props.children).toContain(
      "Vous risquez de perdre l’accès à ce vCenter",
    );
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    expect(t.invoke.mock.calls.find((c) => c[0] === IPC.permissionRemove)?.slice(1)).toEqual([
      "h",
      "group-d1",
      "CORP\\jdoe",
      false,
      true,
    ]);
  });

  it("confirms a downgrade of the own role before saving", async () => {
    const t = setup();
    await screen.findByText("CORP\\jdoe");
    fireEvent.click(screen.getAllByText("Modifier")[0] as HTMLElement);
    fireEvent.change(await screen.findByLabelText("Rôle"), { target: { value: "-2" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.permissionSet)).toBe(false);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    expect(t.invoke.mock.calls.find((c) => c[0] === IPC.permissionSet)?.[7]).toBe(true);
  });

  it("warns softly before removing a group that holds the right on the root", async () => {
    setup({ perms: [P("CORP\\admins", -1, "group-d1", { group: true }), P("CORP\\bob", -2, "vm-5")] });
    await screen.findByText("CORP\\admins");
    fireEvent.click(screen.getAllByText("Retirer")[0] as HTMLElement);
    expect(confirmOpen.mock.calls[0]?.[0].message.props.children).toContain("Si vous appartenez à ce groupe");
  });

  it("confirms without a direct permission when the own account gets a weaker role", async () => {
    const t = setup();
    fireEvent.click(await screen.findByText("Ajouter"));
    fireEvent.change(await screen.findByLabelText(/Utilisateur ou groupe/), { target: { value: "jdoe@corp.local" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.permissionSet)).toBe(false);
  });

  it("asks and retries with the confirmation when main reports a lockout risk", async () => {
    let first = true;
    const invoke = vi.fn(async (ch: string, ..._a: unknown[]) => {
      if (ch === IPC.permissionsAll) return PERMS;
      if (ch === IPC.rolesList) return ROLES;
      if (ch === IPC.adminRoot) return "group-d1";
      if (ch === IPC.privileges) return {};
      if (ch === IPC.permissionRemove && first) {
        first = false;
        throw new Error("perte d acces possible : confirmation requise");
      }
      return undefined;
    });
    render(
      <PermissionsSection
        store={{ selectedHostId: "h", selectedHost: { id: "h", username: "other@x" } } as never}
        ipc={{ invoke, listen: () => () => undefined }}
        hostId="h"
      />,
    );
    await screen.findByText("CORP\\bob");
    fireEvent.click(screen.getAllByText("Retirer")[1] as HTMLElement);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(confirmOpen).toHaveBeenCalledTimes(2));
    expect(notifyError).not.toHaveBeenCalled();
    await (confirmOpen.mock.calls[1]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    const calls = invoke.mock.calls.filter((c) => c[0] === IPC.permissionRemove);
    expect(calls.map((c) => c[5])).toEqual([false, true]);
  });

  it("renders a page of rows for hundreds of permissions", async () => {
    const many = Array.from({ length: 600 }, (_, i) => P(`CORP\\u${i}`, -2));
    setup({ perms: many });
    await screen.findByText("CORP\\u0");
    expect(screen.getAllByTestId("permission-row")).toHaveLength(200);
    fireEvent.click(screen.getByText(/Afficher plus/));
    expect(screen.getAllByTestId("permission-row")).toHaveLength(400);
  });
});
