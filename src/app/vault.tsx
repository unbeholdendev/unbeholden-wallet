import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  backupRecords,
  type Contact,
  createWallet,
  deleteWallet,
  getSettings,
  listWallets,
  type Merged,
  mergeBackup,
  type NewWallet,
  readRecord,
  renameWallet,
  renameWalletGroup,
  type Settings,
  saveSettings,
  type Unit,
  vaultKey,
  type WalletRecord,
  writeRecord,
} from "../core/wallets";
import { log } from "../log";
import {
  createVault,
  DEFAULT_KDF,
  destroyVault,
  idleLock,
  type KdfParams,
  memoryStore,
  openBackup,
  requestPersistence,
  type Store,
  sealBackup,
  unlockVault,
  Vault,
  VaultLocked,
  vaultExists,
} from "../vault/vault";

export type Persistence = Awaited<ReturnType<typeof requestPersistence>>;

export const IDLE_DEFAULT_MINUTES = 15;

type Open = {
  vault: Store;
  /** Set up in memory only, until `create` saves it. */
  draft: boolean;
  /** Without one, it opens by itself and never locks. */
  passphrase: boolean;
  settings: Settings;
  restoredServer: string | null;
  wallets: WalletRecord[];
  walletId: string | null;
  /** Counts backups merged in, so the open wallet rereads its labels. */
  restored: number;
};

type VaultState = { phase: "loading" | "locked" } | ({ phase: "open" } & Open);

type VaultApi = {
  state: VaultState;
  persistence: Persistence | null;
  /** Saves the draft into a new vault; `null` for no passphrase. */
  create(passphrase: string | null): Promise<void>;
  /** @throws {WrongPassphrase} */
  unlock(passphrase: string): Promise<void>;
  lock(): void;
  destroy(): Promise<void>;
  changePassphrase(old: string | null, next: string | null): Promise<void>;
  /** @throws {WrongPassphrase} when the vault has a passphrase and this is not it. */
  exportBackup(passphrase: string): Promise<string>;
  /** Merges into the vault, or on first run makes one with the backup's passphrase. */
  restoreBackup(file: string, passphrase: string): Promise<Merged>;
  /** Returns whether the vault is still open. */
  saveSettings(patch: Partial<Settings>): Promise<boolean>;
  approveRestoredServer(): Promise<string | null>;
  addWallet(wallet: NewWallet): Promise<WalletRecord>;
  renameWallet(id: string, name: string): Promise<void>;
  renameWalletGroup(id: string, name: string): Promise<void>;
  removeWallet(id: string): Promise<void>;
  selectWallet(id: string): void;
};

const VaultContext = createContext<VaultApi | null>(null);

export function useVaultState(): VaultApi {
  const api = useContext(VaultContext);
  if (!api) throw new Error("useVaultState outside VaultProvider");
  return api;
}

/** How amounts are shown and typed; BTC until the vault is open. */
export function useUnit(): Unit {
  const state = useContext(VaultContext)?.state;
  return (state?.phase === "open" && state.settings.unit) || "btc";
}

export function useHidden(): boolean {
  const state = useContext(VaultContext)?.state;
  return state?.phase === "open" && !!state.settings.hide;
}

/** The unlocked vault and what the app keeps in it. Only for screens behind the unlock. */
export function useVault() {
  const api = useVaultState();
  if (api.state.phase !== "open") throw new Error("useVault while the vault is not open");
  const { state, ...actions } = api;
  return { ...state, ...actions };
}

export function useBook() {
  const { vault, restored } = useVault();
  const [book, setBook] = useState<Contact[]>([]);
  useEffect(() => {
    readRecord(vault, vaultKey.book).then((b) => setBook(b ?? []));
  }, [vault, restored]);
  const save = useCallback(
    async (next: Contact[]) => {
      await writeRecord(vault, vaultKey.book, next);
      setBook(next);
    },
    [vault],
  );
  return [book, save] as const;
}

