import { Renderer } from "@freelensapp/extensions";
import { withPageErrorBoundary } from "./components/error-boundary";

// Every page renders inside an error boundary, so that an error it throws stays in its place.
export default class DockerRenderer extends Renderer.LensExtension {
  globalPages: Renderer.LensExtension["globalPages"] = [
    {
      id: "docker",
      components: {
        Page: () => <div style={{ width: "100%", height: "100%", zIndex: 1 }}>Docker</div>,
      },
    },
  ].map((registration) => withPageErrorBoundary(this, registration));
}
