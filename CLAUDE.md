# Quorum

A voice-aware, structured intelligence system that sits silently in a paired-room executive breakout. On facilitator command, it reflects the room's thinking back so the conversation can move forward with clarity.

Two breakouts run in parallel, each producing structured intelligence in real time. Once both rooms end, named voice agents (Soren / Astrid) drive a 6 → 3 commit per room, a deterministic categoriser maps overlap and divergence between the two rooms, and a plenary presenter (Mira) reads the categorised view back to the reconvened plenary.

---

## Product North Star

This system does not take meeting notes.

It converts an executive conversation into structured strategic intelligence and reflects back, on demand:

1. What the room agreed on, and what it did not
2. What the discussion actually shows
3. What remains unresolved
4. What decision must be made next

## Golden Rule

Never make a design or prompting choice that would give the AI a false pretence of knowing more than the executives in the room. Always non-threatening call-outs. Always nurturing the room's own thinking.

---

## What this IS and IS NOT

**IS:**
- A live listener producing structured strategic intelligence
- A patch-driven state machine — an auditable record of how the room's thinking evolved
- A single room-visible four-panel surface (Discussion Points / Ideas / Open Questions / Action Items) updated every ~60s, drawn from validated patches only
- A three-agent closing flow (OpenAI Realtime): per-room negotiators (Soren in A, Astrid in B), then a plenary presenter (Mira) over a deterministically-categorised cross-room artefact
- A producer of one final structured artefact (JSON) per room, plus a `combined_3.json` per room after closing, plus a `plenary_input.json` for the reconvened plenary

**IS NOT:**
- A transcription / meeting-notes / chatbot tool
- An unprompted interrupter — the facilitator is the only path to the room's ears, and the agents speak only when invited
- An alignment-generator — never manufactures consensus the transcript does not support

---

## State model — four categories only

The session state holds exactly four content categories. Anything that doesn't fit is either a discussion point, or it's noise.

- **Discussion Points** — what the room is talking about. Themes, observations, recurring concerns. When two clearly opposed positions exist on the same point, `opposing_positions` captures the tension. Carries `confidence` (low/medium/high) and `status` (active/resolved).
- **Ideas** — proposals or directions the room has put forward. `statement` + `basis`. Hard cap of 3 per room.
- **Open Questions** — questions raised in the room.
- **Action Items** — a commitment the room landed on. `description` + optional `due` + `status`. `owner` is always null — without speaker diarisation, action items cannot be reliably attributed.

---

## State update rule (non-negotiable)

The context processor never rewrites the session state. It outputs a `StatePatch`:

```
{
  timestamp, source_chunk_id,
  add_discussion_points, update_discussion_points, resolve_discussion_points,
  add_ideas, update_ideas,
  add_open_questions, resolve_open_questions,
  add_action_items, update_action_items,
  end_session
}
```

Pipeline: LLM returns a patch → validated against `state-patch.schema.json` → appended to `patches.jsonl` → applied to `session_state.json` by `applyPatch` (pure, deterministic).

If validation fails, the patch is logged and **not applied**. The session state is only ever mutated by validated patches. Entities have stable string IDs; the processor reads existing IDs and either references (update/resolve) or mints new ones (add). This prevents duplicate-entity drift.

Single source of truth: `data/sessions/<session-id>/session_state.json`.

---

## Agent boundaries

Agents do not call other agents. Orchestration lives in `backend/src/server.ts`.

| Agent | Trigger | Hard "cannot" |
|---|---|---|
| **Context Processor** (Haiku) | every 60s chunk window | Invent ideas the room didn't put forward. Drop prior state silently. Manufacture content to deliver against the breakout's `outcome`. |
| **Nudge Scheduler** | 5-min wall-clock floor | Speak to the room. Bypass the facilitator. |
| **Final Synthesis** | session end | Manufacture consensus. Add discussion points never raised. |
| **Per-Room Negotiator — Soren** (GPT-4o Realtime, voice `cedar`) | Room A facilitator clicks "Begin room closing" once both rooms' `final_output.json` exist | Invent items outside the two breakouts' final-3s. Speak to the partner room. |
| **Per-Room Negotiator — Astrid** (GPT-4o Realtime, voice `shimmer`) | Room B facilitator clicks "Begin room closing" | Same as Soren, room B. |
| **Categoriser** (TypeScript, no LLM) | both rooms have written `combined_3.json` | Manufacture matches across `kind` mismatch. Pure function in `backend/src/categoriser.ts`. |
| **Plenary Presenter — Mira** (GPT-4o Realtime, voice `marin`) | facilitator clicks "Begin plenary closing" once the categoriser has produced `plenary_input.json` | Compare or contrast live (the categoriser already did that). Push the plenary toward ideas neither room produced. |

