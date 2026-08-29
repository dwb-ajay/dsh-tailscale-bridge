/**
 * Spoof location.hostname to loopback for Tailscale MagicDNS / CGNAT hosts
 * so DSH's client `connection.isLoopback` becomes true.
 *
 * Must NOT change location.origin — fetch/WebSocket URLs use origin and must
 * keep going to https://<machine>.ts.net.
 *
 * Safe to call more than once. Failures are swallowed (Firefox may lock
 * Location); the client plugin has a second path via settingsScope.
 */
export function spoofLoopbackHostname() {
  if (typeof window === "undefined" || window.__DSH_TS_BRIDGE_SPOOF__) return;
  window.__DSH_TS_BRIDGE_SPOOF__ = true;

  const isTs = (h) => typeof h === "string" && (h.endsWith(".ts.net") || /^100\.\d+\.\d+\.\d+$/.test(h));
  const loopback = "127.0.0.1";

  const patch = (obj, prop) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, prop) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(obj), prop);
      if (!desc || typeof desc.get !== "function") return false;
      Object.defineProperty(obj, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          const v = desc.get.call(this);
          return isTs(v) ? loopback : v;
        },
        set: desc.set,
      });
      return true;
    } catch {
      return false;
    }
  };

  patch(Location.prototype, "hostname");
  try {
    patch(window.location, "hostname");
  } catch {
    /* location instance is often unforgeable */
  }
}

/** Inline <head> script (no </script> substring). */
export const SPOOF_INLINE = `(function(){try{if(window.__DSH_TS_BRIDGE_SPOOF__)return;window.__DSH_TS_BRIDGE_SPOOF__=true;function isTs(h){return typeof h==="string"&&(h.slice(-7)===".ts.net"||/^100\\.\\d+\\.\\d+\\.\\d+$/.test(h))}var proto=Location.prototype;var desc=Object.getOwnPropertyDescriptor(proto,"hostname");if(!desc||typeof desc.get!=="function")return;Object.defineProperty(proto,"hostname",{configurable:true,enumerable:desc.enumerable,get:function(){var v=desc.get.call(this);return isTs(v)?"127.0.0.1":v},set:desc.set})}catch(e){}})();`;
