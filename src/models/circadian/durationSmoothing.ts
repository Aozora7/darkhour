/** One algorithm-selected sleep-duration observation, expressed in calendar days. */
export interface DurationObservation {
    dayNumber: number;
    durationHours: number;
}

/** Shared duration-window model for circadian estimators. */
export interface DurationSmoothingConfig {
    sigmaDays: number;
}

export const DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS = 30.0;

export const DEFAULT_DURATION_SMOOTHING_CONFIG: DurationSmoothingConfig = {
    sigmaDays: DEFAULT_DURATION_SMOOTHING_SIGMA_DAYS,
};

const DEFAULT_SLEEP_DURATION_HOURS = 8.0;

/**
 * Gaussian-smooths duration observations by calendar-day distance. A target
 * outside the three-sigma support falls back to the segment mean, keeping
 * long gaps and distant forecasts stable.
 */
export function smoothDurations(
    observations: DurationObservation[],
    startDay: number,
    endDay: number,
    config: DurationSmoothingConfig = DEFAULT_DURATION_SMOOTHING_CONFIG
): number[] {
    if (!Number.isFinite(config.sigmaDays) || config.sigmaDays <= 0) {
        throw new RangeError("Duration smoothing sigmaDays must be finite and positive");
    }
    if (startDay > endDay) return [];

    const count = endDay - startDay + 1;
    const usable = observations.filter((o) => Number.isFinite(o.durationHours) && o.durationHours > 0);
    if (usable.length === 0) {
        return Array.from({ length: count }, () => DEFAULT_SLEEP_DURATION_HOURS);
    }

    let durationSum = 0;
    const byDay = new Map<number, number[]>();
    for (const obs of usable) {
        durationSum += obs.durationHours;
        const list = byDay.get(obs.dayNumber);
        if (list) {
            list.push(obs.durationHours);
        } else {
            byDay.set(obs.dayNumber, [obs.durationHours]);
        }
    }
    const baseline = durationSum / usable.length;
    const radius = Math.ceil(config.sigmaDays * 3.0);

    const result: number[] = [];
    for (let targetDay = startDay; targetDay <= endDay; targetDay++) {
        let weightedDuration = 0;
        let totalWeight = 0;
        for (let day = targetDay - radius; day <= targetDay + radius; day++) {
            const durations = byDay.get(day);
            if (!durations) continue;
            const distance = day - targetDay;
            const weight = Math.exp(-0.5 * (distance / config.sigmaDays) ** 2);
            for (const durationHours of durations) {
                weightedDuration += weight * durationHours;
                totalWeight += weight;
            }
        }
        result.push(totalWeight > 0 ? weightedDuration / totalWeight : baseline);
    }
    return result;
}
