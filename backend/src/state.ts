import { readFileSync, existsSync } from 'node:fs';
import { mkdir, writeFile, rename, appendFile, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { logger, shortHex } from './utils.js';

// ---------------------------------------------------------------------------
// Types — field-for-field mirrors of the JSON schemas
// ---------------------------------------------------------------------------

export type SessionStatus = 'active' | 'paused' | 'ended';
export type Confidence = 'low' | 'medium' | 'high';
export type DiscussionPointStatus = 'active' | 'resolved';
export type QuestionStatus = 'open' | 'resolved';
export type ActionItemStatus = 'proposed' | 'accepted' | 'in_progress' | 'done';
export type PressureAxis = 'scale' | 'timing' | 'cost' | 'risk' | 'evidence' | 'ownership';

export interface OpposingPositions {
  a_label: string;
  b_label: string;
}

export interface DiscussionPoint {
  id: string;
  label: string;
  description: string;
  confidence: Confidence;
  status: DiscussionPointStatus;
  opposing_positions?: OpposingPositions;
  origin_chunk_ids: string[];
}

export interface Idea {
  id: string;
  statement: string;
  basis: string;
  origin_chunk_ids: string[];
}

/**
 * Hard cap on ideas per room. Matches the breakout's deliverable framing
 * ("the room shares 3 ideas"). Enforced by applyPatch: adds beyond this cap
 * are dropped with a warning, so the patch validates but the merged state
 * never exceeds the contract. The room can still UPDATE existing ideas
 * (refining the framing) without limit.
 */
export const MAX_IDEAS = 3;

export interface OpenQuestion {
  id: string;
  question: string;
  status: QuestionStatus;
  origin_chunk_ids: string[];
}

export interface ActionItem {
  id: string;
  description: string;
  status: ActionItemStatus;
  owner?: string | null;
  due?: string | null;
}

export interface SessionState {
  session_id: string;
  breakout_id: string;
  started_at: string;
  status: SessionStatus;
  discussion_points: DiscussionPoint[];
  ideas: Idea[];
  open_questions: OpenQuestion[];
  action_items: ActionItem[];
  ended_at?: string;
  /**
   * Set at creation if the session is playing a demo scenario. Never mutated.
   * Agents and demo-feed resolve content via the demo-scenarios registry.
   * Null for live sessions.
   */
  demo_scenario_id?: string | null;
}

export interface StatePatch {
  timestamp: string;
  source_chunk_id: string;
  add_discussion_points?: DiscussionPoint[];
  update_discussion_points?: (Pick<DiscussionPoint, 'id'> & Partial<Omit<DiscussionPoint, 'id'>>)[];
  resolve_discussion_points?: string[];
  add_ideas?: Idea[];
  update_ideas?: (Pick<Idea, 'id'> & Partial<Omit<Idea, 'id'>>)[];
  add_open_questions?: OpenQuestion[];
  resolve_open_questions?: string[];
  add_action_items?: ActionItem[];
  update_action_items?: (Pick<ActionItem, 'id'> & Partial<Omit<ActionItem, 'id'>>)[];
  end_session?: { ended_at: string };
}

export interface TranscriptChunk {
  id: string;
  session_id: string;
  start_ms: number;
  end_ms: number;
  text: string;
  source: 'whisper' | 'mock' | 'browser' | 'openai_realtime';
  created_at: string;
  speakers?: string[];
}

export interface BreakoutConfig {
  id: string;
  topic: string;
  objective: string;
  outcome: string;
  discussion_questions: string[];
}

export interface ClosingUtterance {
  kind: 'agent' | 'room';
  turn_id: string;
  text: string;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// AJV — single instance, all schemas loaded at module init
// ---------------------------------------------------------------------------

const SCHEMAS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../schemas',
);

function loadSchema(filename: string): object {
  const path = join(SCHEMAS_DIR, filename);
  const raw = readFileSync(path, 'utf-8');
  return JSON.parse(raw) as object;
}

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);

const schemaSessionState = loadSchema('session-state.schema.json');
const schemaPatch = loadSchema('state-patch.schema.json');
const schemaFinalOutput = loadSchema('final-output.schema.json');
const schemaChunk = loadSchema('transcript-chunk.schema.json');
const schemaBreakout = loadSchema('breakout-config.schema.json');
const schemaClosingUtterance = loadSchema('closing-utterance.schema.json');
const schemaCombined3 = loadSchema('combined-3.schema.json');
const schemaPlenaryInput = loadSchema('plenary-input.schema.json');

