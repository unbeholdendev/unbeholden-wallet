import { base64, hex } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { Address, NETWORK, OutScript, SigHash, TEST_NETWORK, Transaction } from "@scure/btc-signer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as regtest from "../../scripts/regtest/fixture";
import { INVALID, VALID } from "./bip174-vectors";
import type { Coin } from "./coin";
import { derivePayment } from "./derive";
import { descriptorFromExtendedKey, parseDescriptor } from "./descriptor";
import { buildPsbt, collectSigned, finaliseExternal, finaliseSigned, parsePsbt, reviewPsbt } from "./psbt";
import { asVersion, BIP84_ZPUB, BIP86_XPUB, VERSION } from "./vectors";

describe("BIP174 vectors", () => {
  it.each(INVALID)("refuses: %s", (_, psbt) => {
    expect(() => parsePsbt(base64.decode(psbt))).toThrow("isn't a valid PSBT");
  });

  // These carry a redeemScript that does not hash to the input's script.
  // BIP174 lets a parser accept them; this wallet refuses anything a signer
  // could be misled by.
  const mismatched = (name: string) => name.startsWith("redeemScript with");

  it.each(VALID.filter(([name]) => !mismatched(name)))("round-trips: %s", (_, psbt) => {
    expect(base64.encode(parsePsbt(base64.decode(psbt)).toPSBT())).toBe(psbt);
  });

  it.each(VALID.filter(([name]) => mismatched(name)))("refuses an inconsistent script: %s", (_, psbt) => {
    expect(() => parsePsbt(base64.decode(psbt))).toThrow();
  });
});

// Root keys and addresses from the BIP84 and BIP86 test vectors. The private
// keys exist only so the tests can play the signer.
// https://github.com/bitcoin/bips/blob/master/bip-0084.mediawiki
// https://github.com/bitcoin/bips/blob/master/bip-0086.mediawiki
const BIP84 = {
  rootpriv:
    "zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5",
  accountpriv:
    "zprvAdG4iTXWBoARxkkzNpNh8r6Qag3irQB8PzEMkAFeTRXxHpbF9z4QgEvBRmfvqWvGp42t42nvgGpNgYSJA9iefm1yYNZKEm7z6qUWCroSQnE",
  receive0: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
  receive1: "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g",
  change0: "bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el",
};
const BIP86 = {
  rootpriv:
    "xprv9s21ZrQH143K3GJpoapnV8SFfukcVBSfeCficPSGfubmSFDxo1kuHnLisriDvSnRRuL2Qrg5ggqHKNVpxR86QEC8w35uxmGoggxtQTPvfUu",
  receive0: "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
  receive1: "bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh",
  change0: "bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7",
  internalKey0: "cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115",
};

const root84 = HDKey.fromExtendedKey(asVersion(BIP84.rootpriv, VERSION.xprv));
const root86 = HDKey.fromExtendedKey(BIP86.rootpriv);
const fingerprint = (key: HDKey) => key.fingerprint.toString(16).padStart(8, "0");
const H = 0x80000000;

const wpkh = parseDescriptor(`wpkh([${fingerprint(root84)}/84h/0h/0h]${BIP84_ZPUB}/<0;1>/*)`, "mainnet");
const tr = parseDescriptor(`tr([${fingerprint(root86)}/86h/0h/0h]${BIP86_XPUB}/<0;1>/*)`, "mainnet");

const script = (address: string) => hex.encode(OutScript.encode(Address(NETWORK).decode(address)));

function coin(address: string, chain: number, index: number, value: number, n: number): Coin {
  return {
    txid: `${n}`.repeat(64),
    vout: n,
    value,
    script: script(address),
    address,
    chain,
    index,
    height: 800000,
    status: "confirmed",
    frozen: false,
  };
}

const wallets = [
  {
    name: "wpkh",
    descriptor: wpkh,
    root: root84,
    coins: [coin(BIP84.receive0, 0, 0, 60_000, 1), coin(BIP84.receive1, 0, 1, 50_000, 2)],
    recipient: BIP86.receive0,
    changeAddress: BIP84.change0,
  },
  {
    name: "tr",
    descriptor: tr,
    root: root86,
    coins: [coin(BIP86.receive0, 0, 0, 60_000, 1), coin(BIP86.receive1, 0, 1, 50_000, 2)],
    recipient: BIP84.receive0,
    changeAddress: BIP86.change0,
  },
];

