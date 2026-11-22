import { join } from "node:path";
import { Common, Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { DockerCategory, dockerEntity } from "../common/catalog";
import { SessionManager } from "./docker/sessions";
import { HostWatcher } from "./docker/watcher";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { dockerClients, registerHandlers, shutdown } from "./ipc";
import { connectSsh2, SshPool } from "./ssh/pool";

import type { MainDeps } from "./ipc";

export class DockerIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-docker";

export default class DockerMain extends Main.LensExtension {
  private deps?: MainDeps;
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    const ipc = DockerIpcMain.createInstance(this);
    try {
      await this.start(ipc);
    } catch (e) {
      if (this.deps) shutdown(this.deps);
      this.deps = undefined;
      DockerIpcMain.resetInstance();
      throw e;
    }
  }

  private async start(ipc: DockerIpcMain): Promise<void> {
    const emit = (channel: string, ...args: unknown[]) => ipc.broadcast(channel, ...args);
    const log = (message: string) => Common.logger.info(`[${this.name}]: ${message}`);
    const warn = (message: string) => Common.logger.warn(`[${this.name}]: ${message}`);
    const registry = new HostRegistry(join(await this.getExtensionFileFolder(), "hosts.json"), warn);
    await registry.load();
    const secrets = new HostSecrets(Common.Credentials.forExtension(this));
    const pool = new SshPool({ connect: connectSsh2 });
    const docker = dockerClients(registry, secrets, pool);
    const watcher = new HostWatcher({ hosts: () => registry.list(), docker: docker.forHost, emit });
    const sessions = new SessionManager({ docker: docker.forId, emit });
    this.deps = { registry, secrets, pool, watcher, sessions, docker, pendingKeys: new Map(), log };
    registerHandlers(ipc, this.deps);
    watcher.start();
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new DockerCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([dockerEntity()], { deep: false }));
  }

  onDeactivate(): void {
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    if (this.deps) shutdown(this.deps);
    this.deps = undefined;
    DockerIpcMain.resetInstance();
  }
}
