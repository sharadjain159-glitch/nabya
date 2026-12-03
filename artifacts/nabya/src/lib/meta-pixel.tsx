import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { allowsOptional, COOKIE_CHANGED } from "../legal/cookie-preferences";

const PIXEL_ID = "1503093938353290";
const PIXEL_SCRIPT_ID = "nabya-meta-pixel";

type MetaPixel = {
  (...args: unknown[]): void;
  callMethod?: (...args: unknown[]) => void;
  queue?: unknown[][];
  push?: MetaPixel;
  loaded?: boolean;
  version?: string;
};

declare global {
  interface Window {
    fbq?: MetaPixel;
    _fbq?: MetaPixel;
    __nabyaMetaPixelInitialized?: boolean;
  }
}

/** Signed-in, account, payment and admin areas never reach Meta. Prefix match. */
const EXCLUDED_PREFIXES = [
  "/admin", "/provider", "/driver", "/orders", "/account", "/preferences",
  "/payment-methods", "/privacy-security", "/application", "/sign-in", "/sign-up",
  "/legal-acceptance", "/checkout",
];

export function isPixelExcludedPath(path: string): boolean {
  const clean = path.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return EXCLUDED_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`));
}

function initializePixel() {
  let pixel = window.fbq;
  if (!pixel) {
    pixel = function (...args: unknown[]) {
      if (pixel?.callMethod) pixel.callMethod(...args);
      else pixel?.queue?.push(args);
    } as MetaPixel;
    pixel.push = pixel;
    pixel.loaded = true;
    pixel.version = "2.0";
    pixel.queue = [];
    window.fbq = pixel;
    window._fbq = pixel;
  }

  if (!document.getElementById(PIXEL_SCRIPT_ID)) {
    const script = document.createElement("script");
    script.id = PIXEL_SCRIPT_ID;
    script.async = true;
    script.src = "https://connect.facebook.net/en_US/fbevents.js";
    document.head.appendChild(script);
  }

  if (!window.__nabyaMetaPixelInitialized) {
    pixel("init", PIXEL_ID);
    window.__nabyaMetaPixelInitialized = true;
  }
}

export type PixelEvent = "ViewContent" | "CompleteRegistration" | "Lead";

/**
 * Standard events only, no personal data or IDs. Does nothing unless advertising
 * consent is granted and the Pixel has loaded, so callers need no consent checks.
 */
export function trackPixelEvent(name: PixelEvent, params?: { content_category?: string }) {
  try {
    if (!allowsOptional("advertising") || !window.__nabyaMetaPixelInitialized) return;
    window.fbq?.("track", name, params);
  } catch (error) {
    console.warn("Meta Pixel event failed", name, error);
  }
}

/** Load the Pixel only after optional advertising consent, and never on private routes. */
export function MetaPixel() {
  const [path] = useLocation();
  const [advertisingAllowed, setAdvertisingAllowed] = useState(() => allowsOptional("advertising"));
  const previousPath = useRef<string | null>(null);
  const previousConsent = useRef(false);

  useEffect(() => {
    const syncConsent = () => setAdvertisingAllowed(allowsOptional("advertising"));
    window.addEventListener(COOKIE_CHANGED, syncConsent);
    return () => window.removeEventListener(COOKIE_CHANGED, syncConsent);
  }, []);

  useEffect(() => {
    if (!advertisingAllowed) {
      if (previousConsent.current) window.fbq?.("consent", "revoke");
      previousConsent.current = false;
      previousPath.current = null;
      return;
    }

    initializePixel();
    if (!previousConsent.current) window.fbq?.("consent", "grant");
    previousConsent.current = true;
    if (isPixelExcludedPath(path)) {
      previousPath.current = null;
      return;
    }
    if (previousPath.current !== path) {
      window.fbq?.("track", "PageView");
      previousPath.current = path;
    }
  }, [advertisingAllowed, path]);

  return null;
}
