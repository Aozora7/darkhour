import type { CircularSsmAnchor, CircularSsmConfig, CircularSsmDayState } from "./types";
import { normalizeCircularHour } from "./anchors";

const ENTRAINED_DRIFT_THRESHOLD = 0.25;
const FORECAST_HISTORY_LOOKBACK_DAYS = 90;

function clamp(value: number, minVal: number, maxVal: number): number {
    return Math.min(maxVal, Math.max(minVal, value));
}

function normalizeInPlace(a: Float64Array): void {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i]!;
    if (s > 0) {
        const inv = 1 / s;
        for (let i = 0; i < a.length; i++) a[i]! *= inv;
    }
}

function buildDriftGrid(minVal: number, maxVal: number, step: number): Float64Array {
    const count = Math.round((maxVal - minVal) / step) + 1;
    const drifts = new Float64Array(count);
    for (let idx = 0; idx < count; idx++) {
        const raw = minVal + idx * step;
        drifts[idx] = Math.round(raw * 10_000) / 10_000;
    }
    return drifts;
}

function buildDriftPrior(drifts: Float64Array): Float64Array {
    const n = drifts.length;
    const ent = new Float64Array(n);
    const n24 = new Float64Array(n);
    const sweep = new Float64Array(n);

    for (let k = 0; k < n; k++) {
        const d = drifts[k]!;
        ent[k] = Math.exp(-0.5 * (d / 0.18) ** 2);
        n24[k] = Math.exp(-0.5 * ((d - 0.75) / 0.55) ** 2);
        sweep[k] = d >= 0 ? Math.exp(-0.5 * ((d - 1.6) / 0.8) ** 2) : 0.15 * Math.exp(-0.5 * ((d + 0.4) / 0.6) ** 2);
    }

    normalizeInPlace(ent);
    normalizeInPlace(n24);
    normalizeInPlace(sweep);

    const pi = new Float64Array(n);
    for (let k = 0; k < n; k++) {
        pi[k] = Math.max(1e-4, 0.14 * ent[k]! + 0.7 * n24[k]! + 0.16 * sweep[k]!);
    }
    normalizeInPlace(pi);
    return pi;
}

class CircularSsmGrid {
    readonly phaseCount: number;
    readonly dPhi: number;
    readonly phases: Float64Array;
    readonly cosPhase: Float64Array;
    readonly sinPhase: Float64Array;

    readonly drifts: Float64Array;
    readonly driftCount: number;
    readonly driftPrior: Float64Array;

    private readonly config: CircularSsmConfig;
    private readonly kernelSize: number;
    private readonly kernelShifts: Int32Array[];
    private readonly kernelWeights: Float64Array[];
    private readonly margPhaseScratch: Float64Array;

    constructor(config: CircularSsmConfig) {
        this.config = config;
        this.phaseCount = config.phaseBins;
        this.dPhi = 24 / this.phaseCount;
        this.phases = new Float64Array(this.phaseCount);
        this.cosPhase = new Float64Array(this.phaseCount);
        this.sinPhase = new Float64Array(this.phaseCount);

        for (let m = 0; m < this.phaseCount; m++) {
            const p = m * this.dPhi;
            this.phases[m] = p;
            const rad = (2 * Math.PI * p) / 24;
            this.cosPhase[m] = Math.cos(rad);
            this.sinPhase[m] = Math.sin(rad);
        }

        this.drifts = buildDriftGrid(config.driftMin, config.driftMax, config.driftStep);
        this.driftCount = this.drifts.length;
        this.driftPrior = buildDriftPrior(this.drifts);
        this.margPhaseScratch = new Float64Array(this.phaseCount);

        const halfW = Math.max(3, Math.ceil((3.5 * config.phaseSigmaHours) / this.dPhi));
        this.kernelSize = 2 * halfW + 1;
        this.kernelShifts = Array.from({ length: this.driftCount }, () => new Int32Array(this.kernelSize));
        this.kernelWeights = Array.from({ length: this.driftCount }, () => new Float64Array(this.kernelSize));

        for (let k = 0; k < this.driftCount; k++) {
            const exactBins = this.drifts[k]! / this.dPhi;
            const baseShift = Math.round(exactBins);
            const shifts = this.kernelShifts[k]!;
            const weights = this.kernelWeights[k]!;
            let wSum = 0;
            for (let oi = 0; oi < this.kernelSize; oi++) {
                const off = oi - halfW;
                const totalShift = (((baseShift + off) % this.phaseCount) + this.phaseCount) % this.phaseCount;
                shifts[oi] = totalShift;
                const errHours = (off - (exactBins - baseShift)) * this.dPhi;
                const w = Math.exp(-0.5 * (errHours / config.phaseSigmaHours) ** 2);
                weights[oi] = w;
                wSum += w;
            }
            const invW = 1 / wSum;
            for (let oi = 0; oi < this.kernelSize; oi++) weights[oi]! *= invW;
        }
    }

