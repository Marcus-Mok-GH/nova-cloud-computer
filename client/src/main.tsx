import { createRoot, hydrateRoot } from "react-dom/client";
import { AppTree, createAppQueryClient, createAppTrpcClient } from "./appTree";
import { beginLanguageHydrationPass } from "./contexts/LanguageContext";
import { beginHydrationPass } from "./contexts/ThemeContext";
import { prefetchNeonAccessToken } from "./lib/neonAuth";
import "./index.css";

// The bundle loaded, so the boot guard's auto-reload can arm again for any
// future load that fails (e.g. a deploy invalidating cached hashed chunks).
try {
  sessionStorage.removeItem("nova_boot_reload");
} catch {
  /* storage unavailable */
}

// Drop the boot guard's recovery marker from the address bar now that boot succeeded.
try {
  if (new URLSearchParams(location.search).has("nr")) {
    const url = new URL(location.href);
    url.searchParams.delete("nr");
    history.replaceState(null, "", url);
  }
} catch {
  /* URL/history unavailable */
}
// A route chunk can fail to load after a deploy: the cached index.html still
// references the previous hashed chunks, and once a not-yet-visited route's
// import 404s, React only has the error screen to offer. The boot guard in
// index.html covers this for the main bundle but deliberately ignores
// resource failures once the app is up, so replay its one-shot recovery here
// (same marker, same reload-once rule): one reload fetches fresh HTML whose
// chunk graph matches, and if that boot fails too, the guard's own state
// stops the loop and its error screen takes over.
window.addEventListener("vite:preloadError", () => {
  try {
    if (sessionStorage.getItem("nova_boot_reload")) return;
    sessionStorage.setItem("nova_boot_reload", "1");
  } catch {
    return; // storage unavailable - the error screen is the fallback
  }
  const url = new URL(location.href);
  url.searchParams.set("nr", "1");
  location.replace(url.href);
});

// Overlap the Neon round trip with React mount so the first tRPC batch
// can reuse the pending request or the JWT it already returned.
if (typeof window !== "undefined") void prefetchNeonAccessToken();

const queryClient = createAppQueryClient();
const trpcClient = createAppTrpcClient();
const root = document.getElementById("root")!;
const tree = <AppTree trpcClient={trpcClient} queryClient={queryClient} />;

if (root.hasChildNodes()) {
  // The landing page arrives server-rendered (client/src/entry-server.tsx)
  // with data-ssr on #root: adopt that markup instead of rebuilding it. The
  // first render must reproduce the server's markup exactly, so the theme
  // and language contexts defer reading stored preferences until hydration
  // has committed.
  beginHydrationPass();
  beginLanguageHydrationPass();
  hydrateRoot(root, tree);
} else {
  // Every other route gets the empty SPA shell and renders here on the client.
  createRoot(root).render(tree);
}
