// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { rfbs, FakeRfb } = vi.hoisted(() => {
  const rfbs: { options?: unknown; disconnected: boolean }[] = [];
  class FakeRfb {
    scaleViewport = false;
    resizeSession = true;
    disconnected = false;
    constructor(
      readonly target: HTMLElement,
      readonly channel: unknown,
      readonly options?: unknown,
    ) {
      rfbs.push(this);
    }
    private listeners = new Map<string, ((e: { detail: { clean: boolean } }) => void)[]>();
    addEventListener(type: string, fn: (e: { detail: { clean: boolean } }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      // Like noVNC 1.7.0: the channel closing dispatches disconnect synchronously.
      if (type === "disconnect") {
        (this.channel as { onclose: unknown }).onclose = () => {
          for (const l of this.listeners.get("disconnect") ?? []) l({ detail: { clean: true } });
        };
      }
    }
    focus() {}
    sendCtrlAltDel() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  return { rfbs, FakeRfb };
});

vi.mock("@novnc/novnc", () => ({ default: FakeRfb }));

vi.mock("@freelensapp/extensions", () => {
  const box = ({ children }: { children?: unknown }) => <div>{children as never}</div>;
  return {
    Renderer: {
      Component: {
        Button: ({ label, onClick, disabled }: { label?: string; onClick?: () => void; disabled?: boolean }) => (
          <button type="button" onClick={onClick} disabled={disabled}>
            {label}
          </button>
        ),
        DrawerItem: box,
        Icon: ({ tooltip, onClick }: { tooltip?: string; onClick?: (e: unknown) => void }) => (
          <i aria-label={tooltip} onClick={(e) => onClick?.(e)} />
        ),
        Spinner: () => <span />,
        Table: box,
        TableHead: box,
        TableRow: box,
        TableCell: box,
        Tabs: box,
        Tab: ({ label }: { label?: unknown }) => <div>{label as never}</div>,
      },
    },
  };
});

import { CONSOLE_HOST_CHANGED, IPC } from "../../common/types";
import { VsphereStore } from "../store";
import { clampPanelHeight } from "./console-panel";
import { TasksPanel } from "./tasks-panel";

import type { IpcLike } from "../store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  start: () => Promise<void> = async () => undefined;
  async invoke(channel: string, ...args: any[]): Promise<any> {
    this.invokes.push([channel, ...args]);
    if (channel === IPC.consoleStart) return this.start();
    if (channel === IPC.events) return [];
    return undefined;
  }
  listen(channel: string, l: Listener) {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(l);
    this.listeners.set(channel, set);
    return () => set.delete(l);
  }
  emit(channel: string, ...args: any[]) {
    for (const l of this.listeners.get(channel) ?? []) l({}, ...args);
  }
  calls(channel: string) {
    return this.invokes.filter((i) => i[0] === channel);
  }
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

function setup(start?: () => Promise<void>) {
  const ipc = new FakeIpc();
  if (start) ipc.start = start;
  const store = new VsphereStore();
  render(
    <TasksPanel ipc={ipc} store={store} hostId="a" tasks={[]} active={null} onOpen={vi.fn()} onUpdate={vi.fn()} />,
  );
  const open = async (vmId = "vm-1", name = "web") => {
    act(() => store.openConsole("a", { id: vmId, name }));
    await flush();
  };
  return { ipc, store, open };
}

afterEach(() => {
  cleanup();
  rfbs.length = 0;
});

