import { describe, expect, it } from "vitest";
import { normalizeForSearch, prepareSearchQuery } from "../src/core/normalize.js";

describe("normalizeForSearch", () => {
  it("matches Vietnamese accented and unaccented phrases including đ/Đ", () => {
    expect(normalizeForSearch("Đường dẫn")).toBe("duong dan");
    expect(normalizeForSearch("duong dan")).toBe("duong dan");
    expect(normalizeForSearch("Đường dẫn")).toBe(
      normalizeForSearch("duong dan"),
    );

    expect(normalizeForSearch("Quyết định")).toBe("quyet dinh");
    expect(normalizeForSearch("quyet dinh")).toBe("quyet dinh");
    expect(normalizeForSearch("Quyết định")).toBe(
      normalizeForSearch("quyet dinh"),
    );
  });

  it("folds both lowercase đ and uppercase Đ to d", () => {
    expect(normalizeForSearch("đồng bộ ĐA thiết bị")).toBe(
      "dong bo da thiet bi",
    );
  });

  it("produces identical output for NFC and NFD Vietnamese inputs", () => {
    const nfc = "Tiếng Việt có dấu: ĂÂĐÊÔƠƯ ăâđêôơư ệ ổ ữ".normalize("NFC");
    const nfd = "Tiếng Việt có dấu: ĂÂĐÊÔƠƯ ăâđêôơư ệ ổ ữ".normalize("NFD");

    expect(normalizeForSearch(nfc)).toBe(
      "tieng viet co dau: aadeoou aadeoou e o u",
    );
    expect(normalizeForSearch(nfd)).toBe(normalizeForSearch(nfc));
  });

  it("handles mixed Vietnamese-English sentences and collapses whitespace", () => {
    expect(
      normalizeForSearch("  Cấu   hình\tMCP\nStreamable   HTTP\u00A0server  "),
    ).toBe("cau hinh mcp streamable http server");
  });

  it("handles empty and whitespace-only strings", () => {
    expect(normalizeForSearch("")).toBe("");
    expect(normalizeForSearch("   \t\n\r  ")).toBe("");
  });

  it("preserves emoji including variation selectors and ZWJ sequences", () => {
    const input = "Deploy 🚀 xong ❤️ với 👨‍👩‍👧‍👦 và 🇻🇳";
    expect(normalizeForSearch(input)).toBe("deploy 🚀 xong ❤️ voi 👨‍👩‍👧‍👦 va 🇻🇳");
  });

  it("preserves non-Latin scripts in NFC form (Japanese dakuten, Korean Hangul, Chinese)", () => {
    // Japanese: が must NOT lose its voiced mark (dakuten) to become か
    const jpNfc = "日本語が大好き";
    const jpNfd = jpNfc.normalize("NFD");
    expect(normalizeForSearch(jpNfc)).toBe(jpNfc);
    expect(normalizeForSearch(jpNfd)).toBe(jpNfc);
    expect(normalizeForSearch("が")).not.toBe("か");

    // Korean: Hangul syllables must remain composed (NFC), never decomposed to jamo
    const koNfc = "한글 메모리";
    const koNfd = koNfc.normalize("NFD");
    expect(normalizeForSearch(koNfc)).toBe(koNfc);
    expect(normalizeForSearch(koNfd)).toBe(koNfc);
    expect(normalizeForSearch(koNfc).length).toBe(koNfc.length);

    // Chinese + mixed Vietnamese/English
    expect(normalizeForSearch("Đọc tài liệu 中文 và API")).toBe(
      "doc tai lieu 中文 va api",
    );
  });

  it("strips diacritics from other Latin characters like café and İ", () => {
    expect(normalizeForSearch("Café naïve Über İstanbul")).toBe(
      "cafe naive uber istanbul",
    );
  });

  it("folds Eth (Ð/ð) to d and strips invisible U+200B, U+00AD, U+FEFF without breaking ZWJ emoji", () => {
    expect(normalizeForSearch("\u00D0ồng bộ \u00F0ường dẫn")).toBe(
      "dong bo duong dan",
    );
    expect(normalizeForSearch("nối\u00ADnhau khoảng\u200Btrắng \uFEFFtest")).toBe(
      "noinhau khoangtrang test",
    );
    expect(normalizeForSearch("👨‍👩‍👧‍👦 \u200Btest")).toBe("👨‍👩‍👧‍👦 test");
  });

  it("prepareSearchQuery strips only accented Vietnamese & non-colliding English stopwords while preserving unaccented homographs", () => {
    // Accented Vietnamese stopwords are stripped
    expect(prepareSearchQuery("quyết định của dự án về chống trùng lặp là gì")).toBe(
      "quyet dinh du an chong trung lap",
    );
    // Unaccented Vietnamese homographs MUST be preserved intact
    expect(prepareSearchQuery("lich thi")).toBe("lich thi");
    expect(prepareSearchQuery("lịch thi")).toBe("lich thi");
    expect(prepareSearchQuery("sao luu")).toBe("sao luu");
    expect(prepareSearchQuery("an toan")).toBe("an toan");
    expect(prepareSearchQuery("o cung")).toBe("o cung");
    expect(prepareSearchQuery("the nho")).toBe("the nho");
    // Unambiguous English stopwords (and contextual "the") are stripped
    expect(prepareSearchQuery("what is the configuration for Prometheus")).toBe(
      "configuration prometheus",
    );
    // All-stopword query falls back to keeping all tokens
    expect(prepareSearchQuery("của và là")).toBe("cua va la");
  });
});
