import { useMemo, useState } from "react";
import { useConnection } from "../../app/connection";
import { BroadcastError, txidOf } from "../../backend/backend";
import { linkClass } from "../../ui/kit";

// What Bitcoin Core says to one that is already mined, now and before v28:
// https://github.com/bitcoin/bitcoin/blob/v31.0/src/common/messages.cpp
// https://github.com/bitcoin/bitcoin/blob/v25.0/src/util/error.cpp
const MINED = /already in (utxo set|block chain)/i;

type Failure = { message: string | null; refused: boolean };

/** Runs a broadcast of `raw`. Only a refusal with no other attempt unanswered shows that it never went out. */
export function useBroadcast(raw: Uint8Array | null) {
  const { unanswered } = useConnection();
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const txid = useMemo(() => raw && txidOf(raw), [raw]);
  const uncertain = !!txid && unanswered.has(txid);
  const failure: Failure | null = !sending && (uncertain || message) ? { message, refused: !uncertain } : null;
  return {
    txid,
    sending,
    failure,
    /** Drops the last answer, though not that the transaction may have been sent. */
    clear: () => setMessage(null),
    async send(broadcast: () => Promise<void>) {
      if (!txid) return;
      setMessage(null);
      setSending(true);
      unanswered.set(txid, (unanswered.get(txid) ?? 0) + 1);
      try {
        await broadcast();
        unanswered.delete(txid);
      } catch (e) {
        const error = e as Error;
        if (error instanceof BroadcastError && !MINED.test(error.message)) {
          const others = (unanswered.get(txid) ?? 1) - 1;
          if (others) unanswered.set(txid, others);
          else unanswered.delete(txid);
        }
        setMessage(error.message);
        setSending(false);
      }
    },
  };
}

export function BroadcastFailure({ failure, txid }: { failure: Failure; txid: string }) {
  return (
    <div role="alert" className="grid gap-1.5 rounded-control bg-bad-tint px-3 py-2.5 text-sm text-bad">
      <b className="font-bold">
        {failure.refused ? "Your node refused this transaction. Its reason:" : "This transaction may have been sent."}
      </b>
      {!failure.refused && (
        <span>
          <a href={`#/tx/${txid}`} className={linkClass}>
            Look it up
          </a>{" "}
          before you pay again.{failure.message && " What went wrong:"}
        </span>
      )}
      {failure.message && <span className="font-mono text-[0.86em] break-words">{failure.message}</span>}
    </div>
  );
}
