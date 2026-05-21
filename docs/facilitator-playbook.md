# Facilitator playbook — how to talk so the system extracts what you mean

The system listens silently for 30 minutes, then reflects back what the room produced. It works best when the room talks the way executives already talk — but it needs a few **verbal cues** to know when something has graduated from "we're chatting about X" to "we've decided X." This playbook is the cue sheet.

> **The Golden Rule (binds the AI too):** the system will *never* invent a decision the room didn't make. So if you want the room's ideas to land in the final 3, **you have to land them in the conversation**. The system reflects what the room actually said, not what it might have meant.

---

## What the system is collecting (and what it ignores)

Four categories. Anything outside these is noise that gets dropped.

| Category | What goes here | What triggers it |
|---|---|---|
| **Discussion Points** | Themes the room keeps returning to. Tensions, observations, recurring concerns. | Repeated mentions; clear "we're talking about X." Tensions get captured automatically if two opposing positions are named. |
| **Ideas** | The room's decided commitments — capped at 3. *This is the deliverable.* | Decisive verbs ("we commit to…", "let's sponsor…", "we'll do X by Y"). Tentative language ("I think we could…", "maybe we should…") stays a discussion point. |
| **Open Questions** | Things raised but not answered. | "We don't know yet…", "Question for the broader group…", "We're not going to solve this today." |
| **Action Items** | Concrete commitments — who, what, when. *Owner is intentionally not captured (no diarisation), but the commitment is.* | "By end of Q3 we'll have a draft", "Design lands in Q2", "First pilot ships before the next steering committee." |

---

## The most important rule: **land your ideas decisively**

The single biggest extraction miss is when the room knows it agreed on something but never *says* it agreed. Treat the language as a verbal gate.

### Language that lands as an **idea** ✅
- *"Let's commit to a published AI-augmented delivery offering by end of Q3."*
- *"We're agreed — three flagship workstreams, sponsor confirmed, names by Q2."*
- *"Yes, this is idea two. Locking it in."*
- *"Sarah, you own this. End of next week."*

### Language that stays a **discussion point** ❌ (room *thinks* it agreed, system records "still exploring")
- *"I think that could be idea three."*
- *"Maybe we should…"*
- *"It feels like the third one is around mindset change."*
- *"That's a good idea, let's keep it on the list."* (← stays a candidate, not a commitment)

If the room is converging on something, **stop the drift and have one person restate it decisively in a single sentence**. The restate is what the system picks up.

---

## Mid-session — three light-touch interventions

The room-visible panels update every ~60 seconds. The facilitator doesn't need to run a script — just keep three things tidy:

- **Surface tensions out loud.** When two people are arguing positions, name it: *"So we've got telemetry-first on one side and behavioural-change-first on the other."* The system captures the opposing positions and tracks the discussion point as a tension, not as a one-sided view.
- **Park unresolved things explicitly.** *"That's a real question but we're not going to solve it here — parking it as an open question."* Routes it to `open_questions` instead of leaving it ambiguous.
- **Periodically re-anchor the room on what's been landed.** A clean restate from any one voice ("so far we have one idea: X. Anyone want to land a second?") refreshes the system and forces the room to acknowledge what is and isn't decided.

---

## End-of-breakout — the recap

When the room has ~3 minutes left, **stop the conversation and have the facilitator recap clearly**. No script — the goal is for one voice to walk back through:

- what the room landed on (one decisive sentence per idea)
- any open questions worth flagging for plenary
- if the room only landed two ideas, **say that** — don't pad to three

If you don't say something definitive, the system writes the artefact from the discussion-point-level state, and tentative items stay tentative. **The recap is the single load-bearing moment for clean extraction.**

---

## The in-room closing — when Soren or Astrid joins

Once both rooms have ended their breakouts, the in-room agent (**Soren in Meet-20**, **Astrid in Meet-21**) appears live and addresses the room. The agent has read the final outputs of *both* breakouts. The facilitator drives the exchange with **two questions** — and only two:

### Question 1 — Cross-room read
> *"[Soren / Astrid], what's your read — where do the two rooms line up and where do they differ?"*

The agent will give a short read: overlap, divergence, named points only. ~20 seconds.

### Question 2 — Commit the combined three
> *"What do you think the combined three ideas to present to plenary should be?"*

The agent proposes 3 from the union of the two rooms' final ideas, one-line rationale each. The room can push back; the agent will re-propose. After at most three turns, the agent finalises the combined 3 and stops.

**Facilitator's job during this exchange:**
- Ask the two questions in that order. Don't add a third.
- Let the room push back on the agent's picks if they want — the agent will adjust and re-propose.
- Don't try to coach the agent. It will only quote what was actually said in the breakouts; if it's missing something, that's because the room didn't land it during the breakout.
- After the second question, give the room a chance to react, then let the agent finalise. The exchange ends naturally at ~3 turns.

---

## Things that quietly break the extraction

| Behaviour | Why it breaks |
|---|---|
| Multiple people talking over each other | STT only captures dominant audio — softer voices get dropped, and the LLM may attribute positions wrongly. Hold the floor. |
| Mumbled or trailing-off sentences ("…yeah so we should kind of…") | The transcript records noise; the LLM either drops it or reads it conservatively. Land sentences cleanly. |
| Using shorthand the room understands but the transcript doesn't ("you know, the Caramel thing") | The LLM has no context. Either restate fully or accept it'll be flagged low-confidence. |
| Letting the conversation drift past the 30-minute mark without recapping | The system synthesises whatever state exists at "end session." If you never landed the third idea, the artefact will show two. |
| Closing with "I think we more or less agreed on…" | "More or less" = the LLM treats it as not landed. Pick a decisive verb. |
| Adding extra questions to the agent during in-room closing | The agent is scoped to those two questions only. Extra prompts may produce vague responses, since the agent is constrained to the two breakouts' content. |

---

## After the in-room closing — what happens next

1. Both rooms' agents finalise their combined-3. The system writes `combined_3.json` for each room.
2. The categoriser maps overlap and divergence across the two rooms — agreed / Meet-20 only / Meet-21 only.
3. The plenary reconvenes. **Mira** appears live in the plenary room and presents the categorised cross-room view.

**The agents will only quote the room's own words.** If you never said it, they can't speak it. So everything depends on the breakout actually landing things.

---

## Pre-session checklist

- [ ] Read this page.
- [ ] Have your timer visible — recap the room at ~minute 27.
- [ ] Know the breakout's three discussion questions, but treat them as a guide, not a checklist.
- [ ] Decisive verbs at the ready: *commit, sponsor, own, lock in, ship, by [date]*.
- [ ] If you want a third idea, *demand* a decisive sentence before time's up.
- [ ] Don't manufacture consensus. If the room only landed two, that's the answer.
- [ ] In the in-room closing: two questions to the agent, in order. Nothing else.
