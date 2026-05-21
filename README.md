# Quorum

**Real-time conversation intelligence for paired-room executive breakouts.**

No meeting notes. No chatbot. No hallucinated consensus. A deterministic state machine builds structured intelligence as the room talks, and three voice agents close the conversation across both rooms — without ever inventing what wasn't said.

<sub>**Stack:** TypeScript · Fastify · React · Vite · Anthropic Claude (Haiku + Sonnet via OpenRouter) · OpenAI Whisper STT + GPT-4o Realtime + TTS · JSON Schema · Vitest</sub>

---

## What it does

Two parallel breakout rooms run simultaneously. Each room has a facilitator screen visible to the room. The system:

1. **Listens** to each room via Whisper STT (<3s latency)
2. **Structures** the conversation every ~60s into four categories — *Discussion Points*, *Ideas*, *Open Questions*, *Action Items* — via a patch-driven state machine
3. **Closes** each room with a named voice agent that negotiates a 6 → 3 commit with the participants
4. **Categorises** the two rooms' commitments deterministically (no LLM) into `agreed`, `room A only`, `room B only`
5. **Presents** the categorised view to the reconvened plenary via a third voice agent

The facilitator is the only path to the room's ears. The system never interrupts the room unprompted.

---

## What makes it interesting

The interesting parts are not the agents — they're the constraints.

| Decision | Why |
|---|---|
| **Patch-driven state machine** | The LLM emits a `StatePatch` (additive / update / resolve). A pure `applyPatch` function applies validated patches. `session_state.json` is never overwritten — only mutated through a validated, append-only patch stream (`patches.jsonl`). Auditable, deterministic, debuggable. |
| **Schema-validated everything** | Every patch, every final output, every cross-room artefact passes through JSON Schema. If validation fails, the patch is dropped and logged — never applied to half-bake the state. |
| **No agent calls another agent** | Orchestration lives only in the server layer. Each agent has one job, one trigger, one output. The blast radius of any agent failure is bounded. |
| **Deterministic cross-room categoriser** | The most consequential output — what the two rooms agreed on vs. diverged on — is computed by a pure TypeScript function (`kind` match + Jaccard keyword overlap). Zero LLM involvement. The plenary presenter then *reads* the categorised view; she does not produce it. |
| **Voice agents with hard "cannot" lists** | Soren, Astrid, and Mira are voice presences only. Each has a strict list of things it cannot do, encoded in its prompt. Mira has zero tools. |
| **No pre-baked tensions** | Breakout configs carry the meeting structure (topic, objective, outcome, discussion questions). They do not carry pre-named tensions, anti-patterns, or pressure-tests. The system never pre-decides what the room should be challenged on. |
| **Hard cap of 3 ideas per room** | Enforced by `applyPatch`. The system records the room's three actual commitments — not 5 candidates, not 2 with footnotes. Three. The cap forces the room to decide. |

---

## Architecture

```
                       Room A                                 Room B
                         │                                      │
                  Whisper STT (WS)                       Whisper STT (WS)
                         │                                      │
                Chunker (60s windows)                  Chunker (60s windows)
                         │                                      │
         Context Processor (Claude Haiku)       Context Processor (Claude Haiku)
                         │                                      │
                     StatePatch                            StatePatch
                         │                                      │
              [schema validate]                       [schema validate]
                    /          \                          /          \
        patches.jsonl       applyPatch         patches.jsonl       applyPatch
                                │                                      │
                       SessionState (JSON)                   SessionState (JSON)
                                │                                      │
              Final Synthesis (Claude Sonnet)        Final Synthesis (Claude Sonnet)
                                │                                      │
                       final_output.json                       final_output.json
                                │                                      │
                                └────────┬──────────────────┬──────────┘
                                         │                  │
                            Soren (GPT-4o Realtime)   Astrid (GPT-4o Realtime)
                                voice: cedar              voice: shimmer
                                  │                          │
                          combined_3.json             combined_3.json
                                  └─────────┬──────────┘
                                            │
                          Categoriser (TypeScript, no LLM)
                            kind match + Jaccard overlap
                                            │
                                   plenary_input.json
                                            │
                              Mira (GPT-4o Realtime, voice: marin)
                                            │
                                  Reconvened plenary
```

---

## The four-category state model

The session state holds exactly four categories. Anything that doesn't fit either lands as a discussion point or is dropped as noise.

- **Discussion Points** — what the room is talking about. When two clearly opposed positions exist, `opposing_positions` captures the tension explicitly.
- **Ideas** — proposals the room has put forward. `statement` + `basis`. Capped at 3. The cap is the contract.
- **Open Questions** — what was raised but not answered.
- **Action Items** — commitments. `description` + optional `due` + `status`. `owner` is intentionally `null` (no diarisation — the system captures the commitment, not the committer).

Categories considered and rejected: separate "themes" vs "tensions" (a tension is just a discussion point with opposing positions); "risks" (a negatively-framed discussion point); "assumptions" (rarely useful in live capture); "missing voices" (high bias risk — system judging absence). The four-category model is the contract.

---

## The closing flow — three voice agents

After both rooms end, a three-stage closing flow runs:

