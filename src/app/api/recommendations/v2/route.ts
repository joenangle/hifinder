import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import {
  assessAmplificationFromImpedance,
  calculateAmpAdequacy,
  pickHardestToDrive,
  type AmplificationTarget,
} from "@/lib/audio-calculations";
import { calculateBudgetRange } from "@/lib/budget-ranges";
import {
  resolveAmplificationStrategy,
  type AmplificationStrategy,
} from "@/lib/amplification-strategy";
import {
  calculateExpertScore,
  calculateExpertConfidence,
  computeHeadphoneExpertScore,
  FR_OFF,
  sinadToScore,
  type FrCategoryConfig,
  type ScoringComponent,
} from "@/lib/crinacle-scoring";
import { FR_SOURCES } from "@/lib/fr/curve";
import type { FrModel } from "@/lib/fr-scoring";
import frModelJson from "@/lib/fr-scoring.model.json";
import { getCached, generateCacheKey } from "@/lib/cache-recommendations";

// Route handles dynamic query params; caching is managed by getCached() in cache-recommendations.ts
// (5-min TTL, busted via revalidateTag('recommendations') on admin changes)

// V3.5 scoring weights, bonuses, and thresholds. CLAUDE.md mirrors these —
// keep the two in sync when tuning.
//
// All four weighted terms are on a true 0–1 scale, so each weight is the real
// share of the final score. (Through v3.3 the signature term was capped at 0.5,
// making its effective weight 12.5% rather than the stated 25%.)
//
// v3.5 treats budget as a CEILING: the `value` term now rewards efficiency
// (cheaper = better) and `proximity` no longer penalizes being under budget.
// Through v3.4 both terms rewarded spending near the top of the budget, so
// their 0.20 combined weight biased results toward max-spend.
/** Per-category FR blend wiring from the fitted model (`npm run fr:gate -- --write`). */
const frModel = frModelJson as unknown as FrModel;
function frConfigFor(category: string | undefined): FrCategoryConfig {
  if (category !== "cans" && category !== "iems") return FR_OFF;
  const m = frModel.categories[category];
  return { blendWeight: m?.blendWeight ?? 0, substituteRank: m?.substituteRank ?? false };
}

/** The measurement database a stored score came from, as a link for the UI. */
function frSourceUrl(meta: unknown): string | null {
  const source = (meta as { source?: unknown } | null)?.source;
  return typeof source === "string" && source in FR_SOURCES
    ? FR_SOURCES[source as keyof typeof FR_SOURCES]
    : null;
}

export const SCORING_CONFIG = {
  weights: {
    expert: 0.55,
    signature: 0.25,
    value: 0.10,     // value-for-money (efficiency); see term #3 in scoring
    proximity: 0.10, // budget-ceiling; see term #4 in scoring
  },
  bonuses: {
    // An exact signature match (0.7) clears this on its own — the threshold
    // used to sit exactly at the exact-match value under a strict `>`, so the
    // bonus only fired when a detailed-signature match pushed it over.
    signatureMatchThreshold: 0.7,
    signatureMatch: 0.05,
    powerAdequacyMax: 0.05,
    liquidityPerListing: 0.005,
    liquidityCap: 0.03,
    trendDown: 0.02,
    trendUp: -0.01,
  },
  proximitySigma: 0.15,
  valueFloor: 0.5,
  /** Slope of the value-for-money term: valueScore = max(valueFloor, 1 − slope·price/budget).
   *  0.5 puts a full-budget pick at the floor (0.5) and a free one at 1.0. */
  valueEfficiencySlope: 0.5,
  signatureNeutralDefault: 0.5,
  expertDefault: 5.0,
  /** Discount applied to headphones with no expert grades at all. */
  noExpertDataMultiplier: 0.85,
  /** v3.6: headphones with no Crinacle grades but a measured tuning score
   *  (spec §5c). Between "no data" (0.85) and full confidence. */
  frOnlyMultiplier: 0.9,
  /** Discount applied to DACs/amps with no SINAD measurement. */
  noSinadMultiplier: 0.8,
  diversity: { maxPerBrand: 2 },
} as const;

/**
 * Hard cap on the component fetch. Well above the current catalogue (~711 rows
 * total) so it never binds in practice — it exists to make truncation
 * detectable rather than silent. Raise it alongside catalogue growth.
 */
const COMPONENT_FETCH_LIMIT = 5000;

// Enhanced component interface for recommendations
interface RecommendationComponent {
  id: string;
  name: string;
  brand: string;
  category: string;
  price_new?: number;
  price_used_min?: number;
  price_used_max?: number;
  budget_tier?: string;
  sound_signature?: string;
  use_cases?: string[];
  impedance?: number;
  sensitivity?: number;
  power_required_mw?: number;
  voltage_required_v?: number;
  needs_amp?: boolean;
  amazon_url?: string;
  why_recommended?: string;
  image_url?: string;
  // Expert analysis fields (Crinacle data)
  crin_signature?: string;
  crin_tone?: string;
  crin_tech?: string;
  expert_grade_numeric?: number;
  crin_comments?: string;
  driver_type?: string;
  fit?: string;
  crin_rank?: string; // Letter grade: S+, S, S-, A+, A, A-, B+, B, B-, C+, C, C-, D+, D, D-, F
  crin_value?: number;
  asr_sinad?: number;
  is_tws?: boolean;
  // Amp specific
  power_output?: string;
  // Used listings
  usedListingsCount?: number; // Number of active used listings
  // Computed fields
  avgPrice: number;
  synergyScore: number;
  compatibilityScore?: number;
  powerAdequacy?: number;
  /** False when powerAdequacy is a neutral placeholder rather than a real verdict. */
  powerMatchKnown?: boolean;
  /** True when the pairing was unverifiable *because* headphone sensitivity was
   * only an impedance estimate (vs. no data at all). Lets the UI say so. */
  powerMatchEstimated?: boolean;
  amplificationAssessment?: {
    difficulty:
      | "easy"
      | "moderate"
      | "demanding"
      | "very_demanding"
      | "unknown";
    explanation: string;
    estimatedSensitivity?: number;
  };
}

interface RecommendationRequest {
  budget: number;
  budgetRangeMin: number;
  budgetRangeMax: number;
  headphoneType: string;
  wantRecommendationsFor: {
    headphones: boolean;
    dac: boolean;
    amp: boolean;
    combo: boolean;
  };
  existingGear: {
    headphones: boolean;
    dac: boolean;
    amp: boolean;
    combo: boolean;
    specificModels: {
      headphones: string;
      dac: string;
      amp: string;
      combo: string;
    };
  };
  soundSignatures: string[]; // Array for multi-select support
  /** Catalogue IDs of headphones in the signed-in user's collection. */
  ownedHeadphoneIds: string[];
  driverType?: string;
}

// Convert letter grades to GPA-style 0-4.3 numeric for the response field
// `expert_grade_numeric`. This scale matches the DB column and the frontend's
// 3.3 threshold for the "Technical Champ" badge. The 0-10 scoring scale used
// internally for the 55% expert weight lives in `crinacle-scoring.ts` and is
// applied by `calculateExpertScore` — keep these scales separate.
function gradeToGpaScale(grade: string | null | undefined): number | null {
  if (!grade) return null;

  const gradeMap: Record<string, number> = {
    "S+": 4.3,
    S: 4.0,
    "S-": 3.7,
    "A+": 4.0,
    A: 3.7,
    "A-": 3.3,
    "B+": 3.0,
    B: 2.7,
    "B-": 2.3,
    "C+": 2.0,
    C: 1.7,
    "C-": 1.3,
    "D+": 1.0,
    D: 0.7,
    "D-": 0.3,
    F: 0,
  };

  const cleanGrade = grade.trim().toUpperCase();
  return gradeMap[cleanGrade] ?? null;
}

