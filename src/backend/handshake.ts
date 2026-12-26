import { ConnectionError } from "./backend";

// Pages on these hosts may open ws:// even from https:
// https://w3c.github.io/webappsec-secure-contexts/#is-origin-trustworthy
export const LOOPBACK = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/**
 * A browser reports a rejected certificate, a closed port and an HTTP answer
 * all the same way, and timing does not tell them apart either. So they are
 * one failure here, and its guidance has the user look in an ordinary tab.
 */
export async function handshake(url: string, timeout: number): Promise<WebSocket> {
  const target = new URL(url);
  if (target.protocol === "ws:" && globalThis.location?.protocol === "https:" && !LOOPBACK.test(target.hostname)) {
    throw new ConnectionError("mixed-content");
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const settle = () => {
      clearTimeout(timer);
      socket.onopen = socket.onerror = null;
    };
    const fail = (failure: "timeout" | "no-connection") => {
      settle();
      socket.close();
      reject(new ConnectionError(failure));
    };
    const timer = setTimeout(() => fail("timeout"), timeout);
    socket.onopen = () => {
      settle();
      resolve(socket);
    };
    socket.onerror = () => fail("no-connection");
  });
}
