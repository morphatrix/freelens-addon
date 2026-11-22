import { Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { ProxmoxCategory, proxmoxEntity } from "../common/catalog";

export class ProxmoxIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-proxmox";

export default class ProxmoxMain extends Main.LensExtension {
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    ProxmoxIpcMain.createInstance(this);
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new ProxmoxCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([proxmoxEntity()], { deep: false }));
  }

  onDeactivate(): void {
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    ProxmoxIpcMain.resetInstance();
  }
}
