import { hex } from "@scure/base";
import { RawTx } from "@scure/btc-signer";
import {
  type BlockHeader,
  BroadcastError,
  ConnectionError,
  type HistoryEntry,
  NotFoundError,
  RefusedError,
  type ScriptBalance,
  scriptHash,
  txidOf,
  type Unspent,
  type Unsubscribe,
  verifyBroadcastTxid,
  type WalletBackend,
} from "./backend";
import { handshake } from "./handshake";

export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "retrying";

export type ServerInfo = {
  /** As `server.version` reports it, e.g. "Fulcrum 2.1.3". */
  software: string;
  implementation: "Fulcrum" | "ElectrumX" | null;
};

export type ElectrumBackend = WalletBackend & {
  /** Calls back on every change of connection status. */
  onStatus(listener: (status: ConnectionStatus) => void): Unsubscribe;
  /** Null until the first connection succeeds. */
  server(): ServerInfo | null;
};

// https://electrum-protocol.readthedocs.io/en/latest/protocol-methods.html#server-version
const PROTOCOL = "1.4";
// Fulcrum refuses a batch over its max_batch, 345 by default:
// https://github.com/cculianu/Fulcrum/blob/v2.1.3/doc/fulcrum-example-config.conf
const BATCH = 100;
const MAX_BACKOFF = 30_000;
// OP_RETURN, which no server indexes a history for.
// https://en.bitcoin.it/wiki/Script#Constants
const OP_RETURN = 0x6a;
const COINBASE = "00".repeat(32);
// How a server passes on its node's refusal. Any other error may follow the node taking the transaction.
// https://github.com/cculianu/Fulcrum/blob/v2.1.3/src/Servers.cpp, and ElectrumX the same
// https://github.com/mempool/electrs/blob/mempool/src/daemon.rs
const REFUSED = /rejected by network rules|^sendrawtransaction RPC error/;
// https://github.com/romanz/electrs/blob/v0.11.0/src/electrum.rs
const NODE_ERROR = 2;
// Blockstream's electrs gives the same code when it lost its node.
// https://github.com/Blockstream/electrs/blob/new-index/src/errors.rs
const NODE_LOST = /^Daemon is /;

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(error: { code: number; message: string; data?: unknown }) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}

const refused = (error: unknown) => (error instanceof RpcError ? new RefusedError(error.message) : error);

function implementation(software: string): ServerInfo["implementation"] {
  if (/^fulcrum/i.test(software)) return "Fulcrum";
  if (/^electrumx/i.test(software)) return "ElectrumX";
  return null;
}

function toHeader(result: unknown): BlockHeader {
  const { height, hex: header } = result as { height: number; hex: string };
  return { height, header: hex.decode(header) };
}

/**
 * A `WalletBackend` over Electrum JSON-RPC on a WebSocket, `wss://` or
 * `ws://`. Once connected it reconnects by itself, with backoff, until
 * `close()`.
 * https://electrum-protocol.readthedocs.io/en/latest/protocol-methods.html
 */