describe("console tabs of the bottom panel", () => {
  it("starts a session for the VM and hands noVNC the channel, with no credentials", async () => {
    const { ipc, open } = setup();
    await open();
    expect(screen.getByText("Console : web")).toBeTruthy();
    const [call] = ipc.calls(IPC.consoleStart);
    expect(call?.slice(2)).toEqual(["a", "vm-1"]);
    expect(rfbs).toHaveLength(1);
    expect(rfbs[0]?.options).toBeUndefined();
  });

  it("Détacher opens the window with the VM then closes the tab", async () => {
    const { ipc, store, open } = setup();
    await open();
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect(ipc.calls(IPC.consoleDetach)).toEqual([[IPC.consoleDetach, "a", "vm-1", "web"]]);
    expect(store.consoleTabs).toEqual([]);
    expect(ipc.calls(IPC.consoleStop)).toHaveLength(1);
  });

  it("Détacher is disabled while the request is pending", async () => {
    const { ipc, open } = setup();
    let release: () => void = () => undefined;
    const invoke = ipc.invoke.bind(ipc);
    let detaches = 0;
    ipc.invoke = (channel: string, ...args: any[]) => {
      if (channel !== IPC.consoleDetach) return invoke(channel, ...args);
      detaches++;
      return new Promise<void>((r) => (release = r));
    };
    await open();
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect((screen.getByText("Détacher") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Détacher"));
    expect(detaches).toBe(1);
    release();
    await flush();
  });

  it("Détacher keeps the tab and shows the error when main refuses", async () => {
    const { ipc, store, open } = setup();
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (channel: string, ...args: any[]) => {
      if (channel === IPC.consoleDetach) throw new Error("fenetre console indisponible");
      return invoke(channel, ...args);
    };
    await open();
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect(store.consoleTabs).toHaveLength(1);
    expect(screen.getByText(/Fenêtre console indisponible/)).toBeTruthy();
  });

  it("closing the tab stops its session", async () => {
    const { ipc, store, open } = setup();
    await open();
    const id = ipc.calls(IPC.consoleStart)[0]?.[1];
    fireEvent.click(screen.getByLabelText("Fermer"));
    await flush();
    expect(store.consoleTabs).toEqual([]);
    expect(screen.queryByText("Console : web")).toBeNull();
    expect(ipc.calls(IPC.consoleStop)).toEqual([[IPC.consoleStop, id]]);
    expect(rfbs[0]?.disconnected).toBe(true);
  });

  it("offers the vCenter console when the ESXi cannot be reached", async () => {
    const { ipc, open } = setup(async () => {
      throw new Error("Error invoking remote method 'console:start': Error: ESXi injoignable (10.0.0.49:443)");
    });
    await open();
    expect(screen.getByText("ESXi injoignable (10.0.0.49:443)")).toBeTruthy();
    fireEvent.click(screen.getByText("Ouvrir la console vCenter"));
    await flush();
    expect(ipc.calls(IPC.consoleWindow)).toEqual([[IPC.consoleWindow, "a", "vm-1", "web"]]);
  });

  it("offers the vCenter console when the ESXi certificate is not recognised", async () => {
    const { open } = setup(async () => {
      throw new Error("Error invoking remote method 'console:start': Error: certificat ESXi non reconnu");
    });
    await open();
    expect(screen.getByText("Ouvrir la console vCenter")).toBeTruthy();
  });

  it("offers the vCenter console when the ESXi refuses the upgrade, with accents", async () => {
    const { open } = setup(async () => {
      throw new Error("Error invoking remote method 'console:start': Error: console refusee par l ESXi (HTTP 503)");
    });
    await open();
    expect(screen.getByText("Console refusée par l’ESXi (HTTP 503)")).toBeTruthy();
    expect(screen.getByText("Ouvrir la console vCenter")).toBeTruthy();
  });

  it("does not offer the vCenter console for another error", async () => {
    const { open } = setup(async () => {
      throw new Error("Error invoking remote method 'console:start': Error: connexion bloquee");
    });
    await open();
    expect(screen.getByText("Connexion bloquée.")).toBeTruthy();
    expect(screen.queryByText("Ouvrir la console vCenter")).toBeNull();
  });

  it("keeps the tab and its session when another vCenter is selected", async () => {
    const { ipc, store, open } = setup();
    await open();
    act(() => store.select("b"));
    await flush();
    expect(screen.getByText("Console : web")).toBeTruthy();
    expect(ipc.calls(IPC.consoleStop)).toEqual([]);
  });

  it("closes the tab when main ends the session because its vCenter was deleted or modified", async () => {
    const { ipc, store, open } = setup();
    await open();
    await open("vm-3", "app");
    const id = ipc.calls(IPC.consoleStart)[0]?.[1];
    act(() => ipc.emit(IPC.evConsoleEnd, id, CONSOLE_HOST_CHANGED));
    await flush();
    expect(store.consoleTabs.map((t) => t.title)).toEqual(["Console : app"]);
  });

  it("closes the tab when the start was cancelled because its vCenter was deleted or modified", async () => {
    const { store, open } = setup(async () => {
      throw new Error(`Error invoking remote method 'console:start': Error: ${CONSOLE_HOST_CHANGED}`);
    });
    await open();
    expect(store.consoleTabs).toEqual([]);
  });

  it("keeps the tab with the reason when the session ends otherwise", async () => {
    const { ipc, store, open } = setup();
    await open();
    const id = ipc.calls(IPC.consoleStart)[0]?.[1];
    act(() => ipc.emit(IPC.evConsoleEnd, id, "connexion perdue"));
    await flush();
    expect(store.consoleTabs).toHaveLength(1);
    expect(screen.getByText("connexion perdue")).toBeTruthy();
  });
});

describe("clampPanelHeight", () => {
  it("caps at 60 percent of the zone", () => {
    expect(clampPanelHeight(900, 1000)).toBe(600);
  });
  it("keeps 160 px for the list", () => {
    expect(clampPanelHeight(900, 500)).toBe(300);
    expect(clampPanelHeight(900, 600, 100)).toBe(340);
  });
  it("never goes under the minimum", () => {
    expect(clampPanelHeight(10, 1000)).toBe(120);
    expect(clampPanelHeight(300, 200)).toBe(120);
  });
  it("keeps a valid request", () => {
    expect(clampPanelHeight(320, 1000)).toBe(320);
  });
});