async function load(vault: Store): Promise<Open> {
  const wallets = await listWallets(vault);
  const settings: Settings = await getSettings(vault);
  const walletId = (wallets.find((w) => w.id === settings.walletId) ?? wallets[0])?.id ?? null;
  const restoredServer = (await readRecord(vault, vaultKey.restoredServer)) ?? null;
  const draft = !(vault instanceof Vault);
  return {
    vault,
    draft,
    passphrase: !draft && vault.hasPassphrase,
    settings,
    restoredServer,
    wallets,
    walletId,
    restored: 0,
  };
}

export function VaultProvider({ kdf = DEFAULT_KDF, children }: { kdf?: KdfParams; children: ReactNode }) {
  const [state, setState] = useState<VaultState>({ phase: "loading" });
  const [persistence, setPersistence] = useState<Persistence | null>(null);

  const generation = useRef(0);
  const activeVault = useRef<Vault | null>(null);
  const creating = useRef<Promise<void> | null>(null);

  const open = useCallback(async (vault: Vault, attempt: number) => {
    try {
      if (attempt !== generation.current) throw new VaultLocked();
      const next = await load(vault);
      if (attempt !== generation.current) throw new VaultLocked();
      activeVault.current?.lock();
      activeVault.current = vault;
      setState({ phase: "open", ...next });
    } catch (error) {
      vault.lock();
      throw error;
    }
    requestPersistence().then(setPersistence, () => setPersistence("unsupported"));
  }, []);

  useEffect(() => {
    const attempt = ++generation.current;
    unlockVault(null).then(
      (vault) => open(vault, attempt).catch(() => {}),
      async () => {
        const next: VaultState = (await vaultExists())
          ? { phase: "locked" }
          : { phase: "open", ...(await load(memoryStore())) };
        if (attempt === generation.current) setState(next);
      },
    );
    return () => {
      generation.current++;
      activeVault.current?.lock();
      activeVault.current = null;
    };
  }, [open]);

  const vault = state.phase === "open" && state.vault instanceof Vault ? state.vault : null;
  const lock = useCallback(() => {
    log("lock");
    generation.current++;
    activeVault.current?.lock();
    activeVault.current = null;
    setState({ phase: "locked" });
  }, []);

  const idleMinutes =
    state.phase === "open" && state.passphrase ? (state.settings.idleMinutes ?? IDLE_DEFAULT_MINUTES) : null;
  useEffect(() => {
    if (idleMinutes === null) return;
    const idle = idleLock(idleMinutes * 60_000, Date.now, lock);
    const events = ["pointerdown", "keydown", "wheel", "touchstart"];
    // Someone holding the signer up to the signing QR, or to the camera, touches nothing here.
    const check = () => (document.querySelector("[data-keep-unlocked]") ? idle.touch() : idle.check());
    events.forEach((e) => addEventListener(e, idle.touch, { passive: true }));
    document.addEventListener("visibilitychange", check);
    const timer = setInterval(check, 10_000);
    return () => {
      events.forEach((e) => removeEventListener(e, idle.touch));
      document.removeEventListener("visibilitychange", check);
      clearInterval(timer);
    };
  }, [idleMinutes, lock]);

  const api = useMemo<VaultApi>(() => {
    const attempt = generation.current;
    const current = () => attempt === generation.current;
    const update = (change: Partial<Open> | ((state: Open) => Partial<Open>)) => {
      if (!current()) return;
      setState((previous) =>
        previous.phase === "open" && state.phase === "open" && previous.vault === state.vault
          ? { ...previous, ...(typeof change === "function" ? change(previous) : change) }
          : previous,
      );
    };
    const makeVault = async (passphrase: string | null) => {
      if (state.phase !== "open" || !state.draft) throw new Error("A vault already exists in this browser");
      if (!current()) throw new VaultLocked();
      const created = await createVault(passphrase, kdf);
      try {
        for (const key of await state.vault.keys()) await created.put(key, await state.vault.get(key));
      } catch (error) {
        created.lock();
        await destroyVault().catch(() => {});
        throw error;
      }
      await open(created, attempt);
      log("vault created", { passphrase: passphrase !== null });
    };
    const create = async (passphrase: string | null) => {
      if (creating.current) throw new Error("A vault is already being created");
      const made = makeVault(passphrase);
      const clear = () => {
        creating.current = null;
      };
      creating.current = made.then(clear, clear);
      return made;
    };
    return {
      state,
      persistence,
      create,
      unlock: async (passphrase) => {
        if (!current()) throw new VaultLocked();
        await open(await unlockVault(passphrase), attempt);
        log("unlocked");
      },
      lock,
      destroy: async () => {
        if (!current()) throw new VaultLocked();
        const destroying = ++generation.current;
        activeVault.current?.lock();
        activeVault.current = null;
        try {
          // A vault half made would otherwise outlive this, or its clean-up delete the next one.
          await creating.current;
          await destroyVault();
        } catch (error) {
          if (destroying === generation.current) setState((state) => ({ ...state }));
          throw error;
        }
        const next = await load(memoryStore());
        if (destroying === generation.current) setState({ phase: "open", ...next });
        log("vault destroyed");
      },
      changePassphrase: async (old, next) => {
        await vault!.changePassphrase(old, next, kdf);
        update({ passphrase: next !== null });
      },
      exportBackup: async (passphrase) => {
        if (vault!.hasPassphrase) await vault!.verify(passphrase);
        return sealBackup(passphrase, await backupRecords(vault!), kdf);
      },
      restoreBackup: async (file, passphrase) => {
        if (state.phase !== "open") throw new Error("The vault is locked");
        const records = await openBackup(file, passphrase);
        if (!current()) throw new VaultLocked();
        const merged = await mergeBackup(state.vault, records);
        if (state.draft) await create(passphrase);
        else {
          const next = await load(state.vault);
          update((previous) => ({ ...next, restored: previous.restored + 1 }));
        }
        log("backup restored");
        return merged;
      },
      saveSettings: async (patch) => {
        if (state.phase !== "open") return false;
        const settings = { ...state.settings, ...patch };
        await saveSettings(state.vault, settings);
        update({ settings });
        return current();
      },
      approveRestoredServer: async () => {
        if (!current() || state.phase !== "open" || state.draft || state.settings.server || !state.restoredServer)
          return null;
        const server = state.restoredServer;
        const settings = await getSettings(state.vault);
        if (!current() || settings.server) return null;
        await saveSettings(state.vault, { ...settings, server });
        update((previous) => ({ settings: { ...previous.settings, server } }));
        return current() ? server : null;
      },
      addWallet: async (wallet) => {
        if (state.phase !== "open") throw new Error("The vault is locked");
        const record = await createWallet(state.vault, wallet);
        const settings = { ...state.settings, walletId: record.id };
        await saveSettings(state.vault, settings);
        update({ settings, wallets: await listWallets(state.vault), walletId: record.id });
        log("wallet added", { network: record.network });
        return record;
      },
      renameWallet: async (id, name) => {
        if (state.phase !== "open") return;
        await renameWallet(state.vault, id, name);
        update((previous) => ({ wallets: previous.wallets.map((w) => (w.id === id ? { ...w, name } : w)) }));
      },
      renameWalletGroup: async (id, name) => {
        if (state.phase !== "open") return;
        await renameWalletGroup(state.vault, id, name);
        update({ wallets: await listWallets(state.vault) });
      },
      removeWallet: async (id) => {
        if (state.phase !== "open") return;
        await deleteWallet(state.vault, id);
        const wallets = state.wallets.filter((w) => w.id !== id);
        log("wallet removed");
        update({ wallets, walletId: state.walletId === id ? (wallets[0]?.id ?? null) : state.walletId });
      },
      selectWallet: (id) => {
        if (state.phase !== "open") return;
        const settings = { ...state.settings, walletId: id };
        update({ settings, walletId: id });
        saveSettings(state.vault, settings).catch(() => {});
      },
    };
  }, [state, persistence, kdf, open, lock, vault]);

  return <VaultContext.Provider value={api}>{children}</VaultContext.Provider>;
}
