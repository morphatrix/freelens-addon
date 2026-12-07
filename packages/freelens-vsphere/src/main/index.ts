import { join } from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { VsphereCategory, vsphereEntity } from "../common/catalog";
import { ConsoleWindows, openConsoleWindow } from "./console-window";
import { ConsoleManager } from "./consoles";
import { DetachedConsoles } from "./detached-console";
import { AuthStateStore } from "./hosts/auth-state";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { CONSOLE_BLOCKED, createSessions, registerHandlers, tlsOf } from "./ipc";
import { SearchIndex } from "./search-index";
import { TransferManager } from "./vim/transfer";
import { HostWatcher } from "./watcher";

import type { ConsoleWindowDeps } from "./console-window";
import type { DetachedElectron, DetachedSession } from "./detached-console";
import type { Sessions } from "./ipc";
import type { TransferDialogs } from "./ipc-storage";

export class VsphereIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-vsphere";
/** Deactivation never waits longer than this for the Logout requests. */
const LOGOUT_TIMEOUT_MS = 3000;

/** Electron, loaded only when a console window is opened, as the window classes the window code needs. */
async function electronWindow(): Promise<Pick<ConsoleWindowDeps, "BrowserWindow" | "fromPartition">> {
  const { BrowserWindow, session } = await import("electron");
  return {
    BrowserWindow,
    fromPartition: (partition) => session.fromPartition(partition),
  };
}

/** Electron, loaded when the first detached console opens. */
async function detachedElectron(): Promise<DetachedElectron> {
  const { BrowserWindow, ipcMain, session } = await import("electron");
  return {
    BrowserWindow: BrowserWindow as unknown as DetachedElectron["BrowserWindow"],
    ipcMain: ipcMain as unknown as DetachedElectron["ipcMain"],
    fromPartition: (partition) => session.fromPartition(partition) as unknown as DetachedSession,
  };
}

/** Open and save dialogs of the transfers, attached to the window of the view that asked. */
const transferDialogs: TransferDialogs = {
  async open(owner) {
    const { BrowserWindow, dialog } = await import("electron");
    const win = BrowserWindow.fromWebContents(owner as unknown as Electron.WebContents);
    const opts = { properties: ["openFile" as const] };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? undefined : r.filePaths[0];
  },
  async save(owner, defaultName) {
    const { BrowserWindow, dialog } = await import("electron");
    const win = BrowserWindow.fromWebContents(owner as unknown as Electron.WebContents);
    const opts = { defaultPath: defaultName };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    return r.canceled ? undefined : r.filePath;
  },
};

/** Best effort: logs every session out, bounded by a short timeout. */
async function logoutAll(sessions: Sessions | undefined): Promise<void> {
  if (!sessions) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    sessions.dropAll().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LOGOUT_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
}

export default class VsphereMain extends Main.LensExtension {
  private watcher?: HostWatcher;
  private sessions?: Sessions;
  private consoles?: ConsoleManager;
  private transfers?: TransferManager;
  private consoleWindows?: ConsoleWindows;
  private detached?: DetachedConsoles;
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    const ipc = VsphereIpcMain.createInstance(this);
    try {
      await this.start(ipc);
    } catch (e) {
      this.transfers?.cancelAll();
      this.transfers = undefined;
      this.consoles?.stopAll();
      this.consoles = undefined;
      this.consoleWindows?.close();
      this.consoleWindows = undefined;
      this.detached?.close();
      this.detached = undefined;
      this.watcher?.stop();
      this.watcher = undefined;
      const sessions = this.sessions;
      this.sessions = undefined;
      VsphereIpcMain.resetInstance();
      await logoutAll(sessions);
      throw e;
    }
  }

  private async start(ipc: VsphereIpcMain): Promise<void> {
    const emit = (channel: string, ...args: unknown[]) => ipc.broadcast(channel, ...args);
    const warn = (message: string) => Common.logger.warn(`[${this.name}]: ${message}`);
    const folder = await this.getExtensionFileFolder();
    const registry = new HostRegistry(join(folder, "hosts.json"), warn);
    await registry.load();
    // Login blocks survive a restart: a password refused before is not sent again by the next activation. An
    // unreadable state blocks every vCenter of the registry.
    const auth = new AuthStateStore(join(folder, "auth-state.json"), warn);
    await auth.load(registry.list().map((h) => h.id));
    const secrets = new HostSecrets(Common.Credentials.forExtension(this));
    const consoleWindows = new ConsoleWindows();
    this.consoleWindows = consoleWindows;
    // A session that gets blocked ends the consoles and console windows of its host.
    const sessions = createSessions(registry, secrets, {
      auth,
      onBlocked: (hostId) => {
        this.transfers?.cancelHost(hostId);
        this.consoles?.stopHost(hostId, CONSOLE_BLOCKED);
        consoleWindows.close(hostId);
        this.detached?.close(hostId);
      },
    });
    this.sessions = sessions;
    // Console events are broadcast: the extension IPC API has no send to one webContents. The session id, a random
    // UUID known only to the view that started it, selects the listener.
    const consoles = new ConsoleManager({
      session: (hostId) => sessions.get(hostId),
      tls: (hostId) => {
        const host = registry.get(hostId);
        return host ? tlsOf(host) : undefined;
      },
      emit,
    });
    this.consoles = consoles;
    const transfers = new TransferManager();
    this.transfers = transfers;
    const detached = new DetachedConsoles({ electron: detachedElectron, consoles, dir: import.meta.dirname });
    this.detached = detached;
    const index = new SearchIndex();
    const watcher = new HostWatcher({ hosts: () => registry.list(), session: sessions.get, emit, index });
    this.watcher = watcher;
    registerHandlers(ipc, {
      registry,
      secrets,
      sessions,
      watcher,
      index,
      consoles,
      transfers: { manager: transfers, dialogs: transferDialogs },
      cancelTransfers: (hostId) => transfers.cancelHost(hostId),
      closeConsoleWindows: (hostId) => consoleWindows.close(hostId),
      closeDetachedConsoles: (hostId) => detached.close(hostId),
      consoleDetach: (host, vm) => detached.open(host, vm),
      consoleWindow: async (host, session, vm) =>
        openConsoleWindow({ ...(await electronWindow()), session, windows: consoleWindows }, host, vm),
    });
    watcher.start();
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new VsphereCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([vsphereEntity()], { deep: false }));
  }

  async onDeactivate(): Promise<void> {
    this.transfers?.cancelAll();
    this.transfers = undefined;
    this.consoles?.stopAll();
    this.consoles = undefined;
    this.consoleWindows?.close();
    this.consoleWindows = undefined;
    this.detached?.close();
    this.detached = undefined;
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    this.watcher?.stop();
    this.watcher = undefined;
    const sessions = this.sessions;
    this.sessions = undefined;
    VsphereIpcMain.resetInstance();
    await logoutAll(sessions);
  }
}
