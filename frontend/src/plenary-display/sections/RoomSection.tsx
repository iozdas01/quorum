import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Variants } from 'framer-motion';
import type { FinalOutput } from '../types';

interface Props {
  room: 'A' | 'B';
  sessionId: string;
  finalOutput: FinalOutput | null;
  loading: boolean;
}

const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as [number, number, number, number];  /* matches --rs-motion-enter-ease */

const container: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.06, delayChildren: 0.05 } },
};

const fadeUp: Variants = {
  hidden: { opacity: 0, y: 20 },
  show:  { opacity: 1, y: 0, transition: { duration: 0.55, ease: EASE_OUT_EXPO } },
};

const expandVariants: Variants = {
  hidden: { height: 0, opacity: 0 },
  show:   { height: 'auto', opacity: 1, transition: { duration: 0.35, ease: EASE_OUT_EXPO } },
  exit:   { height: 0, opacity: 0, transition: { duration: 0.25, ease: 'easeIn' } },
};

const MAX_IDEAS = 3;

/** Expandable idea card — click to reveal the basis */
function IdeaCard({ idea, index }: { idea: FinalOutput['ideas'][number]; index: number }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <motion.div
      variants={fadeUp}
      className={`pd-idea ${expanded ? 'pd-idea--open' : ''}`}
      role="article"
      aria-label={`Idea ${index + 1}`}
    >
      <button
        className="pd-idea-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        aria-controls={`idea-basis-${index}`}
      >
        <span className="pd-idea-n" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        <span className="pd-idea-statement">"{idea.statement}"</span>
        <span className="pd-idea-toggle" aria-hidden="true">{expanded ? '−' : '+'}</span>
      </button>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            id={`idea-basis-${index}`}
            className="pd-idea-basis"
            variants={expandVariants}
            initial="hidden"
            animate="show"
            exit="exit"
          >
            <p>{idea.basis}</p>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/** Expandable discussion point — click to reveal description + tension */
function DiscussionPointCard({ dp, index }: { dp: FinalOutput['key_discussion_points'][number]; index: number }) {
  const [expanded, setExpanded] = useState(false);
  const hasTension = !!dp.opposing_positions;

  return (
    <motion.div
      variants={fadeUp}
      className={`pd-dp ${expanded ? 'pd-dp--open' : ''} ${hasTension ? 'pd-dp--has-tension' : ''}`}
      role="article"
    >
      <button
        className="pd-dp-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        aria-controls={`dp-detail-${index}`}
      >
        <span className="pd-dp-label">{dp.label}</span>
        <span className="pd-dp-meta-row">
          {hasTension && (
            <span className="pd-dp-tension-flag" aria-label="Has opposing positions">
              tension
            </span>
          )}
          <span className="pd-dp-toggle" aria-hidden="true">{expanded ? '−' : '+'}</span>
        </span>
      </button>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            id={`dp-detail-${index}`}
            className="pd-dp-detail"
            variants={expandVariants}
            initial="hidden"
            animate="show"
            exit="exit"
          >
            <p className="pd-dp-desc">{dp.description}</p>
            {hasTension && (
              <div className="pd-tension" aria-label="Opposing positions">
                <div className="pd-tension-side pd-tension-side-a">
                  <div className="pd-tension-side-label">Position A</div>
                  <p>{dp.opposing_positions!.a_label}</p>
                </div>
                <div className="pd-tension-vs-marker" aria-hidden="true">vs</div>
                <div className="pd-tension-side pd-tension-side-b">
                  <div className="pd-tension-side-label">Position B</div>
                  <p>{dp.opposing_positions!.b_label}</p>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

export function RoomSection({ room, sessionId, finalOutput, loading }: Props) {
  const roomClass = `pd-room pd-room-${room.toLowerCase()}`;

  if (loading) {
    return (
      <section className={`pd-section ${roomClass}`} aria-label={`Room ${room}`}>
        <div className="pd-loading">
          <div className="pd-loading-pulse" />
          <span>Loading Room {room} artefact…</span>
        </div>
      </section>
    );
  }

  if (!finalOutput) {
    return (
      <section className={`pd-section ${roomClass}`} aria-label={`Room ${room}`}>
        <div className="pd-room-bg-strip" aria-hidden="true" />
        <div className="pd-room-bg-glow" aria-hidden="true" />
        <div className="pd-room-empty-state">
          <div className="pd-room-room-badge">
            <div className="pd-room-room-badge-dot" aria-hidden="true" />
            Room {room}
          </div>
          <p className="pd-empty">Final output not yet available for this session.</p>
        </div>
      </section>
    );
  }

  const dpCount = finalOutput.key_discussion_points.length;
  const ideaCount = finalOutput.ideas.length;
  const oqCount = finalOutput.open_questions.length;
  const aiCount = finalOutput.action_items.length;

  return (
    <section className={`pd-section ${roomClass}`} aria-label={`Room ${room} — thinking journey`}>
      <div className="pd-room-bg-strip" aria-hidden="true" />
      <div className="pd-room-bg-glow" aria-hidden="true" />

      <motion.div
        className="pd-room-layout"
        variants={container}
        initial="hidden"
        animate="show"
      >
        {/* Left sidebar */}
        <aside className="pd-room-sidebar" aria-label={`Room ${room} overview`}>
          <motion.div variants={fadeUp}>
            <div className="pd-room-room-badge">
              <div className="pd-room-room-badge-dot" aria-hidden="true" />
              Room {room}
            </div>
          </motion.div>

          <motion.h2 variants={fadeUp} className="pd-room-heading">
            The thinking<br />journey
          </motion.h2>

          <motion.p variants={fadeUp} className="pd-room-summary">
            {finalOutput.summary}
          </motion.p>

          {/* Stat counters */}
          <motion.div variants={fadeUp} className="pd-room-stats">
            <div className="pd-room-stat">
              <span className="pd-room-stat-n" aria-label={`${dpCount} discussion points`}>{dpCount}</span>
              <span className="pd-room-stat-label">discussion{dpCount !== 1 ? 's' : ''}</span>
            </div>
            <div className="pd-room-stat">
              <span className="pd-room-stat-n" aria-label={`${ideaCount} of ${MAX_IDEAS} ideas`}>{ideaCount}<span className="pd-room-stat-of">/{MAX_IDEAS}</span></span>
              <span className="pd-room-stat-label">ideas</span>
            </div>
            <div className="pd-room-stat">
              <span className="pd-room-stat-n" aria-label={`${oqCount} open questions`}>{oqCount}</span>
              <span className="pd-room-stat-label">open q's</span>
            </div>
          </motion.div>

          <motion.p variants={fadeUp} className="pd-room-interact-hint" aria-hidden="true">
            Click any card to expand
          </motion.p>
        </aside>

        {/* Right — content */}
        <div className="pd-room-main">

          {/* Decided Ideas — headline content */}
          <motion.div variants={fadeUp} className="pd-cat pd-cat--ideas">
            <div className="pd-cat-header">
              <span>Decided Ideas</span>
              <span className="pd-cat-count" aria-label={`${ideaCount} of ${MAX_IDEAS} decided`}>
                {ideaCount} / {MAX_IDEAS}
              </span>
            </div>
            {ideaCount === 0 && (
              <p className="pd-empty pd-empty--inline">
                The room did not converge on any ideas by session end.
              </p>
            )}
            {finalOutput.ideas.map((idea, i) => (
              <IdeaCard key={idea.id ?? i} idea={idea} index={i} />
            ))}
          </motion.div>

          {/* Discussion Points */}
          {dpCount > 0 && (
            <motion.div variants={fadeUp} className="pd-cat">
              <div className="pd-cat-header">
                <span>Discussion Points</span>
                <span className="pd-cat-count" aria-label={`${dpCount} items`}>{dpCount}</span>
              </div>
              {finalOutput.key_discussion_points.map((dp, i) => (
                <DiscussionPointCard key={dp.id ?? i} dp={dp} index={i} />
              ))}
            </motion.div>
          )}

          {/* Open Questions */}
          {oqCount > 0 && (
            <motion.div variants={fadeUp} className="pd-cat">
              <div className="pd-cat-header">
                <span>Open Questions</span>
                <span className="pd-cat-count" aria-label={`${oqCount} items`}>{oqCount}</span>
              </div>
              {finalOutput.open_questions.map((oq, i) => (
                <motion.div key={oq.id ?? i} variants={fadeUp} className="pd-oq">
                  <span className="pd-oq-mark" aria-hidden="true">?</span>
                  <span>{oq.question}</span>
                </motion.div>
              ))}
            </motion.div>
          )}

          {/* Action Items */}
          {aiCount > 0 && (
            <motion.div variants={fadeUp} className="pd-cat">
              <div className="pd-cat-header">
                <span>Action Items</span>
                <span className="pd-cat-count" aria-label={`${aiCount} items`}>{aiCount}</span>
              </div>
              {finalOutput.action_items.map((ai, i) => (
                <motion.div key={ai.id ?? i} variants={fadeUp} className="pd-ai-item">
                  <div className="pd-ai-item-icon" aria-hidden="true" />
                  <div className="pd-ai-item-body">
                    <div className="pd-ai-item-desc">{ai.description}</div>
                    <div className="pd-ai-item-meta">
                      {ai.due && <span>Due: {ai.due}</span>}
                      <span className={`pd-ai-status pd-ai-status--${ai.status}`}>{ai.status}</span>
                    </div>
                    {/* owner is always null per schema */}
                    <div className="pd-ai-item-no-owner">Commitment without attributed owner</div>
                  </div>
                </motion.div>
              ))}
            </motion.div>
          )}

          {dpCount === 0 && ideaCount === 0 && oqCount === 0 && aiCount === 0 && (
            <p className="pd-empty">No content in this artefact.</p>
          )}
        </div>
      </motion.div>
    </section>
  );
}