/**
 * Signature-match tiers, on a true 0–1 scale.
 *
 * These were previously capped at 0.5 while being multiplied by the 0.25
 * signature weight — so signature could contribute at most 12.5% of the final
 * score, half its documented weight, and a perfect match displayed to the user
 * as "50". The tiers keep their original relative spacing; only the scale
 * changed. `exact + full detail bonus` reaches exactly 1.0.
 */
const SIGNATURE_SCORES = {
  exact: 0.7,          // component signature is exactly what the user asked for
  close: 0.56,         // neutral ↔ balanced
  compatible: 0.4,     // adjacent signatures (see COMPATIBLE_SIGNATURES)
  mismatch: 0.16,      // has a signature, but not one the user wants
  unknown: 0.3,        // no signature data — neutral, not penalised
  detailBonusMax: 0.3, // additional credit from the detailed Crinacle signature
} as const;

/**
 * Signatures that partially satisfy each other. Symmetric by construction —
 * the previous hand-written list scored warm→neutral at 0.20 but
 * neutral→warm at 0.08 purely because only one direction was enumerated.
 */
const COMPATIBLE_SIGNATURES: readonly (readonly [string, string])[] = [
  ["warm", "neutral"],
  ["bright", "neutral"],
  ["v-shaped", "fun"],
  ["dark", "warm"],
];

function areCompatibleSignatures(a: string, b: string): boolean {
  return COMPATIBLE_SIGNATURES.some(
    ([x, y]) => (a === x && b === y) || (a === y && b === x)
  );
}

// Sound signature synergy scoring with detailed Crinacle signatures
export function calculateSynergyScore(
  component: unknown,
  soundSignatures: string[]
): number {
  const comp = component as {
    sound_signature?: string;
    crin_signature?: string;
    derived_signature?: string;
    derived_signature_detail?: string;
  };

  // Sound signature matching only - usage matching removed
  let score = 0;

  // If multiple signatures selected, check if component matches ANY (OR logic)
  // Use best match among selected signatures
  let bestSoundScore = 0;

  for (const soundSig of soundSignatures) {
    // If user didn't specify signature preference, assume neutral
    const effectiveSignature = soundSig !== "any" ? soundSig : "neutral";

    // Component 1: Sound Signature Match (max 50% weight - INCREASED)
    // Use derived_signature as fallback when sound_signature is null
    const effectiveComponentSig = comp.sound_signature || comp.derived_signature;
    let soundScore = 0;
    if (effectiveComponentSig && effectiveSignature !== "any") {
      if (effectiveComponentSig === effectiveSignature) {
        soundScore = SIGNATURE_SCORES.exact;
      } else if (
        (effectiveSignature === "neutral" && effectiveComponentSig === "balanced") ||
        (effectiveSignature === "balanced" && effectiveComponentSig === "neutral")
      ) {
        soundScore = SIGNATURE_SCORES.close;
      } else if (areCompatibleSignatures(effectiveSignature, effectiveComponentSig)) {
        soundScore = SIGNATURE_SCORES.compatible;
      } else {
        soundScore = SIGNATURE_SCORES.mismatch;
      }
    } else {
      soundScore = SIGNATURE_SCORES.unknown;
    }

    // Detailed signature adds to sound score (Crinacle or FR-derived)
    const detailedSig = comp.crin_signature || comp.derived_signature_detail;
    if (detailedSig && effectiveSignature !== "any") {
      const detailedMatch = getDetailedSignatureMatch(
        detailedSig,
        effectiveSignature
      );
      soundScore += detailedMatch * SIGNATURE_SCORES.detailBonusMax;
    }

    // Keep the best score from any matched signature (OR logic)
    bestSoundScore = Math.max(bestSoundScore, soundScore);
  }

  score += Math.min(1, bestSoundScore);

  // Usage matching removed - not differentiated enough to be useful
  // "Music" works for almost everything, "gaming" needs soundstage data we don't have,
  // and sound signature already captures the important tonal preferences

  // Total from synergy: max 50% (sound signature matching only)
  return Math.min(1, score);
}

// Detailed signature matching with partial scoring
function getDetailedSignatureMatch(crinSig: string, userPref: string): number {
  if (!crinSig || !userPref) return 0;

  const exactMatches: Record<string, Record<string, number>> = {
    neutral: {
      Neutral: 1.0,
      "Bass-rolled neutral": 0.85,
      "Warm neutral": 0.75,
      "Bright neutral": 0.75,
      "Harman neutral": 0.9,
      "DF-neutral": 0.85,
      "Dark neutral": 0.8,
      '"""Balanced"""': 0.8,
    },
    bright: {
      "Bright neutral": 1.0,
      Bright: 0.95,
      Neutral: 0.7,
      "Bass-rolled neutral": 0.5, // Less bass = more apparent brightness (more accurate)
    },
    warm: {
      "Warm neutral": 1.0,
      Warm: 0.95,
      "Warm V-shape": 0.85,
      "Warm U-shape": 0.8,
      Neutral: 0.6,
      "Neutral with bass boost": 0.8, // Better match for warm preference
      "Dark neutral": 0.9,
    },
    fun: {
      "V-shaped": 1.0,
      "U-shaped": 0.95,
      "Warm V-shape": 0.9,
      "Mild V-shape": 0.85,
      "Neutral with bass boost": 0.7,
      "Mid-centric": 0.3,
      "Fun V-shape": 1.0,
      "Fun, bass-boosted": 0.95,
    },
    "v-shaped": {
      "V-shaped": 1.0,
      "V-shaped, bass-heavy": 0.95,
      "Mild V-shape": 0.85,
      "Warm V-shape": 0.8,
      "U-shaped": 0.9,
      "Fun V-shape": 0.85,
      "Fun, bass-boosted": 0.8,
    },
    dark: {
      Dark: 1.0,
      "Dark, bassy": 0.95,
      "Dark neutral": 0.9,
      "Warm, smooth": 0.85,
      "Warm neutral": 0.7,
      Warm: 0.65,
    },
  };

  // Also try partial matching for FR-derived detail strings
  const score = exactMatches[userPref]?.[crinSig];
  if (score) return score;

  // Partial match: check if the detail string contains keywords
  const sigLower = crinSig.toLowerCase();
  if (userPref === "v-shaped" && sigLower.includes("v-shape")) return 0.8;
  if (userPref === "dark" && sigLower.includes("dark")) return 0.8;
  if (userPref === "warm" && sigLower.includes("warm")) return 0.7;
  if (userPref === "bright" && sigLower.includes("bright")) return 0.7;
  if (userPref === "fun" && (sigLower.includes("fun") || sigLower.includes("v-shape"))) return 0.7;
  if (userPref === "neutral" && sigLower.includes("neutral")) return 0.7;

  return 0;
}

/**
 * The scorer's price test: a component is in budget when its average used
 * price falls inside the window (see the isInRange filter in
 * filterAndScoreComponents). The availability check must ask the same
 * question, or the allocator zeroes out categories the scorer would fill.
 */
export function isAvgPriceInWindow(
  priceUsedMin: number | null | undefined,
  priceUsedMax: number | null | undefined,
  window: { min: number; max: number }
): boolean {
  const avgPrice = ((priceUsedMin || 0) + (priceUsedMax || 0)) / 2;
  return avgPrice >= window.min && avgPrice <= window.max;
}

// Batch availability check across categories, one parallel query per
// category. The SQL filter is a cheap superset (used range overlaps the
// window: avg <= max implies min <= max, avg >= min implies max >= min);
// the exact average-in-window test runs on the few rows that come back.
async function checkMultiCategoryAvailability(
  categoryRanges: Array<{ category: string; minPrice: number; maxPrice: number }>
): Promise<Record<string, number>> {
  if (categoryRanges.length === 0) return {};

  const results = await Promise.all(
    categoryRanges.map(async ({ category, minPrice, maxPrice }) => {
      const { data, error } = await supabaseServer
        .from("components")
        .select("price_used_min, price_used_max")
        .eq("category", category)
        .lte("price_used_min", maxPrice)
        .gte("price_used_max", minPrice);
      if (error || !data) return [category, 0] as const;
      const window = { min: minPrice, max: maxPrice };
      const count = data.filter((c) =>
        isAvgPriceInWindow(c.price_used_min, c.price_used_max, window)
      ).length;
      return [category, count] as const;
    })
  );

  return Object.fromEntries(results);
}

