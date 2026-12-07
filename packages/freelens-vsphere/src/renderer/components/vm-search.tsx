import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { MIN_QUERY, matchRange } from "../../common/search";
import { objectState } from "../format";
import { StatusPill } from "./ui";
import styles from "./ui.module.scss";

import type { SearchEntry, SearchHostInfo, SearchResult } from "../../common/search";
import type { VsphereStore } from "../store";

const DEBOUNCE_MS = 150;

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function Highlighted({ text, range }: { text: string; range: [number, number] | null }) {
  if (range === null) return <>{text}</>;
  return (
    <>
      {text.slice(0, range[0])}
      <strong>{text.slice(range[0], range[1])}</strong>
      {text.slice(range[1])}
    </>
  );
}

/** Search field over the VMs and containers of every host, fed by the index kept by main. */
export const VmSearch = observer(({ store }: { store: VsphereStore }) => {
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<{ query: string; result: SearchResult } | null>(null);
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState(true);
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const activeRow = useRef<HTMLDivElement>(null);
  const result = answer?.result ?? null;
  // Results of an older query stay on screen during the debounce window but cannot be opened.
  const fresh = answer !== null && answer.query === query;

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setShown(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, []);

  useEffect(() => {
    activeRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, answer]);

  useEffect(() => {
    const id = ++seq.current;
    if (query.trim().length < MIN_QUERY) {
      setAnswer(null);
      setFailed(false);
      return;
    }
    setFailed(false);
    const timer = setTimeout(() => {
      store
        .searchVms(query)
        .then((r) => {
          if (seq.current !== id) return;
          setAnswer({ query, result: r });
          setFailed(false);
          setActive(0);
        })
        .catch(() => {
          if (seq.current !== id) return;
          setAnswer(null);
          setFailed(true);
        });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, store]);

  const hosts = new Map(store.hosts.map((h) => [h.id, h.name]));
  const hostName = (id: string) => hosts.get(id) ?? id;
  const hostInfo = new Map<string, SearchHostInfo>((result?.hosts ?? []).map((h) => [h.hostId, h]));
  const hits = result?.hits ?? [];

  const open = (hit: SearchEntry) => {
    store.openSearchHit(hit);
    setQuery("");
    setAnswer(null);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setQuery("");
      setAnswer(null);
    } else if (e.key === "ArrowDown" && hits.length > 0) {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, hits.length - 1));
    } else if (e.key === "ArrowUp" && hits.length > 0) {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && fresh && hits[active]) {
      e.preventDefault();
      open(hits[active]);
    }
  };

  const unindexed = (result?.hosts ?? []).filter((h) => h.indexedAt === null).map((h) => hostName(h.hostId));

  return (
    <div ref={box} className={styles.searchBox} onKeyDownCapture={onKeyDown} onFocus={() => setShown(true)}>
      <input
        className={styles.searchInput}
        type="search"
        value={query}
        placeholder="Chercher une VM ou un modèle"
        aria-label="Chercher une VM ou un modèle"
        onChange={(e) => {
          setQuery(e.target.value);
          setShown(true);
        }}
      />
      {shown && failed && query.trim().length >= MIN_QUERY && (
        <div className={styles.searchList}>
          <div className={styles.searchEmpty}>Recherche indisponible</div>
        </div>
      )}
      {shown && result !== null && (
        <div className={styles.searchList}>
          {hits.length === 0 && <div className={styles.searchEmpty}>Aucun résultat</div>}
          {hits.map((hit, i) => {
            const info = hostInfo.get(hit.hostId);
            const stale = info?.stale === true;
            const state = objectState({ id: hit.id, kind: "vm", name: hit.name, powerState: hit.status });
            const shownQuery = answer?.query ?? "";
            const ipRange: [number, number] | null =
              hit.ip !== undefined && hit.ip.startsWith(shownQuery.trim()) ? [0, shownQuery.trim().length] : null;
            const readAt = stale && info.indexedAt !== null ? ` · lu à ${clock(info.indexedAt)}` : "";
            return (
              <div
                key={`${hit.hostId}/${hit.id}`}
                ref={i === active ? activeRow : undefined}
                role="option"
                aria-selected={i === active}
                className={[
                  styles.searchRow,
                  i === active ? styles.searchRowActive : "",
                  stale ? styles.searchRowStale : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (fresh) open(hit);
                }}
              >
                <span className={styles.searchName}>
                  <Highlighted text={hit.name} range={matchRange(hit.name, shownQuery)} />
                  {hit.kind === "template" && <span className={styles.searchMeta}>{" · modèle"}</span>}
                </span>
                <span className={styles.searchMeta}>
                  {[hostName(hit.hostId), hit.node].filter(Boolean).join(" · ") + readAt}
                </span>
                {hit.ip !== undefined && (
                  <span className={styles.searchMeta}>
                    <Highlighted text={hit.ip} range={matchRange(hit.name, shownQuery) === null ? ipRange : null} />
                  </span>
                )}
                <StatusPill label={state.label} color={state.color} />
              </div>
            );
          })}
          {result.total > hits.length && (
            <div className={styles.searchFooter}>{`${hits.length} sur ${result.total} résultats`}</div>
          )}
          {unindexed.length > 0 && <div className={styles.searchFooter}>{`Non indexé : ${unindexed.join(", ")}`}</div>}
        </div>
      )}
    </div>
  );
});