**1. Per-room negotiators (parallel).** Soren in Room A, Astrid in Room B. Each gets the partner room's `final_output.json` as frozen reference. Their job: walk their room through both rooms' final-3s, drive a 6 → 3 commit. Tools: `propose_combined_3` (multiple) + `finalize_combined_3` (once). At most 3 turns. Each writes `combined_3.json`.

**2. Categoriser.** Pure TypeScript. Once both `combined_3.json` files exist, the categoriser buckets items into `agreed`, `room_a_only`, `room_b_only`. Uses `kind` matching + Jaccard keyword overlap. No LLM. Writes `plenary_input.json`.

**3. Plenary presenter — Mira.** Reads `plenary_input.json` and presents to the reconvened plenary. Has no tools. Branches by bucket population: pure presentation when rooms agreed; controlled position-taking when rooms split. Q&A is real (debate-style) but Mira never invents content.

If a room opts to skip its closing exchange, the server runs `synthesizeCombined3FromFinals` deterministically — same artefact, different `endorsement_source`. The room can skip; the structure can't.

---

## Quick start

**Requires:** Node 20+, npm 9+.

```bash
# 1. Install (root workspace manages both backend + frontend)
npm install

# 2. Configure keys
cp .env.example .env
# Add: OPENROUTER_API_KEY (Claude + Sonar) and OPENAI_API_KEY (Whisper + TTS + Realtime)

# 3. Sanity check — loads every schema, prompt, breakout config
npm run check

# 4. Run
npm run dev
```

Open `http://localhost:5173?mode=facilitator` to use the facilitator surface.

---

## Demo mode (no mic required)

Replays a pre-built synthetic transcript through the full pipeline — same code path, no microphone. Useful for rehearsal and for demonstrating the system if the live Whisper path has issues.

```bash
npm run demo -- --breakout ai-copilot-rollout --speed 6
```

Transcript runs end-to-end: per-chunk patches accumulate, the four-category state fills, Final Synthesis writes `final_output.json`. Open `http://localhost:5173?session=<id>` to inspect.

Add a new demo scenario: drop a transcript at `demo/transcripts/<id>.demo.json`, register it in `config/demo-scenarios.json`, restart the backend.

---

## Environment variables

| Variable | Purpose | Required |
|---|---|---|
| `OPENROUTER_API_KEY` | Claude (all chunk/synthesis agents) + Perplexity Sonar | Yes |
| `OPENROUTER_BASE_URL` | OpenRouter endpoint (default `https://openrouter.ai/api/v1`) | No |
| `CHUNK_MODEL` | Per-chunk context processor (default `anthropic/claude-sonnet-4-6`) | No |
| `REASONING_MODEL` | Final synthesis (default `anthropic/claude-opus-4-7`) | No |
| `OPENAI_API_KEY` | Whisper STT, OpenAI TTS, GPT-4o Realtime — direct to OpenAI, not via OpenRouter | Yes (for live mic + voice closing flow) |
| `OPENAI_REALTIME_MODEL` | Realtime model (default `gpt-realtime`) | No |
| `PORT` | Backend port (default `4000`) | No |
| `DATA_DIR` | Session data directory (default `./data`) | No |

---

## Repo layout

```
quorum/
├── backend/                  Fastify + WS + Whisper + closing flow
│   ├── src/
│   │   ├── server.ts         routes + orchestration (the only place agents are wired together)
│   │   ├── state.ts          types + StatePatch + applyPatch + validators
│   │   ├── pipeline.ts       60s chunker + context-processor LLM call
│   │   ├── agents.ts         Final Synthesis + closing-flow types
│   │   ├── categoriser.ts    pure-function cross-room categoriser (no LLM)
│   │   ├── realtime.ts       Soren / Astrid / Mira ephemeral-key minting
│   │   └── transcription.ts  Whisper WS + mock-mode replayer
│   └── tests/                Vitest — patch logic, applyPatch, categoriser, fixtures
├── frontend/                 Vite + React
│   └── src/
│       ├── FacilitatorView.tsx       the room-visible four-panel surface
│       ├── ClosingPanel.tsx          voice-agent stage (per-room + plenary modes)
│       └── plenary-display/          post-session multi-section review website
├── prompts/                  Plain text. Edit prompts here, not in code.
├── schemas/                  JSON Schema. Source of truth for state shape.
├── config/breakouts/         Breakout configs (calibration only, no pre-baked opinions)
├── demo/transcripts/         Synthetic mock transcripts
└── data/                     Runtime session state (gitignored)
```

---

## Design principles

- **Boring and correct over impressive-looking.** No prompt optimises for output that looks smart; every prompt optimises for output that survives schema validation and the Golden Rule.
- **Deterministic where deterministic works.** Patch application, ID generation, categorisation, schema validation — all pure functions. LLMs are kept inside narrow seams.
- **Single sources of truth.** Prompts live in `prompts/`. Schemas live in `schemas/`. State lives in one JSON file per session, mutated only via `applyPatch`.
- **Never hallucinate consensus.** If the transcript shows disagreement, the state shows disagreement. The Golden Rule.

---

## License

MIT.
