import { createHash } from 'node:crypto';

export interface Directive {
  id?: string;
  directive: string;
  priority: string;
  context?: string;
  timestamp: string;
  expires_at?: string;
}

export const MAX_DIRECTIVE_CHARS = 2000;
export const MAX_ACTIVE_DIRECTIVES = 50;
const MAX_INJECTED = 5;
const MAX_INJECTED_CHARS = 1500;
const UNITS: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };

/** Stable id; entries written before ids existed derive one from their content. */
export function directiveId(d: Directive): string {
  if (d.id) return d.id;
  // Legacy entries without id: hash text alone (no timestamp)
  const hashInput = d.timestamp ? `${d.timestamp}${d.directive}` : d.directive;
  return `dir-${createHash('sha1').update(hashInput).digest('hex').slice(0, 8)}`;
}

export function isDirectiveActive(d: Directive, now = Date.now()): boolean {
  return !d.expires_at || Date.parse(d.expires_at) > now;
}

/** Resolve expires_at (ISO) or ttl ("1d", "2h", "30m", "1s") to an ISO expiry; throws on bad input. */
export function resolveExpiry(expiresAt: unknown, ttl: unknown, now = Date.now()): string | undefined {
  if (typeof expiresAt === 'string' && expiresAt) {
    if (Number.isNaN(Date.parse(expiresAt))) throw new Error(`invalid expires_at: ${expiresAt}`);
    return new Date(expiresAt).toISOString();
  }
  if (typeof ttl !== 'string' || !ttl) return undefined;
  const m = /^(\d+)([smhd])$/.exec(ttl);
  if (!m) throw new Error(`invalid ttl: ${ttl} (use e.g. 1s, 30m, 2h, 1d)`);
  return new Date(now + Number(m[1]) * UNITS[m[2]]).toISOString();
}

/** The single injection rule: active high-priority directives, newest first, capped by count and characters. */
export function activeDirectives(memory: { directives?: unknown }, now = Date.now()): Array<Directive & { id: string }> {
  const all = Array.isArray(memory.directives) ? (memory.directives as Directive[]) : [];
  // Sort by timestamp descending (newest first) with stable fallback for missing timestamps
  const active = all
    .filter((x) => x?.priority === 'high' && isDirectiveActive(x, now))
    .sort((a, b) => {
      const aTime = a.timestamp ? Date.parse(a.timestamp) : 0;
      const bTime = b.timestamp ? Date.parse(b.timestamp) : 0;
      if (aTime !== bTime) return bTime - aTime; // descending
      // Stable fallback: preserve original order for entries with same/missing timestamps
      return all.indexOf(a) - all.indexOf(b);
    });
  
  const out: Array<Directive & { id: string }> = [];
  let chars = 0;
  for (const d of active) {
    // Include prefix in char count: "- Directive [${id}]: " is roughly 20+ chars per directive
    const linePrefix = `- Directive [${directiveId(d)}]: `;
    const lineChars = linePrefix.length + d.directive.length;
    // Always inject at least one directive, then apply cap
    if (out.length > 0 && chars + lineChars > MAX_INJECTED_CHARS) break;
    if (out.length >= MAX_INJECTED) break;
    chars += lineChars;
    out.push({ ...d, id: directiveId(d) });
  }
  return out;
}

export function formatDirectiveLines(memory: { directives?: unknown }, now = Date.now()): string[] {
  return activeDirectives(memory, now).map((d) => `- Directive [${d.id}]: ${d.directive}`);
}
