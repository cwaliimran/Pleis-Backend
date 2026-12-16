/**
 * DNS lookup for Monri calls with a public-resolver fallback.
 *
 * The machine's resolver (on a developer Mac the router, 192.168.18.1) sometimes fails to
 * resolve ipgtest.monri.com for a few seconds (getaddrinfo ENOTFOUND / EAI_AGAIN). Every
 * Monri call then failed (502 on /company-subscription/pay, 16.12.2026). When the normal
 * lookup fails with one of those codes, the host is resolved through Cloudflare / Google
 * DNS instead. Any other error, or a failed fallback, returns the original error.
 *
 * Usage: axios.post(url, body, { ..., lookup: monriLookup })
 */
const dns = require("dns");

const FALLBACK_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
resolver.setServers(["1.1.1.1", "8.8.8.8"]);

function monriLookup(hostname, options, callback) {
  const opts = typeof options === "function" ? {} : options || {};
  const cb = typeof options === "function" ? options : callback;
  dns.lookup(hostname, opts, (err, address, family) => {
    if (!err || !FALLBACK_CODES.has(err.code)) return cb(err, address, family);
    resolver
      .resolve4(hostname)
      .then((addresses) => {
        if (!addresses?.length) return cb(err);
        console.warn(`[monri-dns] ${hostname}: system DNS failed (${err.code}), using public DNS`);
        if (opts.all) return cb(null, addresses.map((a) => ({ address: a, family: 4 })));
        return cb(null, addresses[0], 4);
      })
      .catch(() => cb(err));
  });
}

module.exports = { monriLookup };
