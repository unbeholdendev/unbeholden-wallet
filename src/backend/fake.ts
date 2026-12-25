import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { sha256x2 } from "@scure/btc-signer/utils.js";
import type { FeeBucket } from "../wallet/fees";
import {
  type BlockHeader,
  BroadcastError,
  ConnectionError,
  type ConnectionFailure,
  type HistoryEntry,
  NotFoundError,
  RefusedError,
  type ScriptBalance,
  scriptHash,
  txidOf,
  type Unspent,
  type Unsubscribe,
  type WalletBackend,
} from "./backend";
import { esploraBackend } from "./esplora";

/** A chain to serve: raw transactions grouped into blocks. */
export type Fixture = {
  /** The height of `blocks[0]`. */
  startHeight: number;
  blocks: Uint8Array[][];
  feeHistogram: FeeBucket[];
  /** Makes `connect` fail this way rather than succeed. */
  failure: ConnectionFailure | null;
  /** Makes `broadcast` reject with this reason rather than accept. */
  broadcastRejection: string | null;
  /** Unconfirmed at the start. */
  mempool: Uint8Array[];
};

export type FakeBackend = WalletBackend & {
  /** Mines a block on top of the tip. */
  addBlock(transactions: Uint8Array[]): void;
  /** Replaces every block from `height` upwards. */
  reorg(height: number, blocks: Uint8Array[][]): void;
  addToMempool(transaction: Uint8Array): void;
};

// A fixture may hold any transaction a real server would serve, including
// scripts this library does not recognise.
const PARSE = {
  allowUnknownInputs: true,
  allowUnknownOutputs: true,
  allowLegacyWitnessUtxo: true,
  disableScriptCheck: true,
};

type Parsed = { raw: Uint8Array; tx: Transaction; txid: string };
type Known = Parsed & { height: number | null };
type MinedHeader = { header: Uint8Array; hash: Uint8Array; children: Map<string, MinedHeader> };
type Block = { transactions: Parsed[]; mined: MinedHeader };

function parse(raw: Uint8Array): Parsed {
  const tx = Transaction.fromRaw(raw, PARSE);
  return { raw, tx, txid: tx.id };
}

/**
 * Nothing here verifies the merkle root, so it is a stand-in rather than a
 * merkle tree. It only has to differ when the block's transactions do, and
 * the nonce covers the blocks that are otherwise identical. Blocks are ten
 * minutes apart, from an arbitrary real date.
 *
 * Field offsets and sizes:
 * https://developer.bitcoin.org/reference/block_chain.html
 */
function buildHeader(previous: Uint8Array, txids: string[], height: number, nonce: number): Uint8Array {
  const header = new Uint8Array(80);
  header.set(previous, 4);
  header.set(sha256x2(hex.decode(txids.join(""))), 36);
  const view = new DataView(header.buffer);
  view.setUint32(68, 1_700_000_000 + height * 600, true);
  // The bits of mainnet block 153 500: https://blockstream.info/api/block/0000000000000acb845049f313d9bc7d020491c49e0663cba1ffa234f596de2c
  view.setUint32(72, 0x1a0e119a, true);
  view.setUint32(76, nonce, true);
  return header;
}

const NO_PARENT: MinedHeader = { header: new Uint8Array(80), hash: new Uint8Array(32), children: new Map() };

/**
 * The header on top of `parent`, hashed once however many fakes serve it.
 * The key is everything else a header is built from.
 */
function mine(parent: MinedHeader, txids: string[], height: number, nonce: number): MinedHeader {
  const key = `${height}:${nonce}:${txids}`;
  let mined = parent.children.get(key);
  if (!mined) {
    const header = buildHeader(parent.hash, txids, height, nonce);
    mined = { header, hash: sha256x2(header), children: new Map() };
    parent.children.set(key, mined);
  }
  return mined;
}

function digest(entries: HistoryEntry[] | undefined): string {
  return (entries ?? []).map((entry) => `${entry.txid}:${entry.height}:${entry.unconfirmedParents}`).join("|");
}

