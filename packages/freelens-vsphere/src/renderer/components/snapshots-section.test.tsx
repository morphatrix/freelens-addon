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
      Icon: () => <span />,
      Spinner: () => <span />,
      Notifications: { error: (m: string) => notifyError(m), ok: (m: string) => notifyOk(m) },
      ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
    },
  },
}));

import { IPC, SNAPSHOT_PRIVILEGE } from "../../common/types";
import { VsphereStore } from "../store";
import { SnapshotsSection } from "./snapshots-section";

import type { SnapshotInfo, VsObject, VsSnapshot } from "../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const snap = (id: string, name: string, children: VsSnapshot[] = []): VsSnapshot => ({
  id,
  name,
  description: "",
  createTime: "2026-12-01T10:00:00Z",
  state: "poweredOff",
  quiesced: false,
  memory: false,
  children,
});

const info: SnapshotInfo = {
  current: "snapshot-2",
  roots: [snap("snapshot-1", "base", [snap("snapshot-2", "enfant")])],
  consolidationNeeded: false,
};

const vm = (over: Partial<VsObject> = {}): VsObject => ({
  id: "vm-1",
  kind: "vm",
  name: "web",
  powerState: "poweredOn",
  toolsStatus: "guestToolsRunning",
  ...over,
});

function setup(result: (ch: string, ...a: unknown[]) => unknown, v: VsObject = vm()) {
  const invoke = vi.fn(async (ch: string, ...a: unknown[]) => result(ch, ...a));
  const ipc = { invoke, listen: () => () => undefined };
  const store = new VsphereStore();
  runInAction(() => (store.selectedHostId = "a"));
  const onTask = vi.fn();
  const ui = (o: VsObject) => <SnapshotsSection store={store} ipc={ipc} hostId="a" vm={o} onTask={onTask} />;
  const r = render(ui(v));
  return { invoke, store, onTask, r, ui };
}

const list =
  (i: SnapshotInfo = info) =>
  (ch: string) =>
    ch === IPC.snapshotList ? i : "task-1";

