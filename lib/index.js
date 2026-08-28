/**
 * dsh-tailscale-bridge — host half (supervisor for the in-process rewrite proxy).
 *
 * (EN) This is the Cordis host plugin. On activation it reads the real DSH
 * `webServer` port (the target), starts the canonical Host-rewrite proxy from
 * `./proxy.js` on a configurable *bridge* port, and points the operator at how
 * to expose that bridge port over Tailscale.
 *
 * DSH's own webServer and its `/api` route registration are left completely
 * untouched — the bridge only fronts them through a second loopback listener.
 * Because the bridge rewrites Host to `127.0.0.1` before DSH's fence runs, the
 * privileged methods (model config, settings, credentials) stop 403ing for
 * tailnet-hosted requests.
 *
 * (中文) 这是 Cordis 主机侧插件：激活时读取真实 DSH `webServer` 的端口，在
 * 可配置的 *bridge* 端口上启动 `./proxy.js` 的 Host 改写代理，并提示操作者
 * 如何通过 Tailscale 暴露该 bridge 端口。DSH 自己的 webServer 与其 `/api`
 * 路由注册完全不动 — bridge 只是通过第二个 loopback 监听器前置在它前面。
 */

import z from "@deepseek-ai/schemastery";
import { createCanonicalProxy } from "./proxy.js";

const name = "tailscale-bridge";

/** Default loopback port the bridge's *front* listener binds. */
const DEFAULT_BRIDGE_PORT = 3081;

/**
 * Plugin config (schemastery zod-style, matching DSH's own plugins).
 *
 * - `bridgePort`: the loopback port `tailscale serve` should forward to.
 * - `allowedOrigins`: optional restriction on which inbound Host authorities to
 *   canonicalize. Default `["*"]` accepts any (tailscale serve on a loopback
 *   port is already the perimeter). Set e.g. `["vibe.tail595077.ts.net"]` to
 *   refuse anything else at the bridge (defense in depth).
 */
const Config = z.object({
  bridgePort: z.natural().min(1).max(65535).default(DEFAULT_BRIDGE_PORT),
  allowedOrigins: z.array(String).default(["*"]),
});

function apply(ctx, config) {
  // Resolve the real DSH webServer port. The bridge fronts this.
  const webServerPort = ctx.get("webServer")?.port;
  if (webServerPort === void 0) {
    // Nothing to front; stay dormant (e.g. non-web surfaces).
    return;
  }

  const proxy = createCanonicalProxy({
    dstPort: webServerPort,
    allowedOrigins: config.allowedOrigins,
  });

  proxy.listen(config.bridgePort, "127.0.0.1").then((actualPort) => {
    ctx.logger?.info?.(
      `tailscale-bridge: listening on 127.0.0.1:${actualPort}, ` +
        `forwarding to the DSH webServer on 127.0.0.1:${webServerPort}`
    );
    ctx.logger?.info?.(
      `tailscale-bridge: expose it over the tailnet with:\n` +
        `  sudo tailscale serve --bg --https=443 ${actualPort}\n` +
        `then open https://<this-machine>.<your-tailnet>.ts.net in the browser\n` +
        `(DSH keeps its own loopback port; the bridge makes the privileged /api plane pass).`
    );
  }, (err) => {
    ctx.logger?.warn?.(`tailscale-bridge: failed to listen on ${config.bridgePort}: ${String(err?.message ?? err)}`);
  });

  // Tear the proxy down with the plugin.
  ctx.on("dispose", () => proxy.close());
}

export { Config, apply, name };