const validateSessionStateAjv = ajv.compile(schemaSessionState);
const validateStatePatchAjv = ajv.compile(schemaPatch);
const validateFinalOutputAjv = ajv.compile(schemaFinalOutput);
const validateTranscriptChunkAjv = ajv.compile(schemaChunk);
const validateBreakoutConfigAjv = ajv.compile(schemaBreakout);
const validateClosingUtteranceAjv = ajv.compile(schemaClosingUtterance);
const validateCombined3Ajv = ajv.compile(schemaCombined3);
const validatePlenaryInputAjv = ajv.compile(schemaPlenaryInput);

function runValidator(
  fn: ReturnType<typeof ajv.compile>,
  x: unknown,
): { ok: boolean; errors?: string } {
  const valid = fn(x);
  if (valid) return { ok: true };
  return {
    ok: false,
    errors: ajv.errorsText(fn.errors),
  };
}

export function validateSessionState(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateSessionStateAjv, x);
}

export function validateStatePatch(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateStatePatchAjv, x);
}

export function validateFinalOutput(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateFinalOutputAjv, x);
}

export function validateTranscriptChunk(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateTranscriptChunkAjv, x);
}

export function validateBreakoutConfig(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateBreakoutConfigAjv, x);
}

export function validateClosingUtterance(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateClosingUtteranceAjv, x);
}

export function validateCombined3(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validateCombined3Ajv, x);
}

export function validatePlenaryInput(x: unknown): { ok: boolean; errors?: string } {
  return runValidator(validatePlenaryInputAjv, x);
}

// ---------------------------------------------------------------------------
// coerceStatePatch — pragmatic normaliser for common LLM output drift.
// Runs BEFORE schema validation. Lossy: strips unknown fields on items where
// the schema requires additionalProperties: false. Idempotent on already-valid
// patches.
// ---------------------------------------------------------------------------

const STRING_ARRAY_KEYS = ['resolve_discussion_points', 'resolve_open_questions'] as const;

const ADD_ITEM_PREFIX: Record<string, string> = {
  add_discussion_points: 'dp',
  add_ideas: 'idea',
  add_open_questions: 'oq',
  add_action_items: 'ai',
};

// Allowed fields per add_* item type — used to strip the extras that trip
// `additionalProperties: false`. Aliases map common LLM synonyms back.
const ADD_ITEM_FIELDS: Record<string, { required: string[]; optional: string[]; aliases: Record<string, string> }> = {
  add_discussion_points: {
    required: ['id', 'label', 'description', 'confidence', 'status', 'origin_chunk_ids'],
    optional: ['opposing_positions'],
    aliases: { name: 'label', summary: 'description', positions: 'opposing_positions' },
  },
  add_ideas: {
    required: ['id', 'statement', 'basis', 'origin_chunk_ids'],
    optional: [],
    aliases: { outcome: 'statement', idea: 'statement', decision: 'statement', rationale: 'basis' },
  },
  add_open_questions: {
    required: ['id', 'question', 'status', 'origin_chunk_ids'],
    optional: [],
    aliases: {},
  },
  add_action_items: {
    required: ['id', 'description', 'status'],
    optional: ['owner', 'due'],
    aliases: { action: 'description', task: 'description' },
  },
};

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function coerceAddItem(item: unknown, prefix: string, spec: { required: string[]; optional: string[]; aliases: Record<string, string> }): Record<string, unknown> | null {
  if (!isPlainObject(item)) return null;
  const src: Record<string, unknown> = { ...item };

  // Apply aliases (rename src keys onto canonical names if canonical is missing)
  for (const [from, to] of Object.entries(spec.aliases)) {
    if (src[from] !== undefined && src[to] === undefined) {
      src[to] = src[from];
    }
  }

  // Mint id if missing or non-string
  if (typeof src['id'] !== 'string' || !src['id']) {
    src['id'] = `${prefix}-${shortHex(8)}`;
  }

  // Default origin_chunk_ids → [] if missing (LLM commonly forgets)
  if (spec.required.includes('origin_chunk_ids') && !Array.isArray(src['origin_chunk_ids'])) {
    src['origin_chunk_ids'] = [];
  }

  // Default discussion_point status → 'active' when missing or invalid
  if (spec.required.includes('status') && prefix === 'dp') {
    const v = src['status'];
    if (v !== 'active' && v !== 'resolved') {
      src['status'] = 'active';
    }
  }

  // Drop opposing_positions if it isn't a well-formed object
  if (src['opposing_positions'] !== undefined) {
    const op = src['opposing_positions'];
    if (!isPlainObject(op) || typeof op['a_label'] !== 'string' || typeof op['b_label'] !== 'string') {
      delete src['opposing_positions'];
    } else {
      src['opposing_positions'] = { a_label: op['a_label'], b_label: op['b_label'] };
    }
  }

  // Drop any field not in the schema's required + optional list
  const allowed = new Set([...spec.required, ...spec.optional]);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src)) {
    if (allowed.has(k)) out[k] = src[k];
  }

  // If a required field is still missing, the item is unsalvageable — drop it
  for (const r of spec.required) {
    if (out[r] === undefined) return null;
  }

  return out;
}

