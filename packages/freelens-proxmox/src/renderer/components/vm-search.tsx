import { observer } from "mobx-react";
import { useEffect, useRef, useState } from "react";
import { MIN_QUERY, matchRange } from "../../common/search";
import { StatusPill } from "./ui";
import styles from "./ui.module.scss";

import type { SearchEntry, SearchHostInfo, SearchResult } from "../../common/search";
import type { ProxmoxStore } from "../store";

const DEBOUNCE_MS = 150;

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function Highlighted({ name, query }: { name: string; query: string }) {
  const range = matchRange(name, query);
  if (range === null) return <>{name}</>;
  return (
    <>
      {name.slice(0, range[0])}
      <strong>{name.slice(range[0], range[1])}</strong>
      {name.slice(range[1])}
    </>
  );
}

/** Search field over the VMs and containers of every host, fed by the index kept by main. */
export const VmSearch = observer(({ store }: { store: ProxmoxStore }) => {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [active, setActive] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const id = ++seq.current;
    if (query.trim().length < MIN_QUERY) {
      setResult(null);
      return;
    }
    const timer = setTimeout(() => {
      store
        .searchVms(query)
        .then((r) => {
          if (seq.current !== id) return;
          setResult(r);
          setActive(0);
        })
        .catch(() => undefined);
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
    setResult(null);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setQuery("");
      setResult(null);
    } else if (e.key === "ArrowDown" && hits.length > 0) {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, hits.length - 1));
    } else if (e.key === "ArrowUp" && hits.length > 0) {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && hits[active]) {
      e.preventDefault();
      open(hits[active]);
    }
  };

  const unindexed = (result?.hosts ?? []).filter((h) => h.indexedAt === null).map((h) => hostName(h.hostId));

  return (
    <div className={styles.searchBox} onKeyDownCapture={onKeyDown}>
      <input
        className={styles.searchInput}
        type="search"
        value={query}
        placeholder="Chercher une VM ou un CT"
        aria-label="Chercher une VM ou un CT"
        onChange={(e) => setQuery(e.target.value)}
      />
      {result !== null && (
        <div className={styles.searchList}>
          {hits.length === 0 && <div className={styles.searchEmpty}>Aucun résultat</div>}
          {hits.map((hit, i) => {
            const info = hostInfo.get(hit.hostId);
            const stale = info?.stale === true;
            const readAt = stale && info.indexedAt !== null ? ` · lu à ${clock(info.indexedAt)}` : "";
            return (
              <div
                key={`${hit.hostId}/${hit.id}`}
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
                onClick={() => open(hit)}
              >
                <span className={styles.searchName}>
                  <Highlighted name={hit.name} query={query} />
                </span>
                <span className={styles.searchMeta}>{`${hostName(hit.hostId)} · ${hit.node}${readAt}`}</span>
                <StatusPill label={hit.status} color={hit.status === "running" ? "var(--colorSuccess)" : undefined} />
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
