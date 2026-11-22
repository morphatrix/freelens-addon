export const TERM_PING = "2";

export function encodeInput(data: string): string {
  return `0:${Buffer.byteLength(data, "utf8")}:${data}`;
}

export function encodeResize(cols: number, rows: number): string {
  return `1:${cols}:${rows}:`;
}

/** First line of a termproxy websocket: the server answers OK, then raw terminal bytes. */
export class TermproxyHandshake {
  private ready = false;
  private pending: Buffer = Buffer.alloc(0);

  constructor(
    private readonly user: string,
    private readonly ticket: string,
  ) {}

  hello(): string {
    return `${this.user}:${this.ticket}\n`;
  }

  feed(chunk: Buffer): { ready: boolean; rest: Buffer } {
    if (this.ready) return { ready: true, rest: chunk };
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.pending.length < 2) return { ready: false, rest: Buffer.alloc(0) };
    this.ready = true;
    const rest = this.pending.subarray(2);
    this.pending = Buffer.alloc(0);
    return { ready: true, rest };
  }
}
