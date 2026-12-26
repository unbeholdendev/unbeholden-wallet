import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { sha256x2 } from "@scure/btc-signer/utils.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConnectionError, NotFoundError } from "./backend";
import { electrumBackend } from "./electrum";

describe("connecting from an https page", () => {
  afterEach(() => vi.unstubAllGlobals());

  function failure(url: string) {
    vi.stubGlobal("location", { protocol: "https:" });
    let tried = false;
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          tried = true;
          throw new Error("No network in this test");
        }
      },
    );
    return electrumBackend(url)
      .connect()
      .then(
        () => null,
        (thrown: unknown) => ({
          failure: (thrown as Partial<ConnectionError>).failure,
          tried,
        }),
      );
  }

  it("refuses a plain ws:// server without trying it", async () => {
    expect(await failure("ws://node.example:50003")).toEqual({
      failure: "mixed-content",
      tried: false,
    });
  });

  it("still tries a plain ws:// server on this machine", async () => {
    expect((await failure("ws://127.0.0.1:50003"))?.tried).toBe(true);
  });
});

describe("a server that stops answering", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fails the request instead of waiting forever", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "WebSocket",
      class {
        onopen?: () => void;
        onmessage?: (event: { data: string }) => void;
        constructor() {
          setTimeout(() => this.onopen?.(), 0);
        }
        send(text: string) {
          const { id, method } = JSON.parse(text);
          const result = {
            "server.version": ["Fulcrum 2.1.3", "1.4"],
            "blockchain.headers.subscribe": { height: 1, hex: "00".repeat(80) },
          }[method as string];
          if (result) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }), 0);
        }
        close() {}
      },
    );
    const backend = electrumBackend("ws://127.0.0.1:50003", { timeout: 1000 });
    const connecting = backend.connect();
    await vi.advanceTimersByTimeAsync(10);
    await connecting;
    const history = backend.history(["00".repeat(32)]);
    const failed = expect(history).rejects.toThrow("The server didn't answer in time");
    await vi.advanceTimersByTimeAsync(6000);
    await failed;
  });
});

describe("transaction RPC failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  // https://github.com/bitcoin/bitcoin/blob/master/src/rpc/rawtransaction.cpp
  // https://github.com/cculianu/Fulcrum/blob/master/src/Servers.cpp
  it.each([
    { code: -32603, message: "internal error", data: { retry: true } },
    { code: 2, message: "No such mempool or blockchain transaction. Use gettransaction for wallet transactions." },
    {
      code: 2,
      message:
        "daemon error: {'code': -5, 'message': 'No such mempool or blockchain transaction. Use gettransaction for wallet transactions.'}",
    },
    { code: 2, message: "daemon error: connection refused" },
    {
      code: 2,
      message: "No such mempool transaction. Blockchain transactions are still in the process of being indexed",
    },
  ])("classifies $message", async (error) => {
    vi.stubGlobal(
      "WebSocket",
      class {
        onopen?: () => void;
        onmessage?: (event: { data: string }) => void;
        constructor() {
          setTimeout(() => this.onopen?.(), 0);
        }
        send(text: string) {
          const { id, method } = JSON.parse(text);
          const result = method === "server.version" ? ["Fulcrum 2.1.3", "1.4"] : { height: 1, hex: "00".repeat(80) };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify(method === "blockchain.transaction.get" ? { id, error } : { id, result }),
            }),
          );
        }
        close() {}
      },
    );
    const backend = electrumBackend("ws://127.0.0.1:50003");
    await backend.connect();
    try {
      if (error.message.includes("No such mempool or blockchain transaction")) {
        await expect(backend.transactions(["ab".repeat(32)])).rejects.toBeInstanceOf(NotFoundError);
      } else {
        await expect(backend.transactions(["ab".repeat(32)])).rejects.toMatchObject(error);
        await expect(backend.transactions(["ab".repeat(32)])).rejects.not.toBeInstanceOf(NotFoundError);
      }
    } finally {
      backend.close();
    }
  });
});

