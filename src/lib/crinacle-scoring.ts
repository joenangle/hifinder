/**
 * Crinacle Expert Data Scoring System
 *
 * Converts Crinacle's letter grades (S+, S, S-, A+, A, A-, B+, B, B-, C+, C, C-, D+, D, D-, F)
 * to numeric scores and calculates weighted expert scores for recommendations.
 *
 * Weighting: 30% Rank + 30% Tone + 20% Tech + 20% Value
 */

/**
 * Convert Crinacle letter grade to numeric score (0-10 scale)
 *
 * @param grade - Letter grade (e.g., "S+", "A-", "B+", etc.)
 * @returns Numeric score from 0-10, or 5.0 (C grade) as default
 *
 * Grade Scale:
 * - S+ = 10.0 (Supreme Plus - Best possible)
 * - S  = 9.5  (Supreme)
 * - S- = 9.0  (Supreme Minus)
 * - A+ = 8.5  (Excellent Plus)
 * - A  = 8.0  (Excellent)
 * - A- = 7.5  (Excellent Minus)
 * - B+ = 7.0  (Good Plus)
 * - B  = 6.5  (Good)
 * - B- = 6.0  (Good Minus)
 * - C+ = 5.5  (Average Plus)
 * - C  = 5.0  (Average)
 * - C- = 4.5  (Average Minus)
 * - D+ = 4.0  (Below Average Plus)
 * - D  = 3.5  (Below Average)
 * - D- = 3.0  (Below Average Minus)
 * - F  = 0    (Fail)
 */
export function gradeToNumeric(grade?: string | null): number {
  if (!grade) return 5.0; // Default to C (average) if missing

  // Normalize grade string (trim whitespace, convert to uppercase)
  const normalized = grade.trim().toUpperCase();

  // Grade mapping table
  const gradeMap: Record<string, number> = {
    'S+': 10.0,
    'S': 9.5,
    'S-': 9.0,
    'A+': 8.5,
    'A': 8.0,
    'A-': 7.5,
    'B+': 7.0,
    'B': 6.5,
    'B-': 6.0,
    'C+': 5.5,
    'C': 5.0,
    'C-': 4.5,
    'D+': 4.0,
    'D': 3.5,
    'D-': 3.0,
    'F': 0,
  };

  return gradeMap[normalized] ?? 5.0; // Default to C if grade not recognized
}

import type { ScoringComponent } from '@/types/audio'

export type { ScoringComponent } from '@/types/audio'

/**
 * Calculate comprehensive expert score using Crinacle data
 *
 * Weighting Formula (30/30/20/20):
 * - 30% Rank  (overall quality assessment)
 * - 30% Tone  (tuning quality - equal to rank!)
 * - 20% Tech  (technical performance)
 * - 20% Value (value rating)
 *
 * @param component - Component with Crinacle expert data
 * @returns Expert score from 0-10
 *
 * Examples:
 * - Hifiman Susvara (S/S/S/1): 8.37
 * - 7Hz Timeless (A/A/A/3): 8.40
 * - Sennheiser HD600 (A-/S-/B+/2): 7.68
 * - Moondrop Chu (B/A+/C+/3): 7.60
 */
/** Midpoint of Crinacle's 0–3 value scale; the equivalent of a C grade. */
const NEUTRAL_VALUE_RATING = 1.5;

export function calculateExpertScore(
  component: ScoringComponent,
  overrides?: { tone?: number; rank?: number },
): number {
  // Convert letter grades to 0-10 numeric scores. Overrides (v3.6) replace a
  // slot with an already-numeric value, e.g. the blended measured tone.
  const rankScore = overrides?.rank ?? gradeToNumeric(component.crin_rank);
  const toneScore = overrides?.tone ?? gradeToNumeric(component.crin_tone);
  const techScore = gradeToNumeric(component.crin_tech);

  // Scale value rating (0-3) to 0-10 range
  // Value 0 = 0 pts, Value 1 = 3.33 pts, Value 2 = 6.67 pts, Value 3 = 10 pts
  //
  // A missing rating defaults to the neutral midpoint (1.5 → 5.0), matching
  // gradeToNumeric's C default. Defaulting it to 0 treated "not rated" as
  // "worst possible value", which combined with the confidence multiplier to
  // penalise ungraded components twice.
  const valueScore = ((component.crin_value ?? NEUTRAL_VALUE_RATING) / 3) * 10;

  // Apply 30/30/20/20 weighting
  const expertScore =
    rankScore * 0.30 +  // 30% overall quality assessment
    toneScore * 0.30 +  // 30% tuning quality (equal to rank)
    techScore * 0.20 +  // 20% technical performance
    valueScore * 0.20;  // 20% value proposition

  return expertScore;
}

