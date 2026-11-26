import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";

import type { CreatedToken } from "../../../common/admin/access";

const { Button, Dialog, Notifications } = Renderer.Component;

export interface TokenSecretDialogProps {
  token: CreatedToken;
  onClose: () => void;
}

/**
 * Shows the secret of a freshly created token, once. It lives in this component state only: it is
 * never logged, stored or put in a notification, and it is wiped on close.
 */
export function TokenSecretDialog({ token, onClose }: TokenSecretDialogProps) {
  const [secret, setSecret] = useState<string | null>(token.value);
  // Wiped when the dialog goes away, whatever the way it closes.
  useEffect(() => () => setSecret(null), []);

  const close = () => {
    setSecret(null);
    onClose();
  };
  const copy = () => {
    if (secret === null) return;
    navigator.clipboard.writeText(secret).then(
      () => Notifications.info("Secret copié"),
      () => Notifications.error("Copie impossible"),
    );
  };

  return (
    <Dialog isOpen close={close} modal>
      <div style={{ width: 520, maxWidth: "90vw", display: "flex", flexDirection: "column", gap: 12, padding: 16 }}>
        <h5 style={{ margin: 0 }}>Jeton créé : {token.fullTokenid}</h5>
        <div style={{ color: "var(--colorWarning)" }}>
          Ce secret n'est affiché qu'une seule fois. Copiez-le maintenant : il ne pourra plus être relu.
        </div>
        <code
          style={{
            display: "block",
            padding: 8,
            wordBreak: "break-all",
            userSelect: "all",
            background: "var(--inputControlBackground)",
          }}
        >
          {secret ?? ""}
        </code>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <Button label="Copier" primary disabled={secret === null} onClick={copy} />
          <Button label="Fermer" onClick={close} />
        </div>
      </div>
    </Dialog>
  );
}
