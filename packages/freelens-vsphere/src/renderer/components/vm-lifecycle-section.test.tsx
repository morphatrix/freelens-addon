// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { runInAction } from "mobx";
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

import { IPC, VM_PRIVILEGE } from "../../common/types";
import { VsphereStore } from "../store";
import { VmLifecycleSection } from "./vm-lifecycle-section";

import type { VsObject } from "../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const vm = (over: Partial<VsObject> = {}): VsObject => ({
  id: "vm-1",
  kind: "vm",
  name: "web",
  powerState: "poweredOff",
  ...over,
});

function setup(
  o: VsObject = vm(),
  reply: (ch: string) => unknown = () => "task-1",
  notesGet: () => unknown = () => "mes notes",
) {
  const invoke = vi.fn(async (ch: string) => (ch === IPC.vmNotesGet ? notesGet() : reply(ch)));
  const ipc = { invoke, listen: () => () => undefined };
  const store = new VsphereStore();
  runInAction(() => (store.selectedHostId = "a"));
  const onTask = vi.fn();
  const r = render(<VmLifecycleSection store={store} ipc={ipc} hostId="a" vm={o} onTask={onTask} />);
  return { invoke, store, onTask, r };
}

const button = (label: string) => screen.getByText(label) as HTMLButtonElement;

describe("VmLifecycleSection", () => {
  it("shows the notes read from main", async () => {
    setup();
    expect((await screen.findByTestId("vm-notes")).textContent).toBe("mes notes");
  });

  it("disables buttons without privilege, with the tooltip", () => {
    const { store } = setup();
    runInAction(
      () =>
        (store.privileges = {
          "vm-1": { [VM_PRIVILEGE.delete]: false, [VM_PRIVILEGE.rename]: false, [VM_PRIVILEGE.markAsTemplate]: false },
        }),
    );
    return waitFor(() => {
      expect(button("Supprimer la VM").disabled).toBe(true);
      expect(button("Supprimer la VM").title).toBe(`droit manquant : ${VM_PRIVILEGE.delete}`);
      expect(button("Renommer").disabled).toBe(true);
      expect(button("Convertir en modèle").disabled).toBe(true);
      expect(button("Notes").disabled).toBe(false);
    });
  });

  it("refuses to delete a powered-on VM and to convert it", () => {
    setup(vm({ powerState: "poweredOn" }));
    expect(button("Supprimer la VM").disabled).toBe(true);
    expect(button("Supprimer la VM").title).toBe("éteindre la VM d’abord");
    expect(button("Convertir en modèle").disabled).toBe(true);
  });

  it("deletes only once the exact name is typed", async () => {
    const { invoke, onTask } = setup();
    fireEvent.click(button("Supprimer la VM"));
    const ok = button("Supprimer");
    expect(ok.disabled).toBe(true);
    const input = screen.getByLabelText("Nom de la VM");
    fireEvent.change(input, { target: { value: "Web" } });
    expect(ok.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "web" } });
    expect(ok.disabled).toBe(false);
    fireEvent.click(ok);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.vmDelete, "a", "vm-1"));
    await waitFor(() => expect(onTask).toHaveBeenCalledWith("task-1"));
  });

  it("renames with the trimmed name, refuses an empty or unchanged one", async () => {
    const { invoke } = setup();
    fireEvent.click(button("Renommer"));
    const submit = screen
      .getAllByText("Renommer")
      .find((b) => (b as HTMLButtonElement).type === "submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "   " } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "  api " } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.vmRename, "a", "vm-1", "api"));
  });

  it("saves the notes, empty included", async () => {
    const { invoke } = setup();
    await screen.findByTestId("vm-notes");
    fireEvent.click(button("Notes"));
    const area = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    expect(area.value).toBe("mes notes");
    fireEvent.change(area, { target: { value: "" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.vmNotesSet, "a", "vm-1", ""));
  });

  it("converts to a template after a confirmation", async () => {
    const { invoke } = setup(vm(), () => undefined);
    fireEvent.click(button("Convertir en modèle"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    expect(invoke).toHaveBeenCalledWith(IPC.vmMarkTemplate, "a", "vm-1");
    expect(notifyOk).toHaveBeenCalled();
  });

  it("offers the conversion back for a template and not the template one", async () => {
    const { invoke } = setup(vm({ template: true }), () => undefined);
    expect(screen.queryByText("Convertir en modèle")).toBeNull();
    fireEvent.click(button("Convertir en VM"));
    await (confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> }).ok();
    expect(invoke).toHaveBeenCalledWith(IPC.vmMarkVm, "a", "vm-1");
  });

  it("keeps Notes disabled until loaded, and after a failed load shows the error", async () => {
    const t = setup(vm(), undefined, () => {
      throw new Error("boom");
    });
    expect(button("Notes").disabled).toBe(true);
    expect((await screen.findByText(/boom/)).textContent).toContain("boom");
    expect(button("Notes").disabled).toBe(true);
    t.r.unmount();
    setup();
    await screen.findByTestId("vm-notes");
    expect(button("Notes").disabled).toBe(false);
  });

  it("shows the saved notes at once and re-reads only when the save task ends", async () => {
    let stored = "mes notes";
    const t = setup(
      vm(),
      () => "task-1",
      () => stored,
    );
    await screen.findByTestId("vm-notes");
    fireEvent.click(button("Notes"));
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "neuves" } });
    fireEvent.click(screen.getByText("Enregistrer"));
    await waitFor(() => expect(t.onTask).toHaveBeenCalledWith("task-1"));
    await waitFor(() => expect(screen.getByTestId("vm-notes").textContent).toBe("neuves"));
    const reads = () => t.invoke.mock.calls.filter((c) => c[0] === IPC.vmNotesGet).length;
    expect(reads()).toBe(1);
    stored = "neuves";
    runInAction(() => {
      t.store.tasks = [{ key: "task-1", descriptionId: "x", entityId: "vm-1", state: "success", queued: "t" }] as never;
    });
    await waitFor(() => expect(reads()).toBe(2));
  });
});

