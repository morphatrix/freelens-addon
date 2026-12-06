// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";

const confirmOpen = vi.fn();
const notifyError = vi.fn();
const notifyOk = vi.fn();

vi.mock("@freelensapp/extensions", () => {
  const box = ({ children }: { children?: unknown }) => <div>{children as never}</div>;
  const btn = ({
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
  );
  return {
    Renderer: {
      Component: {
        Button: btn,
        Drawer: ({ open, children }: { open: boolean; children?: unknown }) =>
          open ? <div>{children as never}</div> : null,
        DrawerItem: box,
        DrawerTitle: box,
        Icon: () => <span />,
        Notifications: { error: (m: string) => notifyError(m), ok: (m: string) => notifyOk(m) },
        Spinner: () => <span />,
        Table: box,
        TableHead: box,
        TableRow: box,
        TableCell: box,
        Tabs: box,
        Tab: box,
        ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
      },
    },
  };
});

import { IPC } from "../../common/types";
import { VsphereStore } from "../store";
import { ResourceDetails } from "./resource-details";

import type { VsObject } from "../../common/types";
import type { IpcLike } from "../store";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
  notifyError.mockReset();
  notifyOk.mockReset();
});

const objs: VsObject[] = [
  { id: "vm-1", kind: "vm", name: "web", powerState: "poweredOn", toolsStatus: "guestToolsRunning", host: "host-1" },
  { id: "host-1", kind: "host", name: "esx1", parent: "domain-s1", connectionState: "connected" },
  { id: "domain-s1", kind: "computeResource", name: "esx1" },
];

function setup(invoke: (ch: string, ...a: unknown[]) => unknown) {
  const listeners = new Map<string, (e: unknown, ...a: unknown[]) => void>();
  const ipc: IpcLike = {
    invoke: vi.fn(async (ch: string, ...a: unknown[]) => {
      if (ch === IPC.hostsList) return [{ id: "a", name: "a", address: "vc", port: 443, username: "u@d" }];
      if (ch === IPC.hostsStates) return [];
      if (ch === IPC.events) return [];
      return invoke(ch, ...a);
    }),
    listen: (ch, l) => {
      listeners.set(ch, l);
      return () => listeners.delete(ch);
    },
  };
  const store = new VsphereStore();
  store.attach(ipc);
  return { ipc, store, emit: (ch: string, ...a: unknown[]) => listeners.get(ch)?.({}, ...a) };
}

