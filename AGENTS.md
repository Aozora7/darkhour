# CLAUDE.md

Client-side React app that visualizes Google Health sleep data as an actogram with circadian rhythm analysis, designed for people with non-24-hour sleep-wake disorder (N24).

## Commands

```bash
npm run dev       # Dev server at http://localhost:5173 (--host for network access)
npm run build     # ESLint, Prettier, TypeScript check (tsc -b) + Vite production build
npm run preview   # Preview production build locally
npm run test        # Run all tests once (vitest run)
npm run test:watch  # Watch mode for TDD (vitest)
GT_MODE=verbose npm run test -- circadian.groundtruth  # Full diagnostic output for ground truth tests
GT_MODE=json npm run test -- circadian.groundtruth    # JSON output for programmatic use
GT_MODE=compare npm run test -- circadian.groundtruth # Compare current vs recorded baselines
UPDATE_BASELINE=1 npm run test -- circadian.groundtruth # Save current results as baselines
```

ESLint (`eslint.config.js`) and Prettier (`.prettierrc`) are configured. Run `npx eslint <file>` or `npx prettier --check <file>`

## Architecture

- **Client-only SPA** — no backend server, all data stays in browser
- **Single context** — `AppContextDef.ts` defines types + context object; `AppContext.tsx` contains only `AppProvider`; `useAppContext.ts` and `usePersistedState.ts` are in separate files — all split for Vite Fast Refresh compatibility
- **Provider hierarchy** — `main.tsx`: `AuthProvider` → `AppProvider` → `App`
- **Canvas rendering** — actogram and periodogram use HTML Canvas via `useEffect`, not React DOM elements
- **Pure analysis functions** — `analyzeWithAlgorithm()` and `computePeriodogram()` are pure functions called via `useMemo`
- **Demo data** — `src/data/demo-data.json` is a trimmed subset (~32KiB, no stage-level data) loaded via `data.loadDemoData()`
- **Recorded time zone, not the viewer's** — day boundaries, hour-of-day phase and tooltips resolve in the zone the data was *recorded* in, so a file looks the same wherever it is opened
- **`reconcile`, not `list`** — sleep is read from `dataPoints:reconcile`, which resolves overlapping intervals across sync batches and devices into one authoritative record. Devices re-bucket telemetry on-device, so `list` returns intervals that overlap (e.g. `10:00–10:14:59` *and* `10:14–10:28:59`); rendering those double-counts sleep. The cost is that per-device sync batches can no longer be audited in isolation

## Key files

| File                                             | Purpose                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `src/AppContextDef.ts`                           | `ScheduleEntry`, `AppState` interfaces + `AppContext` object (no component)           |
| `src/AppContext.tsx`                             | `AppProvider` component — all state, derived values, viz settings                     |
| `src/api/types.ts`                               | Legacy raw types + `SleepRecord` (internal) type definitions                          |
| `src/api/googlehealth/types.ts`                  | Raw Google Health wire types, incl. `SessionTimeInterval` zone-less times + offsets   |
| `src/api/googlehealth/parse.ts`                  | Wire → `SleepRecord`; combines wall clock + `*UtcOffset` into true instants           |
| `src/utils/zonedTime.ts`                         | Time-zone arithmetic: offset parsing, zoned↔instant conversion, day anchors           |
| `src/data/useGoogleHealthData.ts`                | Data orchestrator: cache-first fetch, export, abort, demo data                       |
| `src/data/demo-data.json`                        | Bundled trimmed demo dataset (~32KiB) for Google verification                        |
| `src/components/EmptyState.tsx`                   | Shown when no data loaded; offers "Load demo data" button                            |
| `src/models/circadian/`                          | Circadian period estimation module (pluggable algorithms)                             |
| `src/models/circadian/index.ts`                  | Public API: `analyzeWithAlgorithm()`, `DEFAULT_ALGORITHM_ID`, type exports            |
| `src/models/circadian/types.ts`                  | Base types: `CircadianAnalysis`, `CircadianDay`, `GAP_THRESHOLD_DAYS`                 |
| `src/models/circadian/registry.ts`               | Algorithm registry: `registerAlgorithm()`, `getAlgorithm()`, `listAlgorithms()`       |
| `src/models/circadian/durationSmoothing.ts`      | Shared Gaussian night-duration smoothing with segment-mean fallback                   |
| `src/models/circadian/circular/index.ts`         | Default 2D circular-phase / switching-drift HMM estimator (`circular-ssm-v1`)         |
| `src/models/circadian/csf/index.ts`              | Circular state-space filter algorithm (`csf-v1`) — see module header for structure    |
| `src/models/periodogram.ts`                      | Phase coherence periodogram (windowed weighted Rayleigh test)                         |
| `src/models/actogramData.ts`                     | Row building (`buildActogramRows` for calendar, `buildTauRows` for custom period)     |
| `src/models/overlayPath.ts`                      | Manual overlay types (`OverlayControlPoint`, `OverlayDay`) + `interpolateOverlay()`   |
| `src/utils/exportPNG.ts`                         | PNG export: composites actogram + periodogram + header/legend into downloadable image |
| `src/components/DataToolbar.tsx`                 | Auth buttons, data-source dropdown, fetch/stop, import/export, PNG, overlay export    |
| `src/components/VisualizationControls.tsx`       | Display toggles, algorithm selector, color mode, row height/width, forecast controls  |
| `src/components/Actogram/useActogramRenderer.ts` | Canvas rendering engine for the actogram                                              |
| `src/components/Actogram/useOverlayEditor.ts`    | Interactive overlay editor hook (click/drag/delete control points)                    |

