import { useState, useEffect } from 'react';
import type { FinalOutput, Combined3, PlenaryInput } from './types';

export interface PlenaryDataResult {
  finalA: FinalOutput | null;
  finalB: FinalOutput | null;
  combined3A: Combined3 | null;
  combined3B: Combined3 | null;
  plenaryInput: PlenaryInput | null;
  loading: boolean;
  // Per-resource error strings — caller decides how to render gaps
  errors: string[];
}

async function tryFetch<T>(url: string): Promise<{ data: T | null; error: string | null }> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      return { data: null, error: body.error ?? `HTTP ${res.status} for ${url}` };
    }
    return { data: (await res.json()) as T, error: null };
  } catch (e) {
    return { data: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export function usePlenaryData(sessionAId: string, sessionBId: string): PlenaryDataResult {
  const [result, setResult] = useState<PlenaryDataResult>({
    finalA: null, finalB: null,
    combined3A: null, combined3B: null,
    plenaryInput: null,
    loading: true,
    errors: [],
  });

  useEffect(() => {
    if (!sessionAId || !sessionBId) return;

    void (async () => {
      const [rFinalA, rFinalB, rC3A, rC3B, rPlenary] = await Promise.all([
        tryFetch<FinalOutput>(`/api/session/${encodeURIComponent(sessionAId)}/final`),
        tryFetch<FinalOutput>(`/api/session/${encodeURIComponent(sessionBId)}/final`),
        tryFetch<Combined3>(`/api/session/${encodeURIComponent(sessionAId)}/combined-3`),
        tryFetch<Combined3>(`/api/session/${encodeURIComponent(sessionBId)}/combined-3`),
        tryFetch<PlenaryInput>(`/api/plenary-input?a=${encodeURIComponent(sessionAId)}&b=${encodeURIComponent(sessionBId)}`),
      ]);

      const errors: string[] = [];
      if (rFinalA.error) errors.push(`${sessionAId} final output: ${rFinalA.error}`);
      if (rFinalB.error) errors.push(`${sessionBId} final output: ${rFinalB.error}`);
      if (rC3A.error) errors.push(`${sessionAId} commitments: ${rC3A.error}`);
      if (rC3B.error) errors.push(`${sessionBId} commitments: ${rC3B.error}`);
      if (rPlenary.error) errors.push(`Plenary input: ${rPlenary.error}`);

      // Ensure combined3 items are routed to the correct room label.
      // The combined3 carries room: 'A' | 'B'; we trust it over position.
      const c3FromA = rC3A.data ?? rC3B.data
        ? (rC3A.data?.room === 'A' ? rC3A.data : rC3B.data?.room === 'A' ? rC3B.data : rC3A.data)
        : null;
      const c3FromB = rC3A.data ?? rC3B.data
        ? (rC3B.data?.room === 'B' ? rC3B.data : rC3A.data?.room === 'B' ? rC3A.data : rC3B.data)
        : null;

      setResult({
        finalA: rFinalA.data,
        finalB: rFinalB.data,
        combined3A: c3FromA,
        combined3B: c3FromB,
        plenaryInput: rPlenary.data,
        loading: false,
        errors,
      });
    })();
  }, [sessionAId, sessionBId]);

  return result;
}
