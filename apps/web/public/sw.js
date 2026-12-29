// LifeOS installable-shell service worker (FR-027 / F-G1b).
//
// Footgun-safe by design:
// - Only same-origin GET navigation requests are ever intercepted.
// - `/api/*` and any non-GET request are never touched (no respondWith),
//   so they always go straight to the network. This service worker holds
//   no tokens and is never a second write path (NS-INV-9).
// - No background sync, no push, no queue logic here.
const CACHE = "lifeos-shell-v1";

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.add("/").catch(() => {})),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name !== CACHE)
          .map((name) => caches.delete(name)),
      );
      // Older versions could cache shared text in a navigation key.
      const shell = await caches.open(CACHE);
      for (const request of await shell.keys()) {
        if (new URL(request.url).searchParams.has("shared_text")) {
          await shell.delete(request);
        }
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET" || request.mode !== "navigate") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) {
    return;
  }

  const shared = url.searchParams.has("shared_text");
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request);
        if (!shared) {
          const copy = response.clone();
          caches
            .open(CACHE)
            .then((cache) => cache.put(request, copy))
            .catch(() => {});
        }
        return response;
      } catch (error) {
        // A new share has a unique URL. The home shell reads the incoming
        // query and resolves the current draft owner on the device.
        const shell = await caches.open(CACHE);
        if (!shared) {
          const exact = await shell.match(request);
          if (exact) return exact;
        }
        // Follow the same Capture bookmark when its server redirect
        // is unavailable. Never store the incoming address.
        if (url.pathname === "/capture") {
          url.pathname = "/";
          url.searchParams.set("capture", "1");
          return Response.redirect(url.href);
        }
        // Closing Capture leaves the current moment and area in the URL.
        if (
          url.pathname === "/" &&
          (shared ||
            url.searchParams.has("capture") ||
            [...url.searchParams.keys()].every(
              (key) => key === "area" || key === "moment",
            ))
        ) {
          const home = await shell.match("/");
          if (home) return home;
        }
        throw error;
      }
    })(),
  );
});
