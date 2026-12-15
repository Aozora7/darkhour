import { useState, useCallback, useRef } from "react";
import type { SleepRecord } from "../api/types";
import { calculateSleepScore } from "../models/calculateSleepScore";
import { loadLocalData, parseSleepData } from "./loadLocalData";
import demoData from "./demo-data.json";
import { fetchAllSleepRecords, fetchNewSleepRecords } from "../api/googlehealth/api";
import { getCachedRecords, getLatestDateOfSleep, putRecords, clearUserCache } from "../api/googlehealth/cache";
import type { GoogleHealthSleepDataPoint } from "../api/googlehealth/types";
import { cacheScope, dataPointId, type DataSourceFamilyId } from "../api/googlehealth/types";
import { parseGoogleHealthDataPoints } from "../api/googlehealth/parse";

export interface GoogleHealthDataState {
    records: SleepRecord[];
    loading: boolean;
    error: string | null;
    fetching: boolean;
    fetchProgress: string;
    accountNotLinked: boolean;
    startFetch: (token: string, userId: string, family: DataSourceFamilyId) => void;
    stopFetch: () => void;
    importFromFiles: (files: File[]) => Promise<void>;
    loadDemoData: () => void;
    exportToFile: (recordsToExport?: SleepRecord[]) => void;
    /** Drop the cached records for one (user, family) partition. */
    clearCache: (userId: string, family: DataSourceFamilyId) => Promise<void>;
    reset: () => void;
}

/** Sort records oldest-first and deduplicate by logId */
function sortAndDedup(records: SleepRecord[]): SleepRecord[] {
    records.sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
    const seen = new Set<number>();
    return records.filter((r) => {
        if (seen.has(r.logId)) return false;
        if (!r.sleepScore) {
            r.sleepScore = calculateSleepScore(r);
        }
        seen.add(r.logId);
        return true;
    });
}

