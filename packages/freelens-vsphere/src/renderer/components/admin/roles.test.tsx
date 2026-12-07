// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

import { IPC, ROLE_PRIVILEGE } from "../../../common/types";
import { AdminPage } from "./admin-page";
import { filterGroups, groupPrivileges, RolesSection, validRoleName } from "./roles";

import type { VsPrivilege, VsRole } from "../../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const CATALOG: VsPrivilege[] = [
  { id: "Alarm.Create", group: "Alarm", name: "Create alarm" },
  { id: "Alarm.Delete", group: "Alarm", name: "Delete alarm" },
  { id: "Authorization.ModifyPermissions", group: "Authorization", name: "Modify permissions" },
  { id: "Folder.Create", group: "Folder", name: "Create folder" },
  { id: "System.Anonymous", group: "System", name: "Anonymous" },
  { id: "System.Read", group: "System", name: "Read" },
  { id: "System.View", group: "System", name: "View" },
];
const ROLES: VsRole[] = [
  {
    id: -2,
    name: "ReadOnly",
    summary: "ro",
    system: true,
    privileges: ["System.Anonymous", "System.Read", "System.View"],
  },
  { id: 12, name: "Custom", summary: "c", system: false, privileges: ["Alarm.Create", "System.Read"] },
  {
    id: 14,
    name: "Admins",
    summary: "a",
    system: false,
    privileges: ["Authorization.ModifyPermissions", "Alarm.Create", "System.Read"],
  },
];

function setup(opts: { missing?: boolean; fail?: string } = {}) {
  const invoke = vi.fn(async (ch: string, ..._a: unknown[]) => {
    if (ch === IPC.rolesList) return ROLES;
    if (ch === IPC.privilegeCatalog) return CATALOG;
    if (ch === IPC.adminRoot) return "group-d1";
    if (ch === IPC.privileges)
      return { "group-d1": opts.missing ? { [ROLE_PRIVILEGE]: false } : { [ROLE_PRIVILEGE]: true } };
    if (opts.fail) throw new Error(opts.fail);
    if (ch === IPC.roleCreate) return 99;
    return undefined;
  });
  const ipc = { invoke, listen: () => () => undefined };
  const store = { selectedHostId: "h" };
  render(<RolesSection store={store as never} ipc={ipc} hostId="h" />);
  return { invoke };
}

describe("helpers", () => {
  it("groups, sorts and filters privileges", () => {
    const g = groupPrivileges(CATALOG);
    expect(g.map(([n]) => n)).toEqual(["Alarm", "Authorization", "Folder", "System"]);
    expect(filterGroups(g, "").length).toBe(4);
    expect(filterGroups(g, "folder").map(([n]) => n)).toEqual(["Folder"]);
    expect(filterGroups(g, "delete")).toEqual([["Alarm", [CATALOG[1]]]]);
    expect(filterGroups(g, "nothing")).toEqual([]);
  });
  it("validates names", () => {
    expect(validRoleName("ok")).toBe(true);
    expect(validRoleName("  ")).toBe(false);
    expect(validRoleName("a\nb")).toBe(false);
    expect(validRoleName("x".repeat(81))).toBe(false);
  });
});

