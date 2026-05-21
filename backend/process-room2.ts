// One-off: run the context processor (CHUNK_MODEL = sonnet) on the existing
// transcript chunks in data/sessions/Room-2 to organise them into discussion
// points / ideas / open questions / action items via a single window.
//
// Run: npx tsx /tmp/process-room2.ts (from the backend/ workspace)

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { config as loadDotenv } from 'dotenv';

import { createSessionStore, type TranscriptChunk } from './src/state.js';
import { createContextProcessor, type ChunkWindow } from './src/pipeline.js';

const SESSION_ID = 'Room-2';

// Resolve repo root by walking up from cwd until we find data/sessions
function resolveDataDir(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    try {
      const candidate = join(dir, 'data');
      readdirSync(join(candidate, 'sessions'));
      return candidate;
    } catch {
      dir = resolve(dir, '..');
    }
  }
  throw new Error('Could not locate data/ from cwd');
}

function loadBreakouts(repoRoot: string): Map<string, any> {
  const dir = join(repoRoot, 'config', 'breakouts');
  const out = new Map<string, any>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const cfg = JSON.parse(readFileSync(join(dir, file), 'utf-8'));
    out.set(cfg.id, cfg);
  }
  return out;
}

async function loadJsonlLines<T>(path: string): Promise<T[]> {
  try {
    const raw = await readFile(path, 'utf-8');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  } catch {
    return [];
  }
}

async function main() {
  const dataDir = resolveDataDir();
  const repoRoot = resolve(dataDir, '..');
  loadDotenv({ path: join(repoRoot, '.env') });
  const breakouts = loadBreakouts(repoRoot);
  const store = createSessionStore(dataDir);

  const state = await store.get(SESSION_ID);
  const breakout = breakouts.get(state.breakout_id);
  if (!breakout) {
    console.error(`breakout '${state.breakout_id}' not found`);
    process.exit(1);
  }

  const sessionDir = join(dataDir, 'sessions', SESSION_ID);
  const chunks = await loadJsonlLines<TranscriptChunk>(join(sessionDir, 'transcript_raw.jsonl'));

  if (chunks.length === 0) {
    console.error('no transcript chunks found in', sessionDir);
    process.exit(1);
  }

  console.log(`loaded ${chunks.length} chunks for ${SESSION_ID}`);
  console.log(`breakout: ${breakout.id} — ${breakout.topic}`);

  const window: ChunkWindow = {
    session_id: SESSION_ID,
    start_ms: chunks[0]!.start_ms,
    end_ms: chunks[chunks.length - 1]!.end_ms,
    chunks,
    text_concat: chunks.map((c) => c.text).join(' '),
  };

  const model = process.env['CHUNK_MODEL'];
  if (!model) {
    console.error('CHUNK_MODEL env var is required');
    process.exit(1);
  }
  console.log(`running context processor with model=${model}`);

  const processor = createContextProcessor({ store, breakout, model });
  const result = await processor.processWindow(SESSION_ID, window);

  if (!result.ok) {
    console.error('context processor failed:', result.error);
    process.exit(1);
  }

  const fresh = await store.get(SESSION_ID);
  console.log('— state updated —');
  console.log(`discussion_points: ${fresh.discussion_points.length}`);
  console.log(`ideas: ${(fresh as any).ideas?.length ?? 'n/a'}`);
  console.log(`ideas: ${(fresh as any).ideas?.length ?? 'n/a'}`);
  console.log(`open_questions: ${fresh.open_questions.length}`);
  console.log(`action_items: ${fresh.action_items.length}`);
  console.log(`patch written with ${result.patch?.add_discussion_points?.length ?? 0} new DPs`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
