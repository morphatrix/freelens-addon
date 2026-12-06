import { Main } from "@freelensapp/extensions";
import { observable } from "mobx";
import { VsphereCategory, vsphereEntity } from "../common/catalog";

export class VsphereIpcMain extends Main.Ipc {}

const CATALOG_SOURCE = "freelens-vsphere";

export default class VsphereMain extends Main.LensExtension {
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    VsphereIpcMain.createInstance(this);
    // Main's entity registry keeps only the entities whose category it knows.
    this.disposeCategory = Main.Catalog.catalogCategories.add(new VsphereCategory());
    this.addCatalogSource(CATALOG_SOURCE, observable.array([vsphereEntity()], { deep: false }));
  }

  onDeactivate(): void {
    this.removeCatalogSource(CATALOG_SOURCE);
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    VsphereIpcMain.resetInstance();
  }
}
