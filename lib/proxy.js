/**
 * dsh-tailscale-bridge — in-process Host-canonicalizing reverse proxy.
 *
 * (EN) A tiny, dependency-free node:http proxy that fronts the DeepSeek
 * Harness webServer. It forwards every request from the bridge listener to
 * the real DSH webServer, rewriting the `Host` (and normalizing the `Origin`
 * when present) to `127.0.0.1:<dstPort>` first.
 *
 * Why: DSH's `/api` browser-trust fence gates PRIVILEGED methods
 * (model config, settings, credentials, llm.discoverModels...) with a literal
 * empty trust list — `isTrustedApiRequest(request, [])` in
 * `dsh-client-connection`. That means a request whose `Host` is anything but a
 * loopback name is refused with 403, no matter what `--trusted-host` you pass
 * (that flag only relaxes the *non*-privileged fence). When DSH is exposed via
 * `tailscale serve`, the browser sends `Host: <machine>.ts.net`, so those
 * privileged endpoints 403. By rewriting the Host to loopback *before* DSH's
 * fence sees it, this proxy makes DSH believe the caller is local, unlocking
 * the whole plane — with zero changes to any installed DSH file, and immune to
 * `npx` updates and reboots.
 *
 * Both plain HTTP and WebSocket upgrade requests are forwarded. The WebSocket
 * path matters because the agent loop / session events ride upgrade channels
 * (`/_dsh/mux/events`, `/_dsh/host/events`) that are also trust-fenced.
 *
 * (中文) 一个零依赖的 node:http 反向代理，架设在 DSH webServer 之前：把入站
 * 请求的 Host（以及 Origin）改写为 127.0.0.1:<dstPort> 后再转发给真实的
 * DSH webServer。因为 DSH 对 PRIVILEGED 方法（模型配置/设置/凭据等）的
 * `/api` 信任护栏固定传空列表，任何非 loopback 的 Host 都会 403。经
 * `tailscale serve` 暴露时浏览器发出的 Host 是 `<machine>.ts.net`，于是这些
 * 端点必然被拒绝。本代理在 DSH 的护栏看到之前把 Host 改成 loopback，从而
 * 解锁整片设置面 — 不修改任何 DSH 文件，且对 `npx` 升级与重启都免疫。
 */

import { createServer, request as httpRequest } from "node:http";

/** The loopback authority we present to DSH. */
const LOOPBACK_HOST = "127.0.0.1";

/**
 * Create a Host-canonicalizing reverse proxy for the given destination.
 *
 * @param {object} opts
 * @param {number} opts.dstPort - the real DSH webServer port (the proxy's target).
 * @param {string} [opts.dstHost] - target host, default "127.0.0.1".
 * @param {string[]} [opts.allowedOrigins] - optional list of ts.net / tailnet
 *   authorities we are willing to canonicalize (Host match). Pass `["*"]` to
 *   allow any; default `["*"]`. Kept so future builds can restrict the bridge
 *   to specific ts.net names / tailnet IPs for defense in depth.
 * @returns {{ server: import('node:http').Server, listen: (port: number, host?: string) => Promise<number>, close: () => Promise<void> }}
 */
export function createCanonicalProxy({ dstPort, dstHost = LOOPBACK_HOST, allowedOrigins = ["*"] }) {
  if (!Number.isInteger(dstPort) || dstPort <= 0 || dstPort > 65535) {
    throw new Error(`tailscale-bridge: bad dstPort ${dstPort}`);
  }

  const allowed = allowedOrigins.includes("*") ? null : new Set(allowedOrigins.map((s) => s.toLowerCase()));

  /**
   * Decide whether an inbound Host authority is one we're willing to
   * canonicalize. When `allowed` is null (the default), everything passes —
   * the caller (tailscale serve on a loopback port) is already the perimeter.
   * When a restricted list is set, only exact hostname (any port) matches.
   */
  function hostAllowed(authority) {
    if (allowed === null) return true;
    // authority may be "name" or "name:port" — compare hostname only.
    const hostname = authority.split(":")[0].toLowerCase();
    return allowed.has(hostname);
  }

  /**
   * Rewrite a request's Host (and Origin) so DSH's fence sees loopback.
   * We copy headers into a fresh object so we never mutate the caller's.
   */
  function canonicalHeaders(req) {
    const headers = { ...req.headers };
    const authority = String(req.headers.host ?? "");

    // Refuse hosts we are not configured to serve (defense in depth when set).
    if (!hostAllowed(authority)) return null;

    headers.host = `${LOOPBACK_HOST}:${dstPort}`;

    // DSH's fence compares `new URL(Origin).host === parseAuthority(Host).host`.
    // Host is `127.0.0.1:<dstPort>`, so Origin must be http://127.0.0.1:<dstPort>
    // (not https://127.0.0.1 — that host is "127.0.0.1" with no port, and 403s).
    if (typeof req.headers.origin === "string" && req.headers.origin !== "") {
      headers.origin = `http://${LOOPBACK_HOST}:${dstPort}`;
    }

    // After Host rewrite this is same-origin from DSH's point of view. A
    // leftover `sec-fetch-site: cross-site` would still 403 the fence.
    if (headers["sec-fetch-site"] === "cross-site") delete headers["sec-fetch-site"];

    return headers;
  }

  const server = createServer((req, res) => {
    const headers = canonicalHeaders(req);
    if (headers === null) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    // Forward a bogus-forwarded / hop-by-hop style header set that could confuse
    // DSH's fence (it only reads Host/Origin/Sec-Fetch-Site, but strip plain
    // `x-forwarded-host` anyway so nothing downstream mis-trusts).
    delete headers["x-forwarded-host"];

    const upstream = httpRequest(
      {
        host: dstHost,
        port: dstPort,
        method: req.method,
        path: req.url,
        headers,
        setHost: false,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on("error", (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502);
      res.end(String(err?.message ?? "upstream error"));
    });
    req.pipe(upstream);
  });

  // Forward WebSocket upgrades (the agent loop & session-event channels).
  server.on("upgrade", (req, socket, head) => {
    const headers = canonicalHeaders(req);
    if (headers === null) {
      socket.destroy();
      return;
    }
    delete headers["x-forwarded-host"];

    const upstream = httpRequest({
      host: dstHost,
      port: dstPort,
      method: "GET",
      path: req.url,
      headers,
      setHost: false,
    });
    upstream.on("upgrade", (upRes, upSocket, upHead) => {
      // Forward the full 101, including Sec-WebSocket-Accept. Omitting that
      // header makes the browser drop the socket immediately.
      let headBuf = "HTTP/1.1 101 Switching Protocols\r\n";
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (v === undefined) continue;
        headBuf += `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`;
      }
      headBuf += "\r\n";
      socket.write(headBuf);
      if (upHead && upHead.length) upSocket.unshift(upHead);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    });
    upstream.on("response", (upRes) => {
      // Upstream refused the upgrade (e.g. 403). Surface that instead of a hang.
      socket.write(`HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? ""}\r\n\r\n`);
      upRes.pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    if (head && head.length) upstream.write(head);
    upstream.end();
  });

  return {
    server,
    listen(port, host = LOOPBACK_HOST) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve(/** @type {any} */ (server.address()).port);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