describe("RolesSection", () => {
  it("lists roles and shows a system role read-only, without actions", async () => {
    setup();
    fireEvent.click(await screen.findByTestId("role--2"));
    const detail = await screen.findByTestId("role-detail");
    expect(detail.textContent).toContain("lecture seule");
    expect(screen.queryByText("Modifier")).toBeNull();
    expect(screen.queryByText("Supprimer")).toBeNull();
    for (const b of within(detail).getAllByTitle("Déplier")) fireEvent.click(b);
    const boxes = within(detail).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.length).toBeGreaterThan(1);
    expect(boxes.every((b) => b.disabled)).toBe(true);
  });

  it("disables the actions with the missing privilege as reason", async () => {
    setup({ missing: true });
    const btn = (await screen.findByText("Nouveau rôle")) as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(btn.title).toBe(`droit manquant : ${ROLE_PRIVILEGE}`);
  });

  it("creates a role by copy, edits the privileges, and sends the list", async () => {
    const t = setup();
    fireEvent.click(await screen.findByTestId("role-12"));
    fireEvent.click(screen.getByText("Nouveau rôle"));
    fireEvent.change(await screen.findByLabelText("Nom"), { target: { value: "Neuf" } });
    const alarm = screen.getByTestId("pgroup-Alarm");
    fireEvent.click(within(alarm).getByTitle("Déplier"));
    fireEvent.click(within(alarm).getByLabelText(/Delete alarm/));
    fireEvent.click(screen.getByText(/^Créer/));
    await waitFor(() => expect(notifyOk).toHaveBeenCalledWith("Rôle « Neuf » créé"));
    const call = t.invoke.mock.calls.find((c) => c[0] === IPC.roleCreate);
    expect(call?.[1]).toBe("h");
    expect(call?.[2]).toBe("Neuf");
    expect([...(call?.[3] as string[])].sort()).toEqual(
      ["Alarm.Create", "Alarm.Delete", "System.Anonymous", "System.Read", "System.View"].sort(),
    );
  });

  it("shows the always-included privileges checked and disabled, and select-all keeps them", async () => {
    setup();
    fireEvent.click(await screen.findByText("Nouveau rôle"));
    const sys = await screen.findByTestId("pgroup-System");
    fireEvent.click(within(sys).getByTitle("Déplier"));
    for (const id of ["Anonymous", "Read", "View"]) {
      const cb = within(sys).getByLabelText(new RegExp(`${id} \\(System`)) as HTMLInputElement;
      expect(cb.checked).toBe(true);
      expect(cb.disabled).toBe(true);
    }
    const all = within(sys).getByLabelText("Tout sélectionner : System") as HTMLInputElement;
    expect(all.checked).toBe(true);
    expect(all.disabled).toBe(true);
  });

  it("select-all of a group checks every privilege of it", async () => {
    const t = setup();
    fireEvent.click(await screen.findByTestId("role-12"));
    fireEvent.click(screen.getByText("Modifier"));
    fireEvent.click(await screen.findByLabelText("Tout sélectionner : Folder"));
    fireEvent.click(screen.getByText(/^Enregistrer/));
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    const call = t.invoke.mock.calls.find((c) => c[0] === IPC.roleUpdate);
    expect(call?.slice(1, 3)).toEqual(["h", 12]);
    expect(call?.[3]).toBe("Custom");
    expect(call?.[4]).toContain("Folder.Create");
  });

  it("confirms before an edit that drops an admin privilege, then sends confirmSelf", async () => {
    const t = setup();
    fireEvent.click(await screen.findByTestId("role-14"));
    fireEvent.click(screen.getByText("Modifier"));
    fireEvent.click(await screen.findByLabelText("Tout sélectionner : Authorization"));
    fireEvent.click(screen.getByText(/^Enregistrer/));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(confirmOpen.mock.calls[0]?.[0])).toContain("accès d’administration");
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.roleUpdate)).toBe(false);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyOk).toHaveBeenCalled());
    const call = t.invoke.mock.calls.find((c) => c[0] === IPC.roleUpdate);
    expect(call?.[5]).toBe(true);
  });

  it("refuses a duplicate name locally", async () => {
    setup();
    fireEvent.click(await screen.findByText("Nouveau rôle"));
    fireEvent.change(await screen.findByLabelText("Nom"), { target: { value: "custom" } });
    expect(screen.getByText("Un rôle porte déjà ce nom")).toBeTruthy();
    expect((screen.getByText(/^Créer/) as HTMLButtonElement).disabled).toBe(true);
  });

  it("asks before removing, and shows the translated vCenter refusal", async () => {
    const t = setup({ fail: "retrait refuse : role utilise par des permissions" });
    fireEvent.click(await screen.findByTestId("role-12"));
    fireEvent.click(screen.getByText("Supprimer"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    expect(t.invoke.mock.calls.some((c) => c[0] === IPC.roleRemove)).toBe(false);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    await waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(notifyError.mock.calls[0]?.[0]).toContain("Retrait refusé");
  });

  it("filters the roles", async () => {
    setup();
    await screen.findByTestId("role-12");
    fireEvent.change(screen.getByLabelText("Filtrer les rôles"), { target: { value: "read" } });
    expect(screen.queryByTestId("role-12")).toBeNull();
    expect(screen.getByTestId("role--2")).toBeTruthy();
  });
});

describe("AdminPage", () => {
  it("shows the roles tab by default", async () => {
    const invoke = vi.fn(async (ch: string) =>
      ch === IPC.rolesList ? ROLES : ch === IPC.privilegeCatalog ? CATALOG : ch === IPC.privileges ? {} : "group-d1",
    );
    render(
      <AdminPage store={{ selectedHostId: "h" } as never} ipc={{ invoke, listen: () => () => undefined }} hostId="h" />,
    );
    expect(screen.getByRole("tab", { name: "Rôles" }).getAttribute("aria-selected")).toBe("true");
    await screen.findByTestId("role-12");
  });
});
