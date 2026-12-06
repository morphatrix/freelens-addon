/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

/** Private Electron channel: the detached console page calls main, which answers with `ipcMain.handle`. */
export const detachedInvokeChannel = "freelens-proxmox:detached:invoke";

/** Private Electron channel: main pushes `(channelName, ...args)` to one detached console page. */
export const detachedEventChannel = "freelens-proxmox:detached:event";

/** The business channel name of the page's first call, which returns the window's binding. */
export const detachedInitChannel = "init";

/** The business channel name of the page's full screen request. */
export const detachedFullScreenChannel = "fullscreen";

/** What a detached console window is bound to: one VNC console of one guest. */
export interface DetachedBinding {
  hostId: string;
  node: string;
  kind: "qemu" | "lxc";
  vmid: number;
  name: string;
}