/** A `WalletBackend` serving a fixture, with the chain movable from a test. */
export function fakeBackend(fixture: Partial<Fixture> = {}): FakeBackend {
  const startHeight = fixture.startHeight ?? 0;
  const feeHistogram = fixture.feeHistogram ?? [];
  const failure = fixture.failure ?? null;
  const mempool = (fixture.mempool ?? []).map(parse);

  let nonce = 0;
  let blocks = extend([], fixture.blocks?.length ? fixture.blocks : [[]]);

  let connected = false;
  let known = new Map<string, Known>();
  let histories = new Map<string, HistoryEntry[]>();
  const headerListeners = new Set<(tip: BlockHeader) => void>();
  const scriptHashListeners = new Set<{
    scriptHashes: Set<string>;
    notify: (scriptHash: string) => void;
  }>();

  function extend(chain: Block[], added: Uint8Array[][]): Block[] {
    const extended = [...chain];
    for (const raws of added) {
      const transactions = raws.map(parse);
      const txids = transactions.map(({ txid }) => txid);
      const parent = extended.at(-1)?.mined ?? NO_PARENT;
      extended.push({ transactions, mined: mine(parent, txids, startHeight + extended.length, nonce++) });
    }
    return extended;
  }

  function attribute({ tx, txid, height }: Known): void {
    const touched = new Set<string>();
    for (let i = 0; i < tx.outputsLength; i++) {
      touched.add(scriptHash(tx.getOutput(i).script!));
    }
    let unconfirmedParents = false;
    for (let i = 0; i < tx.inputsLength; i++) {
      const input = tx.getInput(i);
      const parent = known.get(hex.encode(input.txid!));
      if (!parent) continue;
      if (height === null && parent.height === null) unconfirmedParents = true;
      touched.add(scriptHash(parent.tx.getOutput(input.index!).script!));
    }
    for (const hash of touched) {
      const history = histories.get(hash) ?? [];
      history.push({ txid, height, unconfirmedParents });
      histories.set(hash, history);
    }
  }

  function reindex(): void {
    known = new Map();
    histories = new Map();
    blocks.forEach(({ transactions }, i) => {
      for (const parsed of transactions) known.set(parsed.txid, { ...parsed, height: startHeight + i });
    });
    for (const parsed of mempool) {
      if (!known.has(parsed.txid)) known.set(parsed.txid, { ...parsed, height: null });
    }
    // A mempool transaction can reach a server before the one it spends, so
    // nothing is attributed until every transaction is known.
    for (const entry of known.values()) attribute(entry);
  }

  function tip(): BlockHeader {
    return { height: startHeight + blocks.length - 1, header: blocks.at(-1)!.mined.header };
  }

  function update(next: Block[]): void {
    const before = histories;
    const beforeTip = tip().header;
    blocks = next;
    reindex();
    if (!connected) return;
    if (hex.encode(tip().header) !== hex.encode(beforeTip)) {
      for (const listener of headerListeners) listener(tip());
    }
    const keys = new Set([...before.keys(), ...histories.keys()]);
    for (const { scriptHashes, notify } of scriptHashListeners) {
      for (const hash of keys) {
        if (!scriptHashes.has(hash)) continue;
        if (digest(before.get(hash)) !== digest(histories.get(hash))) {
          notify(hash);
        }
      }
    }
  }

  /** Outputs paying the scripthash that no known transaction spends, and the confirmed ones no block spends. */
  function unspentOf(hash: string): { all: Unspent[]; byBlocks: Unspent[] } {
    const spentBy = new Map<string, number | null>();
    for (const { tx, height } of known.values()) {
      for (let i = 0; i < tx.inputsLength; i++) {
        const input = tx.getInput(i);
        spentBy.set(`${hex.encode(input.txid!)}:${input.index}`, height);
      }
    }
    const paying = (histories.get(hash) ?? []).flatMap(({ txid }) => {
      const { tx, height } = known.get(txid)!;
      return Array.from({ length: tx.outputsLength }, (_, vout) => vout)
        .filter((vout) => scriptHash(tx.getOutput(vout).script!) === hash)
        .map((vout): Unspent => ({ txid, vout, value: Number(tx.getOutput(vout).amount), height }));
    });
    return {
      all: paying.filter((o) => !spentBy.has(`${o.txid}:${o.vout}`)),
      byBlocks: paying.filter((o) => o.height !== null && (spentBy.get(`${o.txid}:${o.vout}`) ?? null) === null),
    };
  }

  function requireConnection(): void {
    if (!connected) throw new Error("The backend isn't connected");
  }

  reindex();

  const backend: FakeBackend = {
    async connect() {
      if (failure) throw new ConnectionError(failure);
      connected = true;
    },

    close() {
      connected = false;
      headerListeners.clear();
      scriptHashListeners.clear();
    },

    async chainTip() {
      requireConnection();
      return tip();
    },

    async subscribeHeaders(listener): Promise<Unsubscribe> {
      requireConnection();
      headerListeners.add(listener);
      return () => void headerListeners.delete(listener);
    },

    async blockHeaders(heights) {
      requireConnection();
      return heights.map((height) => {
        const header = blocks[height - startHeight]?.mined.header;
        if (!header) throw new Error(`No block at height ${height}`);
        return header;
      });
    },

    async history(scriptHashes) {
      requireConnection();
      return scriptHashes.map((hash) => histories.get(hash) ?? []);
    },

    async balances(scriptHashes) {
      requireConnection();
      return scriptHashes.map((hash) => {
        const { all, byBlocks } = unspentOf(hash);
        const confirmed = byBlocks.reduce((total, o) => total + o.value, 0);
        return { confirmed, unconfirmed: all.reduce((total, o) => total + o.value, 0) - confirmed };
      });
    },

    async unspent(scriptHashes) {
      requireConnection();
      return scriptHashes.map((hash) => unspentOf(hash).all);
    },

    async transactions(txids) {
      requireConnection();
      return txids.map((txid) => {
        const found = known.get(txid);
        if (!found) throw new NotFoundError(`No transaction ${txid}`);
        return found.raw;
      });
    },

    async transactionHeights(raws) {
      requireConnection();
      return raws.map((raw) => known.get(txidOf(raw))?.height ?? null);
    },

    async subscribeScriptHashes(scriptHashes, listener): Promise<Unsubscribe> {
      requireConnection();
      const entry = { scriptHashes: new Set(scriptHashes), notify: listener };
      scriptHashListeners.add(entry);
      return () => void scriptHashListeners.delete(entry);
    },

    async feeHistogram() {
      requireConnection();
      return feeHistogram;
    },

    async broadcast(raw) {
      requireConnection();
      if (fixture.broadcastRejection) {
        throw new BroadcastError(fixture.broadcastRejection);
      }
      backend.addToMempool(raw);
      return Transaction.fromRaw(raw, PARSE).id;
    },

    addBlock(transactions) {
      update(extend(blocks, [transactions]));
    },

    reorg(height, replacements) {
      update(extend(blocks.slice(0, Math.max(0, height - startHeight)), replacements));
    },

    addToMempool(transaction) {
      mempool.push(parse(transaction));
      update(blocks);
    },
  };

  return backend;
}

