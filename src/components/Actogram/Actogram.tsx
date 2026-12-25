import { useState, useCallback, useMemo } from "react";
import { useActogramRenderer } from "./useActogramRenderer";
import { buildActogramRows, buildTauRows } from "../../models/actogramData";
import { useAppContext } from "../../useAppContext";

export default function Actogram() {
    const {
        filteredRecords,
        showCircadian,
        circadianAnalysis,
        doublePlot,
        effectiveRowHeight,
        colorMode,
        tauHours,
        forecastDays,
        forecastDisabled,
        showSchedule,
        scheduleEntries,
        sortDirection,
        showDateLabels,
    } = useAppContext();

    const effectiveForecastDays = forecastDisabled ? 0 : forecastDays;

    const rows = useMemo(
        () =>
            tauHours !== 24
                ? buildTauRows(filteredRecords, tauHours, effectiveForecastDays, sortDirection)
                : buildActogramRows(filteredRecords, effectiveForecastDays, sortDirection),
        [filteredRecords, effectiveForecastDays, tauHours, sortDirection]
    );

    const circadianDays = showCircadian ? circadianAnalysis.days : [];

    // Left margin depends on label visibility and row-width mode.
    const leftMargin = !showDateLabels ? 16 : tauHours !== 24 ? 110 : 80;
    const sideMargin = 16;

    const rendererConfig = useMemo(
        () => ({
            doublePlot,
            rowHeight: effectiveRowHeight,
            colorMode,
            tauHours,
            showSchedule,
            scheduleEntries,
            sortDirection,
            showDateLabels,
            leftMargin,
            rightMargin: sideMargin,
        }),
        [
            doublePlot,
            effectiveRowHeight,
            colorMode,
            tauHours,
            showSchedule,
            scheduleEntries,
            sortDirection,
            showDateLabels,
            leftMargin,
            sideMargin,
        ]
    );

    const { canvasRef, getTooltipInfo } = useActogramRenderer(rows, circadianDays, rendererConfig);

    const [tooltip, setTooltip] = useState<{
        x: number;
        y: number;
        info: Record<string, string>;
    } | null>(null);

    const handleMouseMove = useCallback(
        (e: React.MouseEvent<HTMLCanvasElement>) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const y = e.clientY - rect.top;
            const info = getTooltipInfo(x, y);
            if (info) {
                setTooltip({ x: e.clientX, y: e.clientY, info });
            } else {
                setTooltip(null);
            }
        },
        [getTooltipInfo]
    );

    const handleMouseLeave = useCallback(() => setTooltip(null), []);

    return (
        <div className="relative">
            <canvas
                id="actogram-canvas"
                ref={canvasRef}
                className="w-full cursor-crosshair"
                onMouseMove={handleMouseMove}
                onMouseLeave={handleMouseLeave}
            />
            {tooltip && (
                <div
                    className="pointer-events-none fixed z-50 rounded bg-gray-900 px-3 py-2 text-xs text-gray-200 shadow-lg"
                    style={{
                        left:
                            typeof window !== "undefined" && tooltip.x + 220 > window.innerWidth
                                ? Math.max(8, tooltip.x - 210)
                                : tooltip.x + 12,
                        top:
                            typeof window !== "undefined" && tooltip.y + 150 > window.innerHeight
                                ? Math.max(8, tooltip.y - 130)
                                : Math.max(8, tooltip.y - 10),
                    }}
                >
                    {Object.entries(tooltip.info).map(([key, val]) => (
                        <div key={key}>
                            <span className="text-gray-400">{key}: </span>
                            {val}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
