import { Renderer } from "@freelensapp/extensions";
import { AUTH_STATE_UNREADABLE } from "../../common/types";
import { hostStatusLabel, uiError } from "../format";

import type { HostState } from "../../common/types";

/** Asked before sending again a password the vCenter already refused. */
const RESEND_REFUSED =
  "Le mot de passe enregistré a déjà été refusé par le vCenter. « Reconnecter » l’enverra une nouvelle fois, tel quel. " +
  "Des refus répétés peuvent verrouiller le compte Active Directory. Pour saisir un autre mot de passe, choisir « Modifier ».";

/** Asked before a login on a host whose block state could not be read: its password may have been refused. */
const RESEND_UNREADABLE =
  "L’état de blocage enregistré est illisible : le mot de passe a peut-être déjà été refusé par le vCenter. " +
  "« Reconnecter » l’enverra une nouvelle fois, tel quel. Des refus répétés peuvent verrouiller le compte Active " +
  "Directory. Pour saisir un autre mot de passe, choisir « Modifier ».";

export interface AuthBannerProps {
  /** State of the host, in auth. */
  state: HostState;
  waiting: boolean;
  onEdit: () => void;
  onReconnect: () => void;
}

/**
 * Banner of a host whose logins are blocked. When the password was refused, « Modifier » is the primary action and
 * « Reconnecter » first asks a confirmation, and so when the block state could not be read; after another failure (timeout, network, session refused after login),
 * « Reconnecter » runs at once.
 */
export function AuthBanner({ state, waiting, onEdit, onReconnect }: AuthBannerProps) {
  const { Button, ConfirmDialog } = Renderer.Component;
  const refused = state.error?.startsWith("identifiants refuses") === true;
  const unreadable = state.error?.endsWith(AUTH_STATE_UNREADABLE) === true;
  const confirm = refused || unreadable;
  const reconnect = () => {
    if (!confirm) {
      onReconnect();
      return;
    }
    ConfirmDialog.open({
      message: refused ? RESEND_REFUSED : RESEND_UNREADABLE,
      labelOk: "Envoyer à nouveau",
      labelCancel: "Annuler",
      ok: onReconnect,
    });
  };
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 12,
        marginBottom: 12,
        color: "var(--colorError)",
      }}
    >
      <span style={{ flex: "1 1 240px" }}>
        {refused
          ? "Mot de passe refusé : aucune nouvelle tentative automatique. Modifiez le vCenter pour saisir le bon mot de passe."
          : unreadable
            ? "État de blocage illisible : le mot de passe a peut-être été refusé, aucune tentative automatique. Modifiez le vCenter ou reconnectez-vous après confirmation."
            : `${hostStatusLabel(state)} : ${uiError(state.error ?? "")}`}
      </span>
      <Button primary={confirm} outlined={!confirm} label="Modifier" onClick={onEdit} />
      <Button
        primary={!confirm}
        outlined={confirm}
        label="Reconnecter"
        waiting={waiting}
        disabled={waiting}
        onClick={reconnect}
      />
    </div>
  );
}