describe("clone and migrate", () => {
  const dc = { id: "datacenter-2", kind: "datacenter", name: "dc", children: [] as unknown[] };
  const objects: VsObject[] = [
    { id: "datacenter-2", kind: "datacenter", name: "dc" },
    { id: "host-9", kind: "host", name: "esx1", connectionState: "connected" },
    { id: "host-10", kind: "host", name: "esx2", connectionState: "connected" },
    { id: "host-11", kind: "host", name: "esx3", connectionState: "connected", maintenance: true },
    { id: "datastore-13", kind: "datastore", name: "ds1", accessible: true },
    { id: "datastore-14", kind: "datastore", name: "ds2", accessible: false },
    vm({ host: "host-9" }),
  ];
  const withInventory = (store: VsphereStore) =>
    runInAction(() => {
      store.objects = objects;
      store.tree = [
        {
          ...dc,
          children: [
            {
              id: "host-9",
              kind: "host",
              name: "esx1",
              children: [{ id: "vm-1", kind: "vm", name: "web", children: [] }],
            },
            { id: "host-10", kind: "host", name: "esx2", children: [] },
            { id: "host-11", kind: "host", name: "esx3", children: [] },
            {
              id: "datacenter-2/storage",
              kind: "storageGroup",
              name: "Stockages",
              children: [
                { id: "datastore-13", kind: "datastore", name: "ds1", children: [] },
                { id: "datastore-14", kind: "datastore", name: "ds2", children: [] },
              ],
            },
          ],
        },
      ] as never;
    });

  it("lists hosts and datastores of the datacenter and sends the clone request", async () => {
    const t = setup(vm({ host: "host-9" }));
    withInventory(t.store);
    fireEvent.click(button("Cloner"));
    expect((screen.getByLabelText("Nom du clone") as HTMLInputElement).value).toBe("web-clone");
    const hosts = screen.getByLabelText("Hôte") as HTMLSelectElement;
    expect([...hosts.options].map((o) => o.text)).toEqual(["(hôte de la VM)", "esx1", "esx2"]);
    const ds = screen.getByLabelText("Datastore") as HTMLSelectElement;
    expect([...ds.options].map((o) => o.text)).toEqual(["(datastore de la source)", "ds1"]);
    fireEvent.change(hosts, { target: { value: "host-10" } });
    fireEvent.change(ds, { target: { value: "datastore-13" } });
    fireEvent.click(screen.getByLabelText(/allumer après/));
    fireEvent.click(screen.getByText("Cloner", { selector: "button[type=submit]" }));
    await waitFor(() =>
      expect(t.invoke).toHaveBeenCalledWith(IPC.vmClone, "a", "vm-1", {
        name: "web-clone",
        hostRef: "host-10",
        datastoreRef: "datastore-13",
        powerOn: true,
        asTemplate: false,
      }),
    );
    await waitFor(() => expect(t.onTask).toHaveBeenCalledWith("task-1"));
  });

  it("clone as template turns power on off; empty name blocks", () => {
    setup();
    fireEvent.click(button("Cloner"));
    fireEvent.click(screen.getByLabelText(/allumer après/));
    fireEvent.click(screen.getByLabelText(/créer un modèle/));
    expect((screen.getByLabelText(/allumer après/) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(screen.getByLabelText("Nom du clone"), { target: { value: " " } });
    expect((screen.getByText("Cloner", { selector: "button[type=submit]" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a template cannot be cloned into a template", () => {
    setup(vm({ template: true }));
    fireEvent.click(button("Déployer"));
    expect(screen.queryByLabelText(/créer un modèle/)).toBeNull();
  });

  it("template: Déployer gated by DeployTemplate", () => {
    const t = setup(vm({ template: true }));
    expect(button("Déployer").disabled).toBe(false);
    runInAction(() => (t.store.privileges = { "vm-1": { [VM_PRIVILEGE.deployTemplate]: false } }));
    return waitFor(() => expect(button("Déployer").title).toBe(`droit manquant : ${VM_PRIVILEGE.deployTemplate}`));
  });

  it("gates Cloner and Migrer on the privilege matching the power state", async () => {
    const t = setup(vm({ powerState: "poweredOn" }));
    runInAction(
      () => (t.store.privileges = { "vm-1": { [VM_PRIVILEGE.clone]: false, [VM_PRIVILEGE.hotMigrate]: false } }),
    );
    await waitFor(() => {
      expect(button("Cloner").disabled).toBe(true);
      expect(button("Migrer").title).toBe(`droit manquant : ${VM_PRIVILEGE.hotMigrate}`);
    });
    t.r.unmount();
    const u = setup(vm());
    runInAction(
      () => (u.store.privileges = { "vm-1": { [VM_PRIVILEGE.hotMigrate]: false, [VM_PRIVILEGE.coldMigrate]: false } }),
    );
    await waitFor(() => expect(button("Migrer").title).toBe(`droit manquant : ${VM_PRIVILEGE.coldMigrate}`));
  });

  it("migrates after a confirmation summarising the move; unchanged target is refused", async () => {
    const t = setup(vm({ host: "host-9" }));
    withInventory(t.store);
    fireEvent.click(button("Migrer"));
    const submit = () => screen.getByText("Migrer", { selector: "button[type=submit]" }) as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Hôte cible"), { target: { value: "host-9" } });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Hôte cible"), { target: { value: "host-10" } });
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    expect(t.invoke).not.toHaveBeenCalledWith(IPC.vmMigrate, expect.anything(), expect.anything(), expect.anything());
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    const dialog = confirmOpen.mock.calls[0]?.[0] as {
      ok: () => Promise<void>;
      message: { props: { children: string } };
    };
    expect(dialog.message.props.children).toContain("hôte : esx1 → esx2");
    await dialog.ok();
    expect(t.invoke).toHaveBeenCalledWith(IPC.vmMigrate, "a", "vm-1", { hostRef: "host-10" });
  });
});