// Top-level keys legal in a StatePatch. Anything else (model sticks a
// `summary` on the side, etc.) gets dropped.
const PATCH_TOP_LEVEL_KEYS = new Set([
  'timestamp',
  'source_chunk_id',
  'add_discussion_points',
  'update_discussion_points',
  'resolve_discussion_points',
  'add_ideas',
  'update_ideas',
  'add_open_questions',
  'resolve_open_questions',
  'add_action_items',
  'update_action_items',
  'end_session',
]);

export function coerceStatePatch(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  // Strip unknown top-level keys before any other transform.
  const p: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) {
    if (PATCH_TOP_LEVEL_KEYS.has(k)) p[k] = raw[k];
  }

  // string → [string] for known string-array fields
  for (const k of STRING_ARRAY_KEYS) {
    if (typeof p[k] === 'string') p[k] = [p[k] as string];
  }

  // Coerce each add_* item, dropping unsalvageable ones
  for (const [k, prefix] of Object.entries(ADD_ITEM_PREFIX)) {
    const arr = p[k];
    if (!Array.isArray(arr)) continue;
    const spec = ADD_ITEM_FIELDS[k];
    if (!spec) continue;
    const coerced = arr.map((it) => coerceAddItem(it, prefix, spec)).filter((x): x is Record<string, unknown> => x !== null);
    if (coerced.length === 0) {
      // Drop the empty array key entirely (it's no-op anyway)
      delete p[k];
    } else {
      p[k] = coerced;
    }
  }

  return p;
}

// ---------------------------------------------------------------------------
// applyPatch — pure, deterministic, no I/O, no mutation of input
// ---------------------------------------------------------------------------

function deepClone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

