import { hex } from "@scure/base";
import { RawTx } from "@scure/btc-signer";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "../../app/connection";
import { navigate } from "../../app/route";
import { useNetwork, useWalletSessions } from "../../app/session";
import { type DecodedTx, decodeTransaction } from "../../core/lookup";
import { hostText } from "../../ui/format";
import { Button, Chip, Empty, linkClass } from "../../ui/kit";
import { TxDetails } from "../Lookup";
import { BroadcastFailure, useBroadcast } from "./BroadcastFailure";

function parseRaw(text: string): Uint8Array | null {
  try {
    const raw = hex.decode(text.toLowerCase());
    RawTx.decode(raw);
    return raw;
  } catch {
    return null;
  }
}

/** A raw transaction in hex, anyone's: shown with its fee, then broadcast through the server. */
export function BroadcastRaw({ text }: { text: string }) {
  const { backend, connection } = useConnection();
  const live = connection.phase === "connected" ? backend : null;
  const network = useNetwork();
  const sessions = useWalletSessions();
  const raw = useMemo(() => parseRaw(text), [text]);
  const [decoded, setDecoded] = useState<
    { raw: Uint8Array; tx: DecodedTx } | { raw: Uint8Array; error: string } | null
  >(null);
  const { txid, failure, sending, send } = useBroadcast(raw);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => void (shown.current = false);
  }, []);

  useEffect(() => {
    if (!live || !raw) return;
    let cancelled = false;
    decodeTransaction(live, raw, network).then(
      (tx) => cancelled || setDecoded({ raw, tx }),
      (error) => cancelled || setDecoded({ raw, error: String((error as Error)?.message ?? error) }),
    );
    return () => void (cancelled = true);
  }, [live, raw, network]);

  if (!raw)
    return (
      <Empty title="That isn't a raw transaction">
        <p className="m-0">A raw transaction is its bytes in hex, as a signer or another wallet exports it.</p>
      </Empty>
    );
  const current = decoded?.raw === raw ? decoded : null;
  if (!current)
    return live ? (
      <p className="m-0 text-ink-3">Reading the transaction.</p>
    ) : (
      <Empty title="Not connected">
        <p className="m-0">
          Broadcasting needs the server.{" "}
          <a href="#/connect" className={linkClass}>
            Connect to it
          </a>
          .
        </p>
      </Empty>
    );
  if ("error" in current)
    return (
      <Empty title="Reading the transaction failed">
        <p className="m-0">{current.error}</p>
      </Empty>
    );
  const { tx } = current;

  const broadcast = () =>
    send(async () => {
      const sent = await live!.broadcast(raw);
      const touched = new Set([...tx.inputs, ...tx.outputs].map((e) => e.address));
      const touching = [...sessions.values()].filter((session) => {
        const { receive, change } = session.getSnapshot().addresses;
        return [...receive, ...change].some((a) => touched.has(a.address));
      });
      await Promise.all(touching.map((session) => session.addTransaction(raw)));
      if (shown.current) navigate(`/tx/${sent}`);
    });

  return (
    <TxDetails
      tx={tx}
      title="Broadcast a transaction"
      chip={<Chip tone="warn">{failure && !failure.refused ? "May have been sent" : "Not broadcast"}</Chip>}
      rows={[]}
    >
      <div className="grid gap-3 border-t border-rule pt-3">
        <p className="m-0 text-sm text-ink-3">
          {connection.phase === "connected"
            ? `Broadcasting sends the transaction to ${hostText(connection.url)} only. Your server relays it to the network.`
            : "Not connected to your server, so there's nowhere to broadcast. Reconnect, then try again."}
        </p>
        {failure && <BroadcastFailure failure={failure} txid={txid!} />}
        <Button variant="primary" className="justify-self-start" onClick={broadcast} disabled={sending || !live}>
          {sending ? "Broadcasting" : "Broadcast through your server"}
        </Button>
      </div>
    </TxDetails>
  );
}
