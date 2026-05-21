// ---------------------------------------------------------------------------
// Demo scenario registry
// ---------------------------------------------------------------------------
//
// Single source of truth for every demo transcript. A "scenario" pins together
// a transcript file, the breakout it belongs to, and (later) any pre-warmed
// fixtures. Sessions persist their scenario id at creation; agents resolve all
// content through this registry. Filename conventions live here and nowhere
// else.
//
// The loader validates at boot:
//   - ids unique
//   - breakout_id matches a real breakout config
//   - exactly one role:'primary' scenario per breakout (the canonical
//     single-room demo)
//   - transcript_path exists on disk
//
// Failing any of these aborts boot rather than silently degrading at request
// time.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export type DemoScenarioRole = 'primary' | 'cross-pair';

export interface DemoScenario {
  id: string;
  breakout_id: string;
  label: string;
  role: DemoScenarioRole;
  transcript_path: string;
}

export interface DemoScenarioRegistry {
  byId(id: string): DemoScenario | null;
  primaryFor(breakoutId: string): DemoScenario | null;
  forBreakout(breakoutId: string): DemoScenario[];
  all(): DemoScenario[];
  /**
   * Absolute path to the transcript file. Throws if the scenario id is unknown.
   */
  resolveTranscript(scenarioId: string): string;
}

interface RegistryFile {
  scenarios: DemoScenario[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function loadDemoScenarios(args: {
  configPath: string;
  transcriptsDir: string;
  knownBreakoutIds: Set<string>;
}): DemoScenarioRegistry {
  const { configPath, transcriptsDir, knownBreakoutIds } = args;

  const raw = readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  if (!isRegistryFile(parsed)) {
    throw new Error(`demo-scenarios: malformed config at ${configPath}`);
  }

  const scenarios = parsed.scenarios;
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const primaryByBreakout = new Map<string, string>();

  for (const s of scenarios) {
    if (!ID_PATTERN.test(s.id)) {
      errors.push(`scenario id '${s.id}' must match /${ID_PATTERN.source}/`);
    }
    if (seenIds.has(s.id)) {
      errors.push(`duplicate scenario id '${s.id}'`);
    }
    seenIds.add(s.id);

    if (!knownBreakoutIds.has(s.breakout_id)) {
      errors.push(`scenario '${s.id}' references unknown breakout_id '${s.breakout_id}'`);
    }

    if (s.role !== 'primary' && s.role !== 'cross-pair') {
      errors.push(`scenario '${s.id}' has invalid role '${s.role}'`);
    }

    if (s.role === 'primary') {
      const prior = primaryByBreakout.get(s.breakout_id);
      if (prior) {
        errors.push(`breakout '${s.breakout_id}' has multiple primary scenarios: '${prior}' and '${s.id}'`);
      } else {
        primaryByBreakout.set(s.breakout_id, s.id);
      }
    }

    const transcriptAbs = join(transcriptsDir, s.transcript_path);
    if (!existsSync(transcriptAbs)) {
      errors.push(`scenario '${s.id}' transcript_path '${s.transcript_path}' not found at ${transcriptAbs}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`demo-scenarios: validation failed:\n  - ${errors.join('\n  - ')}`);
  }

  const byId = new Map<string, DemoScenario>();
  for (const s of scenarios) byId.set(s.id, s);

  return {
    byId: (id) => byId.get(id) ?? null,
    primaryFor: (breakoutId) =>
      scenarios.find((s) => s.breakout_id === breakoutId && s.role === 'primary') ?? null,
    forBreakout: (breakoutId) => scenarios.filter((s) => s.breakout_id === breakoutId),
    all: () => [...scenarios],
    resolveTranscript: (id) => {
      const s = byId.get(id);
      if (!s) throw new Error(`unknown demo scenario id '${id}'`);
      return join(transcriptsDir, s.transcript_path);
    },
  };
}

function isRegistryFile(x: unknown): x is RegistryFile {
  if (typeof x !== 'object' || x === null) return false;
  const obj = x as Record<string, unknown>;
  if (!Array.isArray(obj['scenarios'])) return false;
  for (const s of obj['scenarios']) {
    if (typeof s !== 'object' || s === null) return false;
    const sObj = s as Record<string, unknown>;
    if (typeof sObj['id'] !== 'string') return false;
    if (typeof sObj['breakout_id'] !== 'string') return false;
    if (typeof sObj['label'] !== 'string') return false;
    if (typeof sObj['role'] !== 'string') return false;
    if (typeof sObj['transcript_path'] !== 'string') return false;
  }
  return true;
}
