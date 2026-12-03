import type { Hono } from "hono";
import type { Language } from "../i18n/index.js";
import { DASHBOARD_APP_JS } from "../web/app-script.js";
import { FAVICON_SVG } from "../web/favicon.js";
import { renderDashboardHtml } from "../web/html.js";
import { DASHBOARD_CSS } from "../web/styles.js";

export const DASHBOARD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

export interface WebUiDeps {
  isPublic: boolean;
  defaultLang: Language;
}

function webHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Content-Security-Policy": DASHBOARD_CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cache-Control": "no-store",
  };
}

/**
 * Registers zero-build Web Dashboard routes (`/`, `/assets/*`, `/api/config`) on the shared Hono app.
 * Works identically on Node.js (`ownbrain start`) and Cloudflare Workers (`src/worker.ts`).
 */
export function registerWebUiRoutes(app: Hono, deps: WebUiDeps): void {
  const html = renderDashboardHtml({
    isPublic: deps.isPublic,
    defaultLang: deps.defaultLang,
  });

  app.get(
    "/",
    () => new Response(html, { status: 200, headers: webHeaders("text/html; charset=utf-8") }),
  );

  app.get(
    "/index.html",
    () => new Response(html, { status: 200, headers: webHeaders("text/html; charset=utf-8") }),
  );

  app.get(
    "/assets/app.css",
    () =>
      new Response(DASHBOARD_CSS, {
        status: 200,
        headers: webHeaders("text/css; charset=utf-8"),
      }),
  );

  app.get(
    "/assets/app.js",
    () =>
      new Response(DASHBOARD_APP_JS, {
        status: 200,
        headers: webHeaders("application/javascript; charset=utf-8"),
      }),
  );

  app.get(
    "/assets/favicon.svg",
    () =>
      new Response(FAVICON_SVG, {
        status: 200,
        headers: webHeaders("image/svg+xml; charset=utf-8"),
      }),
  );

  app.get(
    "/api/config",
    () =>
      new Response(
        JSON.stringify({
          public_mode: deps.isPublic,
          default_lang: deps.defaultLang,
        }),
        {
          status: 200,
          headers: webHeaders("application/json; charset=utf-8"),
        },
      ),
  );
}