export function applyPatch(state: SessionState, patch: StatePatch): SessionState {
  const s: SessionState = deepClone(state);

  // add_discussion_points
  if (patch.add_discussion_points) {
    for (const dp of patch.add_discussion_points) {
      if (s.discussion_points.some((p) => p.id === dp.id)) {
        logger.warn('applyPatch: duplicate discussion_point id ignored', { id: dp.id });
        continue;
      }
      s.discussion_points.push(deepClone(dp));
    }
  }

  // update_discussion_points
  if (patch.update_discussion_points) {
    for (const update of patch.update_discussion_points) {
      const idx = s.discussion_points.findIndex((p) => p.id === update.id);
      if (idx === -1) {
        logger.warn('applyPatch: update_discussion_points unknown id', { id: update.id });
        continue;
      }
      s.discussion_points[idx] = { ...s.discussion_points[idx]!, ...update };
    }
  }

  // resolve_discussion_points
  if (patch.resolve_discussion_points) {
    for (const id of patch.resolve_discussion_points) {
      const idx = s.discussion_points.findIndex((p) => p.id === id);
      if (idx === -1) {
        logger.warn('applyPatch: resolve_discussion_points unknown id', { id });
        continue;
      }
      s.discussion_points[idx]!.status = 'resolved';
    }
  }

  // add_ideas — hard cap of MAX_IDEAS (3) enforced here so the merged
  // state never violates the contract even if the LLM emits extras.
  if (patch.add_ideas) {
    for (const idea of patch.add_ideas) {
      if (s.ideas.some((o) => o.id === idea.id)) {
        logger.warn('applyPatch: duplicate idea id ignored', { id: idea.id });
        continue;
      }
      if (s.ideas.length >= MAX_IDEAS) {
        logger.warn('applyPatch: ideas cap reached, dropping add', {
          id: idea.id,
          cap: MAX_IDEAS,
        });
        continue;
      }
      s.ideas.push(deepClone(idea));
    }
  }

  // update_ideas
  if (patch.update_ideas) {
    for (const update of patch.update_ideas) {
      const idx = s.ideas.findIndex((o) => o.id === update.id);
      if (idx === -1) {
        logger.warn('applyPatch: update_ideas unknown id', { id: update.id });
        continue;
      }
      s.ideas[idx] = { ...s.ideas[idx]!, ...update };
    }
  }

  // add_open_questions
  if (patch.add_open_questions) {
    for (const oq of patch.add_open_questions) {
      if (s.open_questions.some((q) => q.id === oq.id)) {
        logger.warn('applyPatch: duplicate open_question id ignored', { id: oq.id });
        continue;
      }
      s.open_questions.push(deepClone(oq));
    }
  }

  // resolve_open_questions
  if (patch.resolve_open_questions) {
    for (const id of patch.resolve_open_questions) {
      const idx = s.open_questions.findIndex((q) => q.id === id);
      if (idx === -1) {
        logger.warn('applyPatch: resolve_open_questions unknown id', { id });
        continue;
      }
      s.open_questions[idx]!.status = 'resolved';
    }
  }

  // add_action_items
  if (patch.add_action_items) {
    for (const ai of patch.add_action_items) {
      if (s.action_items.some((a) => a.id === ai.id)) {
        logger.warn('applyPatch: duplicate action_item id ignored', { id: ai.id });
        continue;
      }
      s.action_items.push(deepClone(ai));
    }
  }

  // update_action_items
  if (patch.update_action_items) {
    for (const update of patch.update_action_items) {
      const idx = s.action_items.findIndex((a) => a.id === update.id);
      if (idx === -1) {
        logger.warn('applyPatch: update_action_items unknown id', { id: update.id });
        continue;
      }
      s.action_items[idx] = { ...s.action_items[idx]!, ...update };
    }
  }

  // end_session — terminal status op; sets status + ended_at
  if (patch.end_session) {
    s.status = 'ended';
    s.ended_at = patch.end_session.ended_at;
  }

  return s;
}

// ---------------------------------------------------------------------------
// SessionStore — filesystem persistence
// ---------------------------------------------------------------------------

export interface SessionSummary {
  session_id: string;
  breakout_id: string;
  status: 'active' | 'paused' | 'ended';
  started_at: string;
  ended_at: string | null;
}

export interface SessionStore {
  // Optional `desiredSessionId` lets a caller name the session — useful when a
  // human types a memorable id at the landing page. Throws if a session with
  // that id already exists, so callers can fall back to creating a new random one.
  // Optional `demoScenarioId` pins this session to a demo scenario at creation
  // time; set it for demo runs, leave undefined for live sessions. Validated by
  // the caller against the demo-scenarios registry — this layer just persists.
  create(
    breakout_id: string,
    breakoutConfig: BreakoutConfig,
    desiredSessionId?: string,
    demoScenarioId?: string,
  ): Promise<SessionState>;
  get(sessionId: string): Promise<SessionState>;
  list(): Promise<SessionSummary[]>;
  applyValidatedPatch(sessionId: string, patch: StatePatch): Promise<SessionState>;
  appendRaw(sessionId: string, chunk: TranscriptChunk): Promise<void>;
  end(sessionId: string): Promise<void>;
}

