import { randomUUID } from 'node:crypto';

export function shortHex(n = 8): string {
  return randomUUID().replace(/-/g, '').slice(0, n);
}

export function newId(prefix: string): string {
  return `${prefix}-${shortHex(8)}`;
}

// Find the first balanced JSON object or array embedded in `s`. Returns the
// substring and the start index, or null if none found. Skips bracket characters
// that appear inside strings (so `"foo}"` doesn't trip the counter).
function extractBalancedJson(s: string): string | null {
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '{' && ch !== '[') continue;
    const open = ch;
    const close = ch === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j]!;
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) return s.slice(i, j + 1);
      }
    }
  }
  return null;
}

export function jsonSafeParse<T>(input: string): { ok: true; value: T } | { ok: false; error: string } {
  // Strip a leading markdown code fence if present (```json ... ``` or ``` ... ```)
  let cleaned = input.trim();
  if (cleaned.startsWith('```')) {
    const firstNewline = cleaned.indexOf('\n');
    if (firstNewline !== -1) {
      cleaned = cleaned.slice(firstNewline + 1);
    }
    if (cleaned.endsWith('```')) {
      cleaned = cleaned.slice(0, cleaned.lastIndexOf('```'));
    }
    cleaned = cleaned.trim();
  }

  try {
    const value = JSON.parse(cleaned) as T;
    return { ok: true, value };
  } catch (firstErr) {
    // Fallback: model wrapped JSON in prose. Extract the first balanced
    // {...} or [...] and try to parse that. Preserves the original error
    // message if the fallback also fails.
    const extracted = extractBalancedJson(cleaned);
    if (extracted !== null) {
      try {
        const value = JSON.parse(extracted) as T;
        return { ok: true, value };
      } catch {
        // fall through to original error
      }
    }
    return { ok: false, error: firstErr instanceof Error ? firstErr.message : String(firstErr) };
  }
}

export function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`Missing required env: ${name}`);
  }
  return val;
}

type LogMeta = Record<string, unknown>;

function writeLog(level: string, msg: string, meta?: LogMeta): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    msg,
    ...meta,
  };
  process.stderr.write(JSON.stringify(entry) + '\n');
}

export const logger = {
  info(msg: string, meta?: LogMeta): void {
    writeLog('info', msg, meta);
  },
  warn(msg: string, meta?: LogMeta): void {
    writeLog('warn', msg, meta);
  },
  error(msg: string, meta?: LogMeta): void {
    writeLog('error', msg, meta);
  },
  debug(msg: string, meta?: LogMeta): void {
    writeLog('debug', msg, meta);
  },
};

// ---------------------------------------------------------------------------
// Narration — plain-language pipeline events for the /debug page.
// Separate from the structured `logger` (which is JSON for ops). narrate()
// is for humans watching the demo run. Ring buffer of 200 entries; new
// subscribers (an SSE client connecting) get the full ring on connect.
// ---------------------------------------------------------------------------

export interface NarrationEntry {
  ts: string;
  level: 'info' | 'event' | 'warn' | 'error';
  msg: string;
  meta?: Record<string, unknown>;
}

const narrationBuffer: NarrationEntry[] = [];
const narrationListeners = new Set<(entry: NarrationEntry) => void>();
const NARRATION_MAX = 200;

export function narrate(level: NarrationEntry['level'], msg: string, meta?: Record<string, unknown>): void {
  const entry: NarrationEntry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(meta ? { meta } : {}),
  };
  narrationBuffer.push(entry);
  while (narrationBuffer.length > NARRATION_MAX) narrationBuffer.shift();
  for (const cb of narrationListeners) {
    try { cb(entry); } catch { /* drop misbehaving subscribers silently */ }
  }
}

export function getRecentNarrations(): NarrationEntry[] {
  return [...narrationBuffer];
}

export function subscribeNarrations(cb: (entry: NarrationEntry) => void): () => void {
  narrationListeners.add(cb);
  return () => {
    narrationListeners.delete(cb);
  };
}
