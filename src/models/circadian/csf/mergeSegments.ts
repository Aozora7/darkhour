import type { CircadianDay } from "../types";
import type { CSFAnalysis, SegmentResult } from "./types";
import {
    MS_PER_DAY,
    browserOffsetMinutes,
    type OffsetMinutes,
    zonedDateStr,
    zonedDayStartMs,
} from "../../../utils/zonedTime";

export const ALGORITHM_ID = "csf-v1";

/**
 * Merge per-segment results into one analysis.
 *
 * @param globalFirstDateMs - Instant of midnight (in `globalOffset`) on the first day
 * @param globalOffset - The dataset's reference UTC offset in minutes east of UTC
 */
export function mergeSegmentResults(
    segments: SegmentResult[],
    globalFirstDateMs: number,
    globalOffset: OffsetMinutes = browserOffsetMinutes()
): CSFAnalysis {
    const empty: CSFAnalysis = {
        globalTau: 24,
        globalDailyDrift: 0,
        days: [],
        algorithmId: ALGORITHM_ID,
        tau: 24,
        dailyDrift: 0,
        rSquared: 0,
        states: [],
        anchorCount: 0,
    };

    if (segments.length === 0) return empty;

    segments.sort((a, b) => a.segFirstDay - b.segFirstDay);

    const allDays: CircadianDay[] = [];
    const allStates: SegmentResult["states"] = [];
    const allResiduals: number[] = [];
    let anchorCount = 0;

    for (let si = 0; si < segments.length; si++) {
        const seg = segments[si]!;

        if (si > 0) {
            const prevEnd = segments[si - 1]!.segLastDay;
            for (let d = prevEnd + 1; d < seg.segFirstDay; d++) {
                const dateStr = zonedDateStr(globalFirstDateMs + d * MS_PER_DAY, globalOffset);
                allDays.push({
                    date: dateStr,
                    nightStartHour: 0,
                    nightEndHour: 0,
                    confidenceScore: 0,
                    confidence: "low",
                    localTau: 24,
                    localDrift: 0,
                    isForecast: false,
                    isGap: true,
                });
            }
        }

        allDays.push(...seg.days);
        allStates.push(...seg.states);
        allResiduals.push(...seg.residuals);
        anchorCount += seg.anchorCount;
    }

    // Compute weighted linear regression slope within each contiguous segment
    // (avoiding lost 24h phase wraps across multi-week gaps), then combine
    // segment slopes weighted by each segment's total confidence.
    let weightedSlopeSum = 0;
    let totalSegWeight = 0;

    for (const seg of segments) {
        const overlayMids: { x: number; y: number; w: number }[] = [];
        let prevMid = -Infinity;

        for (const day of seg.days) {
            if (day.isForecast || day.isGap) continue;
            let mid = (day.nightStartHour + day.nightEndHour) / 2;

            if (prevMid > -Infinity) {
                while (mid - prevMid > 12) mid -= 24;
                while (prevMid - mid > 12) mid += 24;
            }

            const globalD = Math.round((zonedDayStartMs(day.date, globalOffset) - globalFirstDateMs) / MS_PER_DAY);
            overlayMids.push({ x: globalD, y: mid, w: day.confidenceScore });
            prevMid = mid;
        }

        if (overlayMids.length < 2) continue;

        let sumW = 0,
            sumWX = 0,
            sumWY = 0,
            sumWXX = 0,
            sumWXY = 0;
        for (const p of overlayMids) {
            sumW += p.w;
            sumWX += p.w * p.x;
            sumWY += p.w * p.y;
            sumWXX += p.w * p.x * p.x;
            sumWXY += p.w * p.x * p.y;
        }
        const denom = sumW * sumWXX - sumWX * sumWX;
        if (denom !== 0 && sumW !== 0) {
            const slope = (sumW * sumWXY - sumWX * sumWY) / denom;
            weightedSlopeSum += slope * sumW;
            totalSegWeight += sumW;
        }
    }

    const globalTau = totalSegWeight > 0 ? 24 + weightedSlopeSum / totalSegWeight : 24;
    const globalDrift = globalTau - 24;

    allResiduals.sort((a, b) => a - b);
    const medResidual = allResiduals.length > 0 ? allResiduals[Math.floor(allResiduals.length / 2)]! : 0;

    return {
        globalTau,
        globalDailyDrift: globalDrift,
        days: allDays,
        algorithmId: ALGORITHM_ID,
        tau: globalTau,
        dailyDrift: globalDrift,
        rSquared: 1 - Math.min(1, medResidual / 3),
        states: allStates,
        anchorCount,
    };
}
