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
