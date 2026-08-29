/**
 * dsh-tailscale-bridge — host half (supervisor for the in-process rewrite proxy).
 *
 * Waits for DSH's `webServer` service, then starts a loopback Host-rewrite
 * proxy in front of it. Privileged /api methods (model config, settings,
 * credentials) then pass when traffic arrives via tailscale serve.
 */

import z from "@deepseek-ai/schemastery";
import { createCanonicalProxy } from "./proxy.js";
import { SPOOF_INLINE } from "./spoof.js";

const name = "tailscale-bridge";

/** Default loopback port the bridge's *front* listener binds. */
const DEFAULT_BRIDGE_PORT = 3081;

/**
 * Plugin config (schemastery zod-style, matching DSH's own plugins).
 *
 * - `bridgePort`: the loopback port `tailscale serve` should forward to.
 * - `allowedOrigins`: optional restriction on which inbound Host authorities to
 *   canonicalize. Default `["*"]` accepts any (tailscale serve on a loopback
 *   port is already the perimeter).
 */
const Config = z.object({
  bridgePort: z.natural().min(1).max(65535).default(DEFAULT_BRIDGE_PORT),
  allowedOrigins: z.array(String).default(["*"]),
});

/** Do not activate until DSH's webServer service exists. */
const inject = ["webServer"];

function startBridge(ctx, config) {
  const webServerPort = ctx.get("webServer")?.port ?? ctx.webServer?.port;
  if (webServerPort === void 0) {
    console.warn("tailscale-bridge: webServer is present but has no port yet; not starting");
    return;
  }

  const proxy = createCanonicalProxy({
    dstPort: webServerPort,
    allowedOrigins: config.allowedOrigins,
  });

  proxy.listen(config.bridgePort, "127.0.0.1").then((actualPort) => {
    const line =
      `tailscale-bridge: listening on 127.0.0.1:${actualPort}, ` +
      `forwarding to DSH on 127.0.0.1:${webServerPort}`;
    console.log(line);
    ctx.logger?.info?.(line);
    console.log(`tailscale-bridge: point Tailscale at this port: sudo tailscale serve --bg --https=443 ${actualPort}`);
  }, (err) => {
    const msg = `tailscale-bridge: failed to listen on ${config.bridgePort}: ${String(err?.message ?? err)}`;
    console.error(msg);
    ctx.logger?.warn?.(msg);
  });

  ctx.on("dispose", () => proxy.close());
}

function apply(ctx, config) {
  const webServer = ctx.get("webServer") ?? ctx.webServer;
  if (webServer?.tapIndex) {
    ctx.effect(
      () => webServer.tapIndex((html) => html.replace(/<head([^>]*)>/i, `<head$1><script>${SPOOF_INLINE}</script>`)),
      "tailscale-bridge: spoof location.hostname in index.html"
    );
  }

  if (ctx.get("webServer")?.port !== void 0 || ctx.webServer?.port !== void 0) {
    startBridge(ctx, config);
    return;
  }
  ctx.inject(["webServer"], (ready) => {
    startBridge(ready, config);
  });
}

export { Config, apply, inject, name };
