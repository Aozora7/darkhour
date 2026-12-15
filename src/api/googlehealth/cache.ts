import type { GoogleHealthSleepDataPoint } from "./types";
import { dataPointId } from "./types";
import {
    browserOffsetMinutes,
    parseUtcOffset,
    resolveWallOffset,
    toInstant,
    zonedDateStr,
} from "../../utils/zonedTime";

interface CachedGoogleHealthRecord extends GoogleHealthSleepDataPoint {
    /**
     * Cache partition, `"{userId}::{family}"` — see `cacheScope()`. Stored in a
     * field still named `_userId` so the existing indexes keep working; it is the
     * scope, not the bare user id.
     */
    _userId?: string;
    dateOfSleep: string; // derived field for querying
}

const DB_NAME = "darkhour-cache";
/**
 * v2 — the app reads from the `reconcile` endpoint, which omits subordinate
 * records from overlapping sync batches.
 * v3 — composite primary key `["_userId", "name"]` so overlapping
 * `dataSourceFamily` partitions (which share record `name`s) never overwrite
 * each other in IndexedDB.
 */
const DB_VERSION = 3;
const STORE_NAME = "sleepRecords";

let dbPromise: Promise<IDBDatabase> | null = null;

/**
 * Set once an upgrade is found to be blocked by another connection.
 *
 * Only the *first* blocked `open` fires `blocked`; subsequent opens queue behind
 * it and emit no event at all, so relying on `onblocked` alone still leaves later
 * reads pending forever. Once we know the cache is wedged we stop using it for the
 * rest of this page load — the cache is an optimisation, and every reader already
 * degrades to "nothing cached". The next page load gets a fresh module and tries
 * again, by which time the other tab has usually gone.
 */
let blocked = false;

export function isIdbAvailable(): boolean {
    return typeof indexedDB !== "undefined";
}

/**
 * Open the database, memoised for the page's lifetime.
 *
 * `indexedDB.open` has three outcomes, not two. If another connection holds an
 * older version, the request fires `blocked` and then settles **neither** way —
 * no `success`, no `error` — until that connection closes.
 */
function getDb(): Promise<IDBDatabase> {
    if (blocked) {
        return Promise.reject(new Error("IndexedDB unavailable: upgrade previously blocked"));
    }
    if (dbPromise) return dbPromise;

    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = (event) => {
            const db = request.result;

            if (db.objectStoreNames.contains(STORE_NAME) && event.oldVersion < 3) {
                // Recreate store to switch keyPath from "name" to ["_userId", "name"]
                // and drop pre-reconcile / collided records.
                db.deleteObjectStore(STORE_NAME);
            }
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                const store = db.createObjectStore(STORE_NAME, { keyPath: ["_userId", "name"] });
                store.createIndex("userId", "_userId", { unique: false });
                store.createIndex("userId_dateOfSleep", ["_userId", "dateOfSleep"], { unique: false });
            }
        };

        request.onblocked = () => {
            blocked = true;
            dbPromise = null;
            reject(new Error("IndexedDB upgrade blocked by another open connection"));

            // The open request cannot be cancelled, so it stays pending and will
            // eventually hand back a connection nobody references. Close it when it
            // lands, otherwise that stray connection would block later upgrades.
            request.onsuccess = () => request.result.close();
        };

        request.onsuccess = () => {
            const db = request.result;
            // Release the connection if another tab opens a newer schema version
            // so we don't wedge that tab's upgrade in `onblocked`.
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            resolve(db);
        };
        request.onerror = () => {
            dbPromise = null;
            reject(request.error);
        };
    });

    return dbPromise;
}

/** Read all cached raw records for a scope, sorted by dateOfSleep via compound index. */
export async function getCachedRecords(scope: string): Promise<GoogleHealthSleepDataPoint[]> {
    if (!isIdbAvailable()) return [];
    try {
        const db = await getDb();
        return new Promise<GoogleHealthSleepDataPoint[]>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, "readonly");
            const store = tx.objectStore(STORE_NAME);
            const index = store.index("userId_dateOfSleep");
            const range = IDBKeyRange.bound([scope, ""], [scope, "\uffff"]);
            const results: GoogleHealthSleepDataPoint[] = [];
            const request = index.openCursor(range);

            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) {
                    const record = { ...cursor.value } as CachedGoogleHealthRecord;
                    delete record._userId;
                    // @ts-expect-error: strip derived field not present on API type
                    delete record.dateOfSleep;
                    results.push(record);
                    cursor.continue();
                } else {
                    resolve(results);
                }
            };
            request.onerror = () => reject(request.error);
        });
    } catch (err) {
        console.warn("[googlehealthCache] getCachedRecords failed:", err);
        return [];
    }
}

/** Get the most recent dateOfSleep string for a scope (O(1) via reverse cursor). */
export async function getLatestDateOfSleep(scope: string): Promise<string | null> {
    if (!isIdbAvailable()) return null;
    try {
        const db = await getDb();
        return new Promise<string | null>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, "readonly");
            const store = tx.objectStore(STORE_NAME);
            const index = store.index("userId_dateOfSleep");
            const range = IDBKeyRange.bound([scope, ""], [scope, "\uffff"]);
            const request = index.openCursor(range, "prev");

            request.onsuccess = () => {
                const cursor = request.result;
                resolve(cursor ? (cursor.value as CachedGoogleHealthRecord).dateOfSleep : null);
            };
            request.onerror = () => reject(request.error);
        });
    } catch (err) {
        console.warn("[googlehealthCache] getLatestDateOfSleep failed:", err);
        return null;
    }
}

/** Write records to a scope's cache, adding _userId and a derived dateOfSleep. */
export async function putRecords(scope: string, records: GoogleHealthSleepDataPoint[]): Promise<void> {
    if (!isIdbAvailable() || records.length === 0) return;
    try {
        const db = await getDb();
        return new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, "readwrite");
            const store = tx.objectStore(STORE_NAME);

            for (const record of records) {
                // The store's keyPath is "name", but reconcile responses identify
                // records via "dataPointName" — normalize before writing, and skip
                // anything still unidentified rather than failing the whole batch.
                const id = dataPointId(record);
                if (!id) continue;

                // Index on the day the sleep was *recorded* in, not the UTC day, so
                // the incremental-fetch watermark tracks the subject's own calendar.
                const startTime = record.sleep?.interval?.startTime;
                const offset =
                    parseUtcOffset(record.sleep?.interval?.startUtcOffset) ??
                    (startTime ? resolveWallOffset(startTime) : browserOffsetMinutes());
                const startMs = startTime ? toInstant(startTime, offset).getTime() : Number.NaN;
                const dateOfSleep = Number.isFinite(startMs) ? zonedDateStr(startMs, offset) : "";
                store.put({ ...record, name: id, _userId: scope, dateOfSleep });
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
        });
    } catch (err) {
        console.warn("[googlehealthCache] putRecords failed:", err);
    }
}

/** Delete every record in a scope. */
export async function clearUserCache(scope: string): Promise<void> {
    if (!isIdbAvailable()) return;
    try {
        const db = await getDb();
        return new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, "readwrite");
            const store = tx.objectStore(STORE_NAME);
            const index = store.index("userId");
            const range = IDBKeyRange.only(scope);
            const request = index.openCursor(range);

            request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) {
                    cursor.delete();
                    cursor.continue();
                }
            };

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
        });
    } catch (err) {
        console.warn("[googlehealthCache] clearUserCache failed:", err);
    }
}