    observationLikelihood(anchors: CircularSsmAnchor[]): Float64Array {
        const lik = new Float64Array(this.phaseCount);
        lik.fill(1);
        const oneGauss = new Float64Array(this.phaseCount);
        const inlierWeight = 1 - this.config.outlierProb;
        const outlierDensity = this.config.outlierProb / 24;

        for (const anchor of anchors) {
            const sigma = this.config.obsSigmaHours / Math.sqrt(Math.max(anchor.weight, 0.05));
            const invTwoVar = 0.5 / (sigma * sigma);
            let gSum = 0;
            for (let m = 0; m < this.phaseCount; m++) {
                let diff = this.phases[m]! - anchor.clockHour;
                if (diff > 12) diff -= 24;
                if (diff < -12) diff += 24;
                const g = Math.exp(-diff * diff * invTwoVar);
                oneGauss[m] = g;
                gSum += g;
            }
            const norm = gSum * this.dPhi;
            if (norm > 0) {
                const invNorm = inlierWeight / norm;
                for (let m = 0; m < this.phaseCount; m++) {
                    lik[m]! *= oneGauss[m]! * invNorm + outlierDensity;
                }
            }
        }

        let maxVal = 0;
        for (let m = 0; m < this.phaseCount; m++) {
            if (lik[m]! > maxVal) maxVal = lik[m]!;
        }
        if (maxVal > 0) {
            const invMax = 1 / maxVal;
            for (let m = 0; m < this.phaseCount; m++) lik[m]! *= invMax;
        }
        return lik;
    }

