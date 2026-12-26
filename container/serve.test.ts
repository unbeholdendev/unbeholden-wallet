import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

async function start(env: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "serve-"));
  writeFileSync(join(root, "index.html"), "<!doctype html>");
  const port = await freePort();
  const child = spawn("bun", [join(import.meta.dirname, "serve.ts")], {
    env: { ...process.env, ROOT: root, HOST: "127.0.0.1", PORT: String(port), ...env },
  });
  child.once("exit", () => rmSync(root, { recursive: true, force: true }));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes('"listening"') && resolve());
    child.on("exit", reject);
  });
  return { child, port };
}

function send(port: number, path: string, headers: Record<string, string>, method = "GET", body?: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode!);
    });
    req.setTimeout(8_000, () => req.destroy(new Error("Wallet response timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

describe("serve.ts with the Electrum bridge on", () => {
  let server: { child: ChildProcess; port: number };
  // Nothing listens on port 1, so a request that gets past the checks fails to reach Electrum.
  beforeAll(
    async () => (server = await start({ ELECTRUM: "127.0.0.1:1", ALLOWED_HOSTS: "wallet.example, other.example" })),
  );
  afterAll(() => server.child.kill());

  it("refuses a name it wasn't told about, as a DNS rebinding page sends", async () => {
    const host = `evil.example:${server.port}`;
    expect(await send(server.port, "/", { Host: host })).toBe(403);
    const upgrade = { Host: host, Origin: `http://${host}`, Upgrade: "websocket", Connection: "Upgrade" };
    expect(await send(server.port, "/electrum", upgrade)).toBe(403);
  });

  it("serves IP addresses, localhost and the names in ALLOWED_HOSTS", async () => {
    for (const host of ["127.0.0.1", "[::1]", "192.168.1.20", "localhost", "wallet.example", "other.example"]) {
      expect(await send(server.port, "/", { Host: `${host}:${server.port}` }), host).toBe(200);
    }
  });

  it("refuses a request from another site's page", async () => {
    const host = `127.0.0.1:${server.port}`;
    expect(await send(server.port, "/log", { Host: host, Origin: "http://attacker.invalid" }, "POST", "{}")).toBe(403);
    expect(await send(server.port, "/log", { Host: host, Origin: `http://${host}` }, "POST", "{}")).toBe(204);
  });
});

describe("serve.ts without the Electrum bridge", () => {
  let server: { child: ChildProcess; port: number };
  beforeAll(async () => (server = await start({ ELECTRUM: "" })));
  afterAll(() => server.child.kill());

  it("serves any name, since there is no relay to protect", async () => {
    expect(await send(server.port, "/", { Host: "app.wallet.unbeholden.dev" })).toBe(200);
  });

  it("still refuses another site's page", async () => {
    const headers = { Host: "app.wallet.unbeholden.dev", Origin: "http://attacker.invalid" };
    expect(await send(server.port, "/log", headers, "POST", "{}")).toBe(403);
  });
});

describe("serve.ts with TLS upstream", () => {
  const upgrade = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Key": Buffer.alloc(16).toString("base64"),
    "Sec-WebSocket-Version": "13",
  };
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "electrum-tls-"));
    for (const name of ["matching", "wrong-name"]) {
      const san = name === "matching" ? "IP:127.0.0.1,DNS:localhost" : "DNS:other.invalid";
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=electrum-test",
          "-addext",
          `subjectAltName=${san}`,
          "-keyout",
          join(dir, `${name}.key`),
          "-out",
          join(dir, `${name}.pem`),
        ],
        { stdio: "ignore" },
      );
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function check(
    upstream: ReturnType<typeof createServer>,
    trust: Record<string, string>,
    status: number,
    host = "127.0.0.1",
  ) {
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = upstream.address() as { port: number };
      const wallet = await start({ ELECTRUM: `ssl://${host}:${port}`, ELECTRUM_TLS_CA_FILE: "", ...trust });
      try {
        expect(await send(wallet.port, "/electrum", upgrade)).toBe(status);
      } finally {
        wallet.child.kill();
      }
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }

  it.each([
    ["matching", false, "127.0.0.1", 502],
    ["matching", true, "127.0.0.1", 101],
    ["matching", true, "localhost", 101],
    ["wrong-name", true, "127.0.0.1", 502],
    ["wrong-name", true, "localhost", 502],
  ] as const)(
    "handles a %s certificate with explicit trust %s for %s with HTTP %i",
    async (name, trusted, host, status) => {
      const cert = join(dir, `${name}.pem`);
      const upstream = createTlsServer({
        key: readFileSync(join(dir, `${name}.key`)),
        cert: readFileSync(cert),
      });
      await check(upstream, trusted ? { ELECTRUM_TLS_CA_FILE: cert } : {}, status, host);
    },
  );

  it("returns 502 if the upstream closes during the TLS handshake", async () => {
    const upstream = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.once("data", () => socket.end());
    });
    await check(upstream, {}, 502);
  });

  it("returns 502 if the upstream stalls during the TLS handshake", async () => {
    const upstream = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.resume();
    });
    await check(upstream, {}, 502);
  }, 10_000);
});
