// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const confirmOpen = vi.fn();

vi.mock("@freelensapp/extensions", () => ({
  Renderer: {
    Component: {
      Button: ({ label, primary, onClick }: { label?: string; primary?: boolean; onClick?: () => void }) => (
        <button type="button" data-primary={primary ? "yes" : "no"} onClick={onClick}>
          {label}
        </button>
      ),
      ConfirmDialog: { open: (o: unknown) => confirmOpen(o) },
    },
  },
}));

import { AuthBanner } from "./auth-banner";

import type { HostState } from "../../common/types";

afterEach(() => {
  cleanup();
  confirmOpen.mockReset();
});

const refused: HostState = { hostId: "a", status: "auth", error: "identifiants refuses" };
const blocked = (error: string): HostState => ({ hostId: "a", status: "auth", error });

function setup(state: HostState) {
  const onEdit = vi.fn();
  const onReconnect = vi.fn();
  render(<AuthBanner state={state} waiting={false} onEdit={onEdit} onReconnect={onReconnect} />);
  return { onEdit, onReconnect };
}

describe("AuthBanner", () => {
  it("refused password: Modifier is primary, Reconnecter asks a confirmation first", () => {
    const { onReconnect, onEdit } = setup(refused);
    expect(screen.getByText("Modifier").dataset.primary).toBe("yes");
    expect(screen.getByText("Reconnecter").dataset.primary).toBe("no");
    fireEvent.click(screen.getByText("Reconnecter"));
    expect(onReconnect).not.toHaveBeenCalled();
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    const opts = confirmOpen.mock.calls[0]?.[0] as { message: unknown; ok: () => void };
    const text = typeof opts.message === "string" ? opts.message : "";
    expect(text).toContain("déjà été refusé");
    expect(text).toContain("une nouvelle fois");
    expect(text).toContain("verrouiller");
    opts.ok();
    expect(onReconnect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Modifier"));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it.each([
    "connexion bloquee apres un echec de login : timeout apres 60000 ms",
    "connexion bloquee apres un echec de login : connexion impossible: ECONNRESET",
    "connexion bloquee apres un echec de login : session refusee apres login",
  ])("other block (%s): Reconnecter is primary and needs no confirmation", (error) => {
    const { onReconnect } = setup(blocked(error));
    expect(screen.getByText("Reconnecter").dataset.primary).toBe("yes");
    fireEvent.click(screen.getByText("Reconnecter"));
    expect(confirmOpen).not.toHaveBeenCalled();
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("unreadable block state: Modifier is primary, Reconnecter asks the same confirmation first", () => {
    const { onReconnect } = setup(blocked("connexion bloquee apres un echec de login : etat de blocage illisible"));
    expect(screen.getByText("Modifier").dataset.primary).toBe("yes");
    expect(screen.getByText(/illisible/)).toBeTruthy();
    fireEvent.click(screen.getByText("Reconnecter"));
    expect(onReconnect).not.toHaveBeenCalled();
    expect(confirmOpen).toHaveBeenCalledTimes(1);
    const opts = confirmOpen.mock.calls[0]?.[0] as { message: unknown; labelOk: unknown; ok: () => void };
    const text = typeof opts.message === "string" ? opts.message : "";
    expect(text).toContain("une nouvelle fois");
    expect(text).toContain("verrouiller");
    expect(opts.labelOk).toBe("Envoyer à nouveau");
    opts.ok();
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });
});
