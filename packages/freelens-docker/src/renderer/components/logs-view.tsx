import { Renderer } from "@freelensapp/extensions";
import { useEffect, useRef, useState } from "react";
import { LogsBuffer } from "./logs-buffer";
import { LogsSession } from "./logs-session";

import type { IpcLike } from "../store";

const { Button, SearchInput } = Renderer.Component;

const TAILS = [100, 500, 2000] as const;
const MAX_LINES = 5000;
const REFRESH_MS = 100;

export interface LogsViewProps {
  ipc: IpcLike;
  hostId: string;
  containerId: string;
}

function highlight(line: string, q: string) {
  if (q === "") return line;
  const lower = line.toLowerCase();
  const needle = q.toLowerCase();
  const out: React.ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    out.push(line.slice(from, at), <mark key={at}>{line.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  out.push(line.slice(from));
  return out;
}

/**
 * Live logs. Mounted only while the Logs tab is shown: unmounting (tab, container, drawer) stops
 * the session. Changing tail or timestamps restarts it with a new id and an empty buffer.
 * Pause freezes the view on the lines shown at that moment; the buffer keeps receiving, and
 * resuming shows everything that arrived meanwhile.
 */
export function LogsView({ ipc, hostId, containerId }: LogsViewProps) {
  const [tail, setTail] = useState<number>(100);
  const [timestamps, setTimestamps] = useState(false);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<string[]>([]);
  const [ended, setEnded] = useState<string | null>(null);
  const bufferRef = useRef<LogsBuffer | null>(null);
  const pausedRef = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  pausedRef.current = paused;

  useEffect(() => {
    const buffer = new LogsBuffer(MAX_LINES);
    bufferRef.current = buffer;
    setLines([]);
    setEnded(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (!pausedRef.current) setLines(buffer.lines());
    };
    const session = new LogsSession(
      ipc,
      hostId,
      containerId,
      { tail, timestamps },
      buffer,
      () => {
        timer ??= setTimeout(flush, REFRESH_MS);
      },
      (error) => {
        flush();
        setEnded(error ?? "");
      },
    );
    void session.start();
    return () => {
      if (timer) clearTimeout(timer);
      void session.stop();
    };
  }, [ipc, hostId, containerId, tail, timestamps]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const togglePause = () => {
    if (paused) setLines(bufferRef.current?.lines() ?? []);
    setPaused(!paused);
  };

  const matches = query === "" ? 0 : lines.filter((l) => l.toLowerCase().includes(query.toLowerCase())).length;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "60vh", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        {TAILS.map((n) => (
          <Button key={n} light={tail !== n} primary={tail === n} label={String(n)} onClick={() => setTail(n)} />
        ))}
        <Button
          light={!timestamps}
          primary={timestamps}
          label="Horodatage"
          onClick={() => setTimestamps(!timestamps)}
        />
        <Button primary={paused} light={!paused} label={paused ? "Reprendre" : "Pause"} onClick={togglePause} />
        <SearchInput value={query} onChange={setQuery} placeholder="Rechercher" />
        {query !== "" && <span>{matches} ligne(s)</span>}
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
        }}
        style={{
          flex: 1,
          overflow: "auto",
          background: "var(--logsBackground, var(--mainBackground))",
          border: "1px solid var(--borderColor)",
          padding: 8,
          fontFamily: "var(--font-monospace)",
          fontSize: "var(--font-size-small)",
          whiteSpace: "pre-wrap",
          wordBreak: "break-all",
        }}
      >
        {lines.map((line, i) => (
          <div key={i}>{highlight(line, query)}</div>
        ))}
        {ended !== null && (
          <div style={{ color: ended ? "var(--colorError)" : "var(--textColorTertiary)" }}>
            {ended ? `Flux interrompu : ${ended}` : "Flux terminé"}
          </div>
        )}
      </div>
    </div>
  );
}
