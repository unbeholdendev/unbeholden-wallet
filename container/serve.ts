import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { normalize } from "node:path";
import { checkServerIdentity } from "node:tls";
import type { ServerWebSocket, Socket } from "bun";

const root = process.env.ROOT ?? "dist";
const hostname = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 8080);
const electrum = process.env.ELECTRUM?.match(/^(?:(tcp|ssl):\/\/)?(.+):(\d+)$/);
if (process.env.ELECTRUM && !electrum)
  throw new Error("ELECTRUM must be host:port, tcp://host:port or ssl://host:port");
const electrumHost = electrum?.[2]?.replace(/^\[(.*)\]$/, "$1");
const caFile = process.env.ELECTRUM_TLS_CA_FILE;
const electrumTls = electrum?.[1] === "ssl" && {
  rejectUnauthorized: true,
  serverName: isIP(electrumHost!) ? undefined : electrumHost,
  ca: caFile ? readFileSync(caFile) : undefined,
};
const allowedHosts = new Set([
  "localhost",
  ...(process.env.ALLOWED_HOSTS ?? "").split(",").map((name) => name.trim().toLowerCase()),
]);

const headers = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const log = (event: string, detail: object = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...detail }));

type Link = { tcp: Socket; ws: { current?: ServerWebSocket<Link> } };

async function bridge(req: Request, server: Bun.Server<Link>) {
  if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("WebSocket only", { status: 426, headers });
  const ws: Link["ws"] = {};
  const decoder = new TextDecoder();
  let rest = "";
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  const tcp = await new Promise<Socket>((resolve, reject) => {
    Bun.connect({
      hostname: electrumHost!,
      port: Number(electrum![3]),
      tls: electrumTls,
      socket: {
        open(socket) {
          if (!electrumTls) {
            resolve(socket);
            return;
          }
          handshakeTimer = setTimeout(() => {
            reject(new Error("Electrum TLS handshake timed out"));
            socket.terminate();
          }, 5000);
        },
        handshake(socket, success, authorizationError) {
          const error =
            !success || !socket.authorized
              ? (authorizationError ?? new Error("Electrum TLS handshake failed"))
              : checkServerIdentity(electrumHost!, socket.getPeerCertificate());
          if (error) {
            reject(error);
            socket.terminate();
            return;
          }
          resolve(socket);
        },
        data(_, chunk) {
          const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
          rest = lines.pop()!;
          for (const line of lines) if (line.trim()) ws.current?.send(line);
        },
        close(_, error) {
          reject(error ?? new Error("Electrum closed the connection"));
          ws.current?.close();
        },
        error(socket, error) {
          reject(error);
          socket.terminate();
          ws.current?.close();
        },
      },
    }).catch(reject);
  })
    .finally(() => clearTimeout(handshakeTimer))
    .catch((error) => (log("electrum unreachable", { message: String(error?.message ?? error) }), null));
  if (!tcp) return new Response("Electrum server unreachable", { status: 502, headers });
  if (server.upgrade(req, { data: { tcp, ws } })) return undefined;
  tcp.end();
  return new Response("Bad WebSocket handshake", { status: 400, headers });
}

Bun.serve<Link>({
  hostname,
  port,
  maxRequestBodySize: 2000,
  async fetch(req, server) {
    const { pathname, host, hostname: name, protocol } = new URL(req.url);
    // A DNS rebinding page sends its own name as Host, and can't send an IP address.
    if (electrum && !isIP(name.replace(/^\[|\]$/g, "")) && !allowedHosts.has(name)) {
      log("refused host", { host });
      return new Response(`Add ${name} to ALLOWED_HOSTS to serve the wallet under that name`, { status: 403, headers });
    }
    // Browsers apply no CORS to WebSockets or to a plain POST, so without this any site the user visits could use them.
    const origin = req.headers.get("origin");
    if (origin && URL.parse(origin)?.host !== host) return new Response("Wrong origin", { status: 403, headers });
    if (pathname === "/log" && req.method === "POST") {
      const body = await req.text();
      try {
        log("browser", { browser: JSON.parse(body) });
      } catch {
        return new Response(null, { status: 400, headers });
      }
      return new Response(null, { status: 204, headers });
    }
    log("request", { method: req.method, path: pathname });
    if (electrum && pathname === "/electrum") return bridge(req, server);
    if (electrum && pathname === "/electrum.json") {
      return Response.json({ url: `${protocol === "https:" ? "wss" : "ws"}://${host}/electrum` }, { headers });
    }
    const path = normalize(decodeURIComponent(pathname));
    const file = Bun.file(`${root}${path.endsWith("/") ? `${path}index.html` : path}`);
    const found = !path.includes("..") && (await file.exists());
    return new Response(found ? file : Bun.file(`${root}/index.html`), {
      headers: { ...headers, ...(path === "/sw.js" && { "Cache-Control": "no-cache" }) },
    });
  },
  websocket: {
    open: (ws) => {
      log("electrum open");
      ws.data.ws.current = ws;
    },
    message: (ws, message) => void ws.data.tcp.write(`${message}\n`),
    close: (ws) => {
      log("electrum close");
      ws.data.tcp.end();
    },
  },
});

log("listening", { hostname, port, electrum: !!electrum });
