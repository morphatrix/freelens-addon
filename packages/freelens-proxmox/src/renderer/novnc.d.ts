declare module "@novnc/novnc" {
  export interface RfbCredentials {
    username?: string;
    password?: string;
    target?: string;
  }

  export interface RfbOptions {
    credentials?: RfbCredentials;
    shared?: boolean;
  }

  export interface RfbRawChannel {
    binaryType: string;
    protocol: string;
    readyState: string;
    send(data: ArrayBuffer | Uint8Array): void;
    close(): void;
    onopen: ((e?: unknown) => void) | null;
    onmessage: ((e: { data: ArrayBuffer }) => void) | null;
    onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null;
    onerror: ((e?: unknown) => void) | null;
  }

  export default class RFB {
    constructor(target: HTMLElement, urlOrChannel: string | RfbRawChannel, options?: RfbOptions);
    scaleViewport: boolean;
    resizeSession: boolean;
    sendCtrlAltDel(): void;
    focus(): void;
    disconnect(): void;
    addEventListener(type: "connect", listener: () => void): void;
    addEventListener(type: "disconnect", listener: (e: CustomEvent<{ clean: boolean }>) => void): void;
    addEventListener(type: "securityfailure", listener: (e: CustomEvent<{ reason?: string }>) => void): void;
    addEventListener(type: "credentialsrequired", listener: () => void): void;
  }
}
