import { Renderer } from "@freelensapp/extensions";
import { setVspherePageOpener, VSPHERE_ICON, VSPHERE_PAGE_ID, VsphereCategory } from "../common/catalog";
import { svgDataUri, VSPHERE_MARK_SVG } from "../common/logo";
import { ErrorBoundary, withPageErrorBoundary } from "./components/error-boundary";
import { VsphereIpcRenderer } from "./ipc";
import { VspherePage } from "./pages/vsphere-page";
import { resetTransfers, startTransferListener } from "./transfers-store";

// Every page renders inside an error boundary, so that an error it throws stays in its place.
export default class VsphereRenderer extends Renderer.LensExtension {
  private disposeCategory?: () => void;
  private disposeTransfers?: () => void;

  async onActivate(): Promise<void> {
    VsphereIpcRenderer.createInstance(this);
    setVspherePageOpener((pageId) => void this.navigate(pageId));
    this.disposeTransfers = startTransferListener(VsphereIpcRenderer.getInstance());
    this.disposeCategory = Renderer.Catalog.catalogCategories.add(new VsphereCategory());
  }

  async onDeactivate(): Promise<void> {
    this.disposeCategory?.();
    this.disposeCategory = undefined;
    this.disposeTransfers?.();
    this.disposeTransfers = undefined;
    resetTransfers();
    setVspherePageOpener(undefined);
    VsphereIpcRenderer.resetInstance();
  }

  globalPages: Renderer.LensExtension["globalPages"] = [
    {
      id: VSPHERE_PAGE_ID,
      components: {
        Page: () => <VspherePage ipc={VsphereIpcRenderer.getInstance()} />,
      },
    },
  ].map((registration) => withPageErrorBoundary(this, registration));

  welcomeMenus: Renderer.LensExtension["welcomeMenus"] = [
    {
      title: "vSphere",
      icon: VSPHERE_ICON,
      click: () => void this.navigate(VSPHERE_PAGE_ID),
    },
  ];

  statusBarItems: Renderer.LensExtension["statusBarItems"] = [
    {
      components: {
        position: "left",
        Item: () => (
          <ErrorBoundary extension={this} fallback="nothing">
            <div className="flex items-center gaps hover-highlight" onClick={() => void this.navigate(VSPHERE_PAGE_ID)}>
              <img src={svgDataUri(VSPHERE_MARK_SVG)} width={60} height={10} alt="" />
              <span>vSphere</span>
            </div>
          </ErrorBoundary>
        ),
      },
    },
  ];
}
