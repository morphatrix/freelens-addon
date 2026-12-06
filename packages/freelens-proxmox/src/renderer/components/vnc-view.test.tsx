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
    addEventListener() {}
    focus() {}
    sendCtrlAltDel() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  return { rfbs, FakeRfb };
});

vi.mock("@novnc/novnc", () => ({ default: FakeRfb }));

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({ label, onClick, disabled }: { label?: string; onClick?: () => void; disabled?: boolean }) => (
        <button type="button" onClick={onClick} disabled={disabled}>
          {label}
        </button>
      ),
    },
  },
}));

import { IPC } from "../../common/types";
import { VncView } from "./vnc-view";

import type { IpcLike } from "../store";
import type { ConsoleTab } from "./console-panel";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  detach: () => Promise<void> = async () => undefined;
  async invoke(channel: string, ...args: any[]): Promise<any> {
    this.invokes.push([channel, ...args]);
    if (channel === IPC.consoleVncStart) return { password: "pw" };
    if (channel === IPC.consoleDetach) return this.detach();
    return undefined;
  }
  listen(channel: string, l: Listener) {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(l);
    this.listeners.set(channel, set);
    return () => set.delete(l);
  }
  calls(channel: string) {
    return this.invokes.filter((i) => i[0] === channel);
  }
}

const tab = {
  key: "vnc:a:pve1:qemu:101",
  hostId: "a",
  node: "pve1",
  title: "web (101)",
  gen: 0,
  kind: "vnc",
  vmKind: "qemu",
  vmid: 101,
} as ConsoleTab & { kind: "vnc" };

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

async function setup() {
  const ipc = new FakeIpc();
  const onDetached = vi.fn();
  render(<VncView ipc={ipc} tab={tab} active onDetached={onDetached} />);
  await flush();
  return { ipc, onDetached };
}

afterEach(() => {
  cleanup();
  rfbs.length = 0;
});

describe("VncView Détacher", () => {
  it("opens the detached window for the guest then asks the page to close the tab", async () => {
    const { ipc, onDetached } = await setup();
    expect(rfbs).toHaveLength(1);
    expect(rfbs[0]?.options).toEqual({ credentials: { password: "pw" } });
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect(ipc.calls(IPC.consoleDetach)).toEqual([[IPC.consoleDetach, "a", "pve1", "qemu", 101, "web (101)"]]);
    expect(onDetached).toHaveBeenCalledWith(tab.key);
  });

  it("closes the tab when main ends the session because the guest was detached", async () => {
    const { ipc, onDetached } = await setup();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)![1];
    for (const l of ipc.listeners.get(IPC.evConsoleEnd) ?? []) l({}, id, "console detachee");
    await flush();
    expect(onDetached).toHaveBeenCalledWith(tab.key);
  });

  it("keeps the tab and shows the error when main refuses", async () => {
    const { ipc, onDetached } = await setup();
    ipc.detach = async () => {
      throw new Error("fenetre console indisponible");
    };
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect(onDetached).not.toHaveBeenCalled();
    expect(screen.getByText(/fenetre console indisponible/)).toBeTruthy();
    expect((screen.getByText("Détacher") as HTMLButtonElement).disabled).toBe(false);
  });

  it("is disabled while the request is pending", async () => {
    const { ipc } = await setup();
    let release: () => void = () => undefined;
    ipc.detach = () => new Promise<void>((r) => (release = r));
    fireEvent.click(screen.getByText("Détacher"));
    await flush();
    expect((screen.getByText("Détacher") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Détacher"));
    expect(ipc.calls(IPC.consoleDetach)).toHaveLength(1);
    release();
    await flush();
  });
});
