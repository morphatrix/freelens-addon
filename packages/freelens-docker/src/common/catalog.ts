import { Common } from "@freelensapp/extensions";
import { DOCKER_TILE_SVG, svgDataUri } from "./logo";

export const DOCKER_CATALOG_GROUP = "freelens.app";
export const DOCKER_CATALOG_VERSION = "v1alpha1";
export const DOCKER_ENTITY_KIND = "DockerWorkspace";
export const DOCKER_ENTITY_UID = "freelens-docker-workspace";
export const DOCKER_PAGE_ID = "docker";
/** A ligature of the "Material Icons" font Freelens ships (Material Symbols names render empty). */
export const DOCKER_ICON = "inventory_2";
/** Hotbar tile background of the entity, Docker blue. */
const DOCKER_ICON_BACKGROUND = "#1d63ed";

type PageOpener = (pageId: string) => void;

// Each bundle has its own copy of this module: only the renderer sets an opener.
let openPage: PageOpener | undefined;

/** The renderer extension passes its own `navigate`; `undefined` on deactivate. */
export function setDockerPageOpener(opener: PageOpener | undefined): void {
  openPage = opener;
}

/**
 * The one catalog entry of the extension. Main publishes it (`addCatalogSource`); the host
 * sends its data to the renderer, which rebuilds it with this class from the category.
 */
export class DockerEntity extends Common.Catalog.CatalogEntity {
  readonly apiVersion = `${DOCKER_CATALOG_GROUP}/${DOCKER_CATALOG_VERSION}`;
  readonly kind = DOCKER_ENTITY_KIND;

  onRun(): void {
    openPage?.(DOCKER_PAGE_ID);
  }
}

/** The data of the entity, the same in both processes. */
export function dockerEntity(): DockerEntity {
  return new DockerEntity({
    metadata: { uid: DOCKER_ENTITY_UID, name: "Docker", source: "freelens-docker", labels: {} },
    status: { phase: "available" },
    spec: { icon: { src: svgDataUri(DOCKER_TILE_SVG), background: DOCKER_ICON_BACKGROUND } },
  });
}

/** Category of the entity, registered in both processes: main filters its entities by category. */
export class DockerCategory extends Common.Catalog.CatalogCategory {
  readonly apiVersion = "catalog.k8slens.dev/v1alpha1";
  readonly kind = "CatalogCategory";
  readonly metadata = { name: "Docker", icon: DOCKER_ICON };
  readonly spec = {
    group: DOCKER_CATALOG_GROUP,
    versions: [{ name: DOCKER_CATALOG_VERSION, entityClass: DockerEntity }],
    names: { kind: DOCKER_ENTITY_KIND },
  };
}
