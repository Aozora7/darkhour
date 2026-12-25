import type { CircadianAnalysis } from "../types";
import type { DurationSmoothingConfig } from "../durationSmoothing";
import { DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS } from "../durationSmoothing";
import type { SleepRecord } from "../../../api/types";

export const CIRCULAR_SSM_ALGORITHM_ID = "circular-ssm-v1";

export const DEFAULT_PHASE_BINS = 48;
export const DEFAULT_DRIFT_MIN = -1.6;
export const DEFAULT_DRIFT_MAX = 2.6;
export const DEFAULT_DRIFT_STEP = 0.2;

/**
 * Configuration for the 2D circular-phase / switching-drift state-space
 * estimator (`circular-ssm-v1`).
 */
export interface CircularSsmConfig {
    obsSigmaHours: number;
    phaseSigmaHours: number;
    driftDiffusionProb: number;
    regimeJumpProb: number;
    outlierProb: number;
    forecastHistoryBlend: number;
    forecastFastCap: number;
    forecastRevertTauDays: number;
    phaseBins: number;
    driftMin: number;
    driftMax: number;
    driftStep: number;
    durationSmoothing: DurationSmoothingConfig;
}

export const DEFAULT_CIRCULAR_SSM_CONFIG: CircularSsmConfig = {
    obsSigmaHours: 2.25,
    phaseSigmaHours: 0.55,
    driftDiffusionProb: 0.004,
    regimeJumpProb: 0.004,
    outlierProb: 0.1,
    forecastHistoryBlend: 0.72,
    forecastFastCap: 1.15,
    forecastRevertTauDays: 10.0,
    phaseBins: DEFAULT_PHASE_BINS,
    driftMin: DEFAULT_DRIFT_MIN,
    driftMax: DEFAULT_DRIFT_MAX,
    driftStep: DEFAULT_DRIFT_STEP,
    durationSmoothing: {
        sigmaDays: DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS,
    },
};

export function validateCircularSsmConfig(config: CircularSsmConfig): void {
    if (!Number.isFinite(config.obsSigmaHours) || config.obsSigmaHours <= 0) {
        throw new RangeError("obsSigmaHours must be finite and positive");
    }
    if (!Number.isFinite(config.phaseSigmaHours) || config.phaseSigmaHours <= 0) {
        throw new RangeError("phaseSigmaHours must be finite and positive");
    }
    if (
        !Number.isFinite(config.driftDiffusionProb) ||
        config.driftDiffusionProb < 0 ||
        config.driftDiffusionProb > 0.49
    ) {
        throw new RangeError("driftDiffusionProb must be in [0, 0.49]");
    }
    if (!Number.isFinite(config.regimeJumpProb) || config.regimeJumpProb < 0 || config.regimeJumpProb > 0.5) {
        throw new RangeError("regimeJumpProb must be in [0, 0.5]");
    }
    if (!Number.isFinite(config.outlierProb) || config.outlierProb < 0 || config.outlierProb > 0.99) {
        throw new RangeError("outlierProb must be in [0, 0.99]");
    }
    if (
        !Number.isFinite(config.forecastHistoryBlend) ||
        config.forecastHistoryBlend < 0 ||
        config.forecastHistoryBlend > 1
    ) {
        throw new RangeError("forecastHistoryBlend must be in [0, 1]");
    }
    if (!Number.isFinite(config.forecastFastCap) || config.forecastFastCap <= 0) {
        throw new RangeError("forecastFastCap must be finite and positive");
    }
    if (!Number.isFinite(config.forecastRevertTauDays) || config.forecastRevertTauDays <= 0) {
        throw new RangeError("forecastRevertTauDays must be finite and positive");
    }
    if (!Number.isInteger(config.phaseBins) || config.phaseBins < 12) {
        throw new RangeError("phaseBins must be an integer >= 12");
    }
    if (
        !Number.isFinite(config.driftMin) ||
        !Number.isFinite(config.driftMax) ||
        !Number.isFinite(config.driftStep) ||
        config.driftMin >= config.driftMax ||
        config.driftStep <= 0
    ) {
        throw new RangeError("driftMin must be < driftMax and driftStep must be > 0");
    }
}

export interface CircularSsmAnchor {
    dayNumber: number;
    clockHour: number;
    weight: number;
    record: SleepRecord;
}

export interface CircularSsmDayState {
    dayNumber: number;
    phase: number;
    drift: number;
    concentration: number;
    isForecast: boolean;
}

export interface CircularSsmAnalysis extends CircadianAnalysis {
    algorithmId: string;
    anchorCount: number;
}