describe("SnapshotsSection", () => {
  it("renders the tree indented and marks the current snapshot", async () => {
    setup(list());
    await screen.findByText("base");
    const child = screen.getByTestId("snap-snapshot-2");
    expect(child.style.paddingLeft).toBe("16px");
    expect(screen.getByTestId("snap-snapshot-1").style.paddingLeft).toBe("0px");
    expect(child.textContent).toContain("(courant)");
    expect(screen.getByTestId("snap-snapshot-1").textContent).not.toContain("(courant)");
  });

  it("disables a button without privilege, with the tooltip", async () => {
    const { store } = setup(list());
    runInAction(() => (store.privileges = { "vm-1": { [SNAPSHOT_PRIVILEGE.revert]: false } }));
    await screen.findByText("base");
    const btn = screen.getAllByText("Revenir")[0] as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(btn.title).toBe(`droit manquant : ${SNAPSHOT_PRIVILEGE.revert}`);
    expect((screen.getAllByText("Supprimer")[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers memory only when the VM is on, quiesce only with Tools and unchecks it when memory is checked", async () => {
    const off = setup(list(), vm({ powerState: "poweredOff" }));
    await screen.findByText("base");
    fireEvent.click(screen.getByText("Créer un snapshot"));
    expect(screen.queryByText(/Inclure la mémoire/)).toBeNull();
    expect(screen.getByLabelText(/Mettre au repos/)).toBeTruthy();
    off.r.unmount();

    const notools = setup(list(), vm({ toolsStatus: "guestToolsNotRunning" }));
    await screen.findByText("base");
    fireEvent.click(screen.getByText("Créer un snapshot"));
    expect(screen.queryByLabelText(/Mettre au repos/)).toBeNull();
    notools.r.unmount();

    const { invoke } = setup(list());
    await screen.findByText("base");
    fireEvent.click(screen.getByText("Créer un snapshot"));
    const quiesce = screen.getByLabelText(/Mettre au repos/) as HTMLInputElement;
    fireEvent.click(quiesce);
    expect(quiesce.checked).toBe(true);
    fireEvent.click(screen.getByLabelText(/Inclure la mémoire/));
    expect(quiesce.checked).toBe(false);
    expect(quiesce.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "  s1  " } });
    fireEvent.click(screen.getByText("Créer"));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(IPC.snapshotCreate, "a", "vm-1", "s1", "", true, false));
  });

  it("refuses an empty name", async () => {
    const { invoke } = setup(list());
    await screen.findByText("base");
    fireEvent.click(screen.getByText("Créer un snapshot"));
    const create = screen.getByText("Créer") as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nom"), { target: { value: "   " } });
    expect(create.disabled).toBe(true);
    fireEvent.submit(screen.getByRole("form", { name: "Créer un snapshot" }));
    expect(invoke.mock.calls.some((c) => c[0] === IPC.snapshotCreate)).toBe(false);
  });

  it("asks confirmation before revert, remove, remove all and consolidate", async () => {
    const { invoke, onTask } = setup(list({ ...info, consolidationNeeded: true }));
    await screen.findByText("base");
    const cases: [string, string][] = [
      ["Revenir", IPC.snapshotRevert],
      ["Supprimer", IPC.snapshotRemove],
      ["Tout supprimer", IPC.snapshotRemoveAll],
      ["Consolider les disques", IPC.snapshotConsolidate],
    ];
    for (const [label, channel] of cases) {
      confirmOpen.mockReset();
      fireEvent.click(screen.getAllByText(label)[0] as HTMLElement);
      expect(confirmOpen).toHaveBeenCalledTimes(1);
      expect(invoke.mock.calls.some((c) => c[0] === channel)).toBe(false);
      const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
      await opts.ok();
      expect(invoke.mock.calls.some((c) => c[0] === channel)).toBe(true);
    }
    expect(onTask).toHaveBeenCalledWith("task-1");
  });

  it("shows consolidate only when consolidation is needed", async () => {
    setup(list());
    await screen.findByText("base");
    expect(screen.queryByText("Consolider les disques")).toBeNull();
  });

  it("reloads after a task on the VM ends, not for one already over", async () => {
    const { invoke, store } = setup(list());
    await screen.findByText("base");
    const task = (key: string, state: "running" | "success", entityId = "vm-1") => ({
      key,
      descriptionId: "x",
      entityId,
      state,
      queued: "2026-12-06T10:00:00Z",
    });
    const reads = () => invoke.mock.calls.filter((c) => c[0] === IPC.snapshotList).length;
    expect(reads()).toBe(1);
    runInAction(() => (store.tasks = [task("t1", "running")]));
    expect(reads()).toBe(1);
    runInAction(() => (store.tasks = [task("t1", "success"), task("t2", "success", "vm-9")]));
    await waitFor(() => expect(reads()).toBe(2));
  });

  it("shows the VM power state at snapshot time", async () => {
    const roots = [
      { ...snap("snapshot-1", "a"), state: "poweredOn" },
      { ...snap("snapshot-2", "b"), state: "poweredOff" },
      { ...snap("snapshot-3", "c"), state: "suspended" },
    ];
    setup(list({ ...info, roots }));
    await screen.findByText("a");
    expect(screen.getByTestId("snap-snapshot-1").textContent).toContain("VM allumée");
    expect(screen.getByTestId("snap-snapshot-2").textContent).toContain("VM éteinte");
    expect(screen.getByTestId("snap-snapshot-3").textContent).toContain("VM suspendue");
  });

  it("caps the indentation of a deep tree", async () => {
    let node = snap("snapshot-15", "n15");
    for (let i = 14; i >= 1; i--) node = snap(`snapshot-${i}`, `n${i}`, [node]);
    setup(list({ ...info, roots: [node] }));
    await screen.findByText("n15");
    expect(screen.getByTestId("snap-snapshot-11").style.paddingLeft).toBe("160px");
    expect(screen.getByTestId("snap-snapshot-15").style.paddingLeft).toBe("160px");
  });

  it("prefills the rename description with one main accepts", async () => {
    const dirty = { ...snap("snapshot-1", "a"), description: `l1\r\nl2\tx\u0001y${"z".repeat(600)}` };
    const { invoke } = setup(list({ ...info, roots: [dirty] }));
    await screen.findByText("a");
    fireEvent.click(screen.getByText("Renommer"));
    const ta = screen.getByLabelText("Description") as HTMLTextAreaElement;
    expect(ta.value.length).toBe(512);
    expect(ta.value.startsWith("l1\nl2 xyzzz")).toBe(true);
    fireEvent.submit(screen.getByRole("form", { name: "Renommer le snapshot" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(IPC.snapshotRename, "a", "vm-1", "snapshot-1", "a", ta.value),
    );
  });

  it("shows the IPC error", async () => {
    setup((ch) => {
      if (ch === IPC.snapshotList) throw new Error("boom");
      return null;
    });
    await screen.findByText("boom");
  });

  it("shows the error of an action", async () => {
    const { invoke } = setup((ch) => {
      if (ch === IPC.snapshotList) return info;
      throw new Error("refus");
    });
    await screen.findByText("base");
    fireEvent.click(screen.getAllByText("Revenir")[0] as HTMLElement);
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
    await opts.ok();
    expect(invoke).toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledWith("web : refus");
  });
});