function signed(psbt: Uint8Array, root: HDKey): Uint8Array {
  const tx = Transaction.fromPSBT(psbt);
  // Signing from the root checks the PSBT's fingerprints and paths. The cast
  // is only because bip32 types publicKey as nullable and btc-signer does not.
  tx.sign(root as unknown as Parameters<Transaction["sign"]>[0]);
  return tx.toPSBT();
}

describe.each(wallets)("a $name wallet", (wallet) => {
  const build = (tip = { height: 850_000, time: Date.now() / 1000 - 600 }) =>
    buildPsbt({
      descriptor: wallet.descriptor,
      network: "mainnet",
      coins: wallet.coins,
      recipients: [{ address: wallet.recipient, value: 70_000 }],
      change: { chain: 1, index: 0, value: 38_000 },
      tip,
    });

  // The build's own draws are the Uint32 ones, each taken modulo its range: the
  // one-in-ten, then how far back if so, then the change position.
  const real = crypto.getRandomValues.bind(crypto);
  const drawing = (...draws: number[]) => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      if (!(array instanceof Uint32Array)) return real(array);
      array[0] = draws.shift()!;
      return array;
    });
  };
  afterEach(() => vi.restoreAllMocks());

  it("locks to the tip like Bitcoin Core, one time in ten up to 99 blocks back", () => {
    drawing(3, 0);
    expect(Transaction.fromPSBT(build().psbt).lockTime).toBe(850_000);
    drawing(10, 99, 0);
    expect(Transaction.fromPSBT(build().psbt).lockTime).toBe(850_000 - 99);
  });

  it("does not lock to a tip more than 8 hours old", () => {
    const stale = { height: 850_000, time: Date.now() / 1000 - 9 * 60 * 60 };
    expect(Transaction.fromPSBT(build(stale).psbt).lockTime).toBe(0);
  });

  it("puts the change at a random position", () => {
    const changeAt = () => reviewPsbt(build().psbt, wallet.descriptor, "mainnet").outputs.findIndex((o) => o.change);
    drawing(1, 0);
    expect(changeAt()).toBe(0);
    drawing(1, 1);
    expect(changeAt()).toBe(1);
  });

  it("builds a PSBT that signals RBF and carries key origins", () => {
    const { psbt, warnings } = build();
    expect(warnings).toEqual([]);
    const tx = Transaction.fromPSBT(psbt);
    const purpose = wallet.name === "wpkh" ? 84 : 86;
    for (let i = 0; i < tx.inputsLength; i++) {
      const input = tx.getInput(i);
      expect(input.sequence).toBe(0xfffffffd);
      expect(input.witnessUtxo?.amount).toBe(BigInt(wallet.coins[i]!.value));
      const der = wallet.name === "wpkh" ? input.bip32Derivation![0]![1] : input.tapBip32Derivation![0]![1].der;
      expect(der.fingerprint).toBe(wallet.root.fingerprint);
      expect(der.path).toEqual([purpose + H, H, H, 0, i]);
    }
    if (wallet.name === "tr") {
      expect(hex.encode(tx.getInput(0).tapInternalKey!)).toBe(BIP86.internalKey0);
    }
  });

  it("marks the change so a review can tell it from the payment", () => {
    const review = reviewPsbt(build().psbt, wallet.descriptor, "mainnet");
    expect(review.fee).toBe(2_000);
    expect(review.feeRate).toBeCloseTo(2_000 / review.vsize);
    expect(review.outputs.map(({ address, value, mine, change }) => ({ address, value, mine, change }))).toEqual(
      expect.arrayContaining([
        { address: wallet.recipient, value: 70_000, mine: false, change: false },
        { address: wallet.changeAddress, value: 38_000, mine: true, change: true },
      ]),
    );
  });

  it("finalises a PSBT the signer signed into the transaction built", () => {
    const { psbt } = build();
    const raw = finaliseSigned(psbt, signed(psbt, wallet.root));
    const tx = Transaction.fromRaw(raw);
    expect(hex.encode(tx.unsignedTx)).toBe(hex.encode(Transaction.fromPSBT(psbt).unsignedTx));
    expect(tx.hasWitnesses).toBe(true);
    const estimate = reviewPsbt(psbt, wallet.descriptor, "mainnet").vsize;
    expect(estimate).toBeGreaterThanOrEqual(tx.vsize);
    expect(estimate).toBeLessThanOrEqual(tx.vsize + tx.inputsLength);
  });

  it.each([false, true])("finalises a trimmed signed PSBT (finalised: %s)", (finalised) => {
    const { psbt } = build();
    const signedTx = Transaction.fromPSBT(signed(psbt, wallet.root));
    if (finalised) signedTx.finalize();
    const returned = Transaction.fromRaw(signedTx.unsignedTx);
    for (let i = 0; i < signedTx.inputsLength; i++) {
      const { partialSig, tapKeySig, finalScriptWitness } = signedTx.getInput(i);
      returned.updateInput(i, { partialSig, tapKeySig, finalScriptWitness }, true);
    }
    const expected = finaliseSigned(psbt, signedTx.toPSBT());
    expect(hex.encode(finaliseSigned(psbt, returned.toPSBT()))).toBe(hex.encode(expected));
  });

  it("refuses changed previous-output amounts even when another input's data is missing", () => {
    const { psbt } = build();
    const signedTx = Transaction.fromPSBT(signed(psbt, wallet.root));
    const returned = Transaction.fromRaw(signedTx.unsignedTx);
    for (let i = 0; i < signedTx.inputsLength; i++) {
      const { partialSig, tapKeySig, witnessUtxo } = signedTx.getInput(i);
      returned.updateInput(
        i,
        {
          partialSig,
          tapKeySig,
          ...(i === 0 && { witnessUtxo: { ...witnessUtxo!, amount: witnessUtxo!.amount + 1n } }),
        },
        true,
      );
    }
    expect(() => finaliseSigned(psbt, returned.toPSBT())).toThrow(
      "The signer saw a fee of 2001 sats, but the one built pays 2000 sats",
    );
  });

  it("refuses conflicting previous-output scripts even when the fee matches", () => {
    const { psbt } = build();
    const signedTx = Transaction.fromPSBT(signed(psbt, wallet.root));
    const returned = Transaction.fromRaw(signedTx.unsignedTx);
    for (let i = 0; i < signedTx.inputsLength; i++) {
      const { partialSig, tapKeySig, witnessUtxo } = signedTx.getInput(i);
      returned.updateInput(
        i,
        {
          partialSig,
          tapKeySig,
          witnessUtxo: { ...witnessUtxo!, script: signedTx.getInput(1 - i).witnessUtxo!.script },
        },
        true,
      );
    }
    expect(() => finaliseSigned(psbt, returned.toPSBT())).toThrow("Its details differ from the transaction built");
  });

  it("finalises a transaction the signer finished itself", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.finalize();
    expect(hex.encode(finaliseSigned(psbt, tx.extract()))).toBe(hex.encode(tx.extract()));
  });

  it("refuses a finished transaction with a script signature", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.finalize();
    tx.updateInput(1, { finalScriptSig: Uint8Array.of(0x51) }, true);
    expect(() => finaliseSigned(psbt, tx.extract())).toThrow("Input 2 has an invalid signature");
  });

  it("refuses a finished transaction that is not the one built", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.finalize();
    const other = Transaction.fromRaw(tx.extract());
    other.updateOutput(0, { amount: 1_000n }, true);
    expect(() => finaliseSigned(psbt, other.toBytes(true, true))).toThrow("The signed transaction isn't the one built");
  });

  it("refuses a returned PSBT with a changed output amount", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    const recipient = tx.getOutputAddress(0, NETWORK) === wallet.recipient ? 0 : 1;
    tx.updateOutput(recipient, { amount: 60_000n }, true);
    expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow(
      `Output ${recipient + 1} pays 60000 sats, but the one built pays 70000 sats`,
    );
  });

  it("refuses a returned PSBT with an extra output", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.addOutput({ script: hex.decode(script(BIP84.receive1)), amount: 1_000n }, true);
    expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow(
      "The signed transaction has 1 output more than the one built",
    );
  });

  it("refuses a returned PSBT that is missing a signature", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(psbt);
    tx.signIdx(wallet.root.derive(`m/${wallet.name === "wpkh" ? 84 : 86}'/0'/0'/0/0`).privateKey!, 0);
    expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow("Input 2 isn't signed");
  });

  it("refuses signatures that do not commit to every output", () => {
    const { psbt } = build();
    for (const sighash of [SigHash.NONE, SigHash.SINGLE, SigHash.ALL_ANYONECANPAY]) {
      const tx = Transaction.fromPSBT(psbt);
      for (let i = 0; i < tx.inputsLength; i++) tx.updateInput(i, { sighashType: sighash });
      tx.sign(wallet.root as unknown as Parameters<Transaction["sign"]>[0], [sighash]);
      expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow(/Input 1 is signed so that whoever relays it/);
      tx.finalize();
      expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow(/Input 1 is signed so that whoever relays it/);
    }
  });

  it.each(["PSBT", "raw transaction"])("refuses a signature for a different input in a finalised %s", (format) => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.finalize();
    const witness = tx.getInput(0).finalScriptWitness!;
    witness[0] = tx.getInput(1).finalScriptWitness![0]!;
    tx.updateInput(0, { finalScriptWitness: witness }, true);
    const returned = format === "PSBT" ? tx.toPSBT() : tx.extract();
    expect(() => finaliseSigned(psbt, returned)).toThrow("Input 1 has an invalid signature");
    if (format === "PSBT") {
      expect(() => finaliseExternal(returned, wallet.coins)).toThrow("Input 1 has an invalid signature");
    }
  });

  it("accepts inputs the signer already finalised", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    tx.finalize();
    expect(Transaction.fromRaw(finaliseSigned(psbt, tx.toPSBT())).id).toBe(Transaction.fromPSBT(psbt).id);
  });

  it("refuses a returned PSBT that pays the same amount to another address", () => {
    const { psbt } = build();
    const tx = Transaction.fromPSBT(signed(psbt, wallet.root));
    const recipient = tx.getOutputAddress(0, NETWORK) === wallet.recipient ? 0 : 1;
    tx.updateOutput(recipient, { script: hex.decode(script(BIP84.receive1)) }, true);
    expect(() => finaliseSigned(psbt, tx.toPSBT())).toThrow(
      `Output ${recipient + 1} pays a different address from the one built`,
    );
  });

  it("finalises a PSBT signed elsewhere only when it spends the wallet's coins as the server knows them, signed for every output", () => {
    const { psbt } = build();
    const raw = finaliseExternal(signed(psbt, wallet.root), wallet.coins);
    expect(Transaction.fromRaw(raw).id).toBe(Transaction.fromPSBT(psbt).id);

    expect(() => finaliseExternal(signed(psbt, wallet.root), wallet.coins.slice(1))).toThrow(
      "Input 1 isn't one of this wallet's unspent coins",
    );
    const richer = wallet.coins.map((c, i) => (i === 1 ? { ...c, value: c.value + 1 } : c));
    expect(() => finaliseExternal(signed(psbt, wallet.root), richer)).toThrow(
      "Input 2 describes its coin differently from your server",
    );
    const tx = Transaction.fromPSBT(psbt);
    for (let i = 0; i < tx.inputsLength; i++) tx.updateInput(i, { sighashType: SigHash.NONE });
    tx.sign(wallet.root as unknown as Parameters<Transaction["sign"]>[0], [SigHash.NONE]);
    expect(() => finaliseExternal(tx.toPSBT(), wallet.coins)).toThrow(/Input 1 is signed so that whoever relays it/);
  });

  it("refuses a returned PSBT with a changed lock time or sequence", () => {
    const { psbt } = build();
    const raw = Transaction.fromPSBT(psbt);
    const changed = new Transaction({ version: 2, lockTime: 900_000 });
    for (let i = 0; i < raw.inputsLength; i++) changed.addInput({ ...raw.getInput(i), sequence: 0xffffffff });
    for (let i = 0; i < raw.outputsLength; i++) changed.addOutput(raw.getOutput(i) as never);
    expect(() => finaliseSigned(psbt, signed(changed.toPSBT(), wallet.root))).toThrow(
      "The signed transaction differs from the one built in its version, lock time or sequence numbers",
    );
  });
});

