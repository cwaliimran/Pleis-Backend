// Human-readable booking codes are stored as `PREFIX-XXXXXX` (e.g. RSV-492939,
// RWD-K7Q2ZP, TBK-JAKRA2). Staff often type them by hand, with or without the
// prefix and dash, so lookups normalise the input to the stored shape first.

const OBJECT_ID_PATTERN = /^[a-fA-F0-9]{24}$/;
const CODE_BODY_PATTERN = /^[A-Z0-9]{6}$/;

/**
 * Normalise a typed or scanned booking code to the stored `PREFIX-XXXXXX` form.
 *
 *   normalizeBookingCode("492939", "RSV")      -> "RSV-492939"
 *   normalizeBookingCode("rsv492939", "RSV")   -> "RSV-492939"
 *   normalizeBookingCode(" RSV-492939 ", "RSV") -> "RSV-492939"
 *
 * Mongo ObjectIds and anything that is not a bare 6-character code body
 * (after the prefix is removed) come back trimmed and upper-cased, unchanged
 * otherwise, so an unknown value still fails the lookup instead of matching
 * something else.
 */
const normalizeBookingCode = (value, prefix) => {
  const raw = String(value ?? "").trim();
  if (!raw || OBJECT_ID_PATTERN.test(raw)) return raw;

  const upper = raw.replace(/\s+/g, "").toUpperCase();
  const upperPrefix = String(prefix || "").toUpperCase();
  if (!upperPrefix) return upper;

  let body = upper;
  if (body.startsWith(`${upperPrefix}-`)) body = body.slice(upperPrefix.length + 1);
  else if (body.startsWith(upperPrefix) && body.length === upperPrefix.length + 6) {
    body = body.slice(upperPrefix.length);
  }

  return CODE_BODY_PATTERN.test(body) ? `${upperPrefix}-${body}` : upper;
};

module.exports = { normalizeBookingCode };
