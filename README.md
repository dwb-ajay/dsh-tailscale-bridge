# dsh-tailscale-bridge

Unlock the DeepSeek Harness (DSH) **privileged `/api` plane** (model config, settings, credentials) when you serve DSH over **Tailscale** from a remote box (e.g. an Oracle Cloud VPS) — without patching any DSH file.

> The core problem: DSH's `/api` browser-trust fence gates privileged methods
> (`settings.describe`, `credentials.set`, `llm.discoverModels`, …) with a
> **literal empty trust list** — `isTrustedApiRequest(request, [])` in
> `dsh-client-connection`. So any request whose `Host` isn't loopback gets a
> **403**, even if you pass `--trusted-host`. Over `tailscale serve` the browser
> sends `Host: <machine>.ts.net`, so those endpoints always 403 on a VPS.
>
> This plugin inserts a tiny **in-process Host-canonicalizing reverse proxy**
> in front of DSH. It rewrites the incoming `Host` (and `Origin`) to
> `127.0.0.1` before DSH's fence runs, so DSH believes the caller is local and
> unlocks the whole plane. DSH's own files and rules are never touched.

---

## How it fits

```
[Your laptop]  ──Tailscale──>  [VPS]
                                  │ tailscale serve  (HTTPS, tailnet-only)
                                  ▼
                      127.0.0.1:3081  ── (plugin bridge / doorman)
                                  │ rewrites Host → 127.0.0.1:3080
                                  ▼
                      127.0.0.1:3080  (DSH webServer, untouched)
                                  │
                                  ▼  Host is now loopback → privileged 403 gone
                          model config / settings / credentials ✅
```

`tailscale serve` still owns the TLS, the ts.net URL and the tailnet-only
reachability. The plugin just sits between `serve` and DSH on the VPS.

---

## Install (on the VPS, where DSH runs)

```bash
# 1. If the /api trust fence currently 403s, point at the bridge later.
# 2. Install this plugin into the web profile:
dsh plugin --profile web add github:dwb-ajay/dsh-tailscale-bridge
```

If you cloned it locally for dev:

```bash
dsh plugin --profile web add /path/to/dsh-tailscale-bridge
```

## Use

```bash
# 1. Start DSH as usual (it keeps its own loopback port, default 3080).
dsh web

#    The bridge starts automatically on 127.0.0.1:3081 and logs:
#    "tailscale-bridge: listening on 127.0.0.1:3081 ..."

# 2. Point Tailscale serve at the BRIDGE port (not DSH's port):
sudo tailscale serve --bg --https=443 3081

#    (replace "3081" if you changed bridgePort)
tailscale serve status   # expect: https://<machine>.<tailnet>.ts.net  ->  127.0.0.1:3081
```

That's it. Open `https://<machine>.<tailnet>.ts.net` from any laptop on your
tailnet — model config, settings and credentials now work.

Survives reboots (make `dsh web` a systemd service) and **DSH package updates**
(the bridge never edits DSH files). `tailscale serve`'s rule persists across
reboots too.

---

## Config (optional)

The plugin is zero-config for the common case. To tweak:

| key | default | meaning |
| --- | --- | --- |
| `bridgePort` | `3081` | loopback port the bridge's front listener binds; point `tailscale serve` here. |
| `allowedOrigins` | `["*"]` | optional deny-list of which inbound Host authorities the bridge will canonicalize. Set e.g. `["vibe.tail595077.ts.net"]` to refuse any other Host at the bridge (defense in depth). |

Set them through the profile patch layer or an env-derived patch as you would
for any DSH bundle plugin.

---

## Security notes

- The bridge listens on **loopback only** (`127.0.0.1`) — it opens nothing on
  the internet. `tailscale serve` is what exposes it, and only to your tailnet.
- DSH's privileged fence is **not authentication**; it's a same-origin stand-in.
  By making loopback requests pass, you rely on **Tailscale identity** as the
  real boundary. Anyone on your tailnet with the ts.net URL gets the full GUI
  (including a terminal on the VPS). Scope that with **Tailscale ACLs** if
  multiple nodes share your tailnet.
- Not affiliated with DeepSeek. “DeepSeek” is a trademark of its owner.

## License

MIT — see [LICENSE](LICENSE).