    driftStepForward(input: Float64Array, output: Float64Array): void {
        const pd = this.config.driftDiffusionProb;
        const pj = this.config.regimeJumpProb;
        const stayLocal = 1 - pj;
        const keepEdge = 1 - pd;
        const keepMid = 1 - 2 * pd;
        const mCount = this.phaseCount;
        const kCount = this.driftCount;

        this.margPhaseScratch.fill(0);
        for (let k = 0; k < kCount; k++) {
            const base = k * mCount;
            for (let m = 0; m < mCount; m++) {
                this.margPhaseScratch[m]! += input[base + m]!;
            }
        }

        for (let k = 0; k < kCount; k++) {
            const outBase = k * mCount;
            const jumpScale = pj * this.driftPrior[k]!;
            if (k === 0) {
                const nextBase = mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = keepEdge * input[m]! + pd * input[nextBase + m]!;
                    output[m] = stayLocal * local + jumpScale * this.margPhaseScratch[m]!;
                }
            } else if (k === kCount - 1) {
                const prevBase = (k - 1) * mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = pd * input[prevBase + m]! + keepEdge * input[outBase + m]!;
                    output[outBase + m] = stayLocal * local + jumpScale * this.margPhaseScratch[m]!;
                }
            } else {
                const prevBase = (k - 1) * mCount;
                const nextBase = (k + 1) * mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = pd * input[prevBase + m]! + keepMid * input[outBase + m]! + pd * input[nextBase + m]!;
                    output[outBase + m] = stayLocal * local + jumpScale * this.margPhaseScratch[m]!;
                }
            }
        }
    }

    driftStepBackward(input: Float64Array, output: Float64Array): void {
        const pd = this.config.driftDiffusionProb;
        const pj = this.config.regimeJumpProb;
        const stayLocal = 1 - pj;
        const keepEdge = 1 - pd;
        const keepMid = 1 - 2 * pd;
        const mCount = this.phaseCount;
        const kCount = this.driftCount;

        this.margPhaseScratch.fill(0);
        for (let k = 0; k < kCount; k++) {
            const base = k * mCount;
            const priorW = this.driftPrior[k]!;
            for (let m = 0; m < mCount; m++) {
                this.margPhaseScratch[m]! += priorW * input[base + m]!;
            }
        }

        for (let k = 0; k < kCount; k++) {
            const outBase = k * mCount;
            if (k === 0) {
                const nextBase = mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = keepEdge * input[m]! + pd * input[nextBase + m]!;
                    output[m] = stayLocal * local + pj * this.margPhaseScratch[m]!;
                }
            } else if (k === kCount - 1) {
                const prevBase = (k - 1) * mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = pd * input[prevBase + m]! + keepEdge * input[outBase + m]!;
                    output[outBase + m] = stayLocal * local + pj * this.margPhaseScratch[m]!;
                }
            } else {
                const prevBase = (k - 1) * mCount;
                const nextBase = (k + 1) * mCount;
                for (let m = 0; m < mCount; m++) {
                    const local = pd * input[prevBase + m]! + keepMid * input[outBase + m]! + pd * input[nextBase + m]!;
                    output[outBase + m] = stayLocal * local + pj * this.margPhaseScratch[m]!;
                }
            }
        }
    }

    phaseStepForward(input: Float64Array, output: Float64Array): void {
        output.fill(0);
        const mCount = this.phaseCount;
        for (let k = 0; k < this.driftCount; k++) {
            const base = k * mCount;
            const shifts = this.kernelShifts[k]!;
            const weights = this.kernelWeights[k]!;
            for (let oi = 0; oi < this.kernelSize; oi++) {
                const shift = shifts[oi]!;
                const w = weights[oi]!;
                let dst = shift;
                for (let m = 0; m < mCount; m++) {
                    output[base + dst]! += w * input[base + m]!;
                    dst++;
                    if (dst === mCount) dst = 0;
                }
            }
        }
    }

    phaseStepBackward(input: Float64Array, output: Float64Array): void {
        output.fill(0);
        const mCount = this.phaseCount;
        for (let k = 0; k < this.driftCount; k++) {
            const base = k * mCount;
            const shifts = this.kernelShifts[k]!;
            const weights = this.kernelWeights[k]!;
            for (let oi = 0; oi < this.kernelSize; oi++) {
                const shift = shifts[oi]!;
                const w = weights[oi]!;
                let src = shift;
                for (let m = 0; m < mCount; m++) {
                    output[base + m]! += w * input[base + src]!;
                    src++;
                    if (src === mCount) src = 0;
                }
            }
        }
    }

    expectedDrift(dist: Float64Array): number {
        let mean = 0;
        const mCount = this.phaseCount;
        for (let k = 0; k < this.driftCount; k++) {
            const base = k * mCount;
            let kSum = 0;
            for (let m = 0; m < mCount; m++) kSum += dist[base + m]!;
            mean += kSum * this.drifts[k]!;
        }
        return mean;
    }
}

function normalizeOrReset(dist: Float64Array, sum: number, grid: CircularSsmGrid): void {
    if (sum > 0 && Number.isFinite(sum)) {
        const inv = 1 / sum;
        for (let i = 0; i < dist.length; i++) dist[i]! *= inv;
    } else {
        const uniformPhase = 1 / grid.phaseCount;
        for (let k = 0; k < grid.driftCount; k++) {
            const base = k * grid.phaseCount;
            const v = grid.driftPrior[k]! * uniformPhase;
            for (let m = 0; m < grid.phaseCount; m++) dist[base + m] = v;
        }
    }
}

function medianOfRange(values: Float64Array, startInclusive: number, endExclusive: number): number {
    const count = endExclusive - startInclusive;
    if (count <= 0) return 0;
    const slice = values.slice(startInclusive, endExclusive);
    slice.sort();
    const mid = Math.floor(count / 2);
    return count % 2 === 0 ? (slice[mid - 1]! + slice[mid]!) * 0.5 : slice[mid]!;
}

