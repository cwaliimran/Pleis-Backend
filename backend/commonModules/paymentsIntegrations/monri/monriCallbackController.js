/**
 * Monri merchant callback (Monri v1.4 §3, §6): Monri POSTs the result of every
 * approved transaction to the Callback URL set in the merchant profile:
 *
 *   POST /api/v1/webhooks/monri/callback
 *   Authorization: WP3-callback <sha512(merchant_key + raw body)>
 *
 * Monri resends until it gets HTTP 200, so:
 * - wrong or missing digest      → 401, nothing changes
 * - already paid / refunded      → 200 (idempotent)
 * - captured and fulfilled       → 200
 * - not confirmed yet / an error → 503, Monri retries (the 15-minute reconcile also covers it)
 *
 * The callback body is not trusted on its own: after the digest check, the
 * order is settled through reconcileOne(), which asks Monri's order status
 * server-side and compares amount and currency with the stored attempt — the
 * same path as the reconcile job, so a repeated callback changes nothing.
 */
const crypto = require("crypto");
const { getMonriKey } = require("./monriEnv");
const monriRepository = require("./monriRepository");
const { reconcileOne } = require("./monriReconcileService");

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Digest from `Authorization: WP3-callback <hex>` (lower-cased), or null. */
function readCallbackDigest(req) {
  const header = String(req.get("authorization") || req.get("http_authorization") || "").trim();
  const match = /^WP3-callback\s+([a-f0-9]{128})$/i.exec(header);
  return match ? match[1].toLowerCase() : null;
}

function expectedCallbackDigest(rawBody, merchantKey) {
  return crypto.createHash("sha512").update(`${merchantKey}${rawBody}`).digest("hex");
}

/** Raw callback body as Monri sent it: kept by the JSON parser, or a Buffer from express.raw. */
function readRawBody(req) {
  if (typeof req.rawBody === "string") return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  return null;
}

function verifyMonriCallback(req, merchantKey = getMonriKey()) {
  const rawBody = readRawBody(req);
  const digest = readCallbackDigest(req);
  if (!rawBody || !digest || !merchantKey) return { valid: false, rawBody };
  return { valid: timingSafeEqualHex(expectedCallbackDigest(rawBody, merchantKey), digest), rawBody };
}

const monriCallback = async (req, res) => {
  const { valid, rawBody } = verifyMonriCallback(req);
  if (!valid) {
    console.warn("[monri-callback] rejected: missing or invalid WP3-callback digest");
    return res.status(401).json({ received: false, error: "invalid_signature" });
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return res.status(400).json({ received: false, error: "invalid_json" });
  }

  const orderNumber = String(body?.order_number || "");
  // Refund results are recorded by the refund engine, not here.
  if (String(body?.transaction_type || "").toLowerCase() === "refund") {
    return res.status(200).json({ received: true, processed: false, reason: "refund_ignored" });
  }
  if (!orderNumber) {
    return res.status(200).json({ received: true, processed: false, reason: "missing_order_number" });
  }

  try {
    const tx = await monriRepository.findByOrderNumber(orderNumber);
    if (!tx) {
      // Not one of our attempts (or another environment's): retrying will not help.
      console.warn(`[monri-callback] ${orderNumber}: no local Monri transaction`);
      return res.status(200).json({ received: true, processed: false, reason: "unknown_order" });
    }

    const plain = typeof tx.toObject === "function" ? tx.toObject() : tx;
    if (plain.status === "paid" || plain.status === "refunded") {
      return res.status(200).json({ received: true, processed: true, reason: `already_${plain.status}` });
    }

    const outcome = await reconcileOne(plain, { settleDeclines: false });
    console.log(`[monri-callback] ${orderNumber} outcome=${outcome}`);
    if (outcome === "fulfilled" || outcome === "mismatch_refunded") {
      return res.status(200).json({ received: true, processed: true, outcome });
    }
    return res.status(503).json({ received: true, processed: false, outcome });
  } catch (err) {
    console.error(`[monri-callback] ${orderNumber} failed:`, err.message);
    return res.status(500).json({ received: true, processed: false, error: "processing_failed" });
  }
};

module.exports = { monriCallback, verifyMonriCallback, expectedCallbackDigest };
