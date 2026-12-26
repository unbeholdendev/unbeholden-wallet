import { hex } from "@scure/base";
import { sha256x2 } from "@scure/btc-signer/utils.js";
import {
  type BlockHeader,
  type HistoryEntry,
  scriptHash,
  type Unsubscribe,
  type WalletBackend,
} from "../backend/backend";
import { log } from "../log";
import type { Clock } from "../vault/vault";
import { DiscoveryLimit, type WalletCache } from "./cache";
import { blockTime, COINBASE, type View } from "./view";
import type { WalletSnapshot } from "./wallet";

type Status = Pick<WalletSnapshot, "error" | "progress" | "reorg">;
/** How many addresses a chain may gain before the user has to ask for more. */
const DISCOVERY_LIMIT = 1_024;

/** Keeps `cache` current from a backend. `rebuild` derives the view from the cache and publishes it. */
export function startSync(
  cache: WalletCache,
  { now, emit, rebuild }: { now: Clock; emit: (change: Partial<Status>) => void; rebuild: () => View },
) {
  let closed = false;
  let backend: WalletBackend | null = null;
  let watching = false;
  let full = true;
  let newTip: BlockHeader | null = null;
  const dirty = new Set<string>();
  const subscribed = new Set<string>();
  const unsubscribes: Unsubscribe[] = [];
  let loop: Promise<void> | null = null;
  let limits: number[] = [];
  let exhausted = false;
  let deeper: { count: number; found: number | null } | null = null;
  allowMore();

  /** Only the user's own actions may call this, or a server could keep discovery going. */
  function allowMore() {
    limits = cache.state.addresses.map((list, chain) =>
      Math.max(list.length + DISCOVERY_LIMIT, (limits[chain] ?? 0) + (exhausted ? DISCOVERY_LIMIT : 0)),
    );
    exhausted = false;
  }

  async function extendsStored(tip: BlockHeader): Promise<boolean> {
    const stored = cache.state.tip!;
    if (tip.height < stored.height) return false;
    if (tip.height === stored.height + 1) {
      return hex.encode(tip.header.slice(4, 36)) === hex.encode(sha256x2(hex.decode(stored.header)));
    }
    const [header] = tip.height === stored.height ? [tip.header] : await backend!.blockHeaders([stored.height]);
    return hex.encode(header!) === stored.header;
  }

  async function fetchTransactions(txids: string[]) {
    if (!txids.length) return;
    emit({ progress: { stage: "transactions", done: 0, total: txids.length } });
    cache.store(txids, await backend!.transactions(txids));
  }

  /**
   * Asks for these scripthashes and further ones until every chain ends in a gap of unused addresses. Returns the
   * answers merged into `base`, leaving the cache's own chain data alone, so a scan that fails halfway is never shown.
   */
  async function discover(pending: string[], base: Pick<typeof cache.state, "histories" | "times">) {
    const found = new Map<string, HistoryEntry[]>();
    const merged = () => {
      const all = { ...base.histories };
      for (const [hash, entries] of found) {
        if (entries.length) all[hash] = entries;
        else delete all[hash];
      }
      return all;
    };
    let done = 0;
    const touched = new Map<string, Set<string>>();
    while (pending.length) {
      emit({ progress: { stage: "history", done, total: done + pending.length } });
      const histories = await backend!.history(pending);
      if (histories.length !== pending.length) throw new Error("The server sent an incomplete history batch");
      const txids = [...new Set(histories.flatMap((entries) => entries.map((e) => e.txid)))];
      if (txids.some((txid) => !/^[0-9a-f]{64}$/.test(txid))) throw new Error("The server sent a malformed txid");
      await fetchTransactions(txids.filter((t) => !cache.has(t)));
      const prevouts = new Set(
        txids.flatMap((t) => cache.parsed(t)!.inputs.map((i) => i.txid)).filter((t) => t !== COINBASE && !cache.has(t)),
      );
      await fetchTransactions([...prevouts]);
      for (const txid of txids) {
        if (touched.has(txid)) continue;
        const tx = cache.parsed(txid)!;
        const spent = tx.inputs.flatMap((i) =>
          i.txid === COINBASE ? [] : (cache.parsed(i.txid)?.outputs[i.vout] ?? []),
        );
        touched.set(txid, new Set([...tx.outputs, ...spent].map((o) => scriptHash(hex.decode(o.script)))));
      }
      if (histories.some((entries, i) => entries.some((e) => !touched.get(e.txid)!.has(pending[i]!)))) {
        throw new Error("The server reported a transaction that does not touch the queried script");
      }
      pending.forEach((hash, i) => found.set(hash, histories[i]!));
      done += pending.length;
      pending = cache.extend(0, limits, merged());
    }

    const histories = merged();
    const times = { ...base.times };
    const entries = Object.values(histories).flat();
    const heights = [...new Set(entries.flatMap((e) => (e.height === null || times[e.height] ? [] : [e.height])))];
    if (heights.length) {
      emit({ progress: { stage: "blocks", done: 0, total: heights.length } });
      const headers = await backend!.blockHeaders(heights);
      heights.forEach((h, i) => (times[h] = blockTime(headers[i]!)));
    }
    return { histories, times };
  }

  /** Keeps a subscription, unless it arrived for a backend no longer in use. */
  async function keep(subscription: Promise<Unsubscribe>): Promise<boolean> {
    const used = backend;
    const unsubscribe = await subscription;
    if (closed || backend !== used) {
      unsubscribe();
      return false;
    }
    unsubscribes.push(unsubscribe);
    return true;
  }

  /** Subscribes to the addresses a payment may reach that are not yet subscribed, and returns their scripthashes. */
  async function subscribe({ coins }: View): Promise<string[]> {
    const watch = new Set(coins.map((c) => cache.scriptOf(c.address).hash));
    for (const hash of cache.gap()) watch.add(hash);
    const fresh = [...watch].filter((h) => !subscribed.has(h));
    if (!fresh.length) return [];
    const kept = await keep(
      backend!.subscribeScriptHashes(fresh, (hash) => {
        dirty.add(hash);
        void request();
      }),
    );
    if (!kept) return [];
    for (const hash of fresh) subscribed.add(hash);
    return fresh;
  }

  async function syncOnce() {
    if (!watching) {
      const used = backend;
      await subscribe(rebuild());
      if (backend !== used) return;
      const kept = await keep(
        backend!.subscribeHeaders((tip) => {
          newTip = tip;
          void request();
        }),
      );
      if (!kept) return;
      watching = true;
    }
    const scan = deeper;
    deeper = null;
    let everything = full;
    full = false;
    const answer = everything && !newTip ? await backend!.chainTip() : null;
    const tip = newTip ?? answer;
    let ask = new Set(dirty);
    newTip = null;
    dirty.clear();

    const reorged = !!tip && !!cache.state.tip && !(await extendsStored(tip));
    if (tip) {
      everything ||= reorged;
      for (const hash of cache.hashes()) if (!subscribed.has(hash)) ask.add(hash);
    }
    if (everything) ask = new Set(cache.hashes());

    const lengths = cache.state.addresses.map((list) => list.length);
    if (scan) for (const hash of cache.extend(Math.max(...lengths) + scan.count)) ask.add(hash);
    try {
      cache.begin();
      const next = await discover([...ask], reorged ? { histories: {}, times: {} } : cache.state);
      const seen = { ...cache.state.seen };
      for (const e of Object.values(next.histories).flat()) if (e.height === null) seen[e.txid] ??= now();
      cache.commit({
        ...next,
        seen,
        ...(tip && { tip: { height: tip.height, header: hex.encode(tip.header) } }),
        syncedAt: now(),
      });
    } catch (error) {
      cache.trim(lengths);
      rebuild();
      throw error;
    }
    if (reorged) emit({ reorg: { height: tip.height, at: now() } });
    if (scan) cache.trim(lengths);
    await cache.persist();
    const view = rebuild();
    if (scan) scan.found = cache.used(lengths);

    for (const hash of await subscribe(view)) dirty.add(hash);
  }

  const pending = () => !closed && !!backend && (full || !!newTip || dirty.size > 0 || !!deeper);

  function request(): Promise<void> {
    // With nothing to await, the loop below would clear `loop` before it is set.
    if (loop || !pending()) return loop ?? Promise.resolve();
    loop = (async () => {
      try {
        while (pending()) {
          const used = backend;
          try {
            await syncOnce();
          } catch (error) {
            if (backend === used) throw error;
          }
        }
        if (!closed) emit(backend ? { progress: null, error: null } : { progress: null });
        if (!closed && backend) log("synced");
      } catch (error) {
        if (closed) return;
        full = true;
        exhausted ||= error instanceof DiscoveryLimit;
        log("sync failed", { name: (error as Error).name });
        emit({ error: (error as Error).message, progress: null });
      } finally {
        deeper = null;
        loop = null;
      }
    })();
    return loop;
  }

  return {
    /** Syncs on this backend from scratch, or stops syncing on null. */
    use(next: WalletBackend | null) {
      if (next === backend) return;
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
      subscribed.clear();
      watching = false;
      newTip = null;
      full = true;
      backend = next;
      if (next) emit({ progress: { stage: "history", done: 0, total: cache.hashes().length } });
      void request();
    },
    refresh() {
      allowMore();
      full = true;
      return request();
    },
    /** Checks `count` more addresses per chain. Resolves to how many are used, or null if it did not finish. */
    async scanDeeper(count: number) {
      allowMore();
      const scan = (deeper ??= { count, found: null });
      await request();
      if (deeper === scan) deeper = null;
      return scan.found;
    },
    async settled() {
      while (loop) await loop;
    },
    close() {
      closed = true;
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
    },
  };
}
