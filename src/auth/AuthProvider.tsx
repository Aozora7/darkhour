import { createContext, useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { startAuth, exchangeCode, refreshAccessToken, clearPkceVerifier, type TokenResult } from "./oauth";

const STORAGE_TOKEN = "googlehealth_token";
const STORAGE_USER_ID = "googlehealth_user_id";
const STORAGE_REFRESH_TOKEN = "googlehealth_refresh_token";
const STORAGE_TOKEN_EXPIRY = "googlehealth_token_expiry"; // epoch ms

/** Minutes before expiry at which we proactively refresh */
const REFRESH_BEFORE_MS = 5 * 60 * 1000;

function readStorage() {
    return {
        token: localStorage.getItem(STORAGE_TOKEN),
        userId: localStorage.getItem(STORAGE_USER_ID),
        refreshToken: localStorage.getItem(STORAGE_REFRESH_TOKEN),
        expiryMs: Number(localStorage.getItem(STORAGE_TOKEN_EXPIRY) ?? "0"),
    };
}

function writeStorage({ accessToken, refreshToken, expiresIn, userId }: TokenResult) {
    const expiryMs = Date.now() + expiresIn * 1000;
    localStorage.setItem(STORAGE_TOKEN, accessToken);
    localStorage.setItem(STORAGE_USER_ID, userId);
    if (refreshToken) {
        localStorage.setItem(STORAGE_REFRESH_TOKEN, refreshToken);
    }
    localStorage.setItem(STORAGE_TOKEN_EXPIRY, String(expiryMs));
    return expiryMs;
}

function clearStorage() {
    localStorage.removeItem(STORAGE_TOKEN);
    localStorage.removeItem(STORAGE_USER_ID);
    localStorage.removeItem(STORAGE_REFRESH_TOKEN);
    localStorage.removeItem(STORAGE_TOKEN_EXPIRY);
}

export interface AuthState {
    token: string | null;
    userId: string | null;
    loading: boolean;
    error: string | null;
    signIn: () => Promise<void>;
    signOut: () => void;
}

export const AuthContext = createContext<AuthState>({
    token: null,
    userId: null,
    loading: false,
    error: null,
    signIn: async () => {},
    signOut: () => {},
});

/** Determine whether stored credentials require an immediate silent refresh. */
export function needsRefreshOnMount(stored: { refreshToken: string | null; expiryMs: number }): boolean {
    return !!(stored.refreshToken && Date.now() >= stored.expiryMs - REFRESH_BEFORE_MS);
}

export function AuthProvider({ children }: { children: ReactNode }) {
    const stored = readStorage();
    const shouldRefresh = needsRefreshOnMount(stored);
    const expiredWithoutRefresh = !!(
        stored.token &&
        !stored.refreshToken &&
        stored.expiryMs > 0 &&
        Date.now() >= stored.expiryMs
    );
    // Don't expose stale credentials — wait for refresh to complete before
    // consumers see a token.  This prevents auto-fetch from firing with an
    // expired access token that hasn't been refreshed yet.
    const hideStored = shouldRefresh || expiredWithoutRefresh;
    const [token, setToken] = useState<string | null>(hideStored ? null : stored.token);
    const [userId, setUserId] = useState<string | null>(hideStored ? null : stored.userId);
    const [loading, setLoading] = useState(shouldRefresh);
    const [error, setError] = useState<string | null>(null);
    const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const refreshInFlightRef = useRef<Promise<void> | null>(null);

    const performRefreshRef = useRef<(refreshToken: string) => Promise<void>>(async () => {});

    const applyToken = useCallback((result: TokenResult) => {
        const expiryMs = writeStorage(result);
        setToken(result.accessToken);
        setUserId(result.userId);

        // Schedule proactive refresh
        if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        const delay = Math.max(0, expiryMs - Date.now() - REFRESH_BEFORE_MS);
        refreshTimerRef.current = setTimeout(() => {
            const currentRefresh = localStorage.getItem(STORAGE_REFRESH_TOKEN);
            if (!currentRefresh) return;
            void performRefreshRef.current(currentRefresh);
        }, delay);
    }, []);

    const performRefresh = useCallback(
        (refreshToken: string): Promise<void> => {
            if (refreshInFlightRef.current) return refreshInFlightRef.current;

            const promise = refreshAccessToken(refreshToken)
                .then((result) => {
                    // Some providers may not return refresh_token on refresh; keep current one.
                    if (!result.refreshToken) {
                        result.refreshToken = refreshToken;
                    }
                    applyToken(result);
                    setError(null);
                })
                .catch(() => {
                    // Refresh failed — clear token so user sees sign-in prompt
                    clearStorage();
                    setToken(null);
                    setUserId(null);
                })
                .finally(() => {
                    refreshInFlightRef.current = null;
                });

            refreshInFlightRef.current = promise;
            return promise;
        },
        [applyToken]
    );

    useEffect(() => {
        performRefreshRef.current = performRefresh;
    }, [performRefresh]);

    // On mount: handle OAuth callback OR silently refresh an expired stored token
    useEffect(() => {
        const url = new URL(window.location.href);
        const oauthError = url.searchParams.get("error");
        if (oauthError) {
            const errorDescription = url.searchParams.get("error_description");
            url.searchParams.delete("error");
            url.searchParams.delete("error_description");
            url.searchParams.delete("state");
            window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
            clearPkceVerifier();
            setError(errorDescription ? `${oauthError}: ${errorDescription}` : oauthError);
            return;
        }

        const code = url.searchParams.get("code");
        if (code) {
            url.searchParams.delete("code");
            url.searchParams.delete("state");
            url.searchParams.delete("scope");
            url.searchParams.delete("authuser");
            url.searchParams.delete("prompt");
            window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

            setLoading(true);
            exchangeCode(code)
                .then((result) => {
                    applyToken(result);
                    setError(null);
                })
                .catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : "Token exchange failed");
                })
                .finally(() => setLoading(false));
            return;
        }

        // No OAuth code — check whether stored token needs a silent refresh or is expired
        const { token: storedToken, userId: storedUserId, refreshToken, expiryMs } = readStorage();
        if (refreshToken && Date.now() >= expiryMs - REFRESH_BEFORE_MS) {
            setLoading(true);
            performRefresh(refreshToken).finally(() => setLoading(false));
        } else if (storedToken && !refreshToken && expiryMs > 0 && Date.now() >= expiryMs) {
            clearStorage();
            setToken(null);
            setUserId(null);
        } else if (storedToken && expiryMs) {
            // Token still valid — set up the refresh timer for it
            applyToken({
                accessToken: storedToken,
                expiresIn: Math.round((expiryMs - Date.now()) / 1000),
                refreshToken: refreshToken ?? "",
                userId: storedUserId ?? "",
            });
        }
    }, []);

    // Clean up timer on unmount
    useEffect(() => {
        return () => {
            if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        };
    }, []);

    // Re-validate token when page becomes visible (handles suspension case)
    useEffect(() => {
        const handleVisibility = () => {
            if (document.visibilityState === "visible") {
                const { refreshToken, expiryMs } = readStorage();
                if (refreshToken && Date.now() >= expiryMs - REFRESH_BEFORE_MS) {
                    void performRefresh(refreshToken);
                }
            }
        };
        document.addEventListener("visibilitychange", handleVisibility);
        return () => document.removeEventListener("visibilitychange", handleVisibility);
    }, [performRefresh]);

    const signIn = useCallback(async () => {
        try {
            await startAuth();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : "Failed to start auth");
        }
    }, []);

    const signOut = useCallback(() => {
        if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        clearStorage();
        setToken(null);
        setUserId(null);
    }, []);

    return (
        <AuthContext.Provider value={{ token, userId, loading, error, signIn, signOut }}>
            {children}
        </AuthContext.Provider>
    );
}
