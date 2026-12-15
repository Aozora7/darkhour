import type { SmoothedState, CSFAnchor, CSFSmoothingConfig } from "./types";
import { DEFAULT_CONFIG, TAU_MIN, TAU_MAX, createSmoothingConfig } from "./types";
import { normalizeAngle, resolveAmbiguity } from "./filter";

const MIN_EDGE_ANCHORS = 3;

interface UnwrappedHour {
    dayNumber: number;
    clockHour: number;
    weight: number;
}

interface RegressionResult {
    slope: number;
    intercept: number;
    unwrappedHours: UnwrappedHour[];
}

function buildUnwrappedHours(
    anchors: CSFAnchor[],
    dayStart: number,
    dayEnd: number,
    referencePhase: (dayNumber: number) => number | undefined
): RegressionResult | null {
    const selected = anchors.filter((a) => a.dayNumber >= dayStart && a.dayNumber <= dayEnd);
    if (selected.length < MIN_EDGE_ANCHORS) return null;

    // Resolve each circular observation against the continuous filtered state.
    // Chaining each anchor to the preceding raw anchor can select the wrong
    // 24-hour branch after an irregular or biphasic observation, then make the
    // edge regression overwrite a continuous state with a discontinuity.
    const unwrappedHours: UnwrappedHour[] = [];
    for (const anchor of selected) {
        const phase = referencePhase(anchor.dayNumber);
        if (phase === undefined) continue;
        unwrappedHours.push({
            dayNumber: anchor.dayNumber,
            clockHour: resolveAmbiguity(anchor.midpointHour, phase),
            weight: anchor.weight,
        });
    }
    if (unwrappedHours.length < MIN_EDGE_ANCHORS) return null;

    let sumW = 0,
        sumWx = 0,
        sumWy = 0,
        sumWxx = 0,
        sumWxy = 0;
    for (const a of unwrappedHours) {
        const w = a.weight;
        sumW += w;
        sumWx += w * a.dayNumber;
        sumWy += w * a.clockHour;
        sumWxx += w * a.dayNumber * a.dayNumber;
        sumWxy += w * a.dayNumber * a.clockHour;
    }
    const denom = sumW * sumWxx - sumWx * sumWx;
    if (Math.abs(denom) < 1e-10) return null;
    const slope = (sumW * sumWxy - sumWx * sumWy) / denom;
    const intercept = (sumWy - slope * sumWx) / sumW;

    return { slope, intercept, unwrappedHours };
}

function correctEndEdge(
    states: SmoothedState[],
    anchors: CSFAnchor[],
    segFirstDay: number,
    lastDataLocalDay: number,
    totalDays: number,
    smoothing: CSFSmoothingConfig
): void {
    const lastDataDay = segFirstDay + lastDataLocalDay;
    const eligibleAnchors = anchors.filter((a) => a.dayNumber <= lastDataDay);
    if (eligibleAnchors.length < MIN_EDGE_ANCHORS) return;

    const preferredStartDay = lastDataDay - smoothing.edgeRegressionLookbackDays;
    const minimumAnchorStartDay = eligibleAnchors[eligibleAnchors.length - MIN_EDGE_ANCHORS]!.dayNumber;
    const reg = buildUnwrappedHours(
        anchors,
        Math.min(preferredStartDay, minimumAnchorStartDay),
        lastDataDay,
        (dayNumber) => states[dayNumber - segFirstDay]?.smoothedPhase
    );
    if (!reg) return;

    const { slope, intercept, unwrappedHours } = reg;
    const edgeStart = Math.max(0, lastDataLocalDay - smoothing.edgeBlendDays);
    const edgeEnd = Math.min(lastDataLocalDay, totalDays);
    const regressionTau = Math.max(TAU_MIN, Math.min(TAU_MAX, 24 + slope));

    for (let localD = edgeStart; localD <= edgeEnd; localD++) {
        const state = states[localD];
        if (!state) continue;

        const globalD = segFirstDay + localD;

        let wResSum = 0;
        let wSum = 0;
        for (const a of unwrappedHours) {
            const dist = Math.abs(a.dayNumber - globalD);
            if (dist > smoothing.edgeAnchorRadiusDays) continue;
            const scaledDistance = dist / smoothing.edgeAnchorSigmaDays;
            const gw = Math.exp(-0.5 * scaledDistance * scaledDistance);
            const w = gw * a.weight;
            const trendAtAnchor = slope * a.dayNumber + intercept;
            wResSum += w * (a.clockHour - trendAtAnchor);
            wSum += w;
        }

        let phaseCorrection = 0;
        if (wSum >= 0.5) {
            const targetClockHour = slope * globalD + intercept + wResSum / wSum;
            const currentClockHour = normalizeAngle(state.smoothedPhase);
            let correction = targetClockHour - currentClockHour;
            while (correction > 12) correction -= 24;
            while (correction < -12) correction += 24;
            phaseCorrection = correction;
        }

        const t = (localD - edgeStart) / smoothing.edgeBlendDays;
        const blendWeight = t * t;

        state.smoothedPhase += blendWeight * phaseCorrection;
        state.smoothedTau += blendWeight * (regressionTau - state.smoothedTau);
    }

    if (lastDataLocalDay < totalDays) {
        const lastDataState = states[lastDataLocalDay];
        if (!lastDataState) return;

        const lastDataClockHour = normalizeAngle(lastDataState.smoothedPhase);
        const forecastSlope = Math.max(-1.5, Math.min(3.0, regressionTau - 24));
        const forecastTau = 24 + forecastSlope;

        for (let localD = lastDataLocalDay + 1; localD <= totalDays; localD++) {
            const state = states[localD];
            if (!state) continue;

            const dist = localD - lastDataLocalDay;
            const forecastClockHour = lastDataClockHour + forecastSlope * dist;

            const currentClockHour = normalizeAngle(state.smoothedPhase);
            let correction = forecastClockHour - currentClockHour;
            while (correction > 12) correction -= 24;
            while (correction < -12) correction += 24;

            state.smoothedPhase += correction;
            state.smoothedTau = forecastTau;
        }
    }
}