// Calculate budget allocation with smart redistribution
async function allocateBudgetAcrossComponents(
  totalBudget: number,
  requestedComponents: string[],
  existingGear: RecommendationRequest["existingGear"],
  rangeMin: number = 20,
  rangeMax: number = 10
): Promise<Record<string, number>> {
  const allocation: Record<string, number> = {};

  // V3: Dynamic budget caps that scale with total budget
  // Removed hard $2K/$3K caps that stranded money at high-end budgets
  const componentBudgetCaps = {
    headphones: totalBudget * 0.9, // Headphones can take most budget
    dac: totalBudget * 0.4,         // DACs up to 40% (was capped at $2K)
    amp: totalBudget * 0.4,         // Amps up to 40% (was capped at $2K)
    combo: totalBudget * 0.6,       // Combos up to 60% (was capped at $3K)
  };

  // Price ratios adjusted for existing gear
  const priceRatios = {
    headphones: existingGear?.headphones ? 0.6 : 0.5,
    dac: existingGear?.dac ? 0.3 : 0.2,
    amp: existingGear?.amp ? 0.3 : 0.2,
    combo: existingGear?.combo ? 0.5 : 0.35,
  };

  // Special handling: If combo is requested alongside DAC/amp, give combo the combined budget
  const hasCombo = requestedComponents.includes("combo");
  const hasDac = requestedComponents.includes("dac");
  const hasAmp = requestedComponents.includes("amp");

  if (hasCombo && (hasDac || hasAmp)) {
    // Remove DAC and amp from requested components - combo replaces them
    const filteredComponents = requestedComponents.filter(
      (c) => c !== "dac" && c !== "amp"
    );
    // Calculate what DAC + amp budgets would have been
    const dacRatio = priceRatios.dac;
    const ampRatio = priceRatios.amp;
    const combinedSignalGearRatio = dacRatio + ampRatio;
    // Give that combined budget to combo
    priceRatios.combo = combinedSignalGearRatio;
    requestedComponents = filteredComponents;
  }

  // Single component gets full budget — no caps needed since the budget
  // passed in is already the effective remaining amount after selections
  if (requestedComponents.length === 1) {
    allocation[requestedComponents[0]] = totalBudget;
    return allocation;
  }

  // Calculate initial proportional allocation
  const totalRatio = requestedComponents.reduce((sum, comp) => {
    return sum + (priceRatios[comp as keyof typeof priceRatios] || 0.25);
  }, 0);

  const initialAllocation: Record<string, number> = {};
  requestedComponents.forEach((component) => {
    const ratio = priceRatios[component as keyof typeof priceRatios] || 0.25;
    const proportionalBudget = Math.floor(totalBudget * (ratio / totalRatio));
    const cap =
      componentBudgetCaps[component as keyof typeof componentBudgetCaps] ||
      totalBudget;
    initialAllocation[component] = Math.min(proportionalBudget, cap);
  });

  // Check availability for each component and redistribute if needed
  const componentsWithNoResults: string[] = [];
  const categoryMap: Record<string, string> = {
    headphones: "cans", // Will also check 'iems'
    dac: "dac",
    amp: "amp",
    combo: "dac_amp",
  };

  // OPTIMIZATION: Build all category ranges first, then query once
  const categoryRanges: Array<{ component: string; category: string; minPrice: number; maxPrice: number }> = [];

  for (const component of requestedComponents) {
    const componentBudget = initialAllocation[component];

    // Use the scorer's own window for this component's budget, so "available"
    // means "filterAndScoreComponents would return something"
    const isSignalGear = component === "dac" || component === "amp" || component === "combo";
    const { min: searchMin, max: searchMax } = calculateBudgetRange(
      componentBudget,
      rangeMin,
      rangeMax,
      isSignalGear
    );

    if (component === "headphones") {
      // Check both cans and iems
      categoryRanges.push({ component, category: "cans", minPrice: searchMin, maxPrice: searchMax });
      categoryRanges.push({ component, category: "iems", minPrice: searchMin, maxPrice: searchMax });
    } else {
      const category = categoryMap[component];
      if (category) {
        categoryRanges.push({ component, category, minPrice: searchMin, maxPrice: searchMax });
      }
    }
  }

  // OPTIMIZATION: Single database query for all categories
  const availabilityCounts = await checkMultiCategoryAvailability(
    categoryRanges.map(r => ({ category: r.category, minPrice: r.minPrice, maxPrice: r.maxPrice }))
  );

  // Check which components have no results
  for (const component of requestedComponents) {
    let count = 0;

    if (component === "headphones") {
      count = (availabilityCounts["cans"] || 0) + (availabilityCounts["iems"] || 0);
    } else {
      const category = categoryMap[component];
      if (category) {
        count = availabilityCounts[category] || 0;
      }
    }

    if (count === 0) {
      componentsWithNoResults.push(component);
    }
  }

  // Redistribute budget from components with no results
  if (
    componentsWithNoResults.length > 0 &&
    componentsWithNoResults.length < requestedComponents.length
  ) {
    const componentsWithResults = requestedComponents.filter(
      (c) => !componentsWithNoResults.includes(c)
    );
    const budgetToRedistribute = componentsWithNoResults.reduce(
      (sum, comp) => sum + initialAllocation[comp],
      0
    );

    // Distribute the freed budget proportionally among components that have results
    const redistributionRatio = componentsWithResults.reduce((sum, comp) => {
      return sum + (priceRatios[comp as keyof typeof priceRatios] || 0.25);
    }, 0);

    componentsWithResults.forEach((component) => {
      const ratio = priceRatios[component as keyof typeof priceRatios] || 0.25;
      const additionalBudget = Math.floor(
        budgetToRedistribute * (ratio / redistributionRatio)
      );
      const cap =
        componentBudgetCaps[component as keyof typeof componentBudgetCaps] ||
        totalBudget;
      allocation[component] = Math.min(
        initialAllocation[component] + additionalBudget,
        cap
      );
    });

    // Still include the components with no results (allocated $0 or minimal)
    componentsWithNoResults.forEach((component) => {
      allocation[component] = 0;
    });
  } else {
    // No redistribution needed - use initial allocation
    Object.assign(allocation, initialAllocation);
  }

  return allocation;
}

// Power matching for amps based on existing headphones
/**
 * Does the user actually own any gear?
 *
 * `existingGear` always arrives as a fully-populated object of boolean flags
 * plus a `specificModels` map, so testing `Object.keys(...).length > 0` was
 * always true — which meant every real request was treated as personalized and
 * the CDN cache branch was unreachable outside of synthetic requests.
 */
export function hasExistingGear(gear: RecommendationRequest["existingGear"] | undefined): boolean {
  if (!gear) return false;
  if (gear.headphones || gear.dac || gear.amp || gear.combo) return true;
  return Object.values(gear.specificModels ?? {}).some(
    (model) => typeof model === "string" && model.trim() !== ""
  );
}

/** The ownership booleans from `existingGear` — the only part that affects results. */
export function existingGearFlags(gear: RecommendationRequest["existingGear"] | undefined) {
  return {
    headphones: !!gear?.headphones,
    dac: !!gear?.dac,
    amp: !!gear?.amp,
    combo: !!gear?.combo,
  };
}

/**
 * The `components.category` values one request fetches. Only headphone-flow
 * categories can appear: the stereo categories (speakers, speaker_amp) are
 * never requested, so Stereo Builder gear cannot reach these recommendations.
 */
