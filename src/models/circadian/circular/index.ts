/**
 * Circular State-Space Model Algorithm (circular-ssm-v1)
 *
 * 2D circular-phase / switching-drift hidden Markov filter-smoother ported from
 * https://github.com/Aozora7/darkhour-android.
 *
 * Module structure:
 *   index.ts     - Entry point: analyzeCircadianCircularSsm(), segmentation, gap handling
 *   types.ts     - Config, defaults, validation, and CircularSsmAnalysis
 *   anchors.ts   - Local-offset midpoint-date multi-sleep anchor extraction
 *   inference.ts - Exact 2D circular HMM forward-backward smoother and causal forecast
 */
import type { SleepRecord } from "../../../api/types";
import type { CircadianDay } from "../types";
import type { CircularSsmAnalysis, CircularSsmAnchor, CircularSsmConfig } from "./types";
import { CIRCULAR_SSM_ALGORITHM_ID, DEFAULT_CIRCULAR_SSM_CONFIG, validateCircularSsmConfig } from "./types";
import { smoothDurations } from "../durationSmoothing";
import { splitIntoSegments } from "../segments";
import { prepareCircularSsmAnchors, usesRealStartDateIndexing } from "./anchors";
import { inferCircularSsmSegment } from "./inference";
import {
    MS_PER_DAY,
    addDaysToDateStr,
    referenceOffset,
    zonedDateStr,
    zonedDayStartMs,
    type OffsetMinutes,
} from "../../../utils/zonedTime";

export { CIRCULAR_SSM_ALGORITHM_ID, DEFAULT_CIRCULAR_SSM_CONFIG };
export type { CircularSsmAnalysis, CircularSsmConfig } from "./types";

interface SegmentResult {
    firstDay: number;
    dataEndDay: number;
    anchorCount: number;
    days: CircadianDay[];
}

function emptyAnalysis(algorithmId: string): CircularSsmAnalysis {
    return {
        globalTau: 24,
        globalDailyDrift: 0,
        days: [],
        algorithmId,
        tau: 24,
        dailyDrift: 0,
        rSquared: 0,
        anchorCount: 0,
    };
}

function gapDay(date: string): CircadianDay {
    return {
        date,
        nightStartHour: 0,
        nightEndHour: 0,
        confidenceScore: 0,
        confidence: "low",
        localTau: 24,
        localDrift: 0,
        isForecast: false,
        isGap: true,
    };
}

function computeLastRecordDay(
    records: SleepRecord[],
    globalFirstDate: string,
    fallbackOffset: OffsetMinutes,
    realStartDate: boolean
): number {
    const globalFirstDateUtcMs = zonedDayStartMs(globalFirstDate, 0);
    let maxDay = -Infinity;

    if (realStartDate) {
        let maxEndMs = -Infinity;
        for (const record of records) {
            const endMs = record.endTime.getTime();
            if (endMs > maxEndMs) maxEndMs = endMs;
        }
        if (Number.isFinite(maxEndMs)) {
            const endDate = zonedDateStr(maxEndMs, fallbackOffset);
            maxDay = Math.round((zonedDayStartMs(endDate, 0) - globalFirstDateUtcMs) / MS_PER_DAY);
        }
    } else {
        for (const record of records) {
            const day = Math.round((zonedDayStartMs(record.dateOfSleep, 0) - globalFirstDateUtcMs) / MS_PER_DAY);
            if (day > maxDay) maxDay = day;
        }
    }

    return maxDay;
}

