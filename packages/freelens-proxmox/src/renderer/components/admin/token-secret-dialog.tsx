import { Renderer } from "@freelensapp/extensions";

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
  // The secret lives as long as this dialog: the parent drops the token on close.
  const secret = token.value;
  const close = onClose;
  const copy = () => {
    try {
      navigator.clipboard.writeText(secret).then(
        () => Notifications.info("Secret copié"),
        () => Notifications.error("Copie impossible"),
      );
    } catch {
      Notifications.error("Copie impossible");
    }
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
          {secret}
        </code>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <Button label="Copier" primary onClick={copy} />
          <Button outlined label="Fermer" onClick={close} />
        </div>
      </div>
    </Dialog>
  );
}
