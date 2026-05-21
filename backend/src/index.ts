import { config as loadDotenv } from 'dotenv';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve .env at the repo root regardless of cwd. npm workspaces run scripts
// with cwd set to the workspace dir (backend/), so the default `dotenv/config`
// would miss the root .env. This anchors the lookup to this file's location.
const __dotenvDir = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: join(__dotenvDir, '..', '..', '.env') });

import { logger } from './utils.js';
import {
  createSessionStore,
  validateStatePatch,
  validateSessionState,
  validateFinalOutput,
  validateTranscriptChunk,
  validateBreakoutConfig,
  type BreakoutConfig,
} from './state.js';
import { createNudgeScheduler } from './nudge.js';
import { createServer } from './server.js';
import { loadDemoScenarios, type DemoScenarioRegistry } from './demo-scenarios.js';
import { MockTranscriptSource } from './transcription.js';
import { runFinalSynthesis } from './agents.js';
import type { FinalOutput } from './agents.js';
import { loadPrompt } from './openrouter.js';
import type { TranscriptChunk } from './state.js';
import { readFile, writeFile, mkdir } from 'node:fs/promises';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
// index.ts is at backend/src/index.ts → repo root is two levels up
const REPO_ROOT = join(__dirname, '../..');
const BREAKOUTS_DIR = join(REPO_ROOT, 'config/breakouts');
const DEMO_DIR = join(REPO_ROOT, 'demo/transcripts');
const SCHEMAS_DIR = join(REPO_ROOT, 'schemas');
const PROMPTS_DIR = join(REPO_ROOT, 'prompts');

