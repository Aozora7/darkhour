import type { CircadianAnalysis } from "../types";
import type { DurationSmoothingConfig } from "../durationSmoothing";
import { DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS } from "../durationSmoothing";
import type { SleepRecord } from "../../../api/types";

export interface CSFState {
    phase: number;
    tau: number;
    phaseVar: number;
    tauVar: number;
    cov: number;
}

/** Derived output and edge horizons for one explicitly supplied smoothing timescale. */
export interface CSFSmoothingConfig {
    smoothingDays: number;
    outputRadiusDays: number;
    edgeBlendDays: number;
    edgeAnchorSigmaDays: number;
    edgeAnchorRadiusDays: number;
    edgeRegressionLookbackDays: number;
    startReferenceFirstDay: number;
    startReferenceLastDay: number;
}

export function createSmoothingConfig(smoothingDays: number): CSFSmoothingConfig {
    if (!Number.isFinite(smoothingDays) || smoothingDays <= 0) {
        throw new RangeError("CSF smoothing timescale must be finite and positive");
    }
    const scaledDays = (multiplier: number): number => Math.max(1, Math.ceil(smoothingDays * multiplier));
    return {
        smoothingDays,
        outputRadiusDays: scaledDays(1.6),
        edgeBlendDays: scaledDays(2.0),
        edgeAnchorSigmaDays: smoothingDays * 1.4,
        edgeAnchorRadiusDays: scaledDays(3.0),
        edgeRegressionLookbackDays: Math.max(14, scaledDays(6.0)),
        startReferenceFirstDay: scaledDays(3.0),
        startReferenceLastDay: scaledDays(5.0),
    };
}

export interface CSFConfig {
    processNoisePhase: number;
    processNoiseTau: number;
    measurementKappaBase: number;
    tauPrior: number;
    tauPriorVar: number;
    maxCorrectionPerStep: number;
    gateThreshold: number;
    tauPriorNoise: {
        forward: number;
        backward: number;
        none: number;
    };
    smoothingDays: number;
    durationSmoothing: DurationSmoothingConfig;
}

export interface CSFAnchor {
    dayNumber: number;
    midpointHour: number;
    weight: number;
    record: SleepRecord;
}

export interface CSFAnalysis extends CircadianAnalysis {
    states: CSFState[];
    algorithmId: "csf-v1";
    anchorCount: number;
}

export interface SmoothedState extends CSFState {
    smoothedPhase: number;
    smoothedTau: number;
    smoothedPhaseVar: number;
    smoothedTauVar: number;
}

export interface SegmentResult {
    days: import("../types").CircadianDay[];
    states: SmoothedState[];
    anchors: CSFAnchor[];
    anchorCount: number;
    residuals: number[];
    segFirstDay: number;
    segLastDay: number;
}

export const DEFAULT_CONFIG: CSFConfig = {
    processNoisePhase: 0.02,
    processNoiseTau: 0.0046,
    measurementKappaBase: 0.58,
    tauPrior: 24.64,
    tauPriorVar: 0.1,
    maxCorrectionPerStep: 4.0,
    gateThreshold: 6.0,
    tauPriorNoise: {
        forward: 0.1,
        backward: 1.0,
        none: 5.0,
    },
    smoothingDays: 5.1,
    durationSmoothing: {
        sigmaDays: DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS,
    },
};

export const MIN_ANCHORS = 2;
export const TAU_MIN = 22.0;
export const TAU_MAX = 27.0;