## Conventions

- **Update docs with code** — When adding, removing, or modifying files or public interfaces, update all affected documentation in the same response. Do not defer to a separate step.
- **Never trust `new Date(wallClock)` for sleep data** — Google Health returns zone-less strings (`"2022-05-13 22:23:30"`) that the engine reads in the *browser's* zone. Always pair them with `*UtcOffset` via `toInstant()` from `utils/zonedTime.ts`
- **Two frames, deliberately** — a record's `startTimeOffsetMinutes` is the zone it was *recorded* in (may change mid-series when the subject travels); `referenceOffset(records)` gives the one shared frame for the actogram grid. Day anchors in the circadian models use the record's own offset so a DST change yields a 23/25 h step that still rounds to the correct day
- **Day boundaries go through `zonedDayStartMs`/`zonedDateStr`**, never `setHours(0,0,0,0)` or `new Date(dateStr + "T00:00:00")` — a fixed offset also makes every day exactly 24 h, removing the DST skew local-midnight arithmetic suffered from
- **Legacy data fallback** — `SleepRecord` requires both offset fields. Exports predating offset tracking and raw API points missing them adopt `hostOffsetAt(instant)`, the DST-aware host zone for that exact date, which reproduces the pre-timezone placement bit for bit. The IndexedDB cache stores the raw wire objects, so cached data recovers its real offsets with no migration
- **Viz settings persist** via `usePersistedState` hook (localStorage keys prefixed `viz.`, including `viz.circadianModel`). Non-viz settings use a `fetch.` prefix — `fetch.dataSourceFamily` is validated with `isDataSourceFamilyId()` on read, so a stale or hand-edited value falls back to the default instead of reaching the API
- **Algorithm registry** — `CircadianAlgorithm` interface defines `id`, `name`, `description`, `analyze()`; algorithms register via `registerAlgorithm()` at module load
- **IndexedDB caching** — raw API records cached per-user; incremental fetch only retrieves newer records
- **The cache must never block loading** — `indexedDB.open` has *three* outcomes: when another connection holds an older version the request fires `blocked` and then settles **neither** way, so an unhandled `blocked` leaves the promise pending forever (symptom: the fetch sticks on "Loading cached data..."). Only the *first* blocked open reports it; later opens queue silently and emit nothing. `getDb()` therefore rejects on `blocked` and latches `blocked = true`, disabling the cache for the rest of the page load — every reader already degrades to "nothing cached". The next page load resets the latch. Covered by `cacheFailOpen.test.ts`, which needs `fake-indexeddb` plus `@vitest-environment jsdom`
- **Data-point identifier is `dataPointName` on `reconcile`, `name` on `list`** — the two documented responses disagree. `dataPointId()` in `googlehealth/types.ts` is the single accessor; `api.ts` normalizes reconcile pages to `name` on the way in so the cache `keyPath` stays valid
- **Filter on civil time for incremental fetches** — the cache watermark is a `YYYY-MM-DD` day in the subject's *recorded* zone, so it pairs with `sleep.interval.civil_end_time`, not `end_time`. Mixing a local day with a UTC boundary skips sessions ending just after local midnight. Only `>=`/`<` comparators are supported, and `sleep` exposes end-time fields only
- **`dataSourceFamily` selects what the API returns** — a dropdown in `DataToolbar` (styled like the Export menu), persisted under `fetch.dataSourceFamily` and sent as the `dataSourceFamily` query param in full resource-URI form (`users/me/dataSourceFamilies/…`; short ids get `400 INVALID_ARGUMENT`). It is omitted entirely for `all-sources` so the server default applies. Changing it with records on screen offers "Clear & redownload" or "Keep" rather than silently mixing datasets
- **Cache is partitioned per `(userId, family)`** — `cacheScope()` produces the `_userId` value, so read, watermark and write-back always share one partition. This is why the setting needs no DB migration: switching family simply selects a different, initially empty partition
- **`isMainSleep` comes from `sleep.metadata.mainSleep`** — the top-level `isMainSleep` is declared in the type but never populated by the live API, so reading it alone silently made every record "main sleep". The Endpoints guide's sample spells it `main`, so both are accepted
- **Provenance lives in `dataSource`, on two orthogonal axes** — `recordingMethod` says *how* it was captured (`MANUAL` = hand-entered) and `platform` says *where* it came from (`HEALTH_CONNECT` vs `FITBIT`). Neither alone answers "Health Connect or manual?", since a sleep can be `MANUAL` on either platform; `recordProvenance()` reduces the pair to the questions that matter. Note `sleep.metadata.manuallyEdited` (autodetected *then* edited) is a different thing again from `recordingMethod === MANUAL`
- **`RawSleepRecordV12`** is the raw API type; **`SleepRecord`** is the parsed internal type with `Date` objects and computed `sleepScore`
- **Row ordering** — `buildActogramRows` returns rows newest-first by default (pass `sortDirection: "oldest"` for oldest-first); double-plot uses next-day data (row `i-1` for newest-first, row `i+1` for oldest-first)
- **Double-plot layer semantics** — sleep blocks and schedule overlay use next-day data on the right half; circadian overlay duplicates same-day data (tooltip uses `hour % 24` hit-testing)
- **`nightStartHour`/`nightEndHour`** can be negative or >24 (`normalizedMid ± halfDur`); always normalize with `((h % 24) + 24) % 24` before rendering
- **Renderer draw order** — circadian overlay → schedule overlay → sleep blocks → date labels → editor overlay; later layers paint over earlier ones
- **Overlay editor** — distinct edit mode (calendar mode only, disabled in tau mode); control points persist via `usePersistedState`; manual overlay renders in cyan, algorithm overlay dimmed as reference; "Export with overlay" produces ground-truth JSON with both `sleep` and `overlay` arrays
- **Ground-truth test data** — `test-data/` is a gitignored independent git repo; each subdirectory contains `sleep.json` + `overlay.json` pairs; `circadian.groundtruth.test.ts` iterates all pairs and scores algorithm output against manual overlays (skips gracefully if directory missing). A file without an `overlay` key is raw data rather than a scored pair, and is skipped
- **Tests** — Vitest, co-located in `__tests__/` dirs next to source; test files excluded from `tsc -b` build via `tsconfig.json` exclude; `_internals` barrel export exposes private helpers for unit testing (tree-shaken from production)
- **Test categories** — `correctness:` tests hard-fail on violations; `benchmark:` tests log `BENCHMARK` lines with soft targets but only hard-fail on catastrophic guards
- **Hard drift limits** — `localDrift` must be in [-1.5, +3.0] h/day (i.e. `localTau` in [22.5, 27.0]); enforced by `assertHardDriftLimits()` across all tests
- **This is a TypeScript ESM project.** — Do not use CommonJS patterns (require, module.exports). Hook scripts and config files that need CommonJS must use .cjs extension.
- **Do not use names or contents of test datasets in documentation or tests.**