Soren and Astrid run in parallel after both breakouts end — sync gate: each room's "Begin room closing" CTA only enables after the partner room has written its `final_output.json`. Each negotiator commits its room's combined-3 via the `propose_combined_3` (multiple) + `finalize_combined_3` (once) tool pair. Mira reads only `plenary_input.json` (categorised) plus the two `combined_3.json` files for Q&A; she has no tools. Termination is facilitator-driven (Stop) or 1-hour ephemeral key expiry. Prompts in `prompts/4a-soren.md`, `prompts/4b-astrid.md`, `prompts/5-mira.md`.

---

## Breakout config (calibration only — no pre-baked opinions)

Each breakout has a config in `config/breakouts/`. The config is loaded before transcription starts and is read-only at runtime. It carries only what is honestly knowable in advance:

- `id`, `topic` — identification.
- `objective` — what the room is being asked to discuss. Calibration only — the framing put on the table.
- `outcome` — the deliverable the room is expected to produce. Used by Final Synthesis / Soren to shape wrap-up. **Never used to manufacture content the room did not produce.**
- `discussion_questions` — array of strings. Guidelines, not segments — the room may riff across them in any order. Used by the context processor to judge on-topic-ness, never as a checklist of expected positions.

What the config does NOT carry: pre-named tensions, pre-decided framings, pre-written pressure-tests, per-question minutes, per-question state machinery, or external reference material. The system never pre-decides what tensions will surface, what positions are wrongheaded, or what the room should be challenged on.

When adding a breakout: write a new config file. Do not special-case in code.

---

## Repo structure

- `prompts/` — plain text, loaded at runtime. Edit prompts here, not in code.
- `schemas/` — JSON Schema. Source of truth for state shape. Edit before code.
- `config/breakouts/` — breakout configs (see above).
- `backend/src/` — Node + TS, single-file modules: `index.ts` (boot, CLI), `state.ts` (types + patches + validators), `pipeline.ts` (chunker + processor), `agents.ts` (final-synthesis + closing-flow), `categoriser.ts` (deterministic cross-room, no LLM), `server.ts` (Fastify + WS + closing-flow endpoints), `nudge.ts`, `transcription.ts` (Whisper + mock), `realtime.ts` (Soren + Astrid + Mira renderers and ephemeral-key minting), `openrouter.ts`, `demo-scenarios.ts`.
- `frontend/src/` — Vite + React. Active routes: `?mode=facilitator` (the room-visible primary surface — `FacilitatorView.tsx` + `RoomPanel.tsx` + `ItemFocalOverlay.tsx` + `AllItemsOverlay.tsx` + `FacilitatorDrawer.tsx`) and `?mode=plenary-display&pair=<A>__<B>` (post-session review website, multi-section scroll). Closing flow: `PlenaryPanel.tsx` (post-breakout interlude) + `ClosingPanel.tsx` (per-room negotiator and plenary presenter modes).
- `demo/transcripts/` — synthetic demo scripts.
- `data/sessions/` — runtime, gitignored. Per-session: `session_state.json`, `patches.jsonl`, `transcript_raw.jsonl`, `closing_dialogue.jsonl`, `final_output.json`, `combined_3.json` (after room closing). `data/plenary-inputs/<sessionA>__<sessionB>.json` (session ids sorted, canonical pair) holds each pair's `plenary_input.json`.
- `config/demo-scenarios.json` + `backend/src/demo-scenarios.ts` — typed registry pinning each demo transcript to a breakout and a role (`primary` for the host room, `cross-pair` for the partner room).

---

## Commands

```bash
npm install
npm run dev                                              # backend + frontend
npm run demo -- --breakout ai-copilot-rollout            # replay mock transcript
npm run synthesize -- --session <id>                     # force final synthesis
npm run check                                            # validate schemas + prompts
npm run test                                             # backend tests
```

---

## Conventions for Claude in this repo

- Read the relevant prompt in `prompts/` before editing agent behaviour. Prompts are the product.
- Read the relevant schema in `schemas/` before editing state. Schemas are the contract.
- Adding a session-state field: schema first → patch schema → `applyPatch` → prompts.
- Tone changes: edit the relevant per-agent prompt in `prompts/`.
- Prefer deterministic code over LLM calls (patch application, ID generation, validation, rendering).
- Never commit anything under `data/`.
- Never mutate `session_state.json` outside `applyPatch`. Ever.
- Do not let agents call other agents. Orchestration is explicit, in the server layer.
- Do not skip schema validation on patches, final outputs, or cross-synthesis output.
- Do not hallucinate consensus. If the transcript shows disagreement, the state shows disagreement.
- Do not pre-bake tensions, anti-patterns, or pressure-tests in breakout configs.
- Live voice agents (Soren, Astrid, Mira) carry a single human first-name persona so the room can address them naturally. All other agents — Context Processor, Final Synthesis, Cross-Synthesis, Nudge Scheduler — remain unnamed roles.
- Comments only for non-obvious constraints. Never "what code does."