describe("broadcasting through Electrum", () => {
  afterEach(() => vi.unstubAllGlobals());

  const tx = new Transaction({ allowUnknownOutputs: true });
  tx.addOutput({ script: Uint8Array.of(0x51), amount: 1_000n });
  tx.addInput({ txid: "11".repeat(32), index: 0, finalScriptWitness: [Uint8Array.of(1)] });
  const raw = tx.toBytes(true, true);
  const wtxid = hex.encode(sha256x2(raw).reverse());
  const refused = (code: number, message: string) => ({ reply: { error: { code, message } }, refusal: true });
  const unproven = (code: number, message: string) => ({ reply: { error: { code, message } } });

  it.each<{
    scenario: string;
    reply: { result?: unknown; error?: { code: number; message: string } };
    accepted?: boolean;
    refusal?: boolean;
  }>([
    { scenario: "matching txid", reply: { result: tx.id }, accepted: true },
    { scenario: "unrelated txid", reply: { result: "ab".repeat(32) } },
    { scenario: "witness txid", reply: { result: wtxid } },
    { scenario: "malformed string", reply: { result: "accepted" } },
    { scenario: "non-string result", reply: { result: { txid: tx.id } } },
    // https://github.com/cculianu/Fulcrum/blob/v2.1.3/src/Servers.cpp, and ElectrumX the same
    {
      scenario: "Fulcrum's refusal",
      ...refused(1, "the transaction was rejected by network rules.\n\nmin relay fee not met\n"),
    },
    { scenario: "Fulcrum losing its node", ...unproven(-32603, "bitcoind request timed out") },
    // https://github.com/romanz/electrs/blob/v0.11.0/src/electrum.rs
    { scenario: "electrs' refusal", ...refused(2, "min relay fee not met") },
    { scenario: "electrs losing its node", ...unproven(1, "failed to broadcast transaction") },
    // https://github.com/kyuupichan/aiorpcX/blob/master/aiorpcx/session.py
    { scenario: "ElectrumX timing out", ...unproven(-102, "server busy - request timed out") },
    // https://github.com/Blockstream/electrs/blob/new-index/src/errors.rs
    { scenario: "Blockstream's refusal", ...refused(2, "sendrawtransaction RPC error -26: min relay fee not met") },
    { scenario: "Blockstream losing its node", ...unproven(2, "Daemon is unavailable: sendrawtransaction failed") },
    // https://github.com/mempool/electrs/blob/mempool/src/daemon.rs
    { scenario: "mempool's refusal", ...refused(-32603, 'sendrawtransaction RPC error: {"code":-26}') },
  ])("handles $scenario", async ({ reply, accepted, refusal }) => {
    vi.stubGlobal(
      "WebSocket",
      class {
        onopen?: () => void;
        onmessage?: (event: { data: string }) => void;
        constructor() {
          queueMicrotask(() => this.onopen?.());
        }
        send(text: string) {
          const { id, method } = JSON.parse(text);
          const response = {
            "server.version": { result: ["Fulcrum 2.1.3", "1.4"] },
            "blockchain.headers.subscribe": { result: { height: 1, hex: "00".repeat(80) } },
            "blockchain.transaction.broadcast": reply,
          }[method as string];
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, ...response }) }));
        }
        close() {}
      },
    );
    const backend = electrumBackend("wss://node.example", { timeout: 1000 });
    await backend.connect();
    try {
      const broadcast = backend.broadcast(raw);
      if (accepted) await expect(broadcast).resolves.toBe(tx.id);
      else
        await expect(broadcast).rejects.toMatchObject({
          name: refusal ? "BroadcastError" : "Error",
          message: reply.error?.message ?? expect.stringMatching(/acknowledgement/),
        });
    } finally {
      backend.close();
    }
  });
});
