import { describe, it, expect } from "vitest";
import { smoothDurations } from "../durationSmoothing";

describe("smoothDurations", () => {
    it("dampens brief duration changes while tracking sustained changes", () => {
        const briefChange = Array.from({ length: 121 }, (_, day) => ({
            dayNumber: day,
            durationHours: day >= 57 && day <= 63 ? 4.0 : 8.0,
        }));
        const sustainedChange = Array.from({ length: 241 }, (_, day) => ({
            dayNumber: day,
            durationHours: day >= 120 ? 4.0 : 8.0,
        }));
        const config = { sigmaDays: 14.0 };

        const [briefCenter] = smoothDurations(briefChange, 60, 60, config);
        const [sustainedCenter] = smoothDurations(sustainedChange, 180, 180, config);

        expect(briefCenter).toBeGreaterThan(7.0);
        expect(sustainedCenter).toBeLessThan(4.1);
    });

    it("falls back to segment mean outside three-sigma support", () => {
        const durations = smoothDurations(
            [
                { dayNumber: 0, durationHours: 6.0 },
                { dayNumber: 1, durationHours: 10.0 },
            ],
            100,
            100,
            { sigmaDays: 3.0 }
        );

        expect(durations).toEqual([8.0]);
    });

    it("returns default 8h when no usable observations exist", () => {
        expect(smoothDurations([], 0, 2)).toEqual([8.0, 8.0, 8.0]);
        expect(smoothDurations([{ dayNumber: 0, durationHours: 0 }], 0, 1)).toEqual([8.0, 8.0]);
    });

    it("throws on non-positive or non-finite sigmaDays", () => {
        expect(() => smoothDurations([], 0, 0, { sigmaDays: 0 })).toThrow(RangeError);
        expect(() => smoothDurations([], 0, 0, { sigmaDays: -5 })).toThrow(RangeError);
        expect(() => smoothDurations([], 0, 0, { sigmaDays: Number.NaN })).toThrow(RangeError);
    });
});