const noIpc: IpcLike = { invoke: vi.fn(), listen: () => () => undefined };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("ResourceDetails", () => {
  it("disables an action whose privilege is refused, with the privilege in the tooltip", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    runInAction(() => (store.privileges = { "vm-1": { "VirtualMachine.Interact.PowerOff": false } }));
    store.selectObject("vm-1");
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke: vi.fn(), listen: () => () => undefined }}
        onTask={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const off = screen.getByText("Éteindre") as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.title).toBe("droit manquant : VirtualMachine.Interact.PowerOff");
    // Unknown privilege: offered.
    expect((screen.getByText("Réinitialiser") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("Arrêter l’invité")).toBeTruthy();
  });

  it("offers a template neither power actions, console nor snapshots, but its lifecycle", async () => {
    const { store, emit } = setup(() => "");
    await flush();
    emit(IPC.evInventory, "a", [{ id: "vm-2", kind: "vm", name: "tpl", powerState: "poweredOff", template: true }], []);
    store.selectObject("vm-2");
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke: vi.fn(), listen: () => () => undefined }}
        onTask={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByText("Allumer")).toBeNull();
    expect(screen.queryByText("Console")).toBeNull();
    expect(screen.queryByText("Créer un snapshot")).toBeNull();
    expect(screen.getByText("Convertir en VM")).toBeTruthy();
    expect(screen.getByText("Supprimer la VM")).toBeTruthy();
  });

  it("confirms enterMaintenance with the DRS warning, then shows a missing privilege from main", async () => {
    const { store, emit } = setup((ch) => {
      if (ch === IPC.hostAction)
        throw new Error("Error invoking remote method 'host:action': Error: droit manquant Host.Config.Maintenance");
      return {};
    });
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("host-1");
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke: vi.fn(), listen: () => () => undefined }}
        onTask={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Entrer en maintenance"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void>; message: unknown };
    const { container } = render(<div>{opts.message as never}</div>);
    expect(container.textContent).toContain("Mettre l’hôte « esx1 » en maintenance ?");
    expect(container.textContent).toContain("la tâche attendra que sa VM allumée");
    await opts.ok();
    expect(notifyError).toHaveBeenCalledWith("esx1 : droit manquant : Host.Config.Maintenance");
  });

  it("runs powerOn without confirmation and opens its task", async () => {
    const { store, emit } = setup((ch) => (ch === IPC.vmAction ? "task-9" : {}));
    await flush();
    emit(IPC.evInventory, "a", [{ ...objs[0], powerState: "poweredOff" } as VsObject], []);
    store.selectObject("vm-1");
    const onTask = vi.fn();
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke: vi.fn(), listen: () => () => undefined }}
        onTask={onTask}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Démarrer"));
    await flush();
    expect(confirmOpen).not.toHaveBeenCalled();
    expect(onTask).toHaveBeenCalledWith("task-9");
  });
  it("sends a confirmed action to the host of the confirmed object and drops its result after a host change", async () => {
    const { ipc, store, emit } = setup((ch) => (ch === IPC.vmAction ? "task-9" : {}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("vm-1");
    const onTask = vi.fn();
    render(<ResourceDetails store={store} ipc={noIpc} onTask={onTask} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText("Éteindre"));
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
    // The host changes while the dialog is open, e.g. after a save of another vCenter.
    runInAction(() => {
      store.hosts = [...store.hosts, { id: "b", name: "b", address: "vc2", port: 443, username: "u@d" }];
    });
    store.select("b");
    await opts.ok();
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.vmAction, "a", "vm-1", "powerOff");
    expect(ipc.invoke).not.toHaveBeenCalledWith(IPC.vmAction, "b", "vm-1", "powerOff");
    expect(onTask).not.toHaveBeenCalled();
    expect(notifyOk).not.toHaveBeenCalled();
  });

  it("keeps the buttons enabled when the confirmation closes without ok nor cancel", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("vm-1");
    render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText("Éteindre"));
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    // Escape or a click on the backdrop: the dialog calls neither callback.
    expect((screen.getByText("Éteindre") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByText("Réinitialiser") as HTMLButtonElement).disabled).toBe(false);
  });

  it("enables the buttons again when another object is shown while an action runs", async () => {
    const { store, emit } = setup((ch) => (ch === IPC.vmAction ? new Promise(() => undefined) : {}));
    await flush();
    emit(IPC.evInventory, "a", [...objs, { id: "vm-2", kind: "vm", name: "db", powerState: "poweredOff" }], []);
    store.selectObject("vm-1");
    const view = render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText("Réinitialiser"));
    const opts = confirmOpen.mock.calls[0]?.[0] as { ok: () => Promise<void> };
    void opts.ok();
    await flush();
    view.rerender(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    expect((screen.getByText("Éteindre") as HTMLButtonElement).disabled).toBe(true);
    store.selectObject("vm-2");
    await flush();
    expect((screen.getByText("Démarrer") as HTMLButtonElement).disabled).toBe(false);
  });

  it("greys the console of a VM that is off, with the reason in the tooltip", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", [{ ...objs[0], powerState: "poweredOff" } as VsObject], []);
    store.selectObject("vm-1");
    render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    for (const label of ["Console", "Console vCenter"]) {
      const b = screen.getByText(label) as HTMLButtonElement;
      expect(b.disabled).toBe(true);
      expect(b.title).toBe("VM éteinte");
    }
  });

  it("greys the console without the ConsoleInteract privilege", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    runInAction(() => (store.privileges = { "vm-1": { "VirtualMachine.Interact.ConsoleInteract": false } }));
    store.selectObject("vm-1");
    render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    const b = screen.getByText("Console") as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("droit manquant : VirtualMachine.Interact.ConsoleInteract");
  });

  it("offers no console for a host", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("host-1");
    render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByText("Console")).toBeNull();
  });

  it("opens one console tab per VM, active, however many clicks", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("vm-1");
    render(<ResourceDetails store={store} ipc={noIpc} onTask={vi.fn()} onClose={vi.fn()} />);
    const b = screen.getByText("Console") as HTMLButtonElement;
    expect(b.disabled).toBe(false);
    fireEvent.click(b);
    store.setPanelTab("tasks");
    fireEvent.click(b);
    expect(store.consoleTabs.map((t) => t.title)).toEqual(["Console : web"]);
    expect(store.panelTab).toBe(store.consoleTabs[0]?.key);
  });

  it("opens the vCenter console of the VM on its vCenter", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("vm-1");
    const invoke = vi.fn(async () => undefined);
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke, listen: () => () => undefined }}
        onTask={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Console vCenter"));
    await flush();
    expect(invoke).toHaveBeenCalledWith(IPC.consoleWindow, "a", "vm-1", "web");
    expect(store.consoleTabs).toEqual([]);
  });

  it("shows why the vCenter console did not open", async () => {
    const { store, emit } = setup(() => ({}));
    await flush();
    emit(IPC.evInventory, "a", objs, []);
    store.selectObject("vm-1");
    const invoke = vi.fn(async () => {
      throw new Error("Error invoking remote method 'console:window': Error: fenetre console indisponible");
    });
    render(
      <ResourceDetails
        store={store}
        ipc={{ invoke, listen: () => () => undefined }}
        onTask={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Console vCenter"));
    await flush();
    expect(notifyError).toHaveBeenCalledWith("web : Fenêtre console indisponible.");
  });
});