describe("building", () => {
  it("still produces a signable PSBT without a key origin, and says so", () => {
    const descriptor = descriptorFromExtendedKey(BIP84_ZPUB, "mainnet");
    const { psbt, warnings } = buildPsbt({
      descriptor,
      network: "mainnet",
      tip: null,
      coins: [coin(BIP84.receive0, 0, 0, 10_000, 1)],
      recipients: [{ address: BIP86.receive0, value: 9_000 }],
    });
    expect(warnings).toHaveLength(1);
    const account = HDKey.fromExtendedKey(asVersion(BIP84.accountpriv, VERSION.xprv));
    expect(finaliseSigned(psbt, signed(psbt, account)).length).toBeGreaterThan(0);
  });

  it("refuses a coin whose script is not at its stated derivation", () => {
    expect(() =>
      buildPsbt({
        descriptor: wpkh,
        network: "mainnet",
        tip: null,
        coins: [{ ...coin(BIP84.receive0, 0, 0, 10_000, 1), index: 1 }],
        recipients: [{ address: BIP86.receive0, value: 9_000 }],
      }),
    ).toThrow("doesn't belong to this wallet");
  });

  it("refuses outputs worth more than the coins", () => {
    expect(() =>
      buildPsbt({
        descriptor: wpkh,
        network: "mainnet",
        tip: null,
        coins: [coin(BIP84.receive0, 0, 0, 10_000, 1)],
        recipients: [{ address: BIP86.receive0, value: 11_000 }],
      }),
    ).toThrow("more than the chosen coins hold");
  });

  it("refuses a recipient on another network", () => {
    const signetAddress = Address(TEST_NETWORK).encode(OutScript.decode(hex.decode(script(BIP84.receive0))));
    expect(() =>
      buildPsbt({
        descriptor: wpkh,
        network: "mainnet",
        tip: null,
        coins: [coin(BIP84.receive0, 0, 0, 10_000, 1)],
        recipients: [{ address: signetAddress, value: 9_000 }],
      }),
    ).toThrow("isn't a valid mainnet address");
  });
});

