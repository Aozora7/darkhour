import { useState, useMemo, useCallback, useEffect, useRef, type ReactNode } from "react";
import { usePersistedState } from "./usePersistedState";
import { useAuth } from "./auth/useAuth";
import { useGoogleHealthData } from "./data/useGoogleHealthData";
import { analyzeWithAlgorithm, DEFAULT_ALGORITHM_ID, getAlgorithm } from "./models/circadian";
import { interpolateOverlay } from "./models/overlayPath";
import type { OverlayControlPoint } from "./models/overlayPath";
import { AppContext } from "./AppContextDef";
import type { ScheduleEntry, AppState } from "./AppContextDef";
import type { ColorMode } from "./components/Actogram/useActogramRenderer";
import { getMaxCanvasHeightByUserAgent } from "./utils/getMaxCanvasHeightByUserAgent";
import { MS_PER_DAY, referenceOffset, zonedDateStr, zonedDayStartMs } from "./utils/zonedTime";
import { DEFAULT_DATA_SOURCE_FAMILY, isDataSourceFamilyId, type DataSourceFamilyId } from "./api/googlehealth/types";

const MAX_CANVAS_HEIGHT = getMaxCanvasHeightByUserAgent();

/** Fixed margins in the actogram renderer (top + bottom) */
const ACTOGRAM_MARGINS = 50;

// ── Provider ────────────────────────────────────────────────────

