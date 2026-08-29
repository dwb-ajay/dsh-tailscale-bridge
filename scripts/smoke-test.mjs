#!/usr/bin/env node
/**
 * Local smoke-test for dsh-tailscale-bridge.
 *
 * (EN) Simulates DSH's trust fence, then proves the bridge unlocks it.
 *
 *  1. A stub "DSH webServer" binds 127.0.0.1 and, like the real DSH
 *     `isTrustedApiRequest(request, [])` fence, returns 403 for any request
 *     whose Host is NOT loopback (that's exactly what DSH does for privileged
 *     methods). Loopback Host -> 200 "ok".
 *  2. The bridge (createCanonicalProxy) is started in front of the stub.
 *  3. We issue a request to the bridge with Host "vibe.tail595077.ts.net"
 *     (as `tailscale serve` would forward) and assert it comes back 200 — i.e.
 *     the bridge rewrote Host to 127.0.0.1 so the fence passed.
 *
 * (中文) 本地冒烟测试：用桩服务器模拟 DSH 的信任护栏（非 loopback 的 Host
 * 一律 403），再通过 bridge 代理访问，验证外来 Host 会被改写为 loopback 并通过。
 *
 * Run:  node scripts/smoke-test.mjs
 */

import { createServer, request as httpRequest } from "node:http";
import { createCanonicalProxy } from "../lib/proxy.js";

/**
 * Issue one raw HTTP GET with an EXPLICIT Host header, so the stub under test
 * sees exactly what a browser (via tailscale serve) would send — node:http
 * does not let you spoof Host through fetch(), so we build the request by hand.
 */
function rawGet(port, hostHeader, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path,
        headers: { host: hostHeader, ...extraHeaders },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function loopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/**
 * Attempt a raw HTTP upgrade (WebSocket-style) with an explicit Host header.
 * Resolves `{ ok: boolean }` — ok=true means the peer replied 101 Switching
 * Protocols (the upgrade was forwarded and accepted).
 */
function rawUpgrade(port, hostHeader, path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path,
        headers: {
          host: hostHeader,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      },
      (res) => resolve({ ok: false, status: res.statusCode }) // not upgraded
    );
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ ok: true, status: res.statusCode });
    });
    // A reset/hang-up means the fence refused the upgrade (socket destroyed
    // without a 101) — that's a successful "rejected" outcome, not a crash.
    req.on("error", (err) => resolve({ ok: false, status: err?.code === "ECONNRESET" ? 403 : undefined }));
    req.end();
  });
}

async function main() {
  // 1. Stub "DSH" server reproducing the real fence:
  //    loopback Host, Origin.host === Host.host, no sec-fetch-site: cross-site.
  const stub = createServer((req, res) => {
    const host = req.headers.host ?? "";
    const hostname = host.split(":")[0].replace(/^\[/u, "").replace(/\]$/u, "");
    if (!loopbackHostname(hostname)) {
      res.writeHead(403);
      res.end("forbidden-host");
      return;
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403);
      res.end("forbidden-site");
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "") {
      try {
        if (new URL(origin).host !== host) {
          res.writeHead(403);
          res.end("forbidden-origin");
          return;
        }
      } catch {
        res.writeHead(403);
        res.end("forbidden-origin");
        return;
      }
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  // Upgrade handler: like DSH's websocket trust fence, only accept loopback Host.
  stub.on("upgrade", (req, socket) => {
    const host = req.headers.host ?? "";
    const hostname = host.split(":")[0].replace(/^\[/u, "").replace(/\]$/u, "");
    if (!loopbackHostname(hostname)) {
      socket.destroy();
      return;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  const stubPort = await new Promise((resolve) => stub.listen(0, "127.0.0.1", () => resolve(stub.address().port)));

  // 2. Bridge in front of the stub.
  const proxy = createCanonicalProxy({ dstPort: stubPort });
  const bridgePort = await proxy.listen(0, "127.0.0.1");

  // 3. Direct foreign-Host request to the STUB (must 403).
  const direct = await rawGet(stubPort, "vibe.tail595077.ts.net", "/api/settings.describe");
  const directStatus = direct.status;

  // 4. Same request through the BRIDGE, with the headers a browser actually
  //    sends over https://vibe...ts.net (Origin + cross-site fetch metadata).
  const bridged = await rawGet(bridgePort, "vibe.tail595077.ts.net", "/api/settings.describe", {
    origin: "https://vibe.tail595077.ts.net",
    "sec-fetch-site": "cross-site",
  });
  const bridgedStatus = bridged.status;
  const bridgedText = bridged.body;

  // 5. WebSocket upgrade: direct foreign-Host upgrade to the STUB is rejected;
  //    through the BRIDGE it is rewritten to loopback and upgraded.
  const directWs = await rawUpgrade(stubPort, "vibe.tail595077.ts.net", "/_dsh/mux/events");
  const bridgedWs = await rawUpgrade(bridgePort, "vibe.tail595077.ts.net", "/_dsh/mux/events");

  // Close servers and force-close any lingering sockets so the process exits.
  proxy.server.closeAllConnections?.();
  proxy.server.closeAllIdleConnections?.();
  stub.closeAllConnections?.();
  proxy.close();
  stub.close();

  console.log("stub direct (foreign Host):", directStatus, "(expect 403 = fence works)");
  console.log("bridged (through proxy):  ", bridgedStatus, bridgedText, "(expect 200 ok)");
  console.log("ws direct (foreign Host): ", directWs.ok ? "101" : `rejected(${directWs.status})`, "(expect rejected = fence works)");
  console.log("ws bridged (through proxy):", bridgedWs.ok ? "101 upgraded" : "rejected", "(expect 101 upgraded)");

  const pass =
    directStatus === 403 &&
    bridgedStatus === 200 &&
    bridgedText === "ok" &&
    !directWs.ok &&
    bridgedWs.ok;
  console.log(pass ? "\nPASS: bridge canonically rewrote Host -> privileged plane + websocket upgrades unlocked." : "\nFAIL: bridge did not unlock the fence.");
  process.exitCode = pass ? 0 : 1;
  // There is no other work scheduled; force the process to settle.
  setTimeout(() => process.exit(pass ? 0 : 1), 50).unref();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
