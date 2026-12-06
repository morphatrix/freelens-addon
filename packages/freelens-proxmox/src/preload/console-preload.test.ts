/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: unknown, ...args: unknown[]) => void;

const mocks = vi.hoisted(() => ({
  exposed: {} as Record<string, any>,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => {
      mocks.exposed[key] = api;
    },
  },
  ipcRenderer: { invoke: mocks.invoke, on: mocks.on, removeListener: mocks.removeListener },
}));

describe("console preload", () => {
  beforeEach(async () => {
    vi.resetModules();
    mocks.invoke.mockReset();
    mocks.on.mockReset();
    mocks.removeListener.mockReset();
    await import("./console-preload");
  });

  it("exposes consoleBridge only", () => {
    expect(Object.keys(mocks.exposed)).toEqual(["consoleBridge"]);
  });

  it("routes invoke through the private channel with the business name first", async () => {
    mocks.invoke.mockResolvedValue("ok");
    await expect(mocks.exposed.consoleBridge.invoke("frame", 1, 2)).resolves.toBe("ok");
    expect(mocks.invoke).toHaveBeenCalledWith("freelens-proxmox:detached:invoke", "frame", 1, 2);
  });

  it("init and setFullScreen use their channel names", async () => {
    mocks.invoke.mockResolvedValue({ hostId: "h", node: "pve1", kind: "qemu", vmid: 100, name: "n" });
    await mocks.exposed.consoleBridge.init();
    mocks.exposed.consoleBridge.setFullScreen(true);
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "freelens-proxmox:detached:invoke", "init");
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "freelens-proxmox:detached:invoke", "fullscreen", true);
  });

  it("listen forwards only the matching channel and returns an unsubscribe", () => {
    const fn = vi.fn();
    const off = mocks.exposed.consoleBridge.listen("frame", fn);
    expect(mocks.on).toHaveBeenCalledWith("freelens-proxmox:detached:event", expect.any(Function));
    const handler = mocks.on.mock.calls[0][1] as Listener;
    handler({ sender: 1 }, "other", "x");
    expect(fn).not.toHaveBeenCalled();
    handler({ sender: 1 }, "frame", "a", "b");
    expect(fn).toHaveBeenCalledWith(undefined, "a", "b");
    off();
    expect(mocks.removeListener).toHaveBeenCalledWith("freelens-proxmox:detached:event", handler);
  });
});