export function createSessionStore(dataDir: string): SessionStore {
  // Per-session promise chains to serialise concurrent writes.
  // Each entry is the tail of the chain for that session.
  const sessionLocks = new Map<string, Promise<unknown>>();

  function sessionDir(sessionId: string): string {
    return join(dataDir, 'sessions', sessionId);
  }

  function statePath(sessionId: string): string {
    return join(sessionDir(sessionId), 'session_state.json');
  }

  async function writeState(sessionId: string, state: SessionState): Promise<void> {
    const tmp = join(sessionDir(sessionId), 'session_state.tmp.json');
    const final = statePath(sessionId);
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
    await rename(tmp, final);
  }

  async function readState(sessionId: string): Promise<SessionState> {
    const raw = await readFile(statePath(sessionId), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    const result = validateSessionState(parsed);
    if (!result.ok) {
      throw new Error(`Invalid session state for ${sessionId}: ${result.errors}`);
    }
    return parsed as SessionState;
  }

  // Enqueue work onto the per-session lock chain. Guarantees that all writes
  // for a given session are serialised regardless of call site.
  function withSessionLock<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(work, work); // run work even if prev rejected
    sessionLocks.set(sessionId, next);
    return next;
  }

  return {
    async create(breakout_id, _breakoutConfig, desiredSessionId, demoScenarioId) {
      // Validate caller-provided ids — same rule as the path-traversal guard
      // on routes. Letters, digits, dash, underscore. Anything else is rejected
      // so a typed id can't escape the data dir.
      if (desiredSessionId !== undefined && !/^[A-Za-z0-9_-]+$/.test(desiredSessionId)) {
        throw new Error(`Invalid sessionId '${desiredSessionId}': must match /^[A-Za-z0-9_-]+$/`);
      }
      const sessionId = desiredSessionId ?? `sess-${shortHex(8)}`;
      const dir = sessionDir(sessionId);
      // Refuse to clobber an existing session — landing page UX requires this
      // so a typed id either opens the existing one or 409s up to the user.
      if (existsSync(dir)) {
        throw new Error(`Session '${sessionId}' already exists`);
      }
      await mkdir(dir, { recursive: true });

      const state: SessionState = {
        session_id: sessionId,
        breakout_id,
        started_at: new Date().toISOString(),
        status: 'active',
        discussion_points: [],
        ideas: [],
        open_questions: [],
        action_items: [],
        demo_scenario_id: demoScenarioId ?? null,
      };

      await writeState(sessionId, state);
      return state;
    },

    async get(sessionId) {
      return readState(sessionId);
    },

    async list() {
      const { readdir } = await import('node:fs/promises');
      const sessionsDir = join(dataDir, 'sessions');
      let entries: string[];
      try {
        entries = await readdir(sessionsDir);
      } catch {
        return [];
      }
      const summaries: SessionSummary[] = [];
      for (const entry of entries) {
        if (entry.startsWith('.')) continue;
        try {
          const state = await readState(entry);
          summaries.push({
            session_id: state.session_id,
            breakout_id: state.breakout_id,
            status: state.status,
            started_at: state.started_at,
            ended_at: state.ended_at ?? null,
          });
        } catch {
          // skip malformed/incomplete sessions silently — list is read-only
          continue;
        }
      }
      summaries.sort((a, b) => b.started_at.localeCompare(a.started_at));
      return summaries;
    },

    async applyValidatedPatch(sessionId, patch) {
      return withSessionLock(sessionId, async () => {
        const current = await readState(sessionId);
        const validation = validateStatePatch(patch);

        if (!validation.ok) {
          // Append to invalid_patches.jsonl; do not apply
          const invalidEntry = JSON.stringify({
            timestamp: new Date().toISOString(),
            error: validation.errors,
            patch,
          });
          await appendFile(
            join(sessionDir(sessionId), 'invalid_patches.jsonl'),
            invalidEntry + '\n',
            'utf-8',
          );
          logger.warn('applyValidatedPatch: invalid patch rejected', {
            sessionId,
            error: validation.errors,
          });
          return current;
        }

        // Append to patches.jsonl
        await appendFile(
          join(sessionDir(sessionId), 'patches.jsonl'),
          JSON.stringify(patch) + '\n',
          'utf-8',
        );

        const next = applyPatch(current, patch);
        await writeState(sessionId, next);
        return next;
      });
    },

    async appendRaw(sessionId, chunk) {
      await appendFile(
        join(sessionDir(sessionId), 'transcript_raw.jsonl'),
        JSON.stringify(chunk) + '\n',
        'utf-8',
      );
    },

    // end() uses source_chunk_id "system-end" as a sentinel for system-generated patches
    async end(sessionId) {
      const nowIso = new Date().toISOString();
      await this.applyValidatedPatch(sessionId, {
        timestamp: nowIso,
        source_chunk_id: 'system-end',
        end_session: { ended_at: nowIso },
      });
    },
  };
}

// Re-export existsSync for convenience in other modules
export { existsSync };
