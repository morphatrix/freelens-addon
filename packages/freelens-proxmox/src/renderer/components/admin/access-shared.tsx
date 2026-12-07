import { Renderer } from "@freelensapp/extensions";
import { useCallback, useEffect, useState } from "react";
import { uiError } from "../../format";
import { UiScope } from "../ui";

import type { ReactNode } from "react";

const { Dialog, Notifications, Spinner, Wizard, WizardStep } = Renderer.Component;

export const cell = { padding: "4px 8px", textAlign: "left", verticalAlign: "top" } as const;
export const errorStyle = { color: "var(--colorError)" } as const;

export const notifyError = (e: unknown): void => {
  Notifications.error(uiError(e));
};

export type Load<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; data: T };

/** Loads with a reload trigger; a superseded response is ignored. */
export function useLoad<T>(fetch: () => Promise<T>, deps: unknown[]): { load: Load<T>; reload: () => void } {
  const [tick, setTick] = useState(0);
  const [load, setLoad] = useState<Load<T>>({ status: "loading" });
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let current = true;
    setLoad((c) => (c.status === "ok" ? c : { status: "loading" }));
    fetch().then(
      (data) => current && setLoad({ status: "ok", data }),
      (e: unknown) => current && setLoad({ status: "error", message: uiError(e) }),
    );
    return () => {
      current = false;
    };
  }, [...deps, tick]);
  return { load, reload };
}

export function LoadView<T>({ load, children }: { load: Load<T>; children: (d: T) => ReactNode }) {
  if (load.status === "loading") return <Spinner />;
  if (load.status === "error") return <div style={errorStyle}>{load.message}</div>;
  return <>{children(load.data)}</>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ color: "var(--textColorSecondary)" }}>{label}</span>
      {children}
    </label>
  );
}

export interface FormShellProps {
  title: string;
  problem?: string | null;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  /** Asks first; the form enters the running state only when run is called, so a dismissed dialog leaves it idle. */
  confirm?: (run: () => void, cancel: () => void) => void;
  children: ReactNode;
}

/** One-step dialog: stays open with the error when the write fails. */
export function FormShell({ title, problem = null, onSubmit, onClose, confirm, children }: FormShellProps) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const start = async () => {
    setRunning(true);
    setError(null);
    try {
      await onSubmit();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };
  const canRun = problem === null && !running && !confirming;
  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>{title}</h5>} done={onClose}>
            <WizardStep
              title={title}
              prevLabel="Annuler"
              nextLabel="Enregistrer"
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                if (canRun) {
                  if (confirm) {
                    setConfirming(true);
                    confirm(
                      () => {
                        setConfirming(false);
                        void start();
                      },
                      () => setConfirming(false),
                    );
                  } else void start();
                }
                return false;
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {children}
                {problem !== null && <div style={errorStyle}>{problem}</div>}
                {error !== null && <div style={errorStyle}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}

export const splitList = (s: string): string[] =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
