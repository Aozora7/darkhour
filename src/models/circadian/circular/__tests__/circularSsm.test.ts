import { describe, it, expect } from "vitest";
import type { SleepRecord } from "../../../../api/types";
import { analyzeWithAlgorithm, DEFAULT_ALGORITHM_ID } from "../../index";
import { analyzeCircadianCircularSsm, CIRCULAR_SSM_ALGORITHM_ID } from "../index";
import { buildActogramRows } from "../../../actogramData";
import { generateSyntheticRecords } from "../../../__tests__/fixtures/synthetic";
import { addDaysToDateStr, MS_PER_HOUR, zonedDateStr, zonedDayStartMs } from "../../../../utils/zonedTime";

function normalize(hour: number): number {
    return ((hour % 24) + 24) % 24;
}

function circDiff(a: number, b: number): number {
    let d = normalize(a) - normalize(b);
    if (d > 12) d -= 24;
    if (d <= -12) d += 24;
    return d;
}

function makeSleepRecord(overrides: Partial<SleepRecord> = {}): SleepRecord {
    const startTime = overrides.startTime ?? new Date("2025-01-01T23:00:00Z");
    const durationMs = overrides.durationMs ?? 8 * MS_PER_HOUR;
    const endTime = overrides.endTime ?? new Date(startTime.getTime() + durationMs);
    const startOffset = overrides.startTimeOffsetMinutes ?? 0;
    const endOffset = overrides.endTimeOffsetMinutes ?? startOffset;
    return {
        logId: overrides.logId ?? 1,
        dateOfSleep: overrides.dateOfSleep ?? zonedDateStr(startTime.getTime(), startOffset),
        startTime,
        endTime,
        startTimeOffsetMinutes: startOffset,
        endTimeOffsetMinutes: endOffset,
        durationMs,
        durationHours: overrides.durationHours ?? durationMs / MS_PER_HOUR,
        efficiency: overrides.efficiency ?? 90,
        minutesAsleep: overrides.minutesAsleep ?? Math.round((durationMs / 60_000) * 0.9),
        minutesAwake: overrides.minutesAwake ?? Math.round((durationMs / 60_000) * 0.1),
        isMainSleep: overrides.isMainSleep ?? true,
        sleepScore: overrides.sleepScore ?? 0.9,
    };
}

