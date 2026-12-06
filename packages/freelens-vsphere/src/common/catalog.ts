import { Common } from "@freelensapp/extensions";
import { svgDataUri, VSPHERE_TILE_SVG } from "./logo";

export const VSPHERE_CATALOG_GROUP = "freelens.app";
export const VSPHERE_CATALOG_VERSION = "v1alpha1";
export const VSPHERE_ENTITY_KIND = "VsphereWorkspace";
export const VSPHERE_ENTITY_UID = "freelens-vsphere-workspace";
export const VSPHERE_PAGE_ID = "vsphere";
/** A ligature of the "Material Icons" font Freelens ships (Material Symbols names render empty). */
export const VSPHERE_ICON = "cloud";
/** Hotbar tile background of the entity, VMware blue. */
export const VSPHERE_ICON_BACKGROUND = "#0091da";

type PageOpener = (pageId: string) => void;

// Each bundle has its own copy of this module: only the renderer sets an opener.
let openPage: PageOpener | undefined;

/** The renderer extension passes its own `navigate`; `undefined` on deactivate. */
export function setVspherePageOpener(opener: PageOpener | undefined): void {
  openPage = opener;
}

/**
 * The one catalog entry of the extension. Main publishes it (`addCatalogSource`); the host
 * sends its data to the renderer, which rebuilds it with this class from the category.
 */
export class VsphereEntity extends Common.Catalog.CatalogEntity {
  readonly apiVersion = `${VSPHERE_CATALOG_GROUP}/${VSPHERE_CATALOG_VERSION}`;
  readonly kind = VSPHERE_ENTITY_KIND;

  onRun(): void {
    openPage?.(VSPHERE_PAGE_ID);
  }
}

/** The data of the entity, the same in both processes. */
export function vsphereEntity(): VsphereEntity {
  return new VsphereEntity({
    metadata: { uid: VSPHERE_ENTITY_UID, name: "vSphere", source: "freelens-vsphere", labels: {} },
    status: { phase: "available" },
    spec: { icon: { src: svgDataUri(VSPHERE_TILE_SVG), background: VSPHERE_ICON_BACKGROUND } },
  });
}

/** Category of the entity, registered in both processes: main filters its entities by category. */
export class VsphereCategory extends Common.Catalog.CatalogCategory {
  readonly apiVersion = "catalog.k8slens.dev/v1alpha1";
  readonly kind = "CatalogCategory";
  readonly metadata = { name: "vSphere", icon: VSPHERE_ICON };
  readonly spec = {
    group: VSPHERE_CATALOG_GROUP,
    versions: [{ name: VSPHERE_CATALOG_VERSION, entityClass: VsphereEntity }],
    names: { kind: VSPHERE_ENTITY_KIND },
  };
}
