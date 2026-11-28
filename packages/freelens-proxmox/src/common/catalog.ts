import { Common } from "@freelensapp/extensions";
import { PROXMOX_TILE_SVG, svgDataUri } from "./logo";

export const PROXMOX_CATALOG_GROUP = "freelens.app";
export const PROXMOX_CATALOG_VERSION = "v1alpha1";
export const PROXMOX_ENTITY_KIND = "ProxmoxWorkspace";
export const PROXMOX_ENTITY_UID = "freelens-proxmox-workspace";
export const PROXMOX_PAGE_ID = "proxmox";
/** A ligature of the "Material Icons" font Freelens ships (Material Symbols names render empty). */
export const PROXMOX_ICON = "dns";
/** Hotbar tile background of the entity, Proxmox orange. */
export const PROXMOX_ICON_BACKGROUND = "#e57000";

type PageOpener = (pageId: string) => void;

// Each bundle has its own copy of this module: only the renderer sets an opener.
let openPage: PageOpener | undefined;

/** The renderer extension passes its own `navigate`; `undefined` on deactivate. */
export function setProxmoxPageOpener(opener: PageOpener | undefined): void {
  openPage = opener;
}

/**
 * The one catalog entry of the extension. Main publishes it (`addCatalogSource`); the host
 * sends its data to the renderer, which rebuilds it with this class from the category.
 */
export class ProxmoxEntity extends Common.Catalog.CatalogEntity {
  readonly apiVersion = `${PROXMOX_CATALOG_GROUP}/${PROXMOX_CATALOG_VERSION}`;
  readonly kind = PROXMOX_ENTITY_KIND;

  onRun(): void {
    openPage?.(PROXMOX_PAGE_ID);
  }
}

/** The data of the entity, the same in both processes. */
export function proxmoxEntity(): ProxmoxEntity {
  return new ProxmoxEntity({
    metadata: { uid: PROXMOX_ENTITY_UID, name: "Proxmox", source: "freelens-proxmox", labels: {} },
    status: { phase: "available" },
    spec: { icon: { src: svgDataUri(PROXMOX_TILE_SVG), background: PROXMOX_ICON_BACKGROUND } },
  });
}

/** Category of the entity, registered in both processes: main filters its entities by category. */
export class ProxmoxCategory extends Common.Catalog.CatalogCategory {
  readonly apiVersion = "catalog.k8slens.dev/v1alpha1";
  readonly kind = "CatalogCategory";
  readonly metadata = { name: "Proxmox", icon: PROXMOX_ICON };
  readonly spec = {
    group: PROXMOX_CATALOG_GROUP,
    versions: [{ name: PROXMOX_CATALOG_VERSION, entityClass: ProxmoxEntity }],
    names: { kind: PROXMOX_ENTITY_KIND },
  };
}
