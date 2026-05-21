import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type { Variants } from 'framer-motion';
import type { PlenaryInput, PlenaryInputAgreedItem, PlenaryInputOnlyItem } from '../types';

interface Props {
  plenaryInput: PlenaryInput | null;
  loading: boolean;
  sessionAId: string;
  sessionBId: string;
}

const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as [number, number, number, number];  /* matches --rs-motion-enter-ease */

const container: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.06, delayChildren: 0.08 } },
};

const fadeUp: Variants = {
  hidden: { opacity: 0, y: 16 },
  show:  { opacity: 1, y: 0, transition: { duration: 0.55, ease: EASE_OUT_EXPO } },
};

const expandVariants: Variants = {
  hidden: { height: 0, opacity: 0 },
  show:   { height: 'auto', opacity: 1, transition: { duration: 0.32, ease: EASE_OUT_EXPO } },
  exit:   { height: 0, opacity: 0, transition: { duration: 0.22, ease: 'easeIn' } },
};

function AgreedCard({ item, index, labelA, labelB }: { item: PlenaryInputAgreedItem; index: number; labelA: string; labelB: string }) {
  const [expanded, setExpanded] = useState(false);
  const showRoomFraming =
    item.room_a_description !== item.description ||
    item.room_b_description !== item.description;

  return (
    <div className={`pd-agreed-item ${expanded ? 'pd-agreed-item--open' : ''}`} role="article">
      <button
        className="pd-agreed-header"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        aria-controls={`agreed-detail-${index}`}
      >
        <span className="pd-agreed-icon" aria-hidden="true">◈</span>
        <span className="pd-agreed-desc">{item.description}</span>
        {showRoomFraming && (
          <span className="pd-agreed-toggle" aria-hidden="true">{expanded ? '−' : '+'}</span>
        )}
      </button>
      <AnimatePresence initial={false}>
        {expanded && showRoomFraming && (
          <motion.div
            id={`agreed-detail-${index}`}
            className="pd-agreed-detail"
            variants={expandVariants}
            initial="hidden"
            animate="show"
            exit="exit"
          >
            {item.room_a_description !== item.description && (
              <div className="pd-agreed-room-framing pd-agreed-room-framing--a">
                <span className="pd-agreed-room-label">{labelA} framing</span>
                <p>{item.room_a_description}</p>
              </div>
            )}
            {item.room_b_description !== item.description && (
              <div className="pd-agreed-room-framing pd-agreed-room-framing--b">
                <span className="pd-agreed-room-label">{labelB} framing</span>
                <p>{item.room_b_description}</p>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function OnlyCard({ item, room, index }: { item: PlenaryInputOnlyItem; room: 'A' | 'B'; index: number }) {
  return (
    <div className={`pd-only-item pd-only-item--${room.toLowerCase()}`} role="article">
      <span className="pd-only-item-desc">{item.description}</span>
    </div>
  );
}

export function CombinedSection({ plenaryInput, loading, sessionAId, sessionBId }: Props) {
  // The room labels are simply the session IDs the facilitator typed on landing
  // (e.g. "Meet-20" / "Meet-21"). The categoriser keys remain room_a_only /
  // room_b_only as the stable contract.
  const labelA = sessionAId || 'Position A';
  const labelB = sessionBId || 'Position B';
  if (loading) {
    return (
      <section className="pd-section pd-combined" aria-label="Combined view — Mira's source of truth">
        <div className="pd-loading">
          <div className="pd-loading-pulse" />
          <span>Loading plenary input…</span>
        </div>
      </section>
    );
  }

  if (!plenaryInput) {
    return (
      <section className="pd-section pd-combined" aria-label="Combined view — Mira's source of truth">
        <div className="pd-combined-bg" aria-hidden="true">
          <div className="pd-combined-bg-orb-a" />
          <div className="pd-combined-bg-orb-b" />
        </div>
        <div className="pd-combined-empty-wrap">
          <div className="pd-combined-eyebrow">Step 5 of 5 · Mira's Source of Truth</div>
          <h2 className="pd-combined-title">What the Rooms Said — Together</h2>
          <p className="pd-empty" style={{ marginTop: 24 }}>
            Plenary input not yet produced. Both rooms must commit their combined-3 first.
          </p>
        </div>
      </section>
    );
  }

  const agreedCount = plenaryInput.agreed.length;
  const aOnlyCount  = plenaryInput.room_a_only.length;
  const bOnlyCount  = plenaryInput.room_b_only.length;
  const totalItems  = agreedCount + aOnlyCount + bOnlyCount;

  return (
    <section className="pd-section pd-combined" aria-label="Combined view — Mira's source of truth">
      <div className="pd-combined-bg" aria-hidden="true">
        <div className="pd-combined-bg-orb-a" />
        <div className="pd-combined-bg-orb-b" />
      </div>

      <motion.div
        className="pd-combined-layout"
        variants={container}
        initial="hidden"
        animate="show"
      >
        {/* Header */}
        <motion.div variants={fadeUp} className="pd-combined-header">
          <div className="pd-combined-eyebrow">Step 5 of 5 · Mira's Source of Truth</div>
          <h2 className="pd-combined-title">What the Rooms Said — Together</h2>
          {totalItems > 0 && (
            <div className="pd-combined-stat-row" aria-label="Distribution summary">
              {agreedCount > 0 && (
                <span className="pd-combined-stat pd-combined-stat--agreed">
                  <span className="pd-combined-stat-n">{agreedCount}</span>
                  <span className="pd-combined-stat-label">agreed</span>
                </span>
              )}
              {aOnlyCount > 0 && (
                <span className="pd-combined-stat pd-combined-stat--a">
                  <span className="pd-combined-stat-n">{aOnlyCount}</span>
                  <span className="pd-combined-stat-label">{labelA} only</span>
                </span>
              )}
              {bOnlyCount > 0 && (
                <span className="pd-combined-stat pd-combined-stat--b">
                  <span className="pd-combined-stat-n">{bOnlyCount}</span>
                  <span className="pd-combined-stat-label">{labelB} only</span>
                </span>
              )}
            </div>
          )}
          {plenaryInput.any_room_auto_synth && (
            <motion.div variants={fadeUp} className="pd-auto-synth-bar" role="note" style={{ marginTop: 16, maxWidth: 640 }}>
              <div className="pd-auto-synth-bar-icon" aria-hidden="true" />
              <span>
                {plenaryInput.auto_synth_rooms
                  .map((r) => (r === 'A' ? labelA : labelB))
                  .join(' and ')}{' '}
                used the skip path — those commitments were auto-synthesised.
                Mira will caveat this in plenary.
              </span>
            </motion.div>
          )}
        </motion.div>

        {/* Three-bucket layout */}
        <motion.div variants={fadeUp} className="pd-buckets" aria-label="Overlap and divergence between rooms">

          {/* Position-A room only */}
          <div className="pd-bucket pd-bucket--a" aria-label={`${labelA} distinct commitments`}>
            <div className="pd-bucket-header">
              <span className="pd-bucket-dot" aria-hidden="true" />
              <span className="pd-bucket-title">{labelA} only</span>
              <span className="pd-bucket-count" aria-label={`${aOnlyCount} items`}>{aOnlyCount}</span>
            </div>
            <div className="pd-bucket-body">
              {aOnlyCount === 0 ? (
                <p className="pd-empty pd-empty--inline">Nothing exclusive to {labelA}.</p>
              ) : (
                plenaryInput.room_a_only.map((item, i) => (
                  <OnlyCard key={i} item={item} room="A" index={i} />
                ))
              )}
            </div>
          </div>

          {/* Center: agreed */}
          <div className="pd-bucket pd-bucket--agreed" aria-label="Items both rooms agreed on">
            <div className="pd-bucket-header pd-bucket-header--agreed">
              <span className="pd-bucket-agreed-icon" aria-hidden="true">◈</span>
              <span className="pd-bucket-title">Both rooms</span>
              <span className="pd-bucket-count" aria-label={`${agreedCount} items`}>{agreedCount}</span>
            </div>
            <div className="pd-bucket-body">
              {agreedCount === 0 ? (
                <div className="pd-bucket-empty-agreed">
                  <p>The rooms diverged completely on their commitments.</p>
                  <p className="pd-bucket-empty-agreed-sub">
                    No overlapping items were found at the similarity threshold used by the categoriser.
                  </p>
                </div>
              ) : (
                plenaryInput.agreed.map((item, i) => (
                  <AgreedCard key={i} item={item} index={i} labelA={labelA} labelB={labelB} />
                ))
              )}
            </div>
          </div>

          {/* Position-B room only */}
          <div className="pd-bucket pd-bucket--b" aria-label={`${labelB} distinct commitments`}>
            <div className="pd-bucket-header">
              <span className="pd-bucket-dot" aria-hidden="true" />
              <span className="pd-bucket-title">{labelB} only</span>
              <span className="pd-bucket-count" aria-label={`${bOnlyCount} items`}>{bOnlyCount}</span>
            </div>
            <div className="pd-bucket-body">
              {bOnlyCount === 0 ? (
                <p className="pd-empty pd-empty--inline">Nothing exclusive to {labelB}.</p>
              ) : (
                plenaryInput.room_b_only.map((item, i) => (
                  <OnlyCard key={i} item={item} room="B" index={i} />
                ))
              )}
            </div>
          </div>
        </motion.div>

        {/* Footer note */}
        <motion.p variants={fadeUp} className="pd-combined-footer-note">
          This is exactly what Mira reads from. She presents agreed items as shared
          conclusions, {labelA}-only items as {labelA}'s distinct contribution, and {labelB}-only
          items as {labelB}'s distinct contribution. She will not manufacture overlap or push
          the plenary toward ideas neither room produced.
        </motion.p>
      </motion.div>
    </section>
  );
}
