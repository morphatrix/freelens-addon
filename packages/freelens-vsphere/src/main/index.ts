import { join } from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { VsphereCategory, vsphereEntity } from "../common/catalog";
import { ConsoleManager } from "./consoles";
import { AuthStateStore } from "./hosts/auth-state";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { createSessions, registerHandlers, tlsOf } from "./ipc";
import { HostWatcher } from "./watcher";

import type { Sessions } from "./ipc";

export class VsphereIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-vsphere";
/** Deactivation never waits longer than this for the Logout requests. */
const LOGOUT_TIMEOUT_MS = 3000;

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
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    const ipc = VsphereIpcMain.createInstance(this);
    try {
      await this.start(ipc);
    } catch (e) {
      this.consoles?.stopAll();
      this.consoles = undefined;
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
    const sessions = createSessions(registry, secrets, { auth });
    this.sessions = sessions;
    // Console IPC handlers come with the next step; deactivation already closes every console.
    this.consoles = new ConsoleManager({
      session: (hostId) => sessions.get(hostId),
      tls: (hostId) => {
        const host = registry.get(hostId);
        return host ? tlsOf(host) : undefined;
      },
      emit,
    });
    const watcher = new HostWatcher({ hosts: () => registry.list(), session: sessions.get, emit });
    this.watcher = watcher;
    registerHandlers(ipc, { registry, secrets, sessions, watcher });
    watcher.start();
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new VsphereCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([vsphereEntity()], { deep: false }));
  }

  async onDeactivate(): Promise<void> {
    this.consoles?.stopAll();
    this.consoles = undefined;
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
