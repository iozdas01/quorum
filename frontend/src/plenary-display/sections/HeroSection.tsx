import { motion } from 'framer-motion';
import type { Variants } from 'framer-motion';
import type { SectionId } from '../types';

interface Props {
  sessionAId: string;
  sessionBId: string;
  breakoutLabel: string;
  onNavigate: (idx: number) => void;
  sections: { id: SectionId; label: string }[];
}

const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as [number, number, number, number];  /* matches --rs-motion-enter-ease */

const container: Variants = {
  hidden: {},
  show: {
    transition: { staggerChildren: 0.09, delayChildren: 0.15 },
  },
};

const fadeUp: Variants = {
  hidden: { opacity: 0, y: 32 },
  show:  { opacity: 1, y: 0, transition: { duration: 0.7, ease: EASE_OUT_EXPO } },
};

const journeySteps = [
  { n: '01', label: 'Two breakout rooms run in parallel' },
  { n: '02', label: 'Each room produces a final artefact' },
  { n: '03', label: 'Soren & Astrid drive the 6 → 3 commit' },
  { n: '04', label: 'Categoriser maps overlap & divergence' },
  { n: '05', label: 'Mira presents to the reconvened plenary' },
];

const sectionIcons: Record<string, string> = {
  'room-a': '◀',
  'room-b': '▶',
  'commitments': '→',
  'combined': '◈',
};

export function HeroSection({ sessionAId, sessionBId, breakoutLabel, onNavigate, sections }: Props) {
  return (
    <section className="pd-section pd-hero" aria-label="Overview">
      {/* Quorum wordmark — top-left corner */}
      <div className="pd-brand" aria-label="Quorum">
        <span className="pd-brand-mark" aria-hidden="true">◆</span>
        <span className="pd-brand-wordmark">Quorum</span>
      </div>

      {/* Multi-layer atmospheric background */}
      <div className="pd-hero-bg" aria-hidden="true">
        <div className="pd-hero-orb pd-hero-orb-1" />
        <div className="pd-hero-orb pd-hero-orb-2" />
        <div className="pd-hero-orb pd-hero-orb-3" />
        <div className="pd-hero-grid-lines" />
      </div>

      <motion.div
        className="pd-hero-content"
        variants={container}
        initial="hidden"
        animate="show"
      >
        <motion.p variants={fadeUp} className="pd-hero-eyebrow">
          <span className="pd-hero-eyebrow-dot" aria-hidden="true" />
          Real-time conversation intelligence
          <span className="pd-hero-eyebrow-sep" aria-hidden="true" />
          Paired-room session
        </motion.p>

        <motion.h1 variants={fadeUp} className="pd-hero-title">
          <em>{breakoutLabel}</em>
        </motion.h1>

        <motion.p variants={fadeUp} className="pd-hero-sub">
          Two rooms. Sixty minutes of live conversation. One cross-room synthesis.
          This is what the intelligence surface captured.
        </motion.p>

        {/* Journey strip — refined horizontal timeline */}
        <motion.div variants={fadeUp} className="pd-journey" role="list" aria-label="Session journey">
          {journeySteps.map((step, i) => (
            <div key={i} className="pd-journey-step" role="listitem">
              <div className="pd-journey-step-n" aria-hidden="true">{step.n}</div>
              <div className="pd-journey-step-label">{step.label}</div>
              {i < journeySteps.length - 1 && (
                <div className="pd-journey-connector" aria-hidden="true" />
              )}
            </div>
          ))}
        </motion.div>

        {/* Section navigation cards */}
        <motion.nav
          variants={fadeUp}
          className="pd-hero-nav-grid"
          aria-label="Jump to section"
        >
          {sections.slice(1).map((sec, i) => (
            <button
              key={sec.id}
              className="pd-hero-nav-card"
              onClick={() => onNavigate(i + 1)}
              aria-label={`Go to ${sec.label}`}
            >
              <span className="pd-hero-nav-card-icon" aria-hidden="true">
                {sectionIcons[sec.id] ?? String(i + 1).padStart(2, '0')}
              </span>
              <span className="pd-hero-nav-card-label">{sec.label}</span>
              <span className="pd-hero-nav-card-arrow" aria-hidden="true">→</span>
            </button>
          ))}
        </motion.nav>

        {/* Session pair — subtle metadata at bottom of content */}
        <motion.div variants={fadeUp} className="pd-hero-sessions">
          <div className="pd-hero-session pd-hero-session-a">
            <span className="pd-hero-session-dot" aria-hidden="true" />
            <span className="pd-hero-session-label">Soren</span>
            <span className="pd-hero-session-id">{sessionAId}</span>
          </div>
          <div className="pd-hero-sessions-divider" aria-hidden="true" />
          <div className="pd-hero-session pd-hero-session-b">
            <span className="pd-hero-session-dot" aria-hidden="true" />
            <span className="pd-hero-session-label">Astrid</span>
            <span className="pd-hero-session-id">{sessionBId}</span>
          </div>
        </motion.div>
      </motion.div>

      <div className="pd-hero-nav-hint" aria-label="Navigation hint">
        <kbd aria-hidden="true">→</kbd>
        <span>navigate sections</span>
      </div>
    </section>
  );
}
