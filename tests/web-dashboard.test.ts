import { describe, expect, it } from "vitest";
import { SQLiteAdapter } from "../src/adapters/sqlite.js";
import { createHttpApp } from "../src/server/http-app.js";

describe("P3-04 Web Dashboard (vanilla HTML/CSS/JS, strict CSP, XSS-safe rendering, bilingual, public banner)", () => {
  it("serves GET / with strict CSP (no unsafe-inline), security headers, a11y landmarks, theme/lang toggles, and separate CSS/JS/favicon assets", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    try {
      const app = createHttpApp({
        adapter,
        isPublic: false,
        defaultLang: "vi",
      });

      const htmlRes = await app.fetch(new Request("https://brain.example.com/"));
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("Content-Type")).toMatch(/^text\/html/i);
      expect(htmlRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(htmlRes.headers.get("X-Frame-Options")).toBe("DENY");
      expect(htmlRes.headers.get("Cache-Control")).toBe("no-store");
      expect(htmlRes.headers.get("Referrer-Policy")).toBe("no-referrer");

      const csp = htmlRes.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("unsafe-eval");

      const html = await htmlRes.text();
      expect(html).toContain('href="/assets/app.css"');
      expect(html).toContain('src="/assets/app.js"');
      expect(html).toContain('data-public="false"');
      expect(html).toContain('data-default-lang="vi"');
      // Semantic a11y landmarks & live region
      expect(html).toContain("<main");
      expect(html).toContain('aria-live="polite"');
      // Non-public mode must NOT mark public warning banner as visible
      expect(html).toMatch(/id="public-banner"[^>]*hidden/);

      // Assets load with proper MIME types and security headers
      const cssRes = await app.fetch(
        new Request("https://brain.example.com/assets/app.css"),
      );
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("Content-Type")).toMatch(/^text\/css/i);
      expect(cssRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const css = await cssRes.text();
      expect(css).toContain("prefers-reduced-motion");
      expect(css).toContain(":focus-visible");
      expect(css).toContain('[data-theme="dark"]');

      const jsRes = await app.fetch(
        new Request("https://brain.example.com/assets/app.js"),
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("Content-Type")).toMatch(
        /^application\/javascript/i,
      );
      expect(jsRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const js = await jsRes.text();

      // Static XSS hygiene: client JS must NEVER use innerHTML, outerHTML, document.write, eval, or Function
      expect(js).not.toMatch(/\.innerHTML\s*=/);
      expect(js).not.toMatch(/\.outerHTML\s*=/);
      expect(js).not.toMatch(/insertAdjacentHTML/);
      expect(js).not.toMatch(/document\.write/);
      expect(js).not.toMatch(/\beval\s*\(/);
      expect(js).not.toMatch(/\bnew\s+Function\b/);

      // Must parse as valid JavaScript syntax
      expect(() => new Function(js)).not.toThrow();

      // Must support quick 2h / 4h / 24h temp token presets, export/import, bilingual VI+EN
      expect(js).toContain("2h");
      expect(js).toContain("4h");
      expect(js).toContain("24h");
      expect(js).toContain("/api/export");
      expect(js).toContain("/api/import");
      expect(js).toContain("/api/tokens");
      expect(js).toContain("/api/memories/search");

      const favRes = await app.fetch(
        new Request("https://brain.example.com/assets/favicon.svg"),
      );
      expect(favRes.status).toBe(200);
      expect(favRes.headers.get("Content-Type")).toMatch(/^image\/svg\+xml/i);
    } finally {
      await adapter.close();
    }
  });

  it("renders visible bilingual (Vietnamese + English) security warning banner and /api/config metadata when isPublic=true", async () => {
    const adapter = new SQLiteAdapter(":memory:");
    await adapter.init();

    try {
      const app = createHttpApp({
        adapter,
        isPublic: true,
        defaultLang: "en",
      });

      const cfgRes = await app.fetch(
        new Request("https://brain.example.com/api/config"),
      );
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as {
        public_mode: boolean;
        default_lang: string;
      };
      expect(cfg).toEqual({ public_mode: true, default_lang: "en" });

      const htmlRes = await app.fetch(new Request("https://brain.example.com/"));
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('data-public="true"');
      expect(html).not.toMatch(/id="public-banner"[^>]*hidden/);
      // Public warning MUST contain both Vietnamese and English text right in the rendered page
      expect(html).toMatch(/CẢNH BÁO BẢO MẬT|chế độ công khai/i);
      expect(html).toMatch(/PUBLIC MODE|SECURITY WARNING/i);
    } finally {
      await adapter.close();
    }
  });
});