/**
 * Convert SINAD measurement (dB) to a 0-10 quality score
 *
 * SINAD range in practice: ~60 dB (poor) to ~125 dB (state of the art)
 * Uses a slightly compressed scale so mid-range DACs/amps still score reasonably.
 *
 * Reference points:
 * - 60 dB  → 3.0 (poor, audible distortion)
 * - 80 dB  → 4.9 (mediocre)
 * - 98 dB  → 6.6 (good, exceeds 16-bit CD)
 * - 110 dB → 7.7 (very good)
 * - 120 dB → 8.6 (excellent)
 * - 130 dB → 9.5 (state of the art)
 */
export function sinadToScore(sinad: number | null | undefined): number {
  if (sinad == null) return 5.0; // Default C grade
  const clamped = Math.max(60, Math.min(130, sinad));
  return 3.0 + ((clamped - 60) / 70) * 6.5;
}

/**
 * Calculate expert confidence multiplier based on data completeness
 *
 * @param component - Component to evaluate
 * @returns Confidence multiplier from 0-1
 *
 * Scoring:
 * - All 4 fields present: 1.0 (full confidence)
 * - 3 fields present: 0.9
 * - 2 fields present: 0.75
 * - 1 field present: 0.5
 * - No fields: 0
 */
export function calculateExpertConfidence(component: ScoringComponent): number {
  const fieldsPresent = [
    component.crin_rank,
    component.crin_tone,
    component.crin_tech,
    component.crin_value !== null && component.crin_value !== undefined,
  ].filter(Boolean).length;

  const confidenceMap: Record<number, number> = {
    4: 1.0,   // All fields - full confidence
    3: 0.9,   // Most fields - high confidence
    2: 0.75,  // Half fields - moderate confidence
    1: 0.5,   // One field - low confidence
    0: 0,     // No data - no confidence
  };

  return confidenceMap[fieldsPresent] ?? 0;
}

// ─── Measured tuning blend (v3.6) ───────────────────────────────────────────
// Spec: docs/superpowers/specs/2026-12-04-fr-tone-blend-design.md §5.

/** Per-category FR wiring, from src/lib/fr-scoring.model.json (written by `npm run fr:gate`). */
export interface FrCategoryConfig {
  /** Share of the tone slot taken by the measured score; 0 = off (exact v3.5 behavior). */
  blendWeight: number;
  /** FR-only products also use the FR score in the rank slot (gate: ρ vs rank ≥ 0.5). */
  substituteRank: boolean;
}

export const FR_OFF: FrCategoryConfig = { blendWeight: 0, substituteRank: false };

/**
 * The tone slot's 0–10 value from Crinacle's tone grade and the measured score.
 * The tone slot is 30% of the expert score, so this is where the blend lands.
 */
export function blendTone(
  crinTone: string | null | undefined,
  frTone: number | null | undefined,
  weight: number,
): number {
  // No measurement, or blend off: exactly the Crinacle-only value (v3.5).
  if (frTone == null || weight === 0) return gradeToNumeric(crinTone);
  // No tone grade: the measurement alone, not diluted by gradeToNumeric's neutral 5.0.
  if (!crinTone) return frTone;
  return weight * frTone + (1 - weight) * gradeToNumeric(crinTone);
}

/**
 * Expert score for a headphone/IEM. With `FR_OFF` it is exactly the v3.5 route
 * math. Confidence keeps counting Crinacle fields only (spec §5b); FR-only
 * products take their own branch with no confidence factor (§5c).
 */
export function computeHeadphoneExpertScore(
  c: ScoringComponent,
  cfg: FrCategoryConfig,
  m: { noExpertData: number; frOnly: number },
): { expertScore: number; hasThinExpertData: boolean; frOnly: boolean } {
  const confidence = calculateExpertConfidence(c);
  const fr = cfg.blendWeight > 0 && c.fr_tone_score != null ? c.fr_tone_score : null;

  if (confidence > 0) {
    const tone = fr === null ? undefined : blendTone(c.crin_tone, fr, cfg.blendWeight);
    return {
      expertScore: calculateExpertScore(c, { tone }) * confidence,
      hasThinExpertData: confidence < 0.75,
      frOnly: false,
    };
  }
  if (fr !== null) {
    const substituted = calculateExpertScore(c, { tone: fr, rank: cfg.substituteRank ? fr : undefined });
    return { expertScore: substituted * m.frOnly, hasThinExpertData: true, frOnly: true };
  }
  return { expertScore: calculateExpertScore(c) * m.noExpertData, hasThinExpertData: true, frOnly: false };
}