describe("a 2-of-3 multisig wallet", () => {
  const { descriptor, cosigners } = regtest.MULTISIG;
  const fingerprints = descriptor.keys.map((k) => k.origin!.fingerprint);
  const multiCoin = (index: number, value: number): Coin => ({
    txid: `${index + 1}`.repeat(64),
    vout: index,
    value,
    script: hex.encode(regtest.script(regtest.MULTISIG, 0, index)),
    address: regtest.address(regtest.MULTISIG, 0, index),
    chain: 0,
    index,
    height: 800000,
    status: "confirmed",
    frozen: false,
  });
  const build = () =>
    buildPsbt({
      descriptor,
      network: "regtest",
      tip: null,
      coins: [multiCoin(0, 60_000), multiCoin(1, 50_000)],
      recipients: [{ address: regtest.address(regtest.BIP84, 0, 0), value: 70_000 }],
      change: { chain: 1, index: 0, value: 38_000 },
    }).psbt;

  it("gives every input and the change its witness script and every cosigner's derivation, and the xpubs globally", () => {
    const tx = parsePsbt(build());
    for (const [i, index] of [0, 1].entries()) {
      const input = tx.getInput(i);
      expect(input.witnessScript).toEqual(derivePayment(descriptor, "regtest", 0, index).witnessScript);
      expect(input.bip32Derivation!.map(([, der]) => der.fingerprint.toString(16).padStart(8, "0")).sort()).toEqual(
        [...fingerprints].sort(),
      );
      expect(
        input.bip32Derivation!.every(([, der]) => der.path.join() === [48 + H, 1 + H, H, 2 + H, 0, index].join()),
      ).toBe(true);
    }
    const change = [0, 1].map((i) => tx.getOutput(i)).find((o) => o.witnessScript)!;
    expect(change.witnessScript).toEqual(derivePayment(descriptor, "regtest", 1, 0).witnessScript);
    expect(change.bip32Derivation).toHaveLength(3);
    // biome-ignore lint/complexity/useLiteralKeys: Transaction keeps its global map private.
    const xpubs: [{ depth: number }, { fingerprint: number }][] = tx["global"].xpub;
    expect(xpubs.map(([, der]) => der.fingerprint.toString(16).padStart(8, "0"))).toEqual(fingerprints);
    expect(xpubs.map(([xpub]) => xpub.depth)).toEqual([4, 4, 4]);
  });

  it("collects one cosigner's signatures, then another's, and finalises at two", () => {
    const built = build();
    const first = collectSigned(built, built, regtest.signPsbt(built, cosigners[2]!), 2);
    expect(first).toMatchObject({ signed: 1, needed: 2, signers: [fingerprints[2]], raw: null });
    const again = collectSigned(built, first.psbt, regtest.signPsbt(first.psbt, cosigners[2]!), 2);
    expect(again).toMatchObject({ signed: 1, raw: null });
    const done = collectSigned(built, first.psbt, regtest.signPsbt(built, cosigners[0]!), 2);
    expect(done.raw).not.toBeNull();
    const final = Transaction.fromRaw(done.raw!);
    expect(final.getInput(0).finalScriptWitness).toHaveLength(4);
    expect(reviewPsbt(built, descriptor, "regtest").vsize - final.vsize).toBeGreaterThanOrEqual(0);
    expect(reviewPsbt(built, descriptor, "regtest").vsize - final.vsize).toBeLessThanOrEqual(1);
  });

  it("refuses to count a cosigner signature for a different input", () => {
    const built = build();
    const tx = parsePsbt(regtest.signPsbt(built, cosigners[0]!));
    const [key] = tx.getInput(0).partialSig![0]!;
    const [, signature] = tx.getInput(1).partialSig![0]!;
    const returned = Transaction.fromRaw(tx.unsignedTx);
    returned.updateInput(0, { partialSig: [[key, signature]] }, true);
    expect(() => collectSigned(built, built, returned.toPSBT(), 2)).toThrow("Input 1 has an invalid signature");
  });

  it("refuses a finalised multisig witness with signatures in the wrong order", () => {
    const built = build();
    const tx = parsePsbt(regtest.signPsbt(regtest.signPsbt(built, cosigners[0]!), cosigners[1]!));
    tx.finalize();
    const witness = tx.getInput(0).finalScriptWitness!;
    [witness[1], witness[2]] = [witness[2]!, witness[1]!];
    tx.updateInput(0, { finalScriptWitness: witness }, true);
    expect(() => collectSigned(built, built, tx.toPSBT(), 2)).toThrow("Input 1 has an invalid signature");
  });

  it.each([true, false])(
    "refuses a script signature on one input of an unfinished PSBT, witness too: %s",
    (witness) => {
      const built = build();
      const one = regtest.signPsbt(built, cosigners[0]!);
      const both = parsePsbt(regtest.signPsbt(one, cosigners[1]!));
      both.finalizeIdx(0);
      const { finalScriptWitness } = both.getInput(0);
      const returned = Transaction.fromRaw(both.unsignedTx);
      returned.updateInput(
        0,
        { finalScriptSig: Uint8Array.of(0x51), ...(witness && { finalScriptWitness: finalScriptWitness! }) },
        true,
      );
      returned.updateInput(1, { partialSig: parsePsbt(one).getInput(1).partialSig }, true);
      expect(() => collectSigned(built, built, returned.toPSBT(), 2)).toThrow("Input 1 has an invalid signature");
    },
  );

  it("collects trimmed cosigner PSBTs using the original input data", () => {
    const built = build();
    const trimmed = (psbt: Uint8Array) => {
      const signedTx = Transaction.fromPSBT(psbt);
      const returned = Transaction.fromRaw(signedTx.unsignedTx);
      for (let i = 0; i < signedTx.inputsLength; i++) {
        returned.updateInput(i, { partialSig: signedTx.getInput(i).partialSig }, true);
      }
      return returned.toPSBT();
    };
    const first = collectSigned(built, built, trimmed(regtest.signPsbt(built, cosigners[0]!)), 2);
    expect(first).toMatchObject({ signed: 1, signers: [fingerprints[0]], raw: null });
    const done = collectSigned(built, first.psbt, trimmed(regtest.signPsbt(built, cosigners[1]!)), 2);
    expect(done.signed).toBe(2);
    expect(Transaction.fromRaw(done.raw!).getInput(0).finalScriptWitness).toHaveLength(4);
  });

  it("finalises a PSBT that already carries both signatures, and marks the change", () => {
    const built = build();
    const both = regtest.signPsbt(regtest.signPsbt(built, cosigners[0]!), cosigners[1]!);
    expect(collectSigned(built, built, both, 2).raw).not.toBeNull();
    expect(reviewPsbt(built, descriptor, "regtest").outputs.filter((o) => o.change)).toHaveLength(1);
  });

  it("refuses a cosigner's signature that does not commit to every output", () => {
    const built = build();
    const tx = Transaction.fromPSBT(built);
    for (let i = 0; i < tx.inputsLength; i++) {
      tx.updateInput(i, { sighashType: SigHash.NONE });
      tx.signIdx(cosigners[0]!.account.deriveChild(0).deriveChild(i).privateKey!, i, [SigHash.NONE]);
    }
    expect(() => collectSigned(built, built, tx.toPSBT(), 2)).toThrow(/Input 1 is signed so that whoever relays it/);
  });

  it("refuses a cosigner's PSBT that pays somewhere else", () => {
    const built = build();
    const tx = Transaction.fromPSBT(built);
    tx.updateOutput(0, { amount: 1n });
    expect(() => collectSigned(built, built, tx.toPSBT(), 2)).toThrow(/Output 1 pays 1 sats/);
  });
});
