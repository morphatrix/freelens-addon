/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

/** What the preload exposes to the detached console page, and nothing else. */
interface ConsoleBridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  listen(channel: string, fn: (event: unknown, ...args: unknown[]) => void): () => void;
  init(): Promise<import("../common/detached").DetachedBinding>;
  setFullScreen(on: boolean): void;
}

interface Window {
  consoleBridge: ConsoleBridge;
}
