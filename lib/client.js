/**
 * dsh-tailscale-bridge — web client half.
 *
 * DSH's settings UI never calls the server unless connection.isLoopback is
 * true, which is derived from location.hostname. On a Tailscale MagicDNS
 * page that is vibe.*.ts.net, so the UI shows "settings are unavailable in
 * this browser" without a network request.
 *
 * 1. Spoof hostname → 127.0.0.1 for .ts.net / 100.x (origin unchanged).
 * 2. If ui-settings already built a memory-only mirror, flip it to host and
 *    re-read settings.describe.
 */
window.__ModuleLoader__.load({
  id: "dsh-tailscale-bridge",
  factory: () => {
    var module = { exports: {} };
    var exports = module.exports;

    (function spoof() {
      try {
        if (window.__DSH_TS_BRIDGE_SPOOF__) return;
        window.__DSH_TS_BRIDGE_SPOOF__ = true;
        function isTs(h) {
          return typeof h === "string" && (h.slice(-7) === ".ts.net" || /^100\.\d+\.\d+\.\d+$/.test(h));
        }
        var proto = Location.prototype;
        var desc = Object.getOwnPropertyDescriptor(proto, "hostname");
        if (!desc || typeof desc.get !== "function") return;
        Object.defineProperty(proto, "hostname", {
          configurable: true,
          enumerable: desc.enumerable,
          get: function () {
            var v = desc.get.call(this);
            return isTs(v) ? "127.0.0.1" : v;
          },
          set: desc.set,
        });
      } catch (_e) {}
    })();

    const inject = ["connection"];

    function apply(ctx) {
      try {
        if (ctx.connection && ctx.connection.isLoopback === false) ctx.connection.isLoopback = true;
      } catch (_e) {}

      ctx.inject(["settingsScope"], (scopeCtx) => {
        const mirror = scopeCtx.settingsScope.describe();
        if (!mirror) return;
        if (mirror.persistence === "memory") {
          mirror.persistence = "host";
          try {
            mirror.store.set({ status: "idle", view: void 0, error: null });
          } catch (_e) {}
          mirror.load?.();
        }
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
