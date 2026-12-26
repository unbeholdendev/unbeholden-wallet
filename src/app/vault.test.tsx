import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { destroyVault, unlockVault, Vault, vaultExists } from "../vault/vault";
import { useVaultState, VaultProvider } from "./vault";

const CHEAP = { m: 8, t: 1, p: 1 };
let api: ReturnType<typeof useVaultState>;

function Probe() {
  api = useVaultState();
  return <output>{api.state.phase}</output>;
}

afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  await destroyVault();
});

it("leaves no vault behind when one is destroyed while it is being created", async () => {
  render(
    <VaultProvider kdf={CHEAP}>
      <Probe />
    </VaultProvider>,
  );
  await screen.findByText("open");
  await act(() => api.saveSettings({ server: "wss://node.example" }));
  await act(async () => {
    const creating = expect(api.create("first")).rejects.toThrow();
    await Promise.all([creating, api.destroy()]);
  });
  expect(await vaultExists()).toBe(false);

  await act(() => api.create("second"));
  expect(await vaultExists()).toBe(true);
});

it("destroys only once a vault being created is whole, so its clean-up cannot delete a later one", async () => {
  render(
    <VaultProvider kdf={CHEAP}>
      <Probe />
    </VaultProvider>,
  );
  await screen.findByText("open");
  await act(() => api.saveSettings({ server: "wss://node.example" }));
  let fail!: () => void;
  const failed = new Promise<void>((_, reject) => {
    fail = () => reject(new Error("disk full"));
  });
  const put = vi.spyOn(Vault.prototype, "put").mockReturnValueOnce(failed);

  await act(async () => {
    const creating = expect(api.create("first")).rejects.toThrow("disk full");
    await waitFor(() => expect(put).toHaveBeenCalled());
    const destroyed = vi.fn();
    const destroying = api.destroy().then(destroyed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(destroyed).not.toHaveBeenCalled();
    fail();
    await Promise.all([creating, destroying]);
  });
  expect(await vaultExists()).toBe(false);
});

it("refuses a second vault while the first is being created", async () => {
  render(
    <VaultProvider kdf={CHEAP}>
      <Probe />
    </VaultProvider>,
  );
  await screen.findByText("open");
  await act(async () => {
    const first = api.create("first");
    await expect(api.create("second")).rejects.toThrow("already being created");
    await first;
  });
  await expect(unlockVault("first")).resolves.toBeInstanceOf(Vault);
});
