/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Preload of the detached console window. A sandboxed preload can only require
// "electron"; it exposes the bridge below and nothing else to the page.

import { contextBridge, ipcRenderer } from "electron";
import {
  detachedEventChannel,
  detachedFullScreenChannel,
  detachedInitChannel,
  detachedInvokeChannel,
} from "../common/detached";

import type { IpcRendererEvent } from "electron";

const consoleBridge = {
  invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke(detachedInvokeChannel, channel, ...args),

  listen(channel: string, fn: (event: unknown, ...args: unknown[]) => void): () => void {
    const handler = (_event: IpcRendererEvent, name: unknown, ...args: unknown[]) => {
      // The event carries ipcRenderer as its sender; the page never gets it.
      if (name === channel) fn(undefined, ...args);
    };
    ipcRenderer.on(detachedEventChannel, handler);
    return () => {
      ipcRenderer.removeListener(detachedEventChannel, handler);
    };
  },

  init: (): Promise<{ hostId: string; vmId: string; vmName: string }> =>
    ipcRenderer.invoke(detachedInvokeChannel, detachedInitChannel) as Promise<{
      hostId: string;
      vmId: string;
      vmName: string;
    }>,

  setFullScreen(on: boolean): void {
    void ipcRenderer.invoke(detachedInvokeChannel, detachedFullScreenChannel, on);
  },
};

contextBridge.exposeInMainWorld("consoleBridge", consoleBridge);