/**
 * The same fake chain behind the Esplora HTTP API, reached through a fake
 * `fetch`, so a test can run against either backend.
 * https://github.com/Blockstream/esplora/blob/master/API.md
 */
export function fakeEsplora(fake: FakeBackend, poll?: number): FakeBackend {
  const heights = new Map<string, number>();
  const blockHash = (header: Uint8Array) => hex.encode(sha256x2(header).reverse());
  const named = (header: Uint8Array, height: number) => {
    const hash = blockHash(header);
    heights.set(hash, height);
    return hash;
  };
  const reply = (body: unknown, status = 200) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  const electrumHash = (esploraHash: string) => hex.encode(hex.decode(esploraHash).reverse());

  async function history(esploraHash: string) {
    const [entries] = await fake.history([electrumHash(esploraHash)]);
    const json = await Promise.all(
      [...entries!].reverse().map(async ({ txid, height }) => {
        const tx = Transaction.fromRaw((await fake.transactions([txid]))[0]!, PARSE);
        const vin = Array.from({ length: tx.inputsLength }, (_, i) => ({ txid: hex.encode(tx.getInput(i).txid!) }));
        return {
          txid,
          status: height === null ? { confirmed: false } : { confirmed: true, block_height: height },
          vin,
        };
      }),
    );
    return { mempool: json.filter((tx) => !tx.status.confirmed), chain: json.filter((tx) => tx.status.confirmed) };
  }

  async function serve(path: string, init?: RequestInit): Promise<Response> {
    await fake.connect();
    let match: RegExpMatchArray | null;
    if (path === "/blocks/tip/hash") {
      const tip = await fake.chainTip();
      return reply(named(tip.header, tip.height));
    }
    if ((match = path.match(/^\/block-height\/(\d+)$/))) {
      const height = Number(match[1]);
      const header = await fake.blockHeaders([height]).catch(() => null);
      return header ? reply(named(header[0]!, height)) : reply("Block not found", 404);
    }
    if ((match = path.match(/^\/block\/(\w+)(\/header)?$/))) {
      const height = heights.get(match[1]!);
      const [header] = height === undefined ? [] : await fake.blockHeaders([height]).catch(() => []);
      if (!header || blockHash(header) !== match[1]) return reply("Block not found", 404);
      return reply(match[2] ? hex.encode(header) : { id: match[1], height });
    }
    if ((match = path.match(/^\/scripthash\/(\w+)$/))) {
      const { mempool, chain } = await history(match[1]!);
      const [{ confirmed, unconfirmed }] = (await fake.balances([electrumHash(match[1]!)])) as [ScriptBalance];
      const sums = (sum: number) => ({ funded_txo_sum: Math.max(sum, 0), spent_txo_sum: Math.max(-sum, 0) });
      return reply({
        chain_stats: { tx_count: chain.length, ...sums(confirmed) },
        mempool_stats: { tx_count: mempool.length, ...sums(unconfirmed) },
      });
    }
    if ((match = path.match(/^\/scripthash\/(\w+)\/utxo$/))) {
      const [outputs] = await fake.unspent([electrumHash(match[1]!)]);
      return reply(
        outputs!.map(({ txid, vout, value, height }) => ({
          txid,
          vout,
          value,
          status: height === null ? { confirmed: false } : { confirmed: true, block_height: height },
        })),
      );
    }
    if ((match = path.match(/^\/scripthash\/(\w+)\/txs$/))) {
      const { mempool, chain } = await history(match[1]!);
      return reply([...mempool.slice(0, 50), ...chain.slice(0, 25)]);
    }
    if ((match = path.match(/^\/scripthash\/(\w+)\/txs\/chain\/(\w+)$/))) {
      const { chain } = await history(match[1]!);
      const after = chain.findIndex((tx) => tx.txid === match![2]) + 1;
      return reply(chain.slice(after, after + 25));
    }
    if ((match = path.match(/^\/tx\/(\w+)\/hex$/))) {
      const found = await fake.transactions([match[1]!]).catch(() => null);
      return found ? reply(hex.encode(found[0]!)) : reply("Transaction not found", 404);
    }
    if ((match = path.match(/^\/tx\/(\w+)\/status$/))) {
      const found = await fake.transactions([match[1]!]).catch(() => null);
      if (!found) return reply("Transaction not found", 404);
      const [entries] = await fake.history([scriptHash(Transaction.fromRaw(found[0]!, PARSE).getOutput(0).script!)]);
      const height = entries!.find((entry) => entry.txid === match![1])!.height;
      return reply(height === null ? { confirmed: false } : { confirmed: true, block_height: height });
    }
    if (path === "/mempool") {
      return reply({ fee_histogram: (await fake.feeHistogram()).map(({ feeRate, vsize }) => [feeRate, vsize]) });
    }
    if (path === "/tx" && init?.method === "POST") {
      try {
        return reply(await fake.broadcast(hex.decode(String(init.body))));
      } catch (error) {
        if (error instanceof BroadcastError) return reply(error.message, 400);
        throw error;
      }
    }
    return reply("Not found", 404);
  }

  const base = "https://esplora.example/api";
  return {
    ...esploraBackend(base, {
      poll,
      fetch: (url, init) =>
        serve(url.slice(base.length), init).catch((error) =>
          error instanceof RefusedError ? reply(error.message, 400) : Promise.reject(error),
        ),
    }),
    addBlock: fake.addBlock,
    reorg: fake.reorg,
    addToMempool: fake.addToMempool,
  };
}