// DATA_DIR uses REPO_ROOT as its base when the env value is relative
// ("./data"), so sessions land at <repo-root>/data regardless of which
// workspace cwd the npm script started in. Without this anchor, npm
// workspace scripts (cwd = backend/) silently write sessions to backend/data/.
function resolveDataDir(): string {
  const raw = process.env['DATA_DIR'] ?? './data';
  if (raw.startsWith('/')) return raw;
  return join(REPO_ROOT, raw.replace(/^\.\//, ''));
}

// ---------------------------------------------------------------------------
// Load all breakout configs
// ---------------------------------------------------------------------------

function loadBreakouts(): Map<string, BreakoutConfig> {
  const map = new Map<string, BreakoutConfig>();

  for (const file of readdirSync(BREAKOUTS_DIR)) {
    if (!file.endsWith('.json')) continue;
    const raw = readFileSync(join(BREAKOUTS_DIR, file), 'utf-8');
    const config = JSON.parse(raw) as BreakoutConfig;
    const result = validateBreakoutConfig(config);
    if (!result.ok) {
      logger.warn(`Breakout config ${file} failed validation: ${result.errors}`);
      continue;
    }
    map.set(config.id, config);
    logger.info(`Loaded breakout: ${config.id}`);
  }

  return map;
}

// ---------------------------------------------------------------------------
// Load demo scenario registry
// ---------------------------------------------------------------------------
//
// Aborts boot on any registry validation failure (missing transcripts,
// duplicate ids, dangling breakout refs, multiple primaries per breakout).
// Single source of truth for every demo content path — no string concatenation
// in business logic.

function loadScenarios(breakouts: Map<string, BreakoutConfig>): DemoScenarioRegistry {
  return loadDemoScenarios({
    configPath: join(REPO_ROOT, 'config/demo-scenarios.json'),
    transcriptsDir: DEMO_DIR,
    knownBreakoutIds: new Set(breakouts.keys()),
  });
}

// ---------------------------------------------------------------------------
// Parse CLI args helper
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        result[key] = next;
        i++;
      } else {
        result[key] = true;
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

const subcommand = process.argv[2] ?? 'dev';
const args = parseArgs(process.argv.slice(3));

// ---------------------------------------------------------------------------
// dev — boot the server
// ---------------------------------------------------------------------------

async function runDev(): Promise<void> {
  const port = parseInt(process.env['PORT'] ?? '4000', 10);
  const dataDir = resolveDataDir();

  const breakouts = loadBreakouts();
  const demoScenarios = loadScenarios(breakouts);
  logger.info(`Loaded demo scenarios: ${demoScenarios.all().map((s) => s.id).join(', ')}`);
  const store = createSessionStore(dataDir);
  const nudges = createNudgeScheduler();

  const app = createServer({ store, nudges, breakouts, demoScenarios, dataDir });

  await app.listen({ port, host: '0.0.0.0' });
  logger.info(`listening on http://localhost:${port}`);
}

// ---------------------------------------------------------------------------
// demo — replay a mock transcript end-to-end
// ---------------------------------------------------------------------------

async function runDemo(): Promise<void> {
  const breakoutId = (args['breakout'] as string | undefined) ?? 'ai-copilot-rollout';
  const scenarioArg = args['scenario'] as string | undefined;
  const speedMultiplier = parseFloat((args['speed'] as string | undefined) ?? '4.0');
  const port = parseInt(process.env['PORT'] ?? '4000', 10);
  const dataDir = resolveDataDir();

  const breakouts = loadBreakouts();
  if (!breakouts.has(breakoutId)) {
    logger.error(`Demo: breakout '${breakoutId}' not found in config/breakouts/`);
    process.exit(1);
  }

  const demoScenarios = loadScenarios(breakouts);

  // Resolve scenario via the registry. Explicit --scenario wins; otherwise
  // pick the breakout's primary. Refuse to proceed if neither resolves.
  const scenario = scenarioArg
    ? demoScenarios.byId(scenarioArg)
    : demoScenarios.primaryFor(breakoutId);
  if (!scenario) {
    if (scenarioArg) {
      logger.error(`Demo: scenario '${scenarioArg}' not found in config/demo-scenarios.json`);
    } else {
      logger.error(`Demo: no primary scenario configured for breakout '${breakoutId}'`);
    }
    process.exit(1);
  }
  if (scenario.breakout_id !== breakoutId) {
    logger.error(`Demo: scenario '${scenario.id}' is for breakout '${scenario.breakout_id}', not '${breakoutId}'`);
    process.exit(1);
  }

  const demoPath = demoScenarios.resolveTranscript(scenario.id);

  const store = createSessionStore(dataDir);
  const nudges = createNudgeScheduler();
  const app = createServer({ store, nudges, breakouts, demoScenarios, speedMultiplier, dataDir });

  await app.listen({ port, host: '0.0.0.0' });
  logger.info(`Demo server listening on http://localhost:${port}`);
  logger.info(`Demo scenario: ${scenario.id} — ${scenario.label}`);

  // Create session — pin it to the resolved scenario so demo-feed and the
  // closing agent both look up content via the same registry entry.
  const createResp = await app.inject({
    method: 'POST',
    url: '/session',
    payload: { breakout: breakoutId, demo_scenario: scenario.id },
  });
  const { sessionId } = createResp.json<{ sessionId: string }>();
  logger.info(`Demo session created: ${sessionId}`);

  // Read the demo transcript to compute total play duration
  const demoRaw = readFileSync(demoPath, 'utf-8');
  const demoData = JSON.parse(demoRaw) as { lines: Array<{ t_ms: number }> };
  const lines = demoData.lines;
  const lastMs = lines[lines.length - 1]?.t_ms ?? 0;
  const totalMs = lastMs / speedMultiplier;

  // Pipe mock source chunks into /ingest
  const source = new MockTranscriptSource(demoPath, { speedMultiplier });
  source.onChunk((chunk) => {
    void app.inject({
      method: 'POST',
      url: `/session/${sessionId}/ingest`,
      payload: chunk,
    });
  });

  await source.start(sessionId);

  // Wait for the full transcript to play through
  await new Promise((r) => setTimeout(r, totalMs + 500));

  // End session
  logger.info('Demo: ending session');
  const endResp = await app.inject({
    method: 'POST',
    url: `/session/${sessionId}/end`,
  });
  logger.info('Demo: end response', { status: endResp.statusCode });

  const sessionPath = join(dataDir, 'sessions', sessionId);
  logger.info(`Demo complete. Session: ${sessionPath}`);
  logger.info(`final_output.json: ${join(sessionPath, 'final_output.json')}`);

  await app.close();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// feed — stream the demo transcript into a LIVE session over HTTP
// ---------------------------------------------------------------------------
//
// Usage flow during development / rehearsal (without a real mic):
//   1. Terminal A:  npm run dev          (backend on :4000, frontend on :5173)
//   2. Browser:     http://localhost:5173?mode=facilitator
//                   click a breakout → URL becomes ?session=sess-XXXXXXXX
//   3. Terminal B:  npm run feed -- --session sess-XXXXXXXX
//   4. Watch the facilitator UI fill in real time. Click "End current item"
//      and "Project to room" yourself — `feed` only provides the transcript.
//
// The script auto-detects which breakout the session uses (reads GET
// /api/session/:id), then replays demo/transcripts/<breakout>.demo.json.
// Default speed is 1.0 (real-time) so panels populate at a natural cadence.
// Pass --speed 4 to compress for a faster sanity check.

async function runFeed(): Promise<void> {
  const sessionId = args['session'] as string | undefined;
  if (!sessionId) {
    process.stderr.write('feed: --session <sessionId> required\n');
    process.stderr.write('  Get one by visiting http://localhost:5173?mode=facilitator and clicking a breakout.\n');
    process.exit(1);
  }
  const speedMultiplier = parseFloat((args['speed'] as string | undefined) ?? '1.0');
  const port = parseInt(process.env['PORT'] ?? '4000', 10);
  const baseUrl = `http://localhost:${port}`;

  // Look up the session to find which breakout it uses
  let breakoutId: string;
  try {
    const stateResp = await fetch(`${baseUrl}/session/${sessionId}`);
    if (!stateResp.ok) {
      process.stderr.write(`feed: session ${sessionId} not found at ${baseUrl}. Is the dev server running?\n`);
      process.exit(1);
    }
    const state = await stateResp.json() as { breakout_id: string };
    breakoutId = state.breakout_id;
  } catch (err) {
    process.stderr.write(`feed: could not reach ${baseUrl}. Is the dev server running? (${err instanceof Error ? err.message : String(err)})\n`);
    process.exit(1);
  }

  // Resolve the demo transcript via the registry. Prefer the session's pinned
  // demo_scenario_id (set at creation); fall back to --scenario flag; fall
  // back to the breakout's primary scenario. This makes /feed agree with the
  // demo-feed endpoint even when called from outside the UI.
  const breakouts = loadBreakouts();
  const demoScenarios = loadScenarios(breakouts);
  const sessionScenarioId = (args['scenario'] as string | undefined) ?? undefined;

  let scenario;
  // Read the session state to see if it's already pinned to a scenario.
  try {
    const sessionResp = await fetch(`${baseUrl}/session/${sessionId}`);
    if (sessionResp.ok) {
      const fullState = await sessionResp.json() as { demo_scenario_id?: string | null };
      if (fullState.demo_scenario_id) {
        scenario = demoScenarios.byId(fullState.demo_scenario_id);
      }
    }
  } catch {
    // ignore — fall through to flag/primary
  }
  if (!scenario && sessionScenarioId) {
    scenario = demoScenarios.byId(sessionScenarioId);
  }
  if (!scenario) {
    scenario = demoScenarios.primaryFor(breakoutId);
  }
  if (!scenario) {
    process.stderr.write(`feed: no demo scenario for breakout '${breakoutId}'. Pass --scenario <id> or pin the session at creation.\n`);
    process.exit(1);
  }
  if (scenario.breakout_id !== breakoutId) {
    process.stderr.write(`feed: scenario '${scenario.id}' is for breakout '${scenario.breakout_id}', but session uses '${breakoutId}'\n`);
    process.exit(1);
  }

  const demoPath = demoScenarios.resolveTranscript(scenario.id);
  const demoRaw = readFileSync(demoPath, 'utf-8');
  const demoData = JSON.parse(demoRaw) as { lines: Array<{ t_ms: number; speaker: string; text: string }> };
  const lines = demoData.lines;

  process.stdout.write(`Feeding ${lines.length} lines from scenario '${scenario.id}' into session ${sessionId}\n`);
  process.stdout.write(`Speed multiplier: ${speedMultiplier}x  (transcript total: ${(lines[lines.length - 1]?.t_ms ?? 0) / 1000}s real-time)\n`);
  process.stdout.write(`Drive the UI at http://localhost:5173?mode=facilitator&session=${sessionId}\n\n`);

  const startedAt = Date.now();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const targetWallMs = line.t_ms / speedMultiplier;
    const elapsed = Date.now() - startedAt;
    const waitMs = Math.max(0, targetWallMs - elapsed);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const nextLine = lines[i + 1];
    const endMs = nextLine?.t_ms ?? line.t_ms + 5000;

    const chunk = {
      id: `chunk-feed-${i.toString().padStart(3, '0')}`,
      session_id: sessionId,
      start_ms: line.t_ms,
      end_ms: endMs,
      speakers: [line.speaker],
      text: line.text,
      source: 'mock' as const,
      created_at: new Date().toISOString(),
    };

    try {
      const resp = await fetch(`${baseUrl}/session/${sessionId}/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk),
      });
      if (!resp.ok) {
        process.stderr.write(`feed: ingest failed for line ${i + 1} (status ${resp.status})\n`);
      }
    } catch (err) {
      process.stderr.write(`feed: ingest error on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    process.stdout.write(`  [${(line.t_ms / 1000).toFixed(0).padStart(3, ' ')}s] ${line.speaker}: ${line.text}\n`);
  }

  process.stdout.write(`\nFeed complete. ${lines.length} lines streamed.\n`);
  process.stdout.write(`Now drive the session in the browser. End the session to fire final synthesis.\n`);
}

// ---------------------------------------------------------------------------
// synthesize — force final synthesis for an existing session
// ---------------------------------------------------------------------------

async function runSynthesize(): Promise<void> {
  const sessionId = args['session'] as string | undefined;
  if (!sessionId) {
    logger.error('synthesize: --session <sessionId> required');
    process.exit(1);
  }

  const dataDir = resolveDataDir();
  const breakouts = loadBreakouts();
  const store = createSessionStore(dataDir);

  let state;
  try {
    state = await store.get(sessionId);
  } catch (err) {
    logger.error('synthesize: session not found', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }

  const breakout = breakouts.get(state.breakout_id);
  if (!breakout) {
    logger.error(`synthesize: breakout '${state.breakout_id}' not found`);
    process.exit(1);
  }

  async function loadJsonlLines<T>(path: string): Promise<T[]> {
    try {
      const raw = await readFile(path, 'utf-8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
    } catch {
      return [];
    }
  }

  const sessionDir = join(dataDir, 'sessions', sessionId);
  const fullTranscript = await loadJsonlLines<TranscriptChunk>(join(sessionDir, 'transcript_raw.jsonl'));

  const result = await runFinalSynthesis({ state, fullTranscript, breakout });

  if (!result.ok) {
    logger.error('synthesize: final synthesis failed', { error: result.error });
    process.exit(1);
  }

  await writeFile(
    join(sessionDir, 'final_output.json'),
    JSON.stringify(result.output, null, 2),
    'utf-8',
  );

  logger.info('synthesize: final_output.json written', { sessionId });
}

// ---------------------------------------------------------------------------
// check — validate schemas, prompts, and breakout configs
// ---------------------------------------------------------------------------

async function runCheck(): Promise<void> {
  let allPass = true;

  function check(label: string, pass: boolean, detail?: string): void {
    const status = pass ? 'PASS' : 'FAIL';
    const msg = detail ? `${status} ${label}: ${detail}` : `${status} ${label}`;
    if (pass) {
      logger.info(msg);
      process.stdout.write(`✓ ${label}\n`);
    } else {
      logger.error(msg);
      process.stderr.write(`✗ ${label}: ${detail ?? ''}\n`);
      allPass = false;
    }
  }

  // Check loadable prompts (LLM agents — context processor, final synthesis)
  const llmPromptNames = ['1-context-processor', '2-final-synthesis'] as const;
  for (const name of llmPromptNames) {
    try {
      const text = loadPrompt(name);
      check(`prompt:${name}`, text.length > 0);
    } catch (err) {
      check(`prompt:${name}`, false, err instanceof Error ? err.message : String(err));
    }
  }

  // Check realtime-template prompts (closing flow — Soren, Astrid, Mira). These
  // are not loaded via loadPrompt because realtime.ts reads them directly as
  // string templates, but they must exist on disk for the closing flow to work.
  const realtimePromptFiles = ['4a-soren.md', '4b-astrid.md', '5-mira.md'];
  for (const file of realtimePromptFiles) {
    try {
      const text = readFileSync(join(PROMPTS_DIR, file), 'utf-8');
      check(`prompt:${file}`, text.length > 0);
    } catch (err) {
      check(`prompt:${file}`, false, err instanceof Error ? err.message : String(err));
    }
  }

  // Check schemas load
  const schemaFiles = readdirSync(SCHEMAS_DIR).filter((f) => f.endsWith('.json'));
  for (const file of schemaFiles) {
    try {
      const raw = readFileSync(join(SCHEMAS_DIR, file), 'utf-8');
      JSON.parse(raw);
      check(`schema:${file}`, true);
    } catch (err) {
      check(`schema:${file}`, false, err instanceof Error ? err.message : String(err));
    }
  }

  // Check breakout configs load and validate
  const breakoutFiles = readdirSync(BREAKOUTS_DIR).filter((f) => f.endsWith('.json'));
  for (const file of breakoutFiles) {
    try {
      const raw = readFileSync(join(BREAKOUTS_DIR, file), 'utf-8');
      const config = JSON.parse(raw) as unknown;
      const result = validateBreakoutConfig(config);
      check(`breakout:${file}`, result.ok, result.errors);
    } catch (err) {
      check(`breakout:${file}`, false, err instanceof Error ? err.message : String(err));
    }
  }

  // Check demo transcripts exist
  const demoFiles = readdirSync(DEMO_DIR).filter((f) => f.endsWith('.json'));
  for (const file of demoFiles) {
    try {
      const raw = readFileSync(join(DEMO_DIR, file), 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      check(`demo:${file}`, typeof parsed === 'object' && parsed !== null);
    } catch (err) {
      check(`demo:${file}`, false, err instanceof Error ? err.message : String(err));
    }
  }

  // Check validators accept example fixtures
  const examplePatch = {
    timestamp: new Date().toISOString(),
    source_chunk_id: 'chunk-001',
    add_discussion_points: [
      {
        id: 'dp-test',
        label: 'Test discussion point',
        description: 'A test point',
        confidence: 'medium',
        status: 'active',
        origin_chunk_ids: ['chunk-001'],
      },
    ],
  };
  const patchResult = validateStatePatch(examplePatch);
  check('validator:state-patch', patchResult.ok, patchResult.errors);

  const exampleState = {
    session_id: 'sess-check',
    breakout_id: 'ai-copilot-rollout',
    started_at: new Date().toISOString(),
    status: 'active',
    discussion_points: [],
    ideas: [],
    open_questions: [],
    action_items: [],
  };
  const stateResult = validateSessionState(exampleState);
  check('validator:session-state', stateResult.ok, stateResult.errors);

  if (!allPass) {
    process.exit(1);
  }

  process.stdout.write('\nAll checks passed.\n');
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

switch (subcommand) {
  case 'dev':
    runDev().catch((err) => {
      logger.error('dev: fatal error', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
    break;

  case 'demo':
    runDemo().catch((err) => {
      logger.error('demo: fatal error', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
    break;

  case 'feed':
    runFeed().catch((err) => {
      process.stderr.write(`feed: fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
    break;

  case 'synthesize':
    runSynthesize().catch((err) => {
      logger.error('synthesize: fatal error', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
    break;

  case 'check':
    runCheck().catch((err) => {
      logger.error('check: fatal error', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
    break;

  default:
    process.stderr.write(`Unknown subcommand: ${subcommand}\nUsage: dev | demo | feed | synthesize | check\n`);
    process.exit(1);
}
