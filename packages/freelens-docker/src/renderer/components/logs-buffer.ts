/**
 * Keeps the last `maxLines` complete lines of a log stream. A chunk may end in the middle of a
 * line: the tail is kept apart and completed by the next chunk, and shows as the last line until then.
 */
export class LogsBuffer {
  private complete: string[] = [];
  private partial = "";

  constructor(private readonly maxLines: number) {}

  append(text: string): void {
    if (text === "") return;
    const parts = (this.partial + text).split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) this.complete.push(line.endsWith("\r") ? line.slice(0, -1) : line);
    if (this.complete.length > this.maxLines) this.complete.splice(0, this.complete.length - this.maxLines);
  }

  lines(): string[] {
    return this.partial === "" ? [...this.complete] : [...this.complete, this.partial];
  }

  /** Indexes in `lines()` of the lines containing `q`, ignoring case. */
  search(q: string): number[] {
    if (q === "") return [];
    const needle = q.toLowerCase();
    const found: number[] = [];
    this.lines().forEach((line, i) => {
      if (line.toLowerCase().includes(needle)) found.push(i);
    });
    return found;
  }
}
