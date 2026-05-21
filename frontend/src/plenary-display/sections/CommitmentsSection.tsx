import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Variants } from 'framer-motion';
import type { Combined3, Combined3Item } from '../types';

interface Props {
  combined3A: Combined3 | null;
  combined3B: Combined3 | null;
  loading: boolean;
  sessionAId: string;
  sessionBId: string;
}

const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as [number, number, number, number];  /* matches --rs-motion-enter-ease */

const container: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.07, delayChildren: 0.08 } },
};

const fadeUp: Variants = {
  hidden: { opacity: 0, y: 18 },
  show:  { opacity: 1, y: 0, transition: { duration: 0.55, ease: EASE_OUT_EXPO } },
};

const expandVariants: Variants = {
  hidden: { height: 0, opacity: 0 },
  show:   { height: 'auto', opacity: 1, transition: { duration: 0.35, ease: EASE_OUT_EXPO } },
  exit:   { height: 0, opacity: 0, transition: { duration: 0.22, ease: 'easeIn' } },
};

function SourceRoomBadge({ source, labelA, labelB }: { source: Combined3Item['source_room']; labelA: string; labelB: string }) {
  const label =
    source === 'both'
      ? 'Both rooms'
      : source === 'A'
        ? `From ${labelA}`
        : `From ${labelB}`;
  const cls = source === 'A' ? 'pd-source-badge--a' : source === 'B' ? 'pd-source-badge--b' : 'pd-source-badge--both';
  return <span className={`pd-source-badge ${cls}`}>{label}</span>;
}

function CommitmentCard({ item, index, labelA, labelB }: { item: Combined3Item; index: number; labelA: string; labelB: string }) {
  const [expanded, setExpanded] = useState(false);
  const hasRefined = !!item.refined_label && item.refined_label !== item.description;

  return (
    <div className={`pd-commitment-item ${expanded ? 'pd-commitment-item--open' : ''}`} role="article">
      <button
        className="pd-commitment-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        aria-controls={`commitment-detail-${item.ref_id_or_label}`}
      >
        <span className="pd-commitment-n" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        <span className="pd-commitment-desc">
          {item.refined_label ?? item.description}
        </span>
        <span className="pd-commitment-toggle" aria-hidden="true">{expanded ? '−' : '+'}</span>
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            id={`commitment-detail-${item.ref_id_or_label}`}
            className="pd-commitment-detail"
            variants={expandVariants}
            initial="hidden"
            animate="show"
            exit="exit"
          >
            {hasRefined && (
              <p className="pd-commitment-original">
                <span className="pd-commitment-original-label">Original framing:</span>{' '}
                {item.description}
              </p>
            )}
            <SourceRoomBadge source={item.source_room} labelA={labelA} labelB={labelB} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function RoomColumn({
  room,
  combined,
  loading,
  label,
  labelA,
  labelB,
}: {
  room: 'A' | 'B';
  combined: Combined3 | null;
  loading: boolean;
  label: string;
  labelA: string;
  labelB: string;
}) {
  const colorVar = room === 'A' ? 'var(--pd-a)' : 'var(--pd-b)';
  const isAutoSynth = combined?.endorsement_source === 'auto_synth';

  return (
    <div className="pd-commitments-col">
      <div className="pd-commitments-col-header">
        <div className="pd-commitments-col-dot" style={{ background: colorVar }} aria-hidden="true" />
        <span className="pd-commitments-col-label">{label}</span>
        {isAutoSynth && (
          <span className="pd-auto-synth-pill" role="note" aria-label="Auto-synthesised — room did not formally endorse">
            Auto-synth
          </span>
        )}
      </div>

      {loading && (
        <div className="pd-loading" style={{ height: 120, justifyContent: 'flex-start', paddingTop: 16 }}>
          <div className="pd-loading-pulse" />
        </div>
      )}

      {!loading && !combined && (
        <p className="pd-empty">{label} commitments not yet available.</p>
      )}

      {!loading && combined && combined.items.length === 0 && (
        <p className="pd-empty">No commitments recorded for {label}.</p>
      )}

      {!loading && combined && combined.items.map((item, i) => (
        <motion.div key={i} variants={fadeUp}>
          <CommitmentCard item={item} index={i} labelA={labelA} labelB={labelB} />
        </motion.div>
      ))}
    </div>
  );
}

export function CommitmentsSection({ combined3A, combined3B, loading, sessionAId, sessionBId }: Props) {
  const anyAutoSynth =
    combined3A?.endorsement_source === 'auto_synth' ||
    combined3B?.endorsement_source === 'auto_synth';

  const totalA = combined3A?.items.length ?? 0;
  const totalB = combined3B?.items.length ?? 0;
  const labelA = sessionAId || 'Position A';
  const labelB = sessionBId || 'Position B';

  return (
    <section className="pd-section pd-commitments" aria-label="The 6 commitments">
      <div className="pd-commitments-bg" aria-hidden="true">
        <div className="pd-commitments-bg-orb-a" />
        <div className="pd-commitments-bg-orb-b" />
      </div>

      <motion.div
        className="pd-commitments-layout"
        variants={container}
        initial="hidden"
        animate="show"
      >
        <motion.div variants={fadeUp} className="pd-commitments-header">
          <div className="pd-commitments-eyebrow">Step 3 of 5</div>
          <h2 className="pd-commitments-title">
            The {totalA + totalB > 0 ? totalA + totalB : 6} Commitments
          </h2>
          <p className="pd-commitments-sub">
            Each room's negotiating agent (Soren in {labelA}, Astrid in {labelB}) drove a 6 → 3 commit
            from the union of both breakouts' final artefacts.
            Click any commitment to see where it came from.
          </p>
          {anyAutoSynth && (
            <div className="pd-auto-synth-bar" role="note">
              <div className="pd-auto-synth-bar-icon" aria-hidden="true" />
              <span>
                One or both rooms used the skip path — commitments were produced
                deterministically, not through a room exchange. Mira will note this.
              </span>
            </div>
          )}
        </motion.div>

        <div className="pd-commitments-grid">
          <RoomColumn room="A" combined={combined3A} loading={loading} label={labelA} labelA={labelA} labelB={labelB} />
          <div className="pd-commitments-divider" aria-hidden="true" />
          <RoomColumn room="B" combined={combined3B} loading={loading} label={labelB} labelA={labelA} labelB={labelB} />
        </div>
      </motion.div>
    </section>
  );
}
