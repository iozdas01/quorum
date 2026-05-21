import { useState, useEffect, useCallback } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import './plenary-display.css';
import { usePlenaryData } from './usePlenaryData';
import type { SectionId, FinalOutput, Combined3, PlenaryInput } from './types';
import { HeroSection } from './sections/HeroSection';
import { RoomSection } from './sections/RoomSection';
import { CommitmentsSection } from './sections/CommitmentsSection';
import { CombinedSection } from './sections/CombinedSection';

function buildSections(sessionAId: string, sessionBId: string): { id: SectionId; label: string }[] {
  return [
    { id: 'hero',        label: 'Overview' },
    { id: 'room-a',      label: sessionAId || 'Meet-20' },
    { id: 'room-b',      label: sessionBId || 'Meet-21' },
    { id: 'commitments', label: 'Commitments' },
    { id: 'combined',    label: 'Plenary Input' },
  ];
}

// Direction of the slide transition — +1 = forward, -1 = back
type Dir = 1 | -1;

const slideVariants = {
  enter: (dir: Dir) => ({
    x: dir > 0 ? '100%' : '-100%',
    opacity: 0,
  }),
  center: {
    x: 0,
    opacity: 1,
  },
  exit: (dir: Dir) => ({
    x: dir > 0 ? '-60%' : '60%',
    opacity: 0,
    scale: 0.98,
  }),
};

interface Props {
  // Pair: e.g. "Room-1Test1__Room-2Test1". If not provided via URL, defaults
  // to the first two sessions found. PlenaryDisplay doesn't resolve this —
  // App.tsx hands it in.
  sessionAId: string;
  sessionBId: string;
}

export function PlenaryDisplay({ sessionAId, sessionBId }: Props) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [dir, setDir] = useState<Dir>(1);
  const data = usePlenaryData(sessionAId, sessionBId);
  const sections = buildSections(sessionAId, sessionBId);

  const navigate = useCallback((idx: number) => {
    const clamped = Math.max(0, Math.min(sections.length - 1, idx));
    setDir(clamped > activeIdx ? 1 : -1);
    setActiveIdx(clamped);
  }, [activeIdx, sections.length]);

  // Keyboard navigation — arrow keys, only in plenary-display mode
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        navigate(activeIdx + 1);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        navigate(activeIdx - 1);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activeIdx, navigate]);

  const activeId = sections[activeIdx]!.id;

  return (
    <div className="pd-root">
      <div className="pd-viewport">
        <AnimatePresence custom={dir} mode="popLayout">
          <motion.div
            key={activeId}
            custom={dir}
            variants={slideVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ duration: 0.55, ease: 'easeInOut' }}
            style={{ position: 'absolute', inset: 0 }}
          >
            {activeId === 'hero' && (
              <HeroSection
                sessionAId={sessionAId}
                sessionBId={sessionBId}
                breakoutLabel="AI-Powered Workforce — Activating 80k People"
                onNavigate={navigate}
                sections={sections}
              />
            )}
            {activeId === 'room-a' && (
              <RoomSection
                room="A"
                sessionId={sessionAId}
                finalOutput={data.finalA}
                loading={data.loading}
              />
            )}
            {activeId === 'room-b' && (
              <RoomSection
                room="B"
                sessionId={sessionBId}
                finalOutput={data.finalB}
                loading={data.loading}
              />
            )}
            {activeId === 'commitments' && (
              <CommitmentsSection
                combined3A={data.combined3A}
                combined3B={data.combined3B}
                loading={data.loading}
                sessionAId={sessionAId}
                sessionBId={sessionBId}
              />
            )}
            {activeId === 'combined' && (
              <CombinedSection
                plenaryInput={data.plenaryInput}
                loading={data.loading}
                sessionAId={sessionAId}
                sessionBId={sessionBId}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Side nav chips */}
      <nav className="pd-nav" aria-label="Section navigation">
        {sections.map((sec, i) => (
          <button
            key={sec.id}
            className={`pd-nav-chip ${i === activeIdx ? 'active' : ''}`}
            onClick={() => navigate(i)}
            aria-label={sec.label}
            aria-current={i === activeIdx ? 'true' : undefined}
          >
            <span className="pd-nav-chip-label">{sec.label}</span>
          </button>
        ))}
      </nav>

      {/* Bottom keyboard hint */}
      <div className="pd-bottom-hint" aria-hidden="true">
        <kbd>←</kbd>
        <span>navigate</span>
        <kbd>→</kbd>
      </div>

      {/* Non-blocking error overlay */}
      {data.errors.length > 0 && (
        <div className="pd-errors" style={{ position: 'fixed', bottom: 48, right: 16, zIndex: 200, maxWidth: 360 }}>
          {data.errors.map((e, i) => (
            <div key={i} className="pd-error-item">{e}</div>
          ))}
        </div>
      )}
    </div>
  );
}
