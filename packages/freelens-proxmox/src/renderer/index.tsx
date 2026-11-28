import { Renderer } from "@freelensapp/extensions";
import { PROXMOX_ICON, PROXMOX_PAGE_ID, ProxmoxCategory, setProxmoxPageOpener } from "../common/catalog";
import { PROXMOX_MARK_SVG, svgDataUri } from "../common/logo";
import { ErrorBoundary, withPageErrorBoundary } from "./components/error-boundary";
import { ProxmoxIpcRenderer } from "./ipc";
import { ProxmoxPage } from "./pages/proxmox-page";

// Every page renders inside an error boundary, so that an error it throws stays in its place.
export default class ProxmoxRenderer extends Renderer.LensExtension {
  private disposeCategory?: () => void;

  async onActivate(): Promise<void> {
    ProxmoxIpcRenderer.createInstance(this);
    setProxmoxPageOpener((pageId) => void this.navigate(pageId));
    this.disposeCategory = Renderer.Catalog.catalogCategories.add(new ProxmoxCategory());
  }

  async onDeactivate(): Promise<void> {
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    setProxmoxPageOpener(undefined);
    ProxmoxIpcRenderer.resetInstance();
  }

  globalPages: Renderer.LensExtension["globalPages"] = [
    {
      id: PROXMOX_PAGE_ID,
      components: {
        Page: () => <ProxmoxPage ipc={ProxmoxIpcRenderer.getInstance()} />,
      },
    },
  ].map((registration) => withPageErrorBoundary(this, registration));

  welcomeMenus: Renderer.LensExtension["welcomeMenus"] = [
    {
      title: "Proxmox",
      icon: PROXMOX_ICON,
      click: () => void this.navigate(PROXMOX_PAGE_ID),
    },
  ];

  statusBarItems: Renderer.LensExtension["statusBarItems"] = [
    {
      components: {
        position: "left",
        Item: () => (
          <ErrorBoundary extension={this} fallback="nothing">
            <div className="flex items-center gaps hover-highlight" onClick={() => void this.navigate(PROXMOX_PAGE_ID)}>
              <img src={svgDataUri(PROXMOX_MARK_SVG)} width={14} height={14} alt="" />
              <span>Proxmox</span>
            </div>
          </ErrorBoundary>
        ),
      },
    },
  ];
}
