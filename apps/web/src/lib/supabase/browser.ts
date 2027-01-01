"use client";

import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseConfig } from "./config";

let browserClient: SupabaseClient | null | undefined;

const fetchWithDeadline: typeof fetch = (input, init) => {
  // Supabase also uses this transport for authentication. Keep the original
  // request and cancellation behavior there, including session renewal.
  const url = input instanceof Request ? input.url : String(input);
  if (url.split(/[?#]/, 1)[0].includes("/auth/v1/")) return fetch(input, init);
  const upstream =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  const read = method === "GET" || method === "HEAD";
  if (
    !read &&
    typeof AbortSignal.timeout === "function" &&
    (!upstream || typeof AbortSignal.any === "function")
  ) {
    const deadline = AbortSignal.timeout(30_000);
    const signal = upstream ? AbortSignal.any([upstream, deadline]) : deadline;
    return fetch(input, { ...init, signal });
  }
  // Stop timing a read at headers. Keep the caller able to abort its body.
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const combined =
    upstream && typeof AbortSignal.any === "function"
      ? AbortSignal.any([upstream, controller.signal])
      : null;
  if (!combined && upstream?.aborted) cancel();
  else if (!combined)
    upstream?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    cancel();
    upstream?.removeEventListener("abort", cancel);
  }, 30000);
  return fetch(input, { ...init, signal: combined ?? controller.signal }).then(
    (response) => {
      if (read) clearTimeout(timer);
      return response;
    },
    (error) => {
      clearTimeout(timer);
      upstream?.removeEventListener("abort", cancel);
      throw error;
    },
  );
};

/**
 * Singleton cookie-backed browser client (FR-029 session longevity).
 *
 * `@supabase/ssr`'s createBrowserClient stores the session in cookies (with
 * persistSession + autoRefreshToken on), so:
 * - the session survives browser restarts and multi-week absences up to the
 *   refresh-token lifetime, instead of depending on a tab staying open; and
 * - the middleware (src/middleware.ts) can refresh the token server-side on
 *   the first request back, before the client even hydrates, so a returning
 *   user holding a refreshable session is never bounced to /login.
 *
 * SECURITY_PRIVACY §3: session handling stays inside the secure client
 * library — no hand-rolled token storage. Returns null when Supabase is not
 * configured (demo mode), same contract as before.
 */
export function createSupabaseBrowserClient() {
  if (browserClient !== undefined) {
    return browserClient;
  }

  const config = getSupabaseConfig();

  if (!config) {
    browserClient = null;
    return browserClient;
  }

  browserClient = createBrowserClient(config.url, config.anonKey, {
    global: { fetch: fetchWithDeadline },
  });
  return browserClient;
}
