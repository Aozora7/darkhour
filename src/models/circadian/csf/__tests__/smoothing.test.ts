import { describe, it, expect } from "vitest";
import { createSmoothingConfig } from "../types";
import type { CSFAnchor, SmoothedState } from "../types";
import { correctEdges, smoothOutputStates } from "../smoothing";
import { analyzeCircadian } from "../index";
import { circularDiff } from "../filter";
import type { SleepRecord } from "../../../../api/types";
import { MS_PER_DAY, zonedDateStr } from "../../../../utils/zonedTime";

function makeRecord(overrides: Partial<SleepRecord> = {}): SleepRecord {
    const startTime = overrides.startTime ?? new Date("2026-07-15T00:00:00Z");
    const durationMs = overrides.durationMs ?? 8 * 3_600_000;
    const endTime = overrides.endTime ?? new Date(startTime.getTime() + durationMs);
    return {
        logId: 1,
        dateOfSleep: "2026-07-15",
        startTime,
        endTime,
        startTimeOffsetMinutes: 0,
        endTimeOffsetMinutes: 0,
        durationMs,
        durationHours: durationMs / 3_600_000,
        efficiency: 90,
        minutesAsleep: 450,
        minutesAwake: 30,
        isMainSleep: true,
        sleepScore: 0.85,
        ...overrides,
    };
}

function makeSmoothedState(phase: number, tau: number): SmoothedState {
    return {
        phase,
        tau,
        phaseVar: 0.5,
        tauVar: 0.1,
        cov: 0,
        smoothedPhase: phase,
        smoothedTau: tau,
        smoothedPhaseVar: 0.5,
        smoothedTauVar: 0.1,
    };
}

function sleepAtMidpoint(firstDateMs: number, dayOffset: number, midpointHour: number, weight: number): SleepRecord {
    const dayStartMs = firstDateMs + dayOffset * MS_PER_DAY;
    const midMs = dayStartMs + midpointHour * 3_600_000;
    const startTime = new Date(midMs - 4 * 3_600_000);
    const endTime = new Date(midMs + 4 * 3_600_000);
    return makeRecord({
        logId: dayOffset + 1,
        dateOfSleep: zonedDateStr(dayStartMs, 0),
        startTime,
        endTime,
        durationMs: 8 * 3_600_000,
        durationHours: 8.0,
        sleepScore: weight,
        startTimeOffsetMinutes: 0,
        endTimeOffsetMinutes: 0,
    });
}

describe("createSmoothingConfig", () => {
    it("five-day timescale preserves original output and edge horizons", () => {
        const smoothing = createSmoothingConfig(5.0);

        expect(smoothing.smoothingDays).toBe(5.0);
        expect(smoothing.outputRadiusDays).toBe(8);
        expect(smoothing.edgeBlendDays).toBe(10);
        expect(smoothing.edgeAnchorSigmaDays).toBe(7.0);
        expect(smoothing.edgeAnchorRadiusDays).toBe(15);
        expect(smoothing.edgeRegressionLookbackDays).toBe(30);
        expect(smoothing.startReferenceFirstDay).toBe(15);
        expect(smoothing.startReferenceLastDay).toBe(25);
    });

    it("rejects non-positive or non-finite smoothingDays", () => {
        expect(() => createSmoothingConfig(0)).toThrow(RangeError);
        expect(() => createSmoothingConfig(-2)).toThrow(RangeError);
        expect(() => createSmoothingConfig(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    });
});

describe("smoothOutputStates", () => {
    it("wider output smoothing dampens short tau changes", () => {
        const states = [24.0, 24.0, 27.0, 24.0, 24.0].map((tau, day) => makeSmoothedState(day, tau));

        const narrow = smoothOutputStates(states, createSmoothingConfig(2.0));
        const wide = smoothOutputStates(states, createSmoothingConfig(5.0));

        expect(wide[2]!.smoothedTau).toBeLessThan(narrow[2]!.smoothedTau);
    });
});

describe("correctEdges", () => {
    it("blends tau into forecast regression at the end edge", () => {
        const anchors: CSFAnchor[] = Array.from({ length: 31 }, (_, day) => ({
            dayNumber: day,
            midpointHour: 3.0 + day,
            weight: 1.0,
            record: makeRecord({ logId: day }),
        }));
        const states = Array.from({ length: 36 }, (_, day) => makeSmoothedState(3.0 + day, 24.0));

        correctEdges(states, anchors, 0, 30, 35, createSmoothingConfig(5.0));

        expect(states[20]!.smoothedTau).toBeCloseTo(24.0, 9);
        expect(states[25]!.smoothedTau).toBeGreaterThan(24.0);
        expect(states[25]!.smoothedTau).toBeLessThan(25.0);
        expect(states[30]!.smoothedTau).toBeCloseTo(25.0, 9);
        for (const s of states.slice(31)) {
            expect(s.smoothedTau).toBeCloseTo(25.0, 9);
        }
    });

    it("expands edge regression lookback to include minimum anchor support", () => {
        const anchors: CSFAnchor[] = [0, 10, 20, 30].map((day) => ({
            dayNumber: day,
            midpointHour: 3.0 + day * 0.5,
            weight: 1.0,
            record: makeRecord({ logId: day }),
        }));
        const states = Array.from({ length: 33 }, (_, day) => makeSmoothedState(3.0 + day * 0.5, 24.0));

        correctEdges(states, anchors, 0, 30, 32, createSmoothingConfig(2.0));

        expect(states[states.length - 1]!.smoothedTau).toBeCloseTo(24.5, 9);
    });

    it("irregular biphasic tail does not flip to the wrong circadian cycle", () => {
        const firstDateMs = Date.UTC(2026, 6, 15);
        const stable = Array.from({ length: 19 }, (_, day) => sleepAtMidpoint(firstDateMs, day, 6.5 + day * 0.18, 0.8));
        const irregularTail = [
            sleepAtMidpoint(firstDateMs, 21, 6.75, 0.1),
            sleepAtMidpoint(firstDateMs, 22, 21.88, 0.11),
            sleepAtMidpoint(firstDateMs, 24, 13.82, 0.75),
            sleepAtMidpoint(firstDateMs, 25, 13.37, 0.84),
        ];

        const analysis = analyzeCircadian([...stable, ...irregularTail], 7);
        const cutoffDate = zonedDateStr(firstDateMs + 18 * MS_PER_DAY, 0);
        const recentObserved = analysis.days.filter((d) => !d.isForecast && d.date >= cutoffDate);
        const recentMidpoints = recentObserved.map((d) => (d.nightStartHour + d.nightEndHour) / 2);

        let largestStep = 0;
        for (let i = 1; i < recentMidpoints.length; i++) {
            largestStep = Math.max(largestStep, Math.abs(circularDiff(recentMidpoints[i]!, recentMidpoints[i - 1]!)));
        }
        const finalMidpoint = recentMidpoints[recentMidpoints.length - 1]!;

        expect(largestStep).toBeLessThan(4.0);
        expect(Math.abs(circularDiff(finalMidpoint, 13.5))).toBeLessThan(3.0);
    });
});
