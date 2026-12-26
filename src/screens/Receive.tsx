import { useEffect, useState } from "react";
import { Amount } from "../app/amount";
import { useConnection } from "../app/connection";
import { useReceiveSkips, useWallet, useWalletSnapshot } from "../app/session";
import { useUnit, useVault } from "../app/vault";
import type { WalletSnapshot } from "../core/wallet";
import { type PaymentRequest, readRecord, vaultKey, writeRecord } from "../core/wallets";
import { qrPath } from "../transport/qr";
import { shortId } from "../ui/format";
import { Button, Chip, CopyButton, Field, inputClass, LinkButton, linkClass, Panel } from "../ui/kit";
import { useToast } from "../ui/toast";
import { btcText, parseAmount, parseBtc } from "../wallet/parse";
import { EditableLabel, GroupedAddress, Opening } from "./parts";

/** A BIP21 request. Only the address part is upper case: that fits the denser alphanumeric QR mode, and a label keeps its case. */
// https://github.com/bitcoin/bips/blob/master/bip-0021.mediawiki
export function bip21(address: string, sats: number | null, label: string | null) {
  const query = new URLSearchParams();
  if (sats) query.set("amount", btcText(sats));
  if (label) query.set("label", label);
  const params = query.toString().replace(/\+/g, "%20");
  return `bitcoin:${address}`.toUpperCase() + (params && `?${params}`);
}

export function received(snapshot: WalletSnapshot, address: string) {
  let confirmed = 0;
  let unconfirmed = 0;
  for (const tx of snapshot.transactions)
    for (const o of tx.outputs)
      if (o.address === address) tx.height === null ? (unconfirmed += o.value!) : (confirmed += o.value!);
  return { confirmed, unconfirmed };
}

