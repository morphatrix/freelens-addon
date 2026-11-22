import { Renderer } from "@freelensapp/extensions";
import { actionLabel } from "../format";

import type { GuestAction, PveResource } from "../../common/types";

/** The question asked before a destructive action. */
export function confirmMessage(r: PveResource, act: GuestAction): string {
  return `${actionLabel(act)} ${r.type} ${r.vmid} (${r.name}) ?`;
}

export function confirmAction(
  r: PveResource,
  act: GuestAction,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: confirmMessage(r, act),
    labelOk: actionLabel(act),
    ok: run,
    cancel: onDismiss,
  });
}
