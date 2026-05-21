import { describe, it, expect } from 'vitest';
import { synthesizeCombined3FromFinals } from '../src/agents.js';
import type { FinalOutput } from '../src/agents.js';

// ---------------------------------------------------------------------------
// synthesizeCombined3FromFinals — deterministic skip-path helper
//
// Pulls ideas (ONLY) from both rooms. Cap of 3 — target room's ideas
// first, then partner's. Marks endorsement_source: 'auto_synth'. Discussion
// points / open questions / action items are NOT eligible.
// ---------------------------------------------------------------------------

function makeFinalOutput(args: {
  sessionId: string;
  breakoutId?: string;
  discussionPoints?: { label: string; description: string; confidence?: string }[];
  ideas?: { statement: string; basis: string }[];
  openQuestions?: { question: string }[];
  actionItems?: { description: string; status: string; owner?: string | null; due?: string | null }[];
}): FinalOutput {
  return {
    session_id: args.sessionId,
    breakout_id: args.breakoutId ?? 'ai-copilot-rollout',
    started_at: '2026-05-06T09:00:00.000Z',
    ended_at: '2026-05-06T09:50:00.000Z',
    summary: 'Test summary.',
    key_discussion_points: (args.discussionPoints ?? []).map((dp) => ({
      label: dp.label,
      description: dp.description,
      ...(dp.confidence ? { confidence: dp.confidence } : {}),
    })) as FinalOutput['key_discussion_points'],
    ideas: args.ideas ?? [],
    open_questions: args.openQuestions ?? [],
    action_items: (args.actionItems ?? []) as FinalOutput['action_items'],
  };
}

describe('synthesizeCombined3FromFinals', () => {
  it('caps at 3 items and marks endorsement_source as auto_synth', () => {
    const finalA = makeFinalOutput({
      sessionId: 'sa',
      ideas: [
        { statement: 'A1', basis: 'b' },
        { statement: 'A2', basis: 'b' },
      ],
    });
    const finalB = makeFinalOutput({
      sessionId: 'sb',
      ideas: [
        { statement: 'B1', basis: 'b' },
        { statement: 'B2', basis: 'b' },
      ],
    });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' });
    expect(result.endorsement_source).toBe('auto_synth');
    expect(result.items.length).toBe(3);
    expect(result.session_id).toBe('sa');
    expect(result.room).toBe('A');
    expect(result.breakout_id).toBe('ai-copilot-rollout');
    expect(result.items.every((i) => i.kind === 'idea')).toBe(true);
  });

  it('puts target room ideas first (room A)', () => {
    const finalA = makeFinalOutput({
      sessionId: 'sa',
      ideas: [{ statement: 'A1', basis: 'b' }],
    });
    const finalB = makeFinalOutput({
      sessionId: 'sb',
      ideas: [
        { statement: 'B1', basis: 'b' },
        { statement: 'B2', basis: 'b' },
      ],
    });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' });
    expect(result.items[0]!.description).toBe('A1');
    expect(result.items[0]!.source_room).toBe('A');
    expect(result.items[1]!.source_room).toBe('B');
  });

  it('puts target room ideas first (room B)', () => {
    const finalA = makeFinalOutput({
      sessionId: 'sa',
      ideas: [{ statement: 'A1', basis: 'b' }],
    });
    const finalB = makeFinalOutput({
      sessionId: 'sb',
      ideas: [{ statement: 'B1', basis: 'b' }],
    });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'B' });
    expect(result.items[0]!.description).toBe('B1');
    expect(result.items[0]!.source_room).toBe('B');
  });

  it('ignores discussion_points / open_questions / action_items entirely', () => {
    const finalA = makeFinalOutput({
      sessionId: 'sa',
      discussionPoints: [{ label: 'dp', description: 'should be ignored', confidence: 'high' }],
      openQuestions: [{ question: 'should be ignored' }],
      actionItems: [{ description: 'should be ignored', status: 'accepted' }],
      ideas: [{ statement: 'real idea', basis: 'b' }],
    });
    const finalB = makeFinalOutput({ sessionId: 'sb' });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' });
    expect(result.items.length).toBe(1);
    expect(result.items[0]!.description).toBe('real idea');
  });

  it('honest empty: both rooms with zero ideas produces zero items', () => {
    const finalA = makeFinalOutput({ sessionId: 'sa' });
    const finalB = makeFinalOutput({ sessionId: 'sb' });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' });
    expect(result.items.length).toBe(0);
    expect(result.endorsement_source).toBe('auto_synth');
  });

  it('truncates descriptions over 280 chars', () => {
    const long = 'x'.repeat(400);
    const finalA = makeFinalOutput({
      sessionId: 'sa',
      ideas: [{ statement: long, basis: 'b' }],
    });
    const finalB = makeFinalOutput({ sessionId: 'sb' });

    const result = synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' });
    expect(result.items[0]!.description.length).toBeLessThanOrEqual(280);
    expect(result.items[0]!.description.endsWith('…')).toBe(true);
  });

  it('targets the right session for room A vs room B', () => {
    const finalA = makeFinalOutput({ sessionId: 'sa' });
    const finalB = makeFinalOutput({ sessionId: 'sb' });
    expect(synthesizeCombined3FromFinals({ finalA, finalB, room: 'A' }).session_id).toBe('sa');
    expect(synthesizeCombined3FromFinals({ finalA, finalB, room: 'B' }).session_id).toBe('sb');
  });
});
