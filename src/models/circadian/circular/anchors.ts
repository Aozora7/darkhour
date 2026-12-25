import type { SleepRecord } from "../../../api/types";
import type { CircularSsmAnchor } from "./types";
import {
    MS_PER_DAY,
    MS_PER_HOUR,
    hostOffsetAt,
    zonedDateStr,
    zonedDayStartMs,
    type OffsetMinutes,
} from "../../../utils/zonedTime";

const MIN_ANCHOR_WEIGHT = 0.05;
const NON_MAIN_WEIGHT_MULTIPLIER = 0.15;

export function normalizeCircularHour(hour: number): number {
    return ((hour % 24) + 24) % 24;
}

export function circularAnchorWeight(record: SleepRecord): number | null {
    const quality = record.sleepScore ?? 0;
    const durationFactor = Math.min(1, Math.max(0, (record.durationHours - 4) / 3));
    const weight = quality * durationFactor;
    if (weight < MIN_ANCHOR_WEIGHT) return null;
    return record.isMainSleep ? weight : weight * NON_MAIN_WEIGHT_MULTIPLIER;
}

function resolveStartOffset(record: SleepRecord, fallbackOffset: OffsetMinutes): OffsetMinutes {
    if (record.startTimeOffsetMinutes !== undefined) return record.startTimeOffsetMinutes;
    if (record.endTimeOffsetMinutes !== undefined) return record.endTimeOffsetMinutes;
    const startMs = record.startTime.getTime();
    return Number.isFinite(startMs) ? hostOffsetAt(startMs) : fallbackOffset;
}

export function usesRealStartDateIndexing(records: SleepRecord[], fallbackOffset: OffsetMinutes): boolean {
    return records.every((record) => {
        const offset = resolveStartOffset(record, fallbackOffset);
        return zonedDateStr(record.startTime.getTime(), offset) === record.dateOfSleep;
    });
}

/**
 * Extracts multi-sleep local-clock anchors for one segment.
 *
 * Real sleep records store `dateOfSleep` as the local calendar date of sleep
 * onset, which lags the sleep midpoint by one calendar day whenever sleep
 * starts before midnight and its midpoint falls after midnight. Indexing by the
 * midpoint's own local calendar date and per-record UTC offset aligns anchors
 * directly with `CircadianDay(date, nightStartHour, nightEndHour)` and
 * eliminates winter DST and pre-midnight phase biases.
 *
 * Synthetic test fixtures sometimes use `dateOfSleep` as an unwrapped cycle
 * index whose `startTime` drifts multiple days past `dateOfSleep`; those
 * fixtures are detected automatically and preserve their `dateOfSleep` indexing.
 */
export function prepareCircularSsmAnchors(
    records: SleepRecord[],
    globalFirstDate: string,
    fallbackOffset: OffsetMinutes
): CircularSsmAnchor[] {
    if (records.length === 0) return [];

    const realStartDate = usesRealStartDateIndexing(records, fallbackOffset);

    const globalFirstDateUtcMs = zonedDayStartMs(globalFirstDate, 0);
    const anchors: CircularSsmAnchor[] = [];

    for (const record of records) {
        const weight = circularAnchorWeight(record);
        if (weight === null) continue;

        const startOffset = resolveStartOffset(record, fallbackOffset);
        const endOffset = record.endTimeOffsetMinutes ?? startOffset;
        const midpointMs = record.startTime.getTime() + record.durationMs / 2;

        let anchorDate: string;
        let clockHour: number;
        if (realStartDate) {
            const startLocalDate = zonedDateStr(record.startTime.getTime(), startOffset);
            const midOffset =
                endOffset !== startOffset && zonedDateStr(midpointMs, endOffset) !== startLocalDate
                    ? endOffset
                    : startOffset;
            anchorDate = zonedDateStr(midpointMs, midOffset);
            clockHour = normalizeCircularHour((midpointMs - zonedDayStartMs(anchorDate, midOffset)) / MS_PER_HOUR);
        } else {
            anchorDate = record.dateOfSleep;
            const dayStartMs = zonedDayStartMs(anchorDate, startOffset);
            clockHour = normalizeCircularHour((midpointMs - dayStartMs) / MS_PER_HOUR);
        }

        const dayNumber = Math.round((zonedDayStartMs(anchorDate, 0) - globalFirstDateUtcMs) / MS_PER_DAY);
        anchors.push({
            dayNumber,
            clockHour,
            weight,
            record,
        });
    }

    anchors.sort((a, b) => a.dayNumber - b.dayNumber || b.weight - a.weight);
    return anchors;
}