describe("circular-ssm-v1 analyzer", () => {
    it("is registered as the default algorithm", () => {
        expect(DEFAULT_ALGORITHM_ID).toBe(CIRCULAR_SSM_ALGORITHM_ID);
    });

    it("handles empty and single-record inputs gracefully", () => {
        const empty = analyzeCircadianCircularSsm([], 7);
        expect(empty.algorithmId).toBe(CIRCULAR_SSM_ALGORITHM_ID);
        expect(empty.days).toHaveLength(0);
        expect(empty.anchorCount).toBe(0);

        const single = analyzeCircadianCircularSsm([makeSleepRecord()], 7);
        expect(single.days).toHaveLength(0);
        expect(single.anchorCount).toBe(0);
    });

    it("recovers free-running, entrained, and sub-24h tau", () => {
        const cases: [number, number][] = [
            [24.0, 0.15],
            [25.0, 0.15],
            [23.0, 0.2],
        ];
        for (const [expectedTau, tolerance] of cases) {
            const records = generateSyntheticRecords({
                tau: expectedTau,
                days: 90,
                noise: 0.15,
                seed: 42,
                quality: 0.9,
            });
            const analysis = analyzeWithAlgorithm(CIRCULAR_SSM_ALGORITHM_ID, records, 14);
            expect(analysis.algorithmId).toBe(CIRCULAR_SSM_ALGORITHM_ID);
            expect(analysis.days.filter((d) => d.isForecast)).toHaveLength(14);
            expect(
                analysis.days.every((d) => Number.isFinite(d.nightStartHour) && Number.isFinite(d.nightEndHour))
            ).toBe(true);
            expect(Math.abs(analysis.globalTau - expectedTau)).toBeLessThanOrEqual(tolerance);
        }
    });

    it("aligns pre-midnight real sleep records to midpoint date without DST bias", () => {
        // Real records store dateOfSleep = start local date.
        // Simulate 40 days of entrained 22:00-06:00 sleep (midpoint 02:00 next day)
        // with a DST shift from +03:00 (180m) to +02:00 (120m) halfway through.
        const start = "2025-10-10";
        const records: SleepRecord[] = [];
        for (let day = 0; day < 40; day++) {
            const startDate = addDaysToDateStr(start, day);
            const offset = day < 20 ? 180 : 120;
            const startMs = zonedDayStartMs(startDate, offset) + 22 * MS_PER_HOUR;
            const endMs = startMs + 8 * MS_PER_HOUR;
            records.push(
                makeSleepRecord({
                    logId: 100 + day,
                    dateOfSleep: startDate,
                    startTime: new Date(startMs),
                    endTime: new Date(endMs),
                    durationMs: 8 * MS_PER_HOUR,
                    durationHours: 8,
                    sleepScore: 0.9,
                    startTimeOffsetMinutes: offset,
                    endTimeOffsetMinutes: offset,
                })
            );
        }

        const analysis = analyzeCircadianCircularSsm(records, 5);
        const observed = analysis.days.filter((d) => !d.isGap && !d.isForecast);

        // First sleep starts 2025-10-10 22:00 -> midpoint is 2025-10-11 02:00.
        expect(observed[0]!.date).toBe("2025-10-11");
        expect(observed[observed.length - 1]!.date).toBe("2025-11-19");

        const summerMidpoints = observed.slice(0, 15).map((d) => normalize((d.nightStartHour + d.nightEndHour) / 2));
        const winterMidpoints = observed.slice(-15).map((d) => normalize((d.nightStartHour + d.nightEndHour) / 2));
        const summerError =
            summerMidpoints.reduce((sum, m) => sum + Math.abs(circDiff(m, 2)), 0) / summerMidpoints.length;
        const winterError =
            winterMidpoints.reduce((sum, m) => sum + Math.abs(circDiff(m, 2)), 0) / winterMidpoints.length;

        expect(summerError).toBeLessThan(0.25);
        expect(winterError).toBeLessThan(0.25);
    });

    it("emits gap days across long breaks and forecasts only the final segment", () => {
        const seg1 = generateSyntheticRecords({ days: 25, tau: 24.5, noise: 0.1, seed: 10 });
        const gapShiftMs = 50 * 24 * MS_PER_HOUR;
        const seg2 = generateSyntheticRecords({ days: 25, tau: 24.5, noise: 0.1, seed: 11 }).map((r) => ({
            ...r,
            logId: r.logId + 5000,
            dateOfSleep: addDaysToDateStr(r.dateOfSleep, 50),
            startTime: new Date(r.startTime.getTime() + gapShiftMs),
            endTime: new Date(r.endTime.getTime() + gapShiftMs),
        }));

        const analysis = analyzeCircadianCircularSsm([...seg1, ...seg2], 7);
        const gapDays = analysis.days.filter((d) => d.isGap);
        const forecastDays = analysis.days.filter((d) => d.isForecast);

        expect(gapDays.length).toBeGreaterThan(14);
        expect(forecastDays).toHaveLength(7);
        expect(forecastDays.every((d) => d.date > gapDays[gapDays.length - 1]!.date)).toBe(true);
    });

    it("tracks scalloped breakout sweep without cycle slip", () => {
        // 30d slow DSPD (+0.1h/d) -> 8d rapid scalloped sweep (+2.0h/d) -> 25d slow DSPD (+0.1h/d)
        const startDate = "2025-03-01";
        const trueMidpoints: number[] = [];
        let phase = 7.0;
        for (let d = 0; d < 63; d++) {
            trueMidpoints.push(phase);
            phase += d < 30 ? 0.1 : d < 38 ? 2.0 : 0.1;
        }

        const records = trueMidpoints.map((mid, d) => {
            const date = addDaysToDateStr(startDate, d);
            const midClock = normalize(mid);
            const midMs = zonedDayStartMs(date, 0) + Math.round(midClock * MS_PER_HOUR);
            const startMs = midMs - 4 * MS_PER_HOUR;
            const endMs = midMs + 4 * MS_PER_HOUR;
            return makeSleepRecord({
                logId: 500 + d,
                dateOfSleep: zonedDateStr(startMs, 0),
                startTime: new Date(startMs),
                endTime: new Date(endMs),
                durationMs: 8 * MS_PER_HOUR,
                durationHours: 8,
                sleepScore: 0.9,
                startTimeOffsetMinutes: 0,
                endTimeOffsetMinutes: 0,
            });
        });

        const analysis = analyzeCircadianCircularSsm(records);
        const byDate = new Map(analysis.days.filter((d) => !d.isGap && !d.isForecast).map((d) => [d.date, d]));
        const errors: number[] = [];
        for (let d = 0; d < trueMidpoints.length; d++) {
            const day = byDate.get(addDaysToDateStr(startDate, d));
            if (day) {
                errors.push(Math.abs(circDiff((day.nightStartHour + day.nightEndHour) / 2, trueMidpoints[d]!)));
            }
        }

        expect(errors).toHaveLength(trueMidpoints.length);
        const maxError = Math.max(...errors);
        const meanError = errors.reduce((s, e) => s + e, 0) / errors.length;
        expect(maxError).toBeLessThan(2.5);
        expect(meanError).toBeLessThan(0.75);
    });

    it("resists single extreme endpoint outlier and preserves edge continuity", () => {
        const base = generateSyntheticRecords({
            days: 80,
            tau: 24.8,
            noise: 0.15,
            seed: 77,
            quality: 0.9,
        });
        const last = base[base.length - 1]!;
        const withOutlier = [
            ...base.slice(0, -1),
            {
                ...last,
                startTime: new Date(last.startTime.getTime() + 7 * MS_PER_HOUR),
                endTime: new Date(last.endTime.getTime() + 7 * MS_PER_HOUR),
            },
        ];

        const cleanAnalysis = analyzeCircadianCircularSsm(base, 14);
        const outlierAnalysis = analyzeCircadianCircularSsm(withOutlier, 14);

        const cleanEdge = cleanAnalysis.days.filter((d) => !d.isForecast && !d.isGap).pop()!;
        const outlierEdge = outlierAnalysis.days.filter((d) => !d.isForecast && !d.isGap).pop()!;

        const edgeShift = Math.abs(
            circDiff(
                (outlierEdge.nightStartHour + outlierEdge.nightEndHour) / 2,
                (cleanEdge.nightStartHour + cleanEdge.nightEndHour) / 2
            )
        );
        const driftShift = Math.abs(outlierEdge.localDrift - cleanEdge.localDrift);
        expect(edgeShift).toBeLessThan(1.0);
        expect(driftShift).toBeLessThan(0.25);

        const firstForecast = cleanAnalysis.days.find((d) => d.isForecast)!;
        const edgeStep = circDiff(
            (firstForecast.nightStartHour + firstForecast.nightEndHour) / 2,
            (cleanEdge.nightStartHour + cleanEdge.nightEndHour) / 2
        );
        expect(Math.abs(edgeStep - cleanEdge.localDrift)).toBeLessThan(0.25);
    });

    it("recovers free-running drift after temporary alarm truncation", () => {
        const start = "2024-01-01";
        const records = generateSyntheticRecords({
            days: 110,
            tau: 25.0,
            noise: 0.15,
            seed: 33,
            quality: 1.0,
        }).map((record) => {
            const day = Math.round(
                (zonedDayStartMs(record.dateOfSleep, 0) - zonedDayStartMs(start, 0)) / (24 * MS_PER_HOUR)
            );
            if (day < 60 || day > 67) return record;
            const truncatedMs = 4.5 * MS_PER_HOUR;
            return {
                ...record,
                endTime: new Date(record.startTime.getTime() + truncatedMs),
                durationMs: truncatedMs,
                durationHours: 4.5,
                minutesAsleep: 240,
                minutesAwake: 30,
                sleepScore: 0.45,
            };
        });

        const analysis = analyzeCircadianCircularSsm(records);
        const recoveryStartDate = addDaysToDateStr(start, 75);
        const postRecovery = analysis.days
            .filter((d) => !d.isGap && !d.isForecast && d.date >= recoveryStartDate)
            .slice(0, 15);
        const postRecoveryDrift = postRecovery.reduce((s, d) => s + d.localDrift, 0) / postRecovery.length;

        expect(postRecoveryDrift).toBeGreaterThan(0.75);
    });

    it("preserves true phase on multi-sleep days with secondary naps", () => {
        const records = generateSyntheticRecords({
            days: 60,
            tau: 24.7,
            noise: 0.15,
            seed: 19,
            quality: 0.9,
            napFraction: 0.4,
        });
        const analysis = analyzeCircadianCircularSsm(records);
        expect(Math.abs(analysis.globalTau - 24.7)).toBeLessThan(0.15);
    });

    it("adapts cleanly across abrupt entrainment release", () => {
        const records = generateSyntheticRecords({
            days: 110,
            noise: 0.15,
            seed: 55,
            quality: 1.0,
            tauSegments: [
                { untilDay: 75, tau: 24.0 },
                { untilDay: 110, tau: 25.0 },
            ],
        });
        const analysis = analyzeCircadianCircularSsm(records, 14);
        const observed = analysis.days.filter((d) => !d.isGap && !d.isForecast);
        const entrained = observed.slice(20, 65);
        const released = observed.slice(-15);
        const entrainedDrift = entrained.reduce((s, d) => s + d.localDrift, 0) / entrained.length;
        const releasedDrift = released.reduce((s, d) => s + d.localDrift, 0) / released.length;

        expect(Math.abs(entrainedDrift)).toBeLessThan(0.15);
        expect(releasedDrift).toBeGreaterThan(0.75);
    });

    it("starts forecasts after trailing short sleeps and aligns with actogram rows", () => {
        // 15 days of full 8h sleeps (anchors), followed by 3 days of short (<4h) biphasic sleeps (non-anchors).
        const start = "2026-12-08";
        const records: SleepRecord[] = [];
        for (let day = 0; day < 15; day++) {
            const date = addDaysToDateStr(start, day);
            const startMs = zonedDayStartMs(date, 120) + 4 * MS_PER_HOUR;
            records.push(
                makeSleepRecord({
                    logId: 1000 + day,
                    dateOfSleep: date,
                    startTime: new Date(startMs),
                    endTime: new Date(startMs + 8 * MS_PER_HOUR),
                    durationMs: 8 * MS_PER_HOUR,
                    durationHours: 8,
                    sleepScore: 0.9,
                    startTimeOffsetMinutes: 120,
                    endTimeOffsetMinutes: 120,
                })
            );
        }
        // Dec 23, Dec 24, Dec 25: short sleeps (<4h) that don't qualify as anchors.
        for (let day = 15; day < 18; day++) {
            const date = addDaysToDateStr(start, day);
            const bout1Start = zonedDayStartMs(date, 120) + 11 * MS_PER_HOUR;
            const bout2Start = zonedDayStartMs(date, 120) + 19 * MS_PER_HOUR;
            records.push(
                makeSleepRecord({
                    logId: 2000 + day * 2,
                    dateOfSleep: date,
                    startTime: new Date(bout1Start),
                    endTime: new Date(bout1Start + 3.5 * MS_PER_HOUR),
                    durationMs: 3.5 * MS_PER_HOUR,
                    durationHours: 3.5,
                    sleepScore: 0.6,
                    startTimeOffsetMinutes: 120,
                    endTimeOffsetMinutes: 120,
                }),
                makeSleepRecord({
                    logId: 2001 + day * 2,
                    dateOfSleep: date,
                    startTime: new Date(bout2Start),
                    endTime: new Date(bout2Start + 3.5 * MS_PER_HOUR),
                    durationMs: 3.5 * MS_PER_HOUR,
                    durationHours: 3.5,
                    sleepScore: 0.6,
                    isMainSleep: false,
                    startTimeOffsetMinutes: 120,
                    endTimeOffsetMinutes: 120,
                })
            );
        }

        const extraDays = 7;
        const analysis = analyzeCircadianCircularSsm(records, extraDays);
        const rows = buildActogramRows(records, extraDays, "oldest");

        const observed = analysis.days.filter((d) => !d.isGap && !d.isForecast);
        const forecast = analysis.days.filter((d) => d.isForecast);

        expect(observed[observed.length - 1]!.date).toBe("2026-12-25");
        expect(forecast).toHaveLength(extraDays);
        expect(forecast[0]!.date).toBe("2026-12-26");
        expect(forecast[forecast.length - 1]!.date).toBe("2027-01-01");
        expect(forecast[forecast.length - 1]!.date).toBe(rows[rows.length - 1]!.date);
    });

    it("starts forecasts after the end date when the final sleep crosses midnight", () => {
        // 15 days of 18:00-02:00 sleep: midpoint is 22:00 on start date, but sleep ends on the next calendar day.
        const start = "2026-12-10";
        const records: SleepRecord[] = [];
        for (let day = 0; day < 15; day++) {
            const date = addDaysToDateStr(start, day);
            const startMs = zonedDayStartMs(date, 0) + 18 * MS_PER_HOUR;
            records.push(
                makeSleepRecord({
                    logId: 3000 + day,
                    dateOfSleep: date,
                    startTime: new Date(startMs),
                    endTime: new Date(startMs + 8 * MS_PER_HOUR),
                    durationMs: 8 * MS_PER_HOUR,
                    durationHours: 8,
                    sleepScore: 0.9,
                    startTimeOffsetMinutes: 0,
                    endTimeOffsetMinutes: 0,
                })
            );
        }

        const extraDays = 5;
        const analysis = analyzeCircadianCircularSsm(records, extraDays);
        const rows = buildActogramRows(records, extraDays, "oldest");
        const forecast = analysis.days.filter((d) => d.isForecast);

        // Last sleep starts 2026-12-24 18:00 and ends 2026-12-25 02:00 -> forecast starts 2026-12-26.
        expect(forecast).toHaveLength(extraDays);
        expect(forecast[0]!.date).toBe("2026-12-26");
        expect(forecast[forecast.length - 1]!.date).toBe(rows[rows.length - 1]!.date);
    });
});
