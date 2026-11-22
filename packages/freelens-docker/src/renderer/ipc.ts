import { Renderer } from "@freelensapp/extensions";

export class DockerIpcRenderer extends Renderer.Ipc {}

/** Electron prefixes a rejected invoke with the channel; the user sees main's message only. */
export function errorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "");
}