export function useGoogleHealthData(): GoogleHealthDataState {
    const [records, setRecordsRaw] = useState<SleepRecord[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [fetching, setFetching] = useState(false);
    const [fetchProgress, setFetchProgress] = useState("");
    const [accountNotLinked, setAccountNotLinked] = useState(false);

    const rawRecordsRef = useRef<Map<string, GoogleHealthSleepDataPoint>>(new Map());
    const fetchAbortRef = useRef<AbortController | null>(null);

    const setRecords = useCallback((recs: SleepRecord[]) => {
        setRecordsRaw(sortAndDedup(recs));
        setError(null);
        setAccountNotLinked(false);
    }, []);

    const appendRecords = useCallback((newRecords: SleepRecord[]) => {
        setRecordsRaw((prev) => sortAndDedup([...prev, ...newRecords]));
        setError(null);
    }, []);

    const importFromFiles = useCallback(async (files: File[]) => {
        if (files.length === 0) return;

        try {
            setLoading(true);
            const allRecords: SleepRecord[] = [];

            for (const file of files) {
                if (!file) continue;
                const blobUrl = URL.createObjectURL(file);
                try {
                    const recs = await loadLocalData(blobUrl);
                    allRecords.push(...recs);
                } finally {
                    URL.revokeObjectURL(blobUrl);
                }
            }

            rawRecordsRef.current = new Map();
            setRecordsRaw(sortAndDedup(allRecords));
            setError(null);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : "Import failed");
        } finally {
            setLoading(false);
        }
    }, []);

    const startFetch = useCallback(
        async (token: string, userId: string, family: DataSourceFamilyId) => {
            fetchAbortRef.current?.abort();
            const abortController = new AbortController();
            fetchAbortRef.current = abortController;
            setFetching(true);
            setFetchProgress("Loading cached data...");

            // Cache reads, writes and the incremental watermark are all scoped to
            // (user, family), so switching family never mixes two datasets.
            const scope = cacheScope(userId, family);
            const newRawRecords: GoogleHealthSleepDataPoint[] = [];

            const addRawRecords = (points: GoogleHealthSleepDataPoint[]) => {
                for (const dp of points) {
                    const key =
                        dataPointId(dp) ?? `${dp.sleep?.interval?.startTime ?? ""}-${rawRecordsRef.current.size}`;
                    rawRecordsRef.current.set(key, dp);
                }
            };

            try {
                const cachedRaw = await getCachedRecords(scope);
                if (abortController.signal.aborted) return;

                rawRecordsRef.current = new Map();
                if (cachedRaw.length > 0) {
                    addRawRecords(cachedRaw);
                    const parsed = parseGoogleHealthDataPoints(cachedRaw);
                    setRecords(parsed);
                    setFetchProgress(`Loaded ${cachedRaw.length} cached records. Checking for new data...`);
                } else {
                    setRecords([]);
                    setFetchProgress("Starting...");
                }

                const latestDate = await getLatestDateOfSleep(scope);
                if (abortController.signal.aborted) return;

                const onPageData = (pageRecords: GoogleHealthSleepDataPoint[], totalSoFar: number, page: number) => {
                    if (abortController.signal.aborted) return;
                    addRawRecords(pageRecords);
                    newRawRecords.push(...pageRecords);
                    const parsed = parseGoogleHealthDataPoints(pageRecords);
                    appendRecords(parsed);
                    setFetchProgress(
                        latestDate
                            ? `Page ${page}: ${totalSoFar} new records...`
                            : `Page ${page}: ${totalSoFar} records...`
                    );
                };

                if (latestDate) {
                    await fetchNewSleepRecords(token, latestDate, family, onPageData, abortController.signal);
                } else {
                    await fetchAllSleepRecords(token, family, onPageData, abortController.signal);
                }

                if (newRawRecords.length > 0) {
                    setFetchProgress(`Done: ${rawRecordsRef.current.size} total records (${newRawRecords.length} new)`);
                } else if (cachedRaw.length > 0) {
                    setFetchProgress(`Up to date: ${rawRecordsRef.current.size} records`);
                } else {
                    setFetchProgress(`Done: ${rawRecordsRef.current.size} records loaded`);
                }
            } catch (err: unknown) {
                if (fetchAbortRef.current !== abortController) return;
                if (err instanceof DOMException && err.name === "AbortError") {
                    setFetchProgress(`Stopped: ${rawRecordsRef.current.size} records kept`);
                } else {
                    const message = err instanceof Error ? err.message : "Fetch failed";
                    if (message.includes("ACCOUNT_NOT_LINKED")) {
                        setAccountNotLinked(true);
                        setFetchProgress("");
                    } else {
                        setFetchProgress(`Error: ${message}`);
                    }
                }
            } finally {
                if (fetchAbortRef.current === abortController) {
                    setFetching(false);
                    fetchAbortRef.current = null;
                }

                if (newRawRecords.length > 0) {
                    putRecords(scope, newRawRecords).catch((err: unknown) =>
                        console.warn("[googlehealthCache] Failed to write new records:", err)
                    );
                }
            }
        },
        [appendRecords, setRecords]
    );

    const stopFetch = useCallback(() => {
        fetchAbortRef.current?.abort();
    }, []);

    const exportToFile = useCallback(
        (recordsToExport?: SleepRecord[]) => {
            const exportData = recordsToExport
                ? { sleep: recordsToExport }
                : rawRecordsRef.current.size > 0
                  ? { sleep: Array.from(rawRecordsRef.current.values()) }
                  : { sleep: records };
            const json = JSON.stringify(exportData, null, 2);
            const blob = new Blob([json], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `darkhour-export-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
        },
        [records]
    );

    const clearCache = useCallback(
        async (userId: string, family: DataSourceFamilyId) => {
            await clearUserCache(cacheScope(userId, family));
            rawRecordsRef.current = new Map();
            setRecords([]);
            setFetchProgress("");
            setAccountNotLinked(false);
        },
        [setRecords]
    );

    const loadDemoData = useCallback(() => {
        rawRecordsRef.current = new Map();
        const parsed = parseSleepData(demoData);
        setRecords(parsed);
        setFetchProgress(`Demo data loaded (${parsed.length} records)`);
    }, [setRecords]);

    const reset = useCallback(() => {
        rawRecordsRef.current = new Map();
        setRecords([]);
        setFetchProgress("");
        setAccountNotLinked(false);
    }, [setRecords]);

    return {
        records,
        loading,
        error,
        fetching,
        fetchProgress,
        accountNotLinked,
        startFetch,
        stopFetch,
        importFromFiles,
        loadDemoData,
        exportToFile,
        clearCache,
        reset,
    };
}
