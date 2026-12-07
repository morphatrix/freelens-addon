import { join } from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { ProxmoxCategory, proxmoxEntity } from "../common/catalog";
import { ConsoleManager } from "./consoles";
import { DetachedConsoles } from "./detached-console";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { createTransports, registerHandlers } from "./ipc";
import { SearchIndex } from "./search-index";
import { HostWatcher } from "./watcher";

import type { DetachedElectron, DetachedSession } from "./detached-console";

export class ProxmoxIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-proxmox";

/** Electron, loaded when the first detached console opens. */
async function detachedElectron(): Promise<DetachedElectron> {
  const { BrowserWindow, ipcMain, session } = await import("electron");
  return {
    BrowserWindow: BrowserWindow as unknown as DetachedElectron["BrowserWindow"],
    ipcMain: ipcMain as unknown as DetachedElectron["ipcMain"],
    fromPartition: (partition) => session.fromPartition(partition) as unknown as DetachedSession,
  };
}

export default class ProxmoxMain extends Main.LensExtension {
  private watcher?: HostWatcher;
  private consoles?: ConsoleManager;
  private detached?: DetachedConsoles;
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    const ipc = ProxmoxIpcMain.createInstance(this);
    try {
      await this.start(ipc);
    } catch (e) {
      this.detached?.close();
      this.detached = undefined;
      this.consoles?.stopAll();
      this.consoles = undefined;
      this.watcher?.stop();
      this.watcher = undefined;
      ProxmoxIpcMain.resetInstance();
      throw e;
    }
  }

  private async start(ipc: ProxmoxIpcMain): Promise<void> {
    const emit = (channel: string, ...args: unknown[]) => ipc.broadcast(channel, ...args);
    const warn = (message: string) => Common.logger.warn(`[${this.name}]: ${message}`);
    const registry = new HostRegistry(join(await this.getExtensionFileFolder(), "hosts.json"), warn);
    await registry.load();
    const secrets = new HostSecrets(Common.Credentials.forExtension(this));
    const transports = createTransports(registry, secrets, undefined, warn);
    const index = new SearchIndex();
    const watcher = new HostWatcher({
      hosts: () => registry.list(),
      transport: transports.get,
      emit,
      index,
      maintain: transports.maintain,
      via: (id) => {
        const a = transports.active(id);
        return a && !a.primary ? (a.node ?? a.address) : undefined;
      },
      warning: transports.warning,
    });
    this.watcher = watcher;
    const consoles = new ConsoleManager({ transport: transports.get, emit });
    this.consoles = consoles;
    const detached = new DetachedConsoles({ electron: detachedElectron, consoles, dir: import.meta.dirname });
    this.detached = detached;
    registerHandlers(ipc, {
      registry,
      secrets,
      watcher,
      index,
      transports,
      consoles,
      emit,
      closeDetachedConsoles: (hostId) => detached.close(hostId),
      consoleDetach: (host, guest) => detached.open(host, guest),
    });
    watcher.start();
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new ProxmoxCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([proxmoxEntity()], { deep: false }));
  }

  onDeactivate(): void {
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    this.detached?.close();
    this.detached = undefined;
    this.consoles?.stopAll();
    this.consoles = undefined;
    this.watcher?.stop();
    this.watcher = undefined;
    ProxmoxIpcMain.resetInstance();
  }
}