export function categoriesToFetch(
  wants: { headphones?: boolean; dac?: boolean; amp?: boolean; combo?: boolean },
  headphoneType: string | undefined,
  alreadySelected: ReadonlySet<string>,
): string[] {
  const categories: string[] = [];
  if (wants.headphones && !alreadySelected.has("headphones")) {
    if (headphoneType === "cans") categories.push("cans");
    else if (headphoneType === "iems") categories.push("iems");
    else categories.push("cans", "iems");
  }
  if (wants.dac && !alreadySelected.has("dac")) categories.push("dac");
  if (wants.amp && !alreadySelected.has("amp")) categories.push("amp");
  if (wants.combo && !alreadySelected.has("combo")) categories.push("dac_amp");
  return categories;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OWNED_HEADPHONES = 10;

/**
 * Parse `ownedHeadphoneIds` (comma-separated catalogue UUIDs from the user's
 * collection). Invalid entries are dropped; the result is de-duplicated and
 * sorted so the same collection always yields the same cache key.
 */
export function parseOwnedHeadphoneIds(param: string | null): string[] {
  if (!param) return [];
  const ids = param.split(",").map((s) => s.trim()).filter((s) => UUID_RE.test(s));
  return [...new Set(ids)].sort().slice(0, MAX_OWNED_HEADPHONES);
}

/**
 * How well does this amp drive the user's headphones?
 *
 * Thin wrapper over `calculateAmpAdequacy` — the physics lives in
 * `src/lib/audio-calculations.ts`. The previous implementation here had its own
 * mW-only regex and, when that failed to parse (which was most of the time),
 * fell back to scoring the *headphone's* difficulty — so every amp scored the
 * same, and scored highest against the headphones it was least able to drive.
 */
function calculatePowerCompatibility(
  amp: RecommendationComponent,
  headphones: AmplificationTarget
): { score: number; dataAvailable: boolean; sensitivityEstimated: boolean } {
  const { score, dataAvailable, sensitivityEstimated } = calculateAmpAdequacy(
    amp.power_output,
    headphones
  );
  return { score, dataAvailable, sensitivityEstimated };
}

/**
 * Extract an amp-matching target from a scored headphone result.
 *
 * Used for system-level synergy: when the user isn't optimising around an owned
 * headphone, amps are matched against the *top recommended* headphone — the pair
 * we'd actually suggest — rather than scored blind. The scored component carries
 * the sensitivity columns at runtime even though the interface doesn't declare
 * them (see the main component `select`), so we widen the type here.
 */
function headphoneToAmpTarget(
  headphone: RecommendationComponent | undefined
): (AmplificationTarget & { name?: string }) | undefined {
  if (!headphone) return undefined;
  const h = headphone as RecommendationComponent & {
    sensitivity_db_mw?: number | null;
    sensitivity_db_v?: number | null;
  };
  return {
    impedance: h.impedance ?? null,
    sensitivity_db_mw: h.sensitivity_db_mw ?? null,
    sensitivity_db_v: h.sensitivity_db_v ?? null,
    needs_amp: h.needs_amp ?? null,
    name: h.name,
  };
}

/** A component as returned by filterAndScoreComponents, with its score breakdown (0–100 scales). */
export type ScoredComponent = RecommendationComponent & {
  matchScore: number;
  valueScore: number;
  expertScoreDisplay: number;
  signatureScoreDisplay: number;
  proximityScoreDisplay: number;
  liquidityBonusDisplay: number;
  trendBonusDisplay: number;
};

// V3: Filter and score with performance-first prioritization
export function filterAndScoreComponents(
  components: unknown[],
  budget: number,
  soundSignatures: string[], // Array for multi-select with OR logic
  maxOptions: number,
  driverType?: string,
  existingHeadphones?: AmplificationTarget & { name?: string },
  totalBudget?: number, // Added to support entry-level handling
  rangeMinPercent?: number, // V3: User's desired range below budget
  rangeMaxPercent?: number  // V3: User's desired range above budget
): ScoredComponent[] {
  // Entry-level budget handling: For DACs/amps/combos under $150 total, allow dongles from $5
  const componentCategory = (components[0] as { category?: string })?.category;
  const isSignalGear = componentCategory
    ? ["dac", "amp", "dac_amp"].includes(componentCategory)
    : false;

  // V3: Budget ranges with user parameter support and smooth transitions
  const budgetRange = calculateBudgetRange(
    budget,
    rangeMinPercent,
    rangeMaxPercent,
    isSignalGear
  );
  const minAcceptable = budgetRange.min;
  const maxAcceptable = budgetRange.max;

  const scored = components
    .map((c) => {
      const component = c as {
        price_used_min?: number;
        price_used_max?: number;
        category?: string;
        impedance?: number;
        sensitivity?: number;
        power_required_mw?: number;
        voltage_required_v?: number;
        needs_amp?: boolean;
        name?: string;
        brand?: string;
        crin_rank?: string;
        crin_tone?: string;
        crin_tech?: string;
        expert_grade_numeric?: number;
        crin_value?: number;
        driver_type?: string;
        power_output?: string;
        fr_tone_score?: number | null;
        fr_score_meta?: unknown;
        [key: string]: unknown;
      };

      const avgPrice =
        ((component.price_used_min || 0) + (component.price_used_max || 0)) / 2;

      // Only calculate synergy for headphones/IEMs (sound signature is meaningful)
      // DACs/amps/combos get neutral score since they should be transparent
      const synergyScore =
        component.category === "cans" || component.category === "iems"
          ? calculateSynergyScore(component, soundSignatures)
          : SCORING_CONFIG.signatureNeutralDefault; // DACs/amps should be transparent

      // Fallback for the GPA-scale display field when DB lacks a numeric value
      const toneGradeNumeric =
        component.expert_grade_numeric ?? gradeToGpaScale(component.crin_tone);

      // Calculate comprehensive expert score using new scoring system (0-10)
      const scoringData: ScoringComponent = {
        crin_rank: component.crin_rank,
        crin_tone: component.crin_tone,
        crin_tech: component.crin_tech,
        crin_value: component.crin_value,
        asr_sinad: (component as { asr_sinad?: number }).asr_sinad,
        fr_tone_score: component.fr_tone_score ?? null,
      };
      const rawExpertScore = calculateExpertScore(scoringData);

      const isHeadphone = component.category === "cans" || component.category === "iems";
      const isElectronics = component.category === "dac" || component.category === "amp" || component.category === "dac_amp";
      const confidence = calculateExpertConfidence(scoringData);

      // Track whether this component has thin/absent expert data so the UI
      // can surface a "Limited data" chip and so we can down-weight it.
      let hasThinExpertData = false;

      let expertScore: number;
      let frOnly = false;
      if (isHeadphone) {
        // v3.6: Crinacle grades × confidence, with the tone slot blended with the
        // measured tuning score where the category's gate passed. No grades at
        // all: the measured score stands in (×0.9), else the neutral default
        // ×0.85 — kept mild because at a 55% weight a harsher discount made
        // ungraded items unrecommendable regardless of fit.
        const r = computeHeadphoneExpertScore(scoringData, frConfigFor(component.category), {
          noExpertData: SCORING_CONFIG.noExpertDataMultiplier,
          frOnly: SCORING_CONFIG.frOnlyMultiplier,
        });
        expertScore = r.expertScore;
        hasThinExpertData = r.hasThinExpertData;
        frOnly = r.frOnly;
      } else if (isElectronics && scoringData.asr_sinad != null) {
        // For electronics with SINAD data: use SINAD as quality signal
        // SINAD is the primary objective measurement for DACs/amps
        expertScore = sinadToScore(scoringData.asr_sinad);
      } else if (isElectronics) {
        // Electronics without SINAD: apply missing-data penalty. Otherwise
        // every unmeasured DAC/amp would return 5.0 (C grade default) and
        // rank equally with measured ones, which is misleading.
        expertScore = rawExpertScore * SCORING_CONFIG.noSinadMultiplier;
        hasThinExpertData = true;
      } else {
        expertScore = rawExpertScore;
      }

      // Calculate power compatibility for amps.
      // `powerMatchKnown` distinguishes "verified adequate" from "we couldn't
      // tell" — both used to collapse into a bare 0.5 that the UI presented as
      // a real verdict.
      let powerAdequacy = 0.5;
      let powerMatchKnown = false;
      let powerMatchEstimated = false;
      if ((component.category === "amp" || component.category === "dac_amp") && existingHeadphones) {
        const compatibility = calculatePowerCompatibility(
          { ...component, avgPrice, synergyScore } as RecommendationComponent,
          existingHeadphones
        );
        powerAdequacy = compatibility.score;
        powerMatchKnown = compatibility.dataAvailable;
        powerMatchEstimated = compatibility.sensitivityEstimated;
      }

      return {
        ...component,
        avgPrice,
        synergyScore,
        powerAdequacy,
        powerMatchKnown,
        powerMatchEstimated,
        expert_grade_numeric: toneGradeNumeric,
        expertScore, // Add comprehensive expert score (0-10)
        hasThinExpertData, // Flag so UI can surface a "Limited data" chip
        expertConfidence: confidence, // 0-1, for downstream display
        frOnly, // scored from the measured curve alone (no Crinacle grades)
        frToneScore: isHeadphone ? component.fr_tone_score ?? null : null,
        frSourceUrl: isHeadphone ? frSourceUrl(component.fr_score_meta) : null,
        // Add amplification assessment for headphones
        ...(component.category === "cans" || component.category === "iems"
          ? {
              amplificationAssessment: assessAmplificationFromImpedance(
                component.impedance ?? null,
                component.needs_amp ?? null,
                component.name,
                component.brand
              ),
            }
          : {}),
      } as RecommendationComponent & {
        expertScore: number;
        hasThinExpertData: boolean;
        expertConfidence: number;
        frOnly: boolean;
        frToneScore: number | null;
        frSourceUrl: string | null;
      };
    })
    .filter((c, index, arr) => {
      // Remove duplicates
      const key = `${c.name}|${c.brand}`;
      return (
        arr.findIndex((item) => `${item.name}|${item.brand}` === key) === index
      );
    })
    .filter((c) => {
      // Exclude TWS earbuds from IEM results
      if (c.is_tws) return false;

      // Driver type filtering for enthusiasts
      if (driverType && driverType !== "any" && c.driver_type) {
        if (c.driver_type.toLowerCase() !== driverType.toLowerCase()) {
          return false;
        }
      }

      // V3 BUDGET FILTERING (Fixed double-buffering issue)
      // Only use the budget range calculated from user parameters
      // Removed isAffordable check that added extra 15% buffer
      const isInRange =
        c.avgPrice <= maxAcceptable && c.avgPrice >= minAcceptable;

      // Ensure price range is reasonable (not $100-$500 spread on $150 item)
      const hasReasonableRange =
        (c.price_used_max || 0) - (c.price_used_min || 0) <= c.avgPrice * 2.5;

      return isInRange && hasReasonableRange;
    })
    .map((comp) => {
      // V3.5 SCORING ALGORITHM
      // Priority order: Performance (55%) > Sound Signature (25%) > Value-for-money (10%) > Budget ceiling (10%)
      // Additive signature bonus: +0.05 when signature score ≥ 0.70 (exact match)

      // 1. EXPERT PERFORMANCE SCORE — uses Crinacle rank/tone/tech/value or ASR
      const expertScoreValue =
        (comp as unknown as { expertScore?: number }).expertScore ?? SCORING_CONFIG.expertDefault;
      const expertScore = expertScoreValue / 10; // Normalize 0-10 → 0-1

      // 2. SOUND SIGNATURE MATCH — user's preference alignment (0-1)
      // `??` not `||`: a genuine score of 0 is a real mismatch and must not be
      // silently promoted to the neutral default.
      const signatureScore = comp.synergyScore ?? SCORING_CONFIG.signatureNeutralDefault;

      // Additive bonus when signature score clears the "good match" threshold.
      // `>=` so an exact match qualifies on its own.
      const signatureBonus = signatureScore >= SCORING_CONFIG.bonuses.signatureMatchThreshold
        ? SCORING_CONFIG.bonuses.signatureMatch
        : 0;

      // 3. VALUE-FOR-MONEY SCORE — reward efficiency (more gear per dollar).
      // Budget is a CEILING, not a target: a cheaper pick at the same quality is
      // BETTER value, so this *decreases* with price, from 1.0 (free) down to
      // `valueFloor` at budget and below. Through v3.4 this rewarded spending
      // *more* (`max(0.5, price/budget)`) which — stacked on the proximity term
      // below — biased results toward the top of the budget. Higher `valueScore`
      // now means a genuine giant-killer, which is what the "value" chip wants.
      const priceRatio = comp.avgPrice / budget;
      const valueScore = Math.max(
        SCORING_CONFIG.valueFloor,
        1 - priceRatio * SCORING_CONFIG.valueEfficiencySlope
      );

      // 4. BUDGET-CEILING SCORE — full credit at or under budget; one-sided
      // Gaussian penalty only *above* it. Through v3.4 this was a two-sided
      // Gaussian centered on budget, so a strong pick at 60% of budget was
      // penalized as hard as one 40% over — the core "spend it all" bias. Being
      // under the ceiling is not a fault.
      const overBudgetDist = Math.max(0, (comp.avgPrice - budget) / budget);
      const sigma = SCORING_CONFIG.proximitySigma;
      const proximityScore = Math.exp(-overBudgetDist * overBudgetDist / (2 * sigma * sigma));

      // 5. POWER ADEQUACY BONUS — amps only
      const powerBonus =
        comp.category === "amp" || comp.category === "dac_amp"
          ? (comp.powerAdequacy ?? 0.5) * SCORING_CONFIG.bonuses.powerAdequacyMax
          : 0;

      // 6. USED-MARKET LIQUIDITY BONUS — capped, low influence by design
      const liquidityBonus = Math.min(
        SCORING_CONFIG.bonuses.liquidityCap,
        (comp.usedListingsCount || 0) * SCORING_CONFIG.bonuses.liquidityPerListing
      );

      // 7. PRICE-TREND BONUS/PENALTY — skip low-confidence trends
      const trendDir = (comp as { priceTrendDirection?: string | null }).priceTrendDirection;
      const trendConf = (comp as { priceTrendConfidence?: string | null }).priceTrendConfidence;
      let trendBonus = 0;
      if (trendConf && trendConf !== 'low') {
        if (trendDir === 'down') trendBonus = SCORING_CONFIG.bonuses.trendDown;
        else if (trendDir === 'up') trendBonus = SCORING_CONFIG.bonuses.trendUp;
      }

      const rawScore =
        expertScore * SCORING_CONFIG.weights.expert +
        signatureScore * SCORING_CONFIG.weights.signature +
        valueScore * SCORING_CONFIG.weights.value +
        proximityScore * SCORING_CONFIG.weights.proximity +
        powerBonus +
        signatureBonus +
        liquidityBonus +
        trendBonus;

      // Convert to 0-100 percentage (cap at 1.0 after bonus)
      const matchScore = Math.min(1, rawScore);

      return {
        ...comp,
        matchScore: Math.round(matchScore * 100), // Convert to percentage (0-100)
        valueScore: Math.round(valueScore * 100), // Value-for-money score (0-100)
        expertScoreDisplay: Math.round(expertScore * 100), // Expert quality score (0-100)
        signatureScoreDisplay: Math.round(signatureScore * 100), // Signature match score (0-100)
        proximityScoreDisplay: Math.round(proximityScore * 100), // Budget proximity score (0-100)
        liquidityBonusDisplay: Math.round(liquidityBonus * 100), // Used-market bonus (0-3)
        trendBonusDisplay: Math.round(trendBonus * 100), // Price-trend bonus (−1 to +2)
      };
    })
    .sort((a, b) => {
      // Deterministic tie-breakers: matchScore → expertScoreDisplay → valueScore →
      // avgPrice (cheaper first) → id (stable final fallback)
      if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
      if (b.expertScoreDisplay !== a.expertScoreDisplay) return b.expertScoreDisplay - a.expertScoreDisplay;
      if (b.valueScore !== a.valueScore) return b.valueScore - a.valueScore;
      if (a.avgPrice !== b.avgPrice) return a.avgPrice - b.avgPrice;
      return a.id.localeCompare(b.id);
    });

  // Brand-diversity pass: cap any single brand at maxPerBrand in the ranked
  // prefix, then append the overflow. Keeps the top-10 varied so users don't
  // see 5 Sennheiser variants at $150 or 4 Focals at $800 (observed in actual
  // staging data 2026-04-21). The deferred items remain reachable via
  // "Show More" since they only move to the tail.
  const MAX_PER_BRAND = SCORING_CONFIG.diversity.maxPerBrand;
  const normalizeBrand = (b?: string | null): string => (b ?? '').trim().toLowerCase();
  const brandCounts = new Map<string, number>();
  const kept: typeof scored = [];
  const deferred: typeof scored = [];
  for (const item of scored) {
    const key = normalizeBrand(item.brand);
    const count = brandCounts.get(key) ?? 0;
    if (count < MAX_PER_BRAND) {
      kept.push(item);
      brandCounts.set(key, count + 1);
    } else {
      deferred.push(item);
    }
  }
  return kept.concat(deferred).slice(0, maxOptions);
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    // Parse parameters
    const budgetParam = searchParams.get("budget") || "300";
    const budgetRangeMinParam = searchParams.get("budgetRangeMin") || "20";
    const budgetRangeMaxParam = searchParams.get("budgetRangeMax") || "10";
    const headphoneTypeParam = searchParams.get("headphoneType") || "cans";

    // Parse sound signatures - support both array (soundSignatures) and legacy single (sound)
    const soundSignaturesParam = searchParams.get("soundSignatures");
    let soundSignatures: string[] = ["neutral"]; // Default
    if (soundSignaturesParam) {
      try {
        const parsed = JSON.parse(soundSignaturesParam);
        soundSignatures =
          Array.isArray(parsed) && parsed.length > 0 ? parsed : ["neutral"];
      } catch {
        // Not JSON, treat as comma-separated
        soundSignatures = soundSignaturesParam.split(",").filter(Boolean);
        if (soundSignatures.length === 0) soundSignatures = ["neutral"];
      }
    } else {
      // Fall back to legacy 'sound' param
      const legacySound = searchParams.get("sound");
      if (legacySound && legacySound !== "any") {
        soundSignatures = [legacySound];
      }
    }

    const driverTypeParam = searchParams.get("driverType") || "any";

    // Validate parameters
    const budget = parseInt(budgetParam);
    if (isNaN(budget) || budget < 20 || budget > 50000) {
      return NextResponse.json({ error: "Invalid budget" }, { status: 400 });
    }

    const budgetRangeMin = parseInt(budgetRangeMinParam);
    const budgetRangeMax = parseInt(budgetRangeMaxParam);

    // Parse JSON parameters
    let wantRecommendationsFor,
      existingGear,
      customBudgetAllocation;

    try {
      wantRecommendationsFor = JSON.parse(
        searchParams.get("wantRecommendationsFor") || '{"headphones":true}'
      );
      existingGear = JSON.parse(searchParams.get("existingGear") || "{}");
      customBudgetAllocation = searchParams.get("customBudgetAllocation")
        ? JSON.parse(searchParams.get("customBudgetAllocation")!)
        : null;
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON parameters" },
        { status: 400 }
      );
    }

    const req: RecommendationRequest = {
      budget,
      budgetRangeMin,
      budgetRangeMax,
      headphoneType: headphoneTypeParam,
      wantRecommendationsFor,
      existingGear,
      soundSignatures, // Use the parsed array
      ownedHeadphoneIds: parseOwnedHeadphoneIds(searchParams.get("ownedHeadphoneIds")),
      driverType: driverTypeParam,
    };

    // Generate cache key for this query
    // Parse selectedItems early for cache key
    let selectedItemsForCache: Array<{ id: string; category: string; avgPrice: number }> = [];
    const selectedItemsParamForCache = searchParams.get("selectedItems");
    if (selectedItemsParamForCache) {
      try { selectedItemsForCache = JSON.parse(selectedItemsParamForCache); } catch { /* ignore */ }
    }

    const cacheKey = generateCacheKey({
      budget: req.budget,
      soundSignatures: req.soundSignatures,
      headphoneType: req.headphoneType,
      wantRecommendationsFor: req.wantRecommendationsFor,
      // Must include category and price, not just id: `avgPrice` feeds
      // effectiveBudget (and therefore every value/proximity score), and
      // `category` decides which categories get skipped entirely. Keying on id
      // alone let two requests with the same selections at different prices
      // collide and serve each other's rankings.
      selectedItems: selectedItemsForCache.map(i => `${i.id}:${i.category}:${i.avgPrice}`),
      // v3.3: include every input that affects scoring so different users
      // don't collide on the same cache entry (see cache-recommendations.ts)
      budgetRangeMin: req.budgetRangeMin,
      budgetRangeMax: req.budgetRangeMax,
      driverType: req.driverType,
      ownedHeadphoneIds: req.ownedHeadphoneIds,
      // Only the ownership flags change the allocation; specificModels never
      // reach scoring (owned headphones arrive as ownedHeadphoneIds)
      existingGear: existingGearFlags(req.existingGear),
      customBudgetAllocation: customBudgetAllocation,
    });

    // Wrap recommendation generation in cache
    const results = await getCached(cacheKey, async () => {
      // Return more items to enable frontend "Show More" functionality
      const maxOptions = 50; // Reasonable limit to prevent performance issues

      // Get requested components
      const requestedComponents = Object.entries(req.wantRecommendationsFor)
        .filter(([, wanted]) => wanted)
        .map(([component]) => component);

      // Parse selectedItems for budget-aware re-ranking
      let selectedItems: Array<{ id: string; category: string; avgPrice: number }> = [];
      const selectedItemsParam = searchParams.get("selectedItems");
      if (selectedItemsParam) {
        try {
          selectedItems = JSON.parse(selectedItemsParam);
        } catch {
          selectedItems = [];
        }
      }

      // Calculate effective budget: subtract cost of selected items
      const selectedItemsCost = selectedItems.reduce((sum, item) => sum + item.avgPrice, 0);
      const effectiveBudget = selectedItems.length > 0 ? req.budget - selectedItemsCost : req.budget;

      // Determine which categories already have selections (skip re-fetching for those)
      const categoriesWithSelections = new Set(selectedItems.map(item => item.category));

      // Filter requestedComponents to only fetch for categories without selections
      const componentsToFetch = selectedItems.length > 0
        ? requestedComponents.filter(c => !categoriesWithSelections.has(c))
        : requestedComponents;

      // Calculate budget allocation with smart redistribution
      // Use custom allocation if provided, otherwise use smart allocation
      let budgetAllocation: Record<string, number>;

      if (customBudgetAllocation) {
        // Extract amounts from custom allocation. Per-component rangeMin/rangeMax
        // are accepted in the payload but not applied here — the shared
        // req.budgetRange* still governs the fetch window.
        budgetAllocation = {};
        Object.entries(customBudgetAllocation).forEach(([component, data]) => {
          const allocationData = data as {
            amount: number;
            rangeMin?: number;
            rangeMax?: number;
          };
          budgetAllocation[component] = allocationData.amount;
        });
      } else {
        // Use smart allocation with effective budget (remaining after selections)
        budgetAllocation = await allocateBudgetAcrossComponents(
          selectedItems.length > 0 ? Math.max(effectiveBudget, 20) : req.budget,
          selectedItems.length > 0 ? componentsToFetch : requestedComponents,
          req.existingGear,
          req.budgetRangeMin,
          req.budgetRangeMax
        );
      }

      // Low-budget amplification: a portable dac_amp combo does the job of a
      // separate DAC + amp when the amplification sub-budget is dongle-sized.
      // Resolve once from the computed allocation; the *effective* wants below
      // drive both the category fetch and the results assembly so they can't
      // disagree. Skipped for custom allocations — a power user who hand-set
      // amp/dac amounts gets exactly those.
      const amplificationStrategy: AmplificationStrategy = customBudgetAllocation
        ? { mode: "separate" }
        : resolveAmplificationStrategy({
            wants: req.wantRecommendationsFor,
            ampAllocation: budgetAllocation.amp ?? 0,
            dacAllocation: budgetAllocation.dac ?? 0,
          });

      const effectiveWants = { ...req.wantRecommendationsFor };
      if (
        amplificationStrategy.mode === "combo" &&
        amplificationStrategy.reason === "budget"
      ) {
        effectiveWants.amp = false;
        effectiveWants.dac = false;
        effectiveWants.combo = true;

        // Re-allocate against the effective wants so the combo receives a real
        // proportional amplification budget. Summing the amp/dac slots here
        // would starve it: when the desktop amp/dac window is empty — the exact
        // low-budget case that triggers this route — the allocator has already
        // redistributed those slots to $0. Allocating with combo as a
        // first-class component splits the budget against the well-populated
        // dac_amp category instead (reusing the shared allocator, not new math).
        const effectiveRequested = Object.entries(effectiveWants)
          .filter(([, wanted]) => wanted)
          .map(([component]) => component);
        const effectiveToFetch =
          selectedItems.length > 0
            ? effectiveRequested.filter((c) => !categoriesWithSelections.has(c))
            : effectiveRequested;
        budgetAllocation = await allocateBudgetAcrossComponents(
          selectedItems.length > 0 ? Math.max(effectiveBudget, 20) : req.budget,
          effectiveToFetch,
          req.existingGear,
          req.budgetRangeMin,
          req.budgetRangeMax
        );
      }

      const results: {
        cans: RecommendationComponent[];
        iems: RecommendationComponent[];
        dacs: RecommendationComponent[];
        amps: RecommendationComponent[];
        combos: RecommendationComponent[];
        budgetAllocation: Record<string, number>;
        amplificationStrategy: AmplificationStrategy;
        needsAmplification: boolean;
        // The owned headphone (from the user's collection) amps/combos were
        // matched to, when there is one.
        ampMatchedTo?: { id: string; brand: string; name: string };
        // System-level synergy: the top recommended headphone paired with the
        // recommended amp/combo that drives it best. Only set in the
        // co-recommendation case (headphone + amp, no owned headphone).
        recommendedPairing?: {
          headphone: { id: string; name: string };
          amp: {
            id: string;
            name: string;
            category: string;
            powerAdequacy: number | null;
            powerMatchKnown: boolean;
            powerMatchEstimated: boolean;
          } | null;
        };
      } = {
        cans: [],
        iems: [],
        dacs: [],
        amps: [],
        combos: [],
        budgetAllocation,
        amplificationStrategy,
        needsAmplification: false,
      };

      // Build query for all components (skip categories with existing selections)
      const requestedCategories = categoriesToFetch(effectiveWants, req.headphoneType, categoriesWithSelections);

      // Fetch components — explicit column list (NOT select('*')) to avoid
      // shipping fr_data (8KB/card) and technical_specs (JSONB, unused).
      // Detail modals fetch FR data on-demand via /api/components/[id].
      // See docs/RECOMMENDATION_PERF_PLAN.md §1.1 for context.
      const { data: allComponentsData, error } = await supabaseServer
        .from("components")
        .select(`
          id, name, brand, category,
          price_new, price_used_min, price_used_max, budget_tier,
          sound_signature, derived_signature, derived_signature_detail,
          use_cases, impedance, needs_amp, is_tws,
          amazon_url, manufacturer_url, asr_review_url, image_url,
          why_recommended,
          power_required_mw, amplification_difficulty,
          sensitivity_db_mw, sensitivity_db_v,
          power_output,
          crin_rank, crin_tone, crin_tech, crin_value, crin_comments, crin_signature,
          driver_type, fit,
          expert_grade_numeric, asr_sinad,
          fr_tone_score, fr_score_meta
        `)
        .in("category", requestedCategories)
        .order("price_used_min")
        .limit(COMPONENT_FETCH_LIMIT);

      if (error) throw error;

      // Budget filtering happens in JS because each category is scored against
      // its own allocated budget, so there is no single price window to push
      // into SQL. That makes the row cap load-bearing: PostgREST also applies
      // its own default max-rows, and because the order is price ascending, a
      // silent truncation would quietly bias the catalogue toward cheap items.
      // Fail loudly instead of ranking a partial catalogue.
      if (allComponentsData && allComponentsData.length >= COMPONENT_FETCH_LIMIT) {
        console.error(
          `[recommendations] Component fetch hit the ${COMPONENT_FETCH_LIMIT}-row cap for categories ` +
          `[${requestedCategories.join(', ')}]. Results are truncated toward cheaper items — ` +
          `raise COMPONENT_FETCH_LIMIT or add server-side price filtering.`
        );
      }

      // Fetch active used listings counts + latest price-trend row per component
      // in parallel (both use the same componentIds).
      const componentIds = allComponentsData?.map((c) => c.id) || [];

      // Existing-headphones lookup runs in parallel when the user wants amp
      // recommendations and named a specific pair — no dependency on the main
      // component fetch, so it joins the batch instead of being a 3rd round-trip.
      // Amps/combos are matched to the user's own headphones when we know them
      // (from their collection, by catalogue ID, so there's no name guessing).
      const wantsAmpMatch =
        (effectiveWants.amp || effectiveWants.combo) && req.ownedHeadphoneIds.length > 0;
      const ownedHeadphonesQuery = wantsAmpMatch
        ? supabaseServer
            .from("components")
            .select("id, brand, name, impedance, sensitivity_db_mw, sensitivity_db_v, needs_amp")
            .in("id", req.ownedHeadphoneIds)
            .in("category", ["cans", "iems"])
        : Promise.resolve({ data: null, error: null } as const);

      const [listingCountsResult, trendsResult, ownedHeadphonesResult] = await Promise.all([
        supabaseServer.rpc('get_active_listing_counts', { component_ids: componentIds }),
        // RPC returns exactly one (latest) row per component via DISTINCT ON,
        // rather than every historical row for us to dedupe in JS.
        supabaseServer.rpc('get_latest_price_trends', { component_ids: componentIds }),
        ownedHeadphonesQuery,
      ]);

      if (listingCountsResult.error) {
        console.error('Error fetching listings:', listingCountsResult.error);
      }
      if (trendsResult.error) {
        console.error('Error fetching trends:', trendsResult.error);
      }
      // Checked explicitly: a failed query would otherwise look identical to
      // "the user owns no headphones we stock" and silently skip matching.
      if (ownedHeadphonesResult.error) {
        console.error('Error fetching owned headphones:', ownedHeadphonesResult.error);
      }

      // Build count map from aggregated results
      const countMap = new Map<string, number>();
      listingCountsResult.data?.forEach((item: { component_id: string; listing_count: number }) => {
        countMap.set(item.component_id, item.listing_count);
      });

      // One latest row per component, already reduced by the RPC.
      type PriceTrendRow = {
        component_id: string;
        trend_direction: string | null;
        trend_percentage: number | null;
        confidence_score: string | null;
        period_start: string | null;
      };
      const trendMap = new Map<string, PriceTrendRow>();
      (trendsResult.data as PriceTrendRow[] | null)?.forEach((row) => {
        trendMap.set(row.component_id, row);
      });

      // Transform data to add used listings count + trend info
      const transformedComponents = allComponentsData?.map((comp) => {
        const trend = trendMap.get(comp.id);
        return {
          ...comp,
          usedListingsCount: countMap.get(comp.id) || 0,
          priceTrendDirection: trend?.trend_direction ?? null,
          priceTrendConfidence: trend?.confidence_score ?? null,
          priceTrendPercentage: trend?.trend_percentage ?? null,
        };
      });

      // Size amps for the hardest-to-drive headphone the user owns: an amp
      // that drives that one drives the rest.
      const ownedHeadphone = pickHardestToDrive(
        (ownedHeadphonesResult.data ?? []) as Array<
          AmplificationTarget & { id: string; brand: string; name: string }
        >
      );
      const existingHeadphonesData = ownedHeadphone ?? null;
      if (ownedHeadphone) {
        results.ampMatchedTo = {
          id: ownedHeadphone.id,
          brand: ownedHeadphone.brand,
          name: ownedHeadphone.name,
        };
      }

      if (transformedComponents) {
        const componentsByCategory = {
          cans: transformedComponents.filter((c) => c.category === "cans"),
          iems: transformedComponents.filter((c) => c.category === "iems"),
          headphones: transformedComponents.filter(
            (c) => c.category === "cans" || c.category === "iems"
          ), // Combined for backward compatibility
          dacs: transformedComponents.filter((c) => c.category === "dac"),
          amps: transformedComponents.filter((c) => c.category === "amp"),
          combos: transformedComponents.filter((c) => c.category === "dac_amp"),
        };



        // Process cans and IEMs: ALWAYS separate, never combine
        if (effectiveWants.headphones) {
          // `??` not `||`: allocateBudgetAcrossComponents sets an allocation to
          // a deliberate 0 when a category has no in-budget options and its
          // budget was redistributed elsewhere. `||` treated that 0 as "missing"
          // and silently re-inflated it, undoing the redistribution.
          const headphoneBudget = budgetAllocation.headphones ?? req.budget;

          // Check if user wants both types or just one specific type
          const wantsBoth = req.headphoneType === "both";
          const wantsCansOnly = req.headphoneType === "cans";
          const wantsIemsOnly = req.headphoneType === "iems";

          // Get cans results if user wants them
          if (wantsCansOnly || wantsBoth) {
            results.cans = filterAndScoreComponents(
              componentsByCategory.cans,
              headphoneBudget,
              req.soundSignatures,
              maxOptions,
              req.driverType, // Pass actual driver type preference (dynamic/planar/etc)
              undefined,
              req.budget,
              req.budgetRangeMin, // V3: Pass user range parameters
              req.budgetRangeMax
            );
          }

          // Get IEMs results if user wants them
          if (wantsIemsOnly || wantsBoth) {
            results.iems = filterAndScoreComponents(
              componentsByCategory.iems,
              headphoneBudget,
              req.soundSignatures,
              maxOptions,
              undefined, // Don't filter by driver type for IEMs
              undefined,
              req.budget,
              req.budgetRangeMin, // V3: Pass user range parameters
              req.budgetRangeMax
            );
          }

          // Check amplification needs from cans (IEMs rarely need amps)
          if (results.cans && results.cans.length > 0) {
            results.needsAmplification = results.cans.some((h) => {
              if (!h.amplificationAssessment) return h.needs_amp === true;
              return (
                h.amplificationAssessment.difficulty === "demanding" ||
                h.amplificationAssessment.difficulty === "very_demanding"
              );
            });
          }
        }

        // Process DACs
        if (
          effectiveWants.dac &&
          componentsByCategory.dacs.length > 0
        ) {
          const dacBudget = budgetAllocation.dac ?? req.budget * 0.25;

          results.dacs = filterAndScoreComponents(
            componentsByCategory.dacs,
            dacBudget,
            req.soundSignatures,
            maxOptions,
            undefined,
            undefined,
            req.budget,
            req.budgetRangeMin, // V3: Pass user range parameters
            req.budgetRangeMax
          );
        }

        // System-level synergy: score amps/combos against the headphone we'd
        // actually recommend (top-ranked cans, else IEMs) when the user hasn't
        // named an owned headphone — instead of the old flat neutral 0.5. Cans
        // are tried first since they're the ones that tend to need amplification.
        const ampMatchTarget =
          existingHeadphonesData ??
          headphoneToAmpTarget(results.cans[0] ?? results.iems[0]);

        // Process AMPs with power matching
        if (
          effectiveWants.amp &&
          componentsByCategory.amps.length > 0
        ) {
          const ampBudget = budgetAllocation.amp ?? req.budget * 0.25;

          results.amps = filterAndScoreComponents(
            componentsByCategory.amps,
            ampBudget,
            req.soundSignatures,
            maxOptions,
            undefined,
            ampMatchTarget,
            req.budget,
            req.budgetRangeMin, // V3: Pass user range parameters
            req.budgetRangeMax
          );
        }

        // Process combo units
        if (
          effectiveWants.combo &&
          componentsByCategory.combos.length > 0
        ) {
          const comboBudget = budgetAllocation.combo ?? req.budget * 0.4;

          results.combos = filterAndScoreComponents(
            componentsByCategory.combos,
            comboBudget,
            req.soundSignatures,
            maxOptions,
            undefined,
            ampMatchTarget, // combos amplify too — match them to the pairing headphone
            req.budget,
            req.budgetRangeMin, // V3: Pass user range parameters
            req.budgetRangeMax
          );
        }

        // Best-pairing hint for the co-recommendation case (headphone + amp/combo
        // and no owned headphone). When the user owns a headphone, amps are
        // already matched against it individually, so no synthetic pairing.
        if (!existingHeadphonesData) {
          const pairingHeadphone = results.cans[0] ?? results.iems[0];
          const drivers = [...results.amps, ...results.combos];
          if (pairingHeadphone && drivers.length > 0) {
            // Prefer a verified pairing; fall back to the best unverified one but
            // let its powerMatchKnown flag say so rather than assert confidence.
            const verified = drivers.filter((d) => d.powerMatchKnown);
            const best = (verified.length ? verified : drivers)
              .slice()
              .sort((a, b) => (b.powerAdequacy ?? 0) - (a.powerAdequacy ?? 0))[0];
            results.recommendedPairing = {
              headphone: { id: pairingHeadphone.id, name: pairingHeadphone.name },
              amp: best
                ? {
                    id: best.id,
                    name: best.name,
                    category: best.category,
                    powerAdequacy: best.powerAdequacy ?? null,
                    powerMatchKnown: best.powerMatchKnown ?? false,
                    powerMatchEstimated: best.powerMatchEstimated ?? false,
                  }
                : null,
            };
          }
        }
      }

      return results;
    }); // End of getCached wrapper

    // Conditional CDN cache: anonymous canonical queries can be served from
    // the Vercel edge; anything with user-specific inputs stays origin-only.
    // Rationale: unstable_cache is per-worker on serverless, so cold-worker
    // hit-rate at low traffic is ~0%. CDN caching lets a whole region share
    // the same pre-computed payload. See docs/RECOMMENDATION_PERF_PLAN.md §1.4.
    const hasPersonalization =
      req.ownedHeadphoneIds.length > 0 ||
      hasExistingGear(req.existingGear) ||
      customBudgetAllocation !== null ||
      selectedItemsForCache.length > 0;

    const cacheControl = hasPersonalization
      ? 'no-store, no-cache, must-revalidate'
      : 'public, s-maxage=300, stale-while-revalidate=600';

    return NextResponse.json(results, {
      headers: {
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
      }
    });
  } catch (error) {
    console.error("Error in v2 recommendations:", error);
    return NextResponse.json(
      { error: "Failed to generate recommendations" },
      { status: 500 }
    );
  }
}

// POST endpoint
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    // Convert body to URL params for GET handler
    const url = new URL(request.url);
    Object.entries(body).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        url.searchParams.set(
          key,
          typeof value === "object" ? JSON.stringify(value) : String(value)
        );
      }
    });

    const mockRequest = { url: url.toString() } as NextRequest;
    return await GET(mockRequest);
  } catch (error) {
    console.error("Error in v2 POST:", error);
    return NextResponse.json(
      { error: "Failed to process request" },
      { status: 500 }
    );
  }
}
