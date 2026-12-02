// Aggregate engagement numbers for a list, computed from the per-subscriber fields
// Rav Messer already stores (last_open, active, unsubscribed, blocked, ...).
// Nothing personal is returned, only counts.

const NEVER = (v) => !v || String(v).startsWith("0000");

/** "2026-11-15", "2026-11-15 21:22" or "2026-11-15T21:22:00" -> "2026-11-15 21:22:00" (same shape as last_open). */
export function normalizeStamp(input) {
  const s = String(input).trim().replace("T", " ").replace(/Z$/, "");
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) throw new Error(`Bad date "${input}". Use YYYY-MM-DD or YYYY-MM-DD HH:MM (Rav Messer's own time zone).`);
  return `${m[1]} ${m[2] ?? "00"}:${m[3] ?? "00"}:${m[4] ?? "00"}`;
}

/**
 * @param {object[]} subscribers  rows from GET /lists/{id}/subscribers
 * @param {string[]} since        send times to count "opened at or after" for
 */
export function summarizeEngagement(subscribers, since = []) {
  const marks = since.map((d) => ({ input: d, stamp: normalizeStamp(d) }));
  const out = {
    total: subscribers.length,
    active: 0, inactive: 0, pending: 0, unsubscribed: 0, blocked: 0,
    never_opened: 0,
    reachable: 0, // active, and not unsubscribed, blocked, inactive or pending
    opened_since: Object.fromEntries(marks.map((m) => [m.input, { all: 0, reachable: 0 }])),
    last_open_by_month: {},
  };
  for (const s of subscribers) {
    const reachable = s.active === 1 && !s.unsubscribed && !s.blocked && !s.inactive && !s.pending;
    if (s.active === 1) out.active++;
    if (s.inactive) out.inactive++;
    if (s.pending) out.pending++;
    if (s.unsubscribed) out.unsubscribed++;
    if (s.blocked) out.blocked++;
    if (reachable) out.reachable++;
    if (NEVER(s.last_open)) { out.never_opened++; continue; }
    const month = String(s.last_open).slice(0, 7);
    out.last_open_by_month[month] = (out.last_open_by_month[month] || 0) + 1;
    for (const m of marks) {
      if (String(s.last_open) >= m.stamp) {
        out.opened_since[m.input].all++;
        if (reachable) out.opened_since[m.input].reachable++;
      }
    }
  }
  out.last_open_by_month = Object.fromEntries(Object.entries(out.last_open_by_month).sort(([a], [b]) => a.localeCompare(b)));
  out.note = "opened_since counts people whose LATEST open is at or after that time, so it is a lower bound for who opened a given send. It cannot split opens between two sends.";
  return out;
}