function analyzeSegment(
    records: SleepRecord[],
    globalFirstDate: string,
    fallbackOffset: OffsetMinutes,
    extraDays: number,
    config: CircularSsmConfig
): SegmentResult | null {
    const anchors = prepareCircularSsmAnchors(records, globalFirstDate, fallbackOffset);
    const distinctDays = new Set(anchors.map((a) => a.dayNumber));
    if (distinctDays.size < 2) return null;

    const firstDay = anchors[0]!.dayNumber;
    // Extend observed days through the last record's day (not just the last
    // anchor's) so trailing short/fragmented sleeps stay observed days and
    // forecasts align with the actogram's post-data rows.
    const realStartDate = usesRealStartDateIndexing(records, fallbackOffset);
    const lastRecordDay = computeLastRecordDay(records, globalFirstDate, fallbackOffset, realStartDate);
    const dataEndDay = Math.max(anchors[anchors.length - 1]!.dayNumber, lastRecordDay);
    const states = inferCircularSsmSegment(anchors, firstDay, dataEndDay, extraDays, config);
    if (states.length === 0) return null;

    const bestAnchorByDay = new Map<number, CircularSsmAnchor>();
    for (const anchor of anchors) {
        const existing = bestAnchorByDay.get(anchor.dayNumber);
        if (!existing || anchor.weight > existing.weight) {
            bestAnchorByDay.set(anchor.dayNumber, anchor);
        }
    }

    const durationObservations = [...bestAnchorByDay.values()].map((a) => ({
        dayNumber: a.dayNumber,
        durationHours: a.record.durationHours,
    }));
    const lastDay = states[states.length - 1]!.dayNumber;
    const durations = smoothDurations(durationObservations, firstDay, lastDay, config.durationSmoothing);

    const days: CircadianDay[] = states.map((state, index) => {
        const duration = durations[index]!;
        const midpoint = state.phase;
        const confidenceScore = state.concentration;
        return {
            date: addDaysToDateStr(globalFirstDate, state.dayNumber),
            nightStartHour: midpoint - duration / 2,
            nightEndHour: midpoint + duration / 2,
            confidenceScore,
            confidence: confidenceScore >= 0.6 ? "high" : confidenceScore >= 0.3 ? "medium" : "low",
            localTau: 24 + state.drift,
            localDrift: state.drift,
            anchorSleep: state.isForecast ? undefined : bestAnchorByDay.get(state.dayNumber)?.record,
            isForecast: state.isForecast,
            isGap: false,
        };
    });

    return {
        firstDay,
        dataEndDay,
        anchorCount: bestAnchorByDay.size,
        days,
    };
}

export function analyzeCircadianCircularSsm(
    records: SleepRecord[],
    extraDays: number = 0,
    config: CircularSsmConfig = DEFAULT_CIRCULAR_SSM_CONFIG,
    algorithmId: string = CIRCULAR_SSM_ALGORITHM_ID
): CircularSsmAnalysis {
    validateCircularSsmConfig(config);
    if (records.length === 0) return emptyAnalysis(algorithmId);

    const sorted = [...records].sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    const fallbackOffset = referenceOffset(sorted);
    const globalFirstDate = sorted[0]!.dateOfSleep;
    const recordSegments = splitIntoSegments(sorted);

    // Assign forecast days to the latest segment that has enough anchors to be
    // analyzed, so a trailing isolated record after a gap doesn't drop forecasts.
    let lastAnalyzableIndex = -1;
    for (let index = recordSegments.length - 1; index >= 0; index--) {
        const anchors = prepareCircularSsmAnchors(recordSegments[index]!, globalFirstDate, fallbackOffset);
        if (new Set(anchors.map((a) => a.dayNumber)).size >= 2) {
            lastAnalyzableIndex = index;
            break;
        }
    }

    const segments: SegmentResult[] = [];
    for (let index = 0; index < recordSegments.length; index++) {
        const result = analyzeSegment(
            recordSegments[index]!,
            globalFirstDate,
            fallbackOffset,
            index === lastAnalyzableIndex ? extraDays : 0,
            config
        );
        if (result !== null) segments.push(result);
    }

    if (segments.length === 0) return emptyAnalysis(algorithmId);

    const days: CircadianDay[] = [];
    for (let index = 0; index < segments.length; index++) {
        const segment = segments[index]!;
        if (index > 0) {
            const prevEndDay = segments[index - 1]!.dataEndDay;
            for (let day = prevEndDay + 1; day < segment.firstDay; day++) {
                days.push(gapDay(addDaysToDateStr(globalFirstDate, day)));
            }
        }
        days.push(...segment.days);
    }

    const observed = days.filter((d) => !d.isGap && !d.isForecast);
    const meanTau = observed.length > 0 ? observed.reduce((s, d) => s + d.localTau, 0) / observed.length : 24;
    const globalTau = Number.isFinite(meanTau) ? meanTau : 24;
    const anchorCount = segments.reduce((sum, s) => sum + s.anchorCount, 0);

    return {
        globalTau,
        globalDailyDrift: globalTau - 24,
        days,
        algorithmId,
        tau: globalTau,
        dailyDrift: globalTau - 24,
        rSquared: 0,
        anchorCount,
    };
}

export const _internals = {
    prepareCircularSsmAnchors,
    inferCircularSsmSegment,
    CIRCULAR_SSM_ALGORITHM_ID,
};
