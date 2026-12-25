// Circadian analysis — public API and algorithm registry
import type { SleepRecord } from "../../api/types";
import type { CircadianAnalysis } from "./types";
import { registerAlgorithm, getAlgorithm, listAlgorithms } from "./registry";
import type { CircadianAlgorithm } from "./registry";

import { analyzeCircadian as analyzeCSF, ALGORITHM_ID as CSF_ALGORITHM_ID } from "./csf";
import { analyzeCircadianCircularSsm, CIRCULAR_SSM_ALGORITHM_ID } from "./circular";

export type { CircadianDay, CircadianAnalysis } from "./types";

export type { CSFAnalysis, CSFConfig, CSFSmoothingConfig } from "./csf/types";
export type { CircularSsmAnalysis, CircularSsmConfig } from "./circular/types";
export { CIRCULAR_SSM_ALGORITHM_ID, DEFAULT_CIRCULAR_SSM_CONFIG } from "./circular";
export type { DurationObservation, DurationSmoothingConfig } from "./durationSmoothing";
export { smoothDurations, DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS } from "./durationSmoothing";
export type { CircadianAlgorithm } from "./registry";
export { registerAlgorithm, getAlgorithm, listAlgorithms } from "./registry";
export { splitIntoSegments } from "./segments";
export { GAP_THRESHOLD_DAYS } from "./types";

const circularSsmAlgorithm: CircadianAlgorithm = {
    id: CIRCULAR_SSM_ALGORITHM_ID,
    name: "Circular State-Space Model",
    description: "2D circular-phase / switching-drift hidden Markov filter-smoother with exact multi-branch inference",
    analyze: analyzeCircadianCircularSsm,
};

const csfAlgorithm: CircadianAlgorithm = {
    id: CSF_ALGORITHM_ID,
    name: "Circular State-Space Filter",
    description: "Von Mises circular filter with RTS smoother - native circular phase handling without unwrapping",
    analyze: analyzeCSF,
};

registerAlgorithm(circularSsmAlgorithm);
registerAlgorithm(csfAlgorithm);

export const DEFAULT_ALGORITHM_ID = CIRCULAR_SSM_ALGORITHM_ID;

export function analyzeWithAlgorithm(
    algorithmId: string,
    records: SleepRecord[],
    extraDays: number = 0
): CircadianAnalysis {
    const algorithm = getAlgorithm(algorithmId);
    if (!algorithm) {
        throw new Error(
            `Unknown algorithm: ${algorithmId}. Available: ${listAlgorithms()
                .map((a) => a.id)
                .join(", ")}`
        );
    }
    return algorithm.analyze(records, extraDays);
}
