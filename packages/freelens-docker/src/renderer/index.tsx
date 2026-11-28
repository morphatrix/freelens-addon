import { Renderer } from "@freelensapp/extensions";
import { DOCKER_ICON, DOCKER_PAGE_ID, DockerCategory, setDockerPageOpener } from "../common/catalog";
import { DOCKER_MARK_SVG, svgDataUri } from "../common/logo";
import { ErrorBoundary, withPageErrorBoundary } from "./components/error-boundary";
import { DockerIpcRenderer } from "./ipc";
import { DockerPage } from "./pages/docker-page";

// Every page renders inside an error boundary, so that an error it throws stays in its place.
export default class DockerRenderer extends Renderer.LensExtension {
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    DockerIpcRenderer.createInstance(this);
    setDockerPageOpener((pageId) => void this.navigate(pageId));
    this.disposeCategory = Renderer.Catalog.catalogCategories.add(new DockerCategory());
  }

  async onDeactivate(): Promise<void> {
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    setDockerPageOpener(undefined);
    DockerIpcRenderer.resetInstance();
  }

  globalPages: Renderer.LensExtension["globalPages"] = [
    {
      id: DOCKER_PAGE_ID,
      components: {
        Page: () => <DockerPage ipc={DockerIpcRenderer.getInstance()} />,
      },
    },
  ].map((registration) => withPageErrorBoundary(this, registration));

  welcomeMenus: Renderer.LensExtension["welcomeMenus"] = [
    {
      title: "Docker",
      icon: DOCKER_ICON,
      click: () => void this.navigate(DOCKER_PAGE_ID),
    },
  ];

  statusBarItems: Renderer.LensExtension["statusBarItems"] = [
    {
      components: {
        position: "left",
        Item: () => (
          <ErrorBoundary extension={this} fallback="nothing">
            <div className="flex items-center gaps hover-highlight" onClick={() => void this.navigate(DOCKER_PAGE_ID)}>
              <img src={svgDataUri(DOCKER_MARK_SVG)} width={14} height={14} alt="" />
              <span>Docker</span>
            </div>
          </ErrorBoundary>
        ),
      },
    },
  ];
}