function Requests({
  snapshot,
  requests,
  onShow,
  onRemove,
}: {
  snapshot: WalletSnapshot;
  requests: PaymentRequest[];
  onShow: (r: PaymentRequest) => void;
  onRemove: (r: PaymentRequest) => void;
}) {
  const labels = new Map(snapshot.addresses.receive.map((a) => [a.address, a.label]));
  return (
    <Panel title="Requests" className="@min-[720px]/app:col-span-2">
      <ul className="m-0 grid list-none gap-3 p-0">
        {requests.map((r) => {
          const name = labels.get(r.address) ?? shortId(r.address);
          const { confirmed, unconfirmed } = received(snapshot, r.address);
          const got = confirmed + unconfirmed;
          const status = !got ? "Waiting" : r.sats && got < r.sats ? "Partly paid" : "Paid";
          return (
            <li key={r.address} className="grid gap-1 border-t border-rule pt-3 text-sm first:border-0 first:pt-0">
              <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="min-w-0 flex-1 font-medium break-words">{name}</span>
                <Chip tone={status === "Waiting" ? "neutral" : status === "Paid" && !unconfirmed ? "ok" : "warn"}>
                  {status}
                </Chip>
                <LinkButton aria-label={`Show request ${name}`} onClick={() => onShow(r)}>
                  Show
                </LinkButton>
                <LinkButton aria-label={`Remove request ${name}`} onClick={() => onRemove(r)}>
                  Remove
                </LinkButton>
              </span>
              <span className="text-ink-2">
                {r.sats ? (
                  <>
                    Asked <Amount sats={r.sats} unit />
                  </>
                ) : (
                  "No amount asked"
                )}
                {got > 0 && (
                  <>
                    , received <Amount sats={got} unit />
                  </>
                )}
                {unconfirmed > 0 && (
                  <>
                    , <Amount sats={unconfirmed} unit /> not yet confirmed
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export function Receive() {
  const snapshot = useWalletSnapshot();
  const skips = useReceiveSkips();
  const { vault } = useVault();
  const { connection } = useConnection();
  const toast = useToast();
  const {
    record: { id },
    descriptor: { keys, multi },
  } = useWallet();
  const [from, setFrom] = useState(() => skips.get(id) ?? "");
  const [amount, setAmount] = useState("");
  const inSats = useUnit() === "sats";
  const [withLabel, setWithLabel] = useState(false);
  const [requests, setRequests] = useState<PaymentRequest[] | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    readRecord(vault, vaultKey.requests(id)).then(
      (saved) => setRequests(saved ?? []),
      () => {},
    );
  }, [vault, id]);
  if (!snapshot) return <Opening title="Receive" />;
  // Until a sync finishes this wallet cannot know which addresses have been paid.
  const ready = snapshot.tip !== null && !snapshot.progress && !snapshot.error;
  if (!ready)
    return (
      <div className="grid content-start gap-2">
        <h1 className="m-0 text-xl font-bold">Receive</h1>
        <p className="m-0 text-ink-3">
          {snapshot.progress || (!snapshot.error && ["connected", "connecting"].includes(connection.phase))
            ? "Checking which addresses have been paid, so as not to show you a used one."
            : snapshot.error
              ? `The last sync failed. ${snapshot.error}`
              : "Not connected to your server, so there's no telling which addresses have been paid."}
        </p>
      </div>
    );

  const { receive } = snapshot.addresses;
  const skipTo = receive.find((a) => a.address === from)?.index ?? 0;
  const requested = new Set(requests?.map((r) => r.address));
  const unused = receive.filter((a) => !a.used && a.index >= snapshot.nextReceive.index && !requested.has(a.address));
  const next =
    receive.find((a) => a.address === shown) ?? unused.find((a) => a.index >= skipTo) ?? snapshot.nextReceive;
  const after = unused.find((a) => a.index > next.index);
  const sats = inSats ? parseAmount(`${amount}sats`) : parseBtc(amount);
  const isRequest = requested.has(next.address);
  const saveRequests = (list: PaymentRequest[], done: () => void) =>
    writeRecord(vault, vaultKey.requests(id), list).then(
      () => (setRequests(list), done()),
      () => toast("The request list wasn't saved"),
    );
  const save = () =>
    saveRequests([{ address: next.address, sats }, ...requests!.filter((r) => r.address !== next.address)], () => {
      setShown(next.address);
      toast("Request saved");
    });
  const fresh = () => {
    setShown(null);
    setAmount("");
    setWithLabel(false);
  };
  const qr = qrPath(bip21(next.address, sats, withLabel ? next.label : null), "medium");
  return (
    <div className="grid max-w-[880px] content-start items-start gap-6 @min-[720px]/app:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <h1 className="m-0 text-xl font-bold @min-[720px]/app:col-span-2">Receive</h1>
      <div className="grid justify-items-center rounded-panel border border-rule bg-qr p-4">
        <svg
          viewBox={`0 0 ${qr.size} ${qr.size}`}
          role="img"
          aria-label={`QR code for ${next.address}`}
          shapeRendering="crispEdges"
          className="aspect-square w-full max-w-[360px]"
        >
          <path d={qr.d} className="fill-qr-ink" />
        </svg>
      </div>
      <section className="grid gap-4 rounded-panel border border-rule bg-sheet p-4">
        <div className="grid gap-1.5">
          <span className="text-sm text-ink-2">
            {isRequest
              ? "Requested address"
              : next.index === snapshot.nextReceive.index
                ? "Next unused address"
                : "Unused address"}
          </span>
          <p data-testid="receive-address" className="m-0 text-md leading-relaxed select-all">
            <GroupedAddress address={next.address} />
          </p>
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <CopyButton text={next.address} what="Address" />
            {isRequest ? (
              <LinkButton onClick={fresh}>New request</LinkButton>
            ) : (
              after && (
                <LinkButton
                  onClick={() => {
                    skips.set(id, after.address);
                    setFrom(after.address);
                  }}
                >
                  Use a new address
                </LinkButton>
              )
            )}
          </span>
          {multi && (
            <p className="m-0 text-sm text-ink-2">
              A {multi.threshold}-of-{keys.length} multisig address. Check it on a cosigner device before you share it,
              so a tampered page can't hand out an address the multisig doesn't control.
            </p>
          )}
        </div>
        <div className="grid gap-1 border-t border-rule pt-3">
          <span className="text-sm text-ink-2">Who's paying, or what for</span>
          <EditableLabel
            type="addr"
            target={next.address}
            value={next.label}
            placeholder="Label it before you share it"
          />
          {next.label && (
            <label className="flex items-center gap-2 text-sm text-ink-2">
              <input
                type="checkbox"
                checked={withLabel}
                onChange={(e) => setWithLabel(e.target.checked)}
                className="size-4 accent-carbon"
              />
              Put the label in the QR code for the payer to see
            </label>
          )}
        </div>
        <Field
          label={`Amount to ask for, ${inSats ? "sats" : "BTC"} (optional)`}
          error={
            amount && sats === null
              ? inSats
                ? "Write it as whole sats."
                : "Write it as BTC, up to eight decimals."
              : undefined
          }
        >
          {(props) => (
            <input
              {...props}
              className={`${inputClass} tabular-nums`}
              inputMode={inSats ? "numeric" : "decimal"}
              autoComplete="off"
              value={amount}
              placeholder={inSats ? "0" : "0.00"}
              onChange={(e) => setAmount(e.target.value)}
            />
          )}
        </Field>
        {requests && (sats || next.label) && (
          <Button className="justify-self-start" disabled={!!amount && sats === null} onClick={save}>
            {isRequest ? "Update the request" : "Save as a request"}
          </Button>
        )}
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 border-t border-rule pt-3 text-sm">
          <dt className="text-ink-2">{multi ? "Each cosigner's path" : "Derivation path"}</dt>
          <dd className="m-0 text-right font-mono break-words">{next.path}</dd>
          <dt className="text-ink-2">Index</dt>
          <dd className="m-0 text-right">Receive #{next.index}</dd>
        </dl>
        <a className={`${linkClass} justify-self-start text-sm`} href="#/addresses">
          All addresses, used and unused
        </a>
        <details className="rounded-control bg-sunk p-3 text-sm text-ink-2">
          <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-x-3 gap-y-1 [&::-webkit-details-marker]:hidden">
            <span>For a large amount, check this address on your signer first.</span>
            <span className={linkClass}>Verify on signer</span>
          </summary>
          <div className="mt-2 grid gap-2">
            <p className="m-0">
              A hosted copy of this app could, in principle, be changed to show someone else&rsquo;s address. A
              SeedSigner can scan this same QR code and check the address belongs to your wallet. On another signer,
              look up the derivation path above and compare every character.
            </p>
            <a className={linkClass} href="#/trust">
              What this app can and can't protect you from
            </a>
          </div>
        </details>
      </section>
      {!!requests?.length && (
        <Requests
          snapshot={snapshot}
          requests={requests}
          onShow={(r) => {
            setShown(r.address);
            setAmount(r.sats ? (inSats ? String(r.sats) : btcText(r.sats)) : "");
            setWithLabel(false);
          }}
          onRemove={(r) => {
            saveRequests(
              requests.filter((x) => x !== r),
              () => shown === r.address && fresh(),
            );
          }}
        />
      )}
    </div>
  );
}