/**
 * Exact 2D circular-phase / switching-drift HMM forward-backward smoother and
 * causal forecast generator.
 *
 * All 24-hour branches coexist in the posterior `P(phase_t, drift_t | y_{1:T})`,
 * avoiding irreversible greedy branch-unwrapping failures during rapid scalloped
 * N24 sweeps while keeping steady N24 and entrained regimes stable.
 */
export function inferCircularSsmSegment(
    anchors: CircularSsmAnchor[],
    firstDay: number,
    dataEndDay: number,
    extraDays: number,
    config: CircularSsmConfig
): CircularSsmDayState[] {
    const observedDays = dataEndDay - firstDay + 1;
    if (observedDays <= 0) return [];

    const grid = new CircularSsmGrid(config);
    const kCount = grid.driftCount;
    const mCount = grid.phaseCount;
    const stateCount = kCount * mCount;

    const anchorsByDay = new Map<number, CircularSsmAnchor[]>();
    for (const anchor of anchors) {
        const list = anchorsByDay.get(anchor.dayNumber);
        if (list) {
            list.push(anchor);
        } else {
            anchorsByDay.set(anchor.dayNumber, [anchor]);
        }
    }

    const obsLik: (Float64Array | null)[] = new Array(observedDays).fill(null);
    for (let t = 0; t < observedDays; t++) {
        const dayAnchors = anchorsByDay.get(firstDay + t);
        if (dayAnchors && dayAnchors.length > 0) {
            obsLik[t] = grid.observationLikelihood(dayAnchors);
        }
    }

    // Forward pass: alpha[t] stores P(d_t, phi_t | y_{0:t}) in row-major [k * M + m].
    const alpha: Float64Array[] = Array.from({ length: observedDays }, () => new Float64Array(stateCount));
    const scratchDrift = new Float64Array(stateCount);
    const causalDrifts = new Float64Array(observedDays);

    {
        const p0 = alpha[0]!;
        const uniformPhase = 1 / mCount;
        const lik0 = obsLik[0];
        let sum = 0;
        for (let k = 0; k < kCount; k++) {
            const base = k * mCount;
            const dkPrior = grid.driftPrior[k]! * uniformPhase;
            if (lik0 != null) {
                for (let m = 0; m < mCount; m++) {
                    const v = dkPrior * lik0[m]!;
                    p0[base + m] = v;
                    sum += v;
                }
            } else {
                for (let m = 0; m < mCount; m++) {
                    p0[base + m] = dkPrior;
                    sum += dkPrior;
                }
            }
        }
        normalizeOrReset(p0, sum, grid);
        causalDrifts[0] = grid.expectedDrift(p0);
    }

    for (let t = 1; t < observedDays; t++) {
        const prev = alpha[t - 1]!;
        const curr = alpha[t]!;
        grid.driftStepForward(prev, scratchDrift);
        grid.phaseStepForward(scratchDrift, curr);
        const lik = obsLik[t];
        let sum = 0;
        if (lik != null) {
            for (let k = 0; k < kCount; k++) {
                const base = k * mCount;
                for (let m = 0; m < mCount; m++) {
                    const v = curr[base + m]! * lik[m]!;
                    curr[base + m] = v;
                    sum += v;
                }
            }
        } else {
            for (let i = 0; i < stateCount; i++) sum += curr[i]!;
        }
        normalizeOrReset(curr, sum, grid);
        causalDrifts[t] = grid.expectedDrift(curr);
    }

    // Backward pass: beta buffers compute smoothed posteriors gamma_t.
    const beta = new Float64Array(stateCount);
    beta.fill(1);
    const nextBeta = new Float64Array(stateCount);
    const scratchBeta = new Float64Array(stateCount);
    const phaseMarginal = new Float64Array(mCount);
    const driftMarginal = new Float64Array(kCount);

    const states: CircularSsmDayState[] = new Array(observedDays + extraDays);
    for (let t = observedDays - 1; t >= 0; t--) {
        const a = alpha[t]!;
        phaseMarginal.fill(0);
        driftMarginal.fill(0);
        let total = 0;
        for (let k = 0; k < kCount; k++) {
            const base = k * mCount;
            let kSum = 0;
            for (let m = 0; m < mCount; m++) {
                const g = a[base + m]! * beta[base + m]!;
                phaseMarginal[m]! += g;
                kSum += g;
            }
            driftMarginal[k] = kSum;
            total += kSum;
        }

        const invTotal = total > 0 ? 1 / total : 0;
        let cosSum = 0;
        let sinSum = 0;
        for (let m = 0; m < mCount; m++) {
            const pm = phaseMarginal[m]! * invTotal;
            cosSum += pm * grid.cosPhase[m]!;
            sinSum += pm * grid.sinPhase[m]!;
        }
        const concentration = clamp(Math.sqrt(cosSum * cosSum + sinSum * sinSum), 0, 1);
        const phase = normalizeCircularHour((Math.atan2(sinSum, cosSum) * 24) / (2 * Math.PI));
        let drift = 0;
        for (let k = 0; k < kCount; k++) {
            drift += driftMarginal[k]! * invTotal * grid.drifts[k]!;
        }

        states[t] = {
            dayNumber: firstDay + t,
            phase,
            drift,
            concentration,
            isForecast: false,
        };

        if (t > 0) {
            const lik = obsLik[t];
            if (lik != null) {
                for (let k = 0; k < kCount; k++) {
                    const base = k * mCount;
                    for (let m = 0; m < mCount; m++) {
                        scratchBeta[base + m] = beta[base + m]! * lik[m]!;
                    }
                }
            } else {
                scratchBeta.set(beta);
            }
            grid.phaseStepBackward(scratchBeta, nextBeta);
            grid.driftStepBackward(nextBeta, beta);
            let bSum = 0;
            for (let i = 0; i < stateCount; i++) bSum += beta[i]!;
            if (bSum > 0) {
                const invB = 1 / bSum;
                for (let i = 0; i < stateCount; i++) beta[i]! *= invB;
            } else {
                beta.fill(1);
            }
        }
    }

    // Causal forecast beyond the last observed day.
    if (extraDays > 0) {
        const edgeState = states[observedDays - 1]!;
        const edgeAlpha = alpha[observedDays - 1]!;
        let entrainedProb = 0;
        for (let k = 0; k < kCount; k++) {
            if (Math.abs(grid.drifts[k]!) <= ENTRAINED_DRIFT_THRESHOLD) {
                const base = k * mCount;
                for (let m = 0; m < mCount; m++) entrainedProb += edgeAlpha[base + m]!;
            }
        }
        entrainedProb = clamp(entrainedProb, 0, 1);

        const historyStart = Math.max(0, observedDays - FORECAST_HISTORY_LOOKBACK_DAYS);
        const histDrift = medianOfRange(causalDrifts, historyStart, observedDays);
        const dEdge = edgeState.drift;
        const sustainableMax = Math.max(config.forecastFastCap, Math.min(2.0, histDrift));
        const sustainableMin = Math.min(-0.5, Math.max(-1.5, histDrift));
        const dCap = clamp(dEdge, sustainableMin, sustainableMax);
        const entrainedLock = clamp((entrainedProb - 0.3) / 0.55, 0, 1);
        const nonEntrainedTarget = (1 - config.forecastHistoryBlend) * dCap + config.forecastHistoryBlend * histDrift;
        const dTarget = entrainedLock * dCap + (1 - entrainedLock) * nonEntrainedTarget;

        let curPhase = edgeState.phase;
        for (let h = 1; h <= extraDays; h++) {
            const decay = Math.exp(-h / config.forecastRevertTauDays);
            const dH = dTarget + (dEdge - dTarget) * decay;
            curPhase = normalizeCircularHour(curPhase + dH);
            states[observedDays - 1 + h] = {
                dayNumber: dataEndDay + h,
                phase: curPhase,
                drift: dH,
                concentration: Math.max(0.1, 0.5 * Math.exp(-0.1 * h)),
                isForecast: true,
            };
        }
    }

    return states;
}
