import { join } from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { ProxmoxCategory, proxmoxEntity } from "../common/catalog";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { createTransports, registerHandlers } from "./ipc";
import { HostWatcher } from "./watcher";

export class ProxmoxIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-proxmox";

export default class ProxmoxMain extends Main.LensExtension {
  private watcher?: HostWatcher;
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    const ipc = ProxmoxIpcMain.createInstance(this);
    try {
      await this.start(ipc);
    } catch (e) {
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
    const transports = createTransports(registry, secrets);
    const watcher = new HostWatcher({ hosts: () => registry.list(), transport: transports.get, emit });
    this.watcher = watcher;
    registerHandlers(ipc, { registry, secrets, watcher, transports });
    watcher.start();
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new ProxmoxCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([proxmoxEntity()], { deep: false }));
  }

  onDeactivate(): void {
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    this.watcher?.stop();
    this.watcher = undefined;
    ProxmoxIpcMain.resetInstance();
  }
}
