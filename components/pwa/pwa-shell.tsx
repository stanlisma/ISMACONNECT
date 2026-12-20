"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

type WindowWithIdleCallback = Window & {
  requestIdleCallback?: (
    callback: IdleRequestCallback,
    options?: IdleRequestOptions
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

function syncStandaloneModeClass() {
  if (typeof window === "undefined") {
    return false;
  }

  document.documentElement.classList.remove("app-standalone");
  document.body.classList.remove("app-standalone");
  return false;
}

function isStandaloneMode() {
  if (typeof window === "undefined") {
    return false;
  }

  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function shouldDisableServiceWorker() {
  if (typeof window === "undefined") {
    return true;
  }

  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isStandaloneWelcomeSurface(pathname: string) {
  return (
    pathname === "/" ||
    pathname === "/browse" ||
    pathname === "/rentals" ||
    pathname === "/ride-share" ||
    pathname === "/jobs" ||
    pathname === "/services" ||
    pathname === "/buy-sell" ||
    pathname.startsWith("/categories/")
  );
}

const STANDALONE_WELCOME_KEY = "ismaconnect-standalone-welcome-dismissed";

export function PwaShell() {
  const pathname = usePathname();
  const [updateReady, setUpdateReady] = useState(false);
  const [offline, setOffline] = useState(false);
  const [showStandaloneWelcome, setShowStandaloneWelcome] = useState(false);
  const reloadingRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const mediaQuery = window.matchMedia?.("(display-mode: standalone)");
    const refreshStandaloneMode = () => {
      const standalone = isStandaloneMode();
      syncStandaloneModeClass();
      setShowStandaloneWelcome(
        standalone &&
          isStandaloneWelcomeSurface(pathname) &&
          window.localStorage.getItem(STANDALONE_WELCOME_KEY) !== "1"
      );
    };

    refreshStandaloneMode();
    setOffline(!navigator.onLine);

    const handleOffline = () => setOffline(true);
    const handleOnline = () => setOffline(false);

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    window.addEventListener("appinstalled", refreshStandaloneMode);
    mediaQuery?.addEventListener?.("change", refreshStandaloneMode);

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("appinstalled", refreshStandaloneMode);
      mediaQuery?.removeEventListener?.("change", refreshStandaloneMode);
    };
  }, [pathname]);

  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }

    // Captured before the worker below can install/activate: sw.js calls
    // self.clients.claim() on activate, so a brand-new visitor's very first
    // page load fires a "controllerchange" too (no controller -> first
    // controller), not just a later update replacing one already running.
    const hadControllerOnLoad = Boolean(navigator.serviceWorker.controller);

    if (shouldDisableServiceWorker()) {
      void navigator.serviceWorker
        .getRegistrations()
        .then(async (registrations) => {
          await Promise.all(registrations.map((registration) => registration.unregister()));

          if ("caches" in window) {
            const cacheKeys = await window.caches.keys();
            await Promise.all(cacheKeys.map((cacheKey) => window.caches.delete(cacheKey)));
          }

          const reloadKey = "ismaconnect-local-sw-reset";
          if (navigator.serviceWorker.controller && !window.sessionStorage.getItem(reloadKey)) {
            window.sessionStorage.setItem(reloadKey, "1");
            window.location.reload();
            return;
          }

          window.sessionStorage.removeItem(reloadKey);
        })
        .catch(() => undefined);

      return;
    }

    const runtimeWindow = window as WindowWithIdleCallback;
    let activeRegistration: ServiceWorkerRegistration | null = null;
    let cancelled = false;
    let timeoutId: number | null = null;
    let idleCallbackId: number | null = null;
    // Auto-applying forces window.location.reload() the instant a deploy's
    // new service worker takes control, with no regard for what the page is
    // doing at that moment - it has reloaded users mid-hydration and mid
    // chunk-fetch in production (React error #418, ChunkLoadError). Let the
    // "Update now" banner below ask instead of reloading out from under them.
    const shouldAutoApplyUpdate = false;
    const registerServiceWorker = () => {
      if (cancelled) {
        return;
      }

      navigator.serviceWorker
        .register("/sw.js")
        .then((registration) => {
          activeRegistration = registration;

          const syncUpdateState = () => {
            if (registration.waiting) {
              if (shouldAutoApplyUpdate) {
                registration.waiting.postMessage({ type: "SKIP_WAITING" });
                return;
              }

              setUpdateReady(true);
            }
          };

          registration.update().catch(() => undefined);
          syncUpdateState();

          registration.addEventListener("updatefound", () => {
            const installingWorker = registration.installing;

            if (!installingWorker) {
              return;
            }

            installingWorker.addEventListener("statechange", () => {
              if (
                installingWorker.state === "installed" &&
                navigator.serviceWorker.controller
              ) {
                syncUpdateState();
              }
            });
          });
        })
        .catch((error) => {
          console.error("Service worker registration failed:", error);
        });
    };

    if (runtimeWindow.requestIdleCallback) {
      idleCallbackId = runtimeWindow.requestIdleCallback(registerServiceWorker, {
        timeout: 1200
      });
    } else {
      timeoutId = window.setTimeout(registerServiceWorker, 250);
    }

    const handleControllerChange = () => {
      if (reloadingRef.current) {
        return;
      }

      if (!hadControllerOnLoad) {
        // The page just loaded under no service worker at all, so this is
        // the new worker claiming it right after install, not an update
        // replacing one that was already controlling the page - the page
        // already has the code it needs. Reloading here only races a fresh
        // page load against hydration (React error #418, ChunkLoadError)
        // for no benefit, same as the auto-apply case above.
        return;
      }

      reloadingRef.current = true;
      window.location.reload();
    };

    navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange);

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        handleControllerChange
      );

      if (idleCallbackId !== null) {
        runtimeWindow.cancelIdleCallback?.(idleCallbackId);
      }

      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }

      if (activeRegistration?.waiting) {
        activeRegistration.waiting.postMessage({ type: "KEEP_WAITING" });
      }
    };
  }, []);

  async function handleUpdate() {
    const registration = await navigator.serviceWorker.getRegistration();

    if (!registration?.waiting) {
      setUpdateReady(false);
      return;
    }

    registration.waiting.postMessage({ type: "SKIP_WAITING" });
  }

  function dismissStandaloneWelcome() {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STANDALONE_WELCOME_KEY, "1");
    }

    setShowStandaloneWelcome(false);
  }

  return (
    <>
      {showStandaloneWelcome ? (
        <div className="app-status-banner app-status-banner-standalone app-status-banner-floating">
          <span>Installed on your home screen. Browse, post, save alerts, and jump back into messages faster.</span>
          <button className="button button-secondary" type="button" onClick={dismissStandaloneWelcome}>
            Dismiss
          </button>
        </div>
      ) : null}

      {offline ? (
        <div className="app-status-banner app-status-banner-offline">
          You&apos;re offline. ISMACONNECT will keep the last-loaded pages available and refresh when you&apos;re back online.
        </div>
      ) : null}

      {updateReady ? (
        <div className="app-status-banner app-status-banner-update">
          <span>A fresh version of ISMACONNECT is ready.</span>
          <button className="button" type="button" onClick={handleUpdate}>
            Update now
          </button>
        </div>
      ) : null}
    </>
  );
}