export function AppProvider({ children }: { children: ReactNode }) {
    const data = useGoogleHealthData();
    const auth = useAuth();

    // Visualization settings (persisted to localStorage)
    const [doublePlot, setDoublePlot] = usePersistedState("viz.doublePlot", false);
    const [showDateLabels, setShowDateLabels] = usePersistedState("viz.showDateLabels", true);
    const [rowHeight, setRowHeight] = usePersistedState("viz.rowHeight", 5);
    const [showCircadian, setShowCircadian] = usePersistedState("viz.showCircadian", true);
    const [showPeriodogram, setShowPeriodogram] = usePersistedState("viz.showPeriodogram", true);
    const [colorMode, setColorMode] = usePersistedState<ColorMode>("viz.colorMode", "stages");
    const [tauHours, setTauHours] = usePersistedState("viz.tauHours", 24);
    const [sortDirection, setSortDirection] = usePersistedState<"newest" | "oldest">("viz.sortDirection", "newest");

    // Which slice of the user's data to fetch. This changes what the API returns,
    // not what the client keeps, so it lives with the fetch settings rather than
    // the viz ones. A persisted value that is no longer a known family (removed
    // option, hand-edited storage) falls back to the server default.
    const [storedFamily, setStoredFamily] = usePersistedState<string>(
        "fetch.dataSourceFamily",
        DEFAULT_DATA_SOURCE_FAMILY
    );
    const dataSourceFamily: DataSourceFamilyId = isDataSourceFamilyId(storedFamily)
        ? storedFamily
        : DEFAULT_DATA_SOURCE_FAMILY;
    const setDataSourceFamily = useCallback((v: DataSourceFamilyId) => setStoredFamily(v), [setStoredFamily]) as (
        v: DataSourceFamilyId
    ) => void;

    // Schedule overlay (persisted to localStorage)
    const [showSchedule, setShowSchedule] = usePersistedState("viz.showSchedule", false);
    const [showScheduleEditor, setShowScheduleEditor] = useState(false);
    const [scheduleEntries, setScheduleEntries] = usePersistedState<ScheduleEntry[]>("viz.scheduleEntries", []);

    useEffect(() => {
        if (showSchedule && !showScheduleEditor && !scheduleEntries.length) {
            setShowScheduleEditor(true);
        }
    }, [showSchedule]);

    // Overlay editor (persisted to localStorage)
    const [overlayEditMode, setOverlayEditMode] = usePersistedState("viz.overlayEditMode", false);
    const [overlayControlPoints, setOverlayControlPoints] = usePersistedState<OverlayControlPoint[]>(
        "viz.overlayControlPoints",
        []
    );
    const [overlaySleepWindow, setOverlaySleepWindow] = usePersistedState("viz.overlaySleepWindow", 8);

    // Auto-fetch after OAuth login (token appears and no data loaded yet)
    const autoFetchedRef = useRef(false);
    useEffect(() => {
        if (
            !auth.loading &&
            auth.token &&
            auth.userId &&
            data.records.length === 0 &&
            !data.fetching &&
            !autoFetchedRef.current
        ) {
            autoFetchedRef.current = true;
            data.startFetch(auth.token, auth.userId, dataSourceFamily);
        }
    }, [auth.loading, auth.token, auth.userId, data.records.length, data.fetching, data.startFetch, dataSourceFamily]);

    // Reset auto-fetch guard when token changes (allows retry after token refresh)
    useEffect(() => {
        autoFetchedRef.current = false;
    }, [auth.token]);

    // Date range filter state:
    // - datePreset: number of days (30/60/90/180/365), 0 = All, null = custom/no preset
    // - customFilterStart/End: only used when datePreset === null after user drags slider
    const [datePreset, setDatePreset] = usePersistedState<number | null>("viz.datePreset", null);
    const [customFilterStart, setCustomFilterStart] = useState(0);
    const [customFilterEnd, setCustomFilterEnd] = useState(0);

    // ── Derived values ──────────────────────────────────────────

    const totalDays = useMemo(() => {
        if (data.records.length === 0) return 0;
        const first = data.records[0]!.startTime.getTime();
        const last = data.records[data.records.length - 1]!.endTime.getTime();
        return Math.round((last - first) / 86_400_000) + 1;
    }, [data.records]);

    const firstDateStr = useMemo(() => {
        if (data.records.length === 0) return "";
        return zonedDateStr(data.records[0]!.startTime.getTime(), referenceOffset(data.records));
    }, [data.records]);

    const { filterStart, filterEnd } = useMemo(() => {
        if (totalDays === 0) return { filterStart: 0, filterEnd: 0 };
        if (datePreset === 0) return { filterStart: 0, filterEnd: totalDays };
        if (datePreset !== null && datePreset > 0) {
            return { filterStart: Math.max(0, totalDays - datePreset), filterEnd: totalDays };
        }
        if (customFilterStart === 0 && customFilterEnd === 0) {
            return { filterStart: 0, filterEnd: totalDays };
        }
        const end = Math.min(customFilterEnd, totalDays);
        const start = Math.min(customFilterStart, Math.max(0, end - 1));
        return { filterStart: start, filterEnd: end };
    }, [totalDays, datePreset, customFilterStart, customFilterEnd]);

    const filteredRecords = useMemo(() => {
        if (data.records.length === 0 || totalDays === 0) return data.records;
        if (filterStart === 0 && filterEnd >= totalDays) {
            return data.records;
        }

        // Day boundaries follow the actogram's own offset, not the viewer's, so the
        // slider's day indices line up with the rows it is filtering.
        const offset = referenceOffset(data.records);
        const baseMs = zonedDayStartMs(firstDateStr, offset);
        const rangeStartMs = baseMs + filterStart * MS_PER_DAY;
        const rangeEndMs = baseMs + filterEnd * MS_PER_DAY;

        return data.records.filter((r) => r.endTime.getTime() > rangeStartMs && r.startTime.getTime() < rangeEndMs);
    }, [data.records, filterStart, filterEnd, totalDays, firstDateStr]);

    const handleFilterChange = useCallback(
        (start: number, end: number) => {
            setDatePreset(null);
            setCustomFilterStart(start);
            setCustomFilterEnd(end);
        },
        [setDatePreset]
    );

    const [forecastDays, setForecastDays] = usePersistedState<number>("viz.forecastDays", 0);
    const [storedAlgorithmId, setCircadianAlgorithmId] = usePersistedState<string>(
        "viz.circadianModel",
        DEFAULT_ALGORITHM_ID
    );
    const circadianAlgorithmId = getAlgorithm(storedAlgorithmId) ? storedAlgorithmId : DEFAULT_ALGORITHM_ID;

    const forecastDisabled = filterEnd < totalDays || !showCircadian;
    const effectiveForecastDays = forecastDisabled ? 0 : forecastDays;

    const circadianAnalysis = useMemo(
        () => analyzeWithAlgorithm(circadianAlgorithmId, filteredRecords, effectiveForecastDays),
        [circadianAlgorithmId, filteredRecords, effectiveForecastDays]
    );

    const manualOverlayDays = useMemo(() => {
        if (!overlayEditMode || overlayControlPoints.length === 0 || circadianAnalysis.days.length === 0) return [];
        const firstDate = circadianAnalysis.days[0]!.date;
        const lastDate = circadianAnalysis.days[circadianAnalysis.days.length - 1]!.date;
        return interpolateOverlay(overlayControlPoints, overlaySleepWindow, firstDate, lastDate);
    }, [overlayEditMode, overlayControlPoints, overlaySleepWindow, circadianAnalysis.days]);

    const daySpan = useMemo(() => {
        if (filteredRecords.length === 0) return 0;
        const first = filteredRecords[0]!.startTime.getTime();
        const last = filteredRecords[filteredRecords.length - 1]!.endTime.getTime();
        return Math.round((last - first) / 86_400_000) + 1;
    }, [filteredRecords]);

    const maxRowHeight = useMemo(() => {
        const rowCount = daySpan + effectiveForecastDays;
        if (rowCount === 0) return 32;
        const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        const maxCssHeight = Math.floor(MAX_CANVAS_HEIGHT / dpr);
        return Math.max(1, Math.min(32, Math.floor((maxCssHeight - ACTOGRAM_MARGINS) / rowCount)));
    }, [daySpan, effectiveForecastDays]);

    const effectiveRowHeight = Math.min(rowHeight, maxRowHeight);

    const cumulativeShiftDays = useMemo(() => {
        if (daySpan === 0 || circadianAnalysis.globalDailyDrift === 0) return 0;
        return (circadianAnalysis.globalDailyDrift * daySpan) / 24;
    }, [circadianAnalysis.globalDailyDrift, daySpan]);

    const avgSleepPerDay = useMemo(() => {
        if (filteredRecords.length === 0 || daySpan === 0) return 0;
        return filteredRecords.reduce((sum, r) => sum + r.minutesAsleep / 60, 0) / daySpan;
    }, [filteredRecords, daySpan]);

    const avgTimeInBedPerDay = useMemo(() => {
        if (filteredRecords.length === 0 || daySpan === 0) return 0;
        return filteredRecords.reduce((sum, r) => sum + r.durationHours, 0) / daySpan;
    }, [filteredRecords, daySpan]);

    const handleFetch = useCallback(() => {
        if (auth.token && auth.userId) data.startFetch(auth.token, auth.userId, dataSourceFamily);
    }, [auth.token, auth.userId, data.startFetch, dataSourceFamily]);

    const hasClientId = !!import.meta.env.VITE_GOOGLE_HEALTH_CLIENT_ID;

    // ── Context value ───────────────────────────────────────────

    const value: AppState = useMemo(
        () => ({
            data,
            auth,
            hasClientId,
            filteredRecords,
            circadianAnalysis,
            circadianAlgorithmId,
            setCircadianAlgorithmId,
            dataSourceFamily,
            setDataSourceFamily,
            forecastDays,
            setForecastDays,
            forecastDisabled,
            totalDays,
            firstDateStr,
            daySpan,
            cumulativeShiftDays,
            avgSleepPerDay,
            avgTimeInBedPerDay,
            doublePlot,
            setDoublePlot,
            showDateLabels,
            setShowDateLabels,
            showCircadian,
            setShowCircadian,
            showPeriodogram,
            setShowPeriodogram,
            colorMode,
            setColorMode,
            tauHours,
            setTauHours,
            sortDirection,
            setSortDirection,
            rowHeight,
            setRowHeight,
            maxRowHeight,
            effectiveRowHeight,
            filterStart,
            filterEnd,
            datePreset,
            setDatePreset,
            handleFilterChange,
            showSchedule,
            setShowSchedule,
            showScheduleEditor,
            setShowScheduleEditor,
            scheduleEntries,
            setScheduleEntries,
            overlayEditMode,
            setOverlayEditMode,
            overlayControlPoints,
            setOverlayControlPoints,
            overlaySleepWindow,
            setOverlaySleepWindow,
            manualOverlayDays,
            handleFetch,
        }),
        [
            data,
            auth,
            hasClientId,
            filteredRecords,
            circadianAnalysis,
            circadianAlgorithmId,
            dataSourceFamily,
            setDataSourceFamily,
            forecastDays,
            forecastDisabled,
            totalDays,
            firstDateStr,
            daySpan,
            cumulativeShiftDays,
            avgSleepPerDay,
            avgTimeInBedPerDay,
            doublePlot,
            showDateLabels,
            showCircadian,
            showPeriodogram,
            colorMode,
            tauHours,
            sortDirection,
            rowHeight,
            maxRowHeight,
            effectiveRowHeight,
            filterStart,
            filterEnd,
            datePreset,
            setDatePreset,
            handleFilterChange,
            showSchedule,
            showScheduleEditor,
            scheduleEntries,
            overlayEditMode,
            overlayControlPoints,
            overlaySleepWindow,
            manualOverlayDays,
            handleFetch,
        ]
    );

    return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