export function electrumBackend(url: string, { timeout = 10_000 } = {}): ElectrumBackend {
  let socket: WebSocket | null = null;
  let status: ConnectionStatus = "disconnected";
  let info: ServerInfo | null = null;
  let tip: BlockHeader | null = null;
  let nextId = 0;
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  const statuses = new Map<string, unknown>();
  const statusListeners = new Set<(status: ConnectionStatus) => void>();
  const headerListeners = new Set<(tip: BlockHeader) => void>();
  const scriptHashListeners = new Set<{
    scriptHashes: Set<string>;
    notify: (scriptHash: string) => void;
  }>();

  function setStatus(next: ConnectionStatus): void {
    status = next;
    for (const listener of statusListeners) listener(next);
  }

  function send(calls: [string, unknown[]][]): Promise<unknown>[] {
    const open = socket;
    if (!open) {
      return calls.map(() => Promise.reject(new Error("The backend isn't connected")));
    }
    const requests = calls.map(([method, params]) => ({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params,
    }));
    const results = requests.map(
      ({ id }) =>
        new Promise<unknown>((resolve, reject) => {
          // Well past the handshake timeout: a batch of large transactions can be slow to arrive.
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("The server didn't answer in time"));
          }, timeout * 6);
          pending.set(id, {
            resolve: (result) => {
              clearTimeout(timer);
              resolve(result);
            },
            reject: (error) => {
              clearTimeout(timer);
              reject(error);
            },
          });
        }),
    );
    open.send(JSON.stringify(requests.length === 1 ? requests[0] : requests));
    return results;
  }

  function call(method: string, ...params: unknown[]): Promise<unknown> {
    return send([[method, params]])[0]!;
  }

  async function batch(method: string, params: unknown[][]): Promise<unknown[]> {
    const chunks: Promise<unknown[]>[] = [];
    for (let i = 0; i < params.length; i += BATCH) {
      const calls = params.slice(i, i + BATCH).map((p): [string, unknown[]] => [method, p]);
      chunks.push(Promise.all(send(calls)));
    }
    return (await Promise.all(chunks)).flat();
  }

  function notifyScriptHash(scriptHash: string): void {
    for (const { scriptHashes, notify } of scriptHashListeners) {
      if (scriptHashes.has(scriptHash)) notify(scriptHash);
    }
  }

  function receive(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    for (const message of [parsed].flat() as Record<string, any>[]) {
      if (message.method === "blockchain.headers.subscribe") {
        tip = toHeader(message.params[0]);
        for (const listener of headerListeners) listener(tip);
      } else if (message.method === "blockchain.scripthash.subscribe") {
        const [scriptHash, scriptStatus] = message.params;
        statuses.set(scriptHash, scriptStatus);
        notifyScriptHash(scriptHash);
      } else {
        const request = pending.get(message.id);
        if (!request) continue;
        pending.delete(message.id);
        if (message.error) request.reject(new RpcError(message.error));
        else request.resolve(message.result);
      }
    }
  }

  function drop(lost: WebSocket): void {
    if (socket !== lost) return;
    socket = null;
    for (const request of pending.values()) {
      request.reject(new Error("The connection to the server was lost"));
    }
    pending.clear();
  }

  async function establish(): Promise<void> {
    const opened = await handshake(url, timeout);
    socket = opened;
    opened.onmessage = (event) => receive(String(event.data));
    opened.onclose = () => {
      const wasConnected = socket === opened && status === "connected";
      drop(opened);
      if (wasConnected) void retry(0);
    };
    const previousTip = tip;
    try {
      const version = await Promise.race([
        call("server.version", "unbeholden-wallet", PROTOCOL),
        new Promise((_, reject) => setTimeout(reject, timeout)),
      ]);
      if (!Array.isArray(version) || typeof version[0] !== "string") {
        throw new Error("No server.version");
      }
      info = { software: version[0], implementation: implementation(version[0]) };
      tip = toHeader(await call("blockchain.headers.subscribe"));
    } catch {
      opened.onclose = null;
      drop(opened);
      opened.close();
      throw new ConnectionError("not-electrum");
    }
    if (previousTip && hex.encode(previousTip.header) !== hex.encode(tip.header)) {
      for (const listener of headerListeners) listener(tip);
    }
    const scriptHashes = [...statuses.keys()];
    const results = await batch(
      "blockchain.scripthash.subscribe",
      scriptHashes.map((scriptHash) => [scriptHash]),
    );
    scriptHashes.forEach((scriptHash, i) => {
      if (statuses.get(scriptHash) === results[i]) return;
      statuses.set(scriptHash, results[i]);
      notifyScriptHash(scriptHash);
    });
  }

  async function retry(failures: number): Promise<void> {
    setStatus("retrying");
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** failures, MAX_BACKOFF)));
    if (status !== "retrying") return;
    try {
      await establish();
      if (status === "retrying") setStatus("connected");
      else socket?.close();
    } catch {
      if (status === "retrying") void retry(failures + 1);
    }
  }

  function connected(): void {
    if (!socket) throw new Error("The backend isn't connected");
  }

  const backend: ElectrumBackend = {
    async connect() {
      setStatus("connecting");
      try {
        await establish();
      } catch (error) {
        setStatus("disconnected");
        throw error;
      }
      setStatus("connected");
    },

    close() {
      setStatus("disconnected");
      const open = socket;
      if (open) drop(open);
      open?.close();
      headerListeners.clear();
      scriptHashListeners.clear();
      statuses.clear();
    },

    onStatus(listener) {
      statusListeners.add(listener);
      return () => void statusListeners.delete(listener);
    },

    server: () => info,

    async chainTip() {
      connected();
      return tip!;
    },

    async subscribeHeaders(listener) {
      connected();
      headerListeners.add(listener);
      return () => void headerListeners.delete(listener);
    },

    async blockHeaders(heights) {
      const results = await batch(
        "blockchain.block.header",
        heights.map((height) => [height]),
      );
      return results.map((result) => hex.decode(result as string));
    },

    async history(scriptHashes) {
      const results = await batch(
        "blockchain.scripthash.get_history",
        scriptHashes.map((scriptHash) => [scriptHash]),
      ).catch((error) => {
        throw refused(error);
      });
      return (results as { tx_hash: string; height: number }[][]).map((entries) =>
        entries.map(
          ({ tx_hash, height }): HistoryEntry => ({
            txid: tx_hash,
            height: height > 0 ? height : null,
            unconfirmedParents: height === -1,
          }),
        ),
      );
    },

    // https://electrumx.readthedocs.io/en/latest/protocol-methods.html#blockchain-scripthash-get-balance
    async balances(scriptHashes) {
      const results = await batch(
        "blockchain.scripthash.get_balance",
        scriptHashes.map((scriptHash) => [scriptHash]),
      ).catch((error) => {
        throw refused(error);
      });
      return results as ScriptBalance[];
    },

    async unspent(scriptHashes) {
      const results = await batch(
        "blockchain.scripthash.listunspent",
        scriptHashes.map((scriptHash) => [scriptHash]),
      ).catch((error) => {
        throw refused(error);
      });
      return (results as { tx_hash: string; tx_pos: number; value: number; height: number }[][]).map((outputs) =>
        outputs.map(
          ({ tx_hash, tx_pos, value, height }): Unspent => ({
            txid: tx_hash,
            vout: tx_pos,
            value,
            height: height > 0 ? height : null,
          }),
        ),
      );
    },

    async transactions(txids) {
      const results = await batch(
        "blockchain.transaction.get",
        txids.map((txid) => [txid]),
      ).catch((error) => {
        throw error instanceof RpcError &&
          error.code === 2 &&
          /(?:^|['"])No such mempool or blockchain transaction(?:\.|$)/.test(error.message)
          ? new NotFoundError(error.message)
          : error;
      });
      return results.map((result) => hex.decode(result as string));
    },

    // A raw transaction carries no height, so it is read from the history of a script it touches.
    transactionHeights: (raws) =>
      Promise.all(
        raws.map(async (raw) => {
          const tx = RawTx.decode(raw);
          const txid = txidOf(raw);
          let scripts = tx.outputs.map((o) => o.script).filter((script) => script[0] !== OP_RETURN);
          const first = tx.inputs[0]!;
          if (!scripts.length && hex.encode(first.txid) !== COINBASE) {
            const [parent] = await backend.transactions([hex.encode(first.txid)]);
            scripts = [RawTx.decode(parent!).outputs[first.index]!.script];
          }
          // The server refuses a history it thinks too large, so another script may still answer.
          for (const script of scripts) {
            try {
              const [entries] = await backend.history([scriptHash(script)]);
              return entries!.find((entry) => entry.txid === txid)?.height ?? null;
            } catch (error) {
              if (!(error instanceof RefusedError)) throw error;
            }
          }
          return null;
        }),
      ),

    async subscribeScriptHashes(scriptHashes, listener) {
      connected();
      const entry = { scriptHashes: new Set(scriptHashes), notify: listener };
      scriptHashListeners.add(entry);
      const fresh = scriptHashes.filter((hash) => !statuses.has(hash));
      const results = await batch(
        "blockchain.scripthash.subscribe",
        fresh.map((hash) => [hash]),
      );
      // A notification that arrived while subscribing is newer than this reply.
      fresh.forEach((hash, i) => {
        if (!statuses.has(hash)) statuses.set(hash, results[i]);
      });
      return () => void scriptHashListeners.delete(entry);
    },

    async feeHistogram() {
      const result = (await call("mempool.get_fee_histogram")) as [number, number][];
      return result.map(([feeRate, vsize]) => ({ feeRate, vsize }));
    },

    async broadcast(raw) {
      const sent = new Uint8Array(raw);
      try {
        const acknowledgement = await call("blockchain.transaction.broadcast", hex.encode(sent));
        return verifyBroadcastTxid(sent, acknowledgement);
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        const { code, message } = error;
        const refused = REFUSED.test(message) || (code === NODE_ERROR && !NODE_LOST.test(message));
        throw refused ? new BroadcastError(message) : error;
      }
    },
  };
  return backend;
}