function correctStartEdgeFromInterior(states: SmoothedState[], smoothing: CSFSmoothingConfig): void {
    const refStart = smoothing.startReferenceFirstDay;
    const refEnd = smoothing.startReferenceLastDay;

    if (states.length <= refEnd) return;

    const refPoints: { localD: number; phase: number }[] = [];
    for (let localD = refStart; localD <= refEnd && localD < states.length; localD++) {
        const s = states[localD];
        if (s) {
            refPoints.push({ localD, phase: s.smoothedPhase });
        }
    }

    if (refPoints.length < 5) return;

    let n = 0,
        sumX = 0,
        sumY = 0,
        sumXX = 0,
        sumXY = 0;
    for (const p of refPoints) {
        n++;
        sumX += p.localD;
        sumY += p.phase;
        sumXX += p.localD * p.localD;
        sumXY += p.localD * p.phase;
    }

    const denom = n * sumXX - sumX * sumX;
    if (Math.abs(denom) < 1e-10) return;

    const slope = (n * sumXY - sumX * sumY) / denom;
    const intercept = (sumY - slope * sumX) / n;

    for (let localD = 0; localD < smoothing.edgeBlendDays && localD < states.length; localD++) {
        const state = states[localD];
        if (!state) continue;

        const targetPhase = slope * localD + intercept;
        const correction = Math.max(-6, Math.min(6, targetPhase - state.smoothedPhase));
        const t = 1 - localD / smoothing.edgeBlendDays;
        state.smoothedPhase += t * t * correction;
    }
}

export function correctEdges(
    states: SmoothedState[],
    anchors: CSFAnchor[],
    segFirstDay: number,
    lastDataLocalDay: number,
    totalDays: number,
    smoothing: CSFSmoothingConfig = createSmoothingConfig(DEFAULT_CONFIG.smoothingDays)
): void {
    if (anchors.length < MIN_EDGE_ANCHORS) return;
    if (lastDataLocalDay < smoothing.edgeBlendDays) return;

    correctStartEdgeFromInterior(states, smoothing);
    correctEndEdge(states, anchors, segFirstDay, lastDataLocalDay, totalDays, smoothing);
}

export function smoothOutputStates(
    states: SmoothedState[],
    smoothing: CSFSmoothingConfig = createSmoothingConfig(DEFAULT_CONFIG.smoothingDays)
): SmoothedState[] {
    if (states.length < 3) return states;

    const smoothed: SmoothedState[] = states.map((s) => ({ ...s }));

    for (let i = 0; i < states.length; i++) {
        let phaseSum = 0;
        let tauSum = 0;
        let weightSum = 0;

        const start = Math.max(0, i - smoothing.outputRadiusDays);
        const end = Math.min(states.length - 1, i + smoothing.outputRadiusDays);
        for (let j = start; j <= end; j++) {
            const dist = Math.abs(j - i);
            const scaledDistance = dist / smoothing.smoothingDays;
            const weight = Math.exp(-0.5 * scaledDistance * scaledDistance);
            phaseSum += weight * states[j]!.smoothedPhase;
            tauSum += weight * states[j]!.smoothedTau;
            weightSum += weight;
        }

        if (weightSum > 0) {
            smoothed[i]!.smoothedPhase = phaseSum / weightSum;
            smoothed[i]!.smoothedTau = tauSum / weightSum;
        }
    }

    return smoothed;
}
