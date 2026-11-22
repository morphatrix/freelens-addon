/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Installs this checkout in place in Freelens dev, runs the Docker entity of
// the Catalog, and checks that the extension's page shows its empty state.
// The empty state needs a profile without Docker hosts.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appReady, connectApp, installExtension, runDockerEntity, waitForDockerPage } from "./extension-helpers";

import type { AppSession } from "./extension-helpers";

describe.skipIf(!(await appReady()))("freelens-docker integration", () => {
  let session: AppSession | undefined;

  beforeAll(async () => {
    session = await connectApp();
    await installExtension(session, { reinstall: true });
  }, 120 * 1000);

  afterAll(async () => {
    expect((await session?.close()) ?? []).toEqual([]);
  });

  const app = () => {
    if (!session) {
      throw new Error("The app is not connected");
    }

    return session;
  };

  it("installs the extension without errors", () => {
    expect(app().errors()).toEqual([]);
  });

  it("publishes the Docker entity in the Catalog", async () => {
    expect(await runDockerEntity(app())).toBe("Docker");
  });

  it("opens the extension's page and shows the empty state", async () => {
    await waitForDockerPage(app());
    await app()
      .window.getByText("Aucun hôte Docker.", { exact: true })
      .waitFor({ timeout: 60 * 1000 });
    await app()
      .window.getByRole("button", { name: "Ajouter un hôte" })
      .waitFor({ timeout: 60 * 1000 });
  });
});
