import { describe, expect, it } from "vitest";
import { isSensitivePath, redactSecrets } from "../src/security.js";

describe("secret handling", () => {
  const geminiKey = "AIza" + "aB3_-".repeat(7);

  it("masks standalone Gemini keys including a trailing hyphen", () => {
    expect(redactSecrets(`Token: ${geminiKey}.`)).toEqual({
      value: "Token: [REDACTED_GEMINI_KEY].",
      count: 1
    });
  });

  it("keeps assignment names, spacing and quotes", () => {
    expect(redactSecrets('password = "dummy-password"\nAPI_KEY: fakevalue')).toEqual({
      value: 'password = "[REDACTED]"\nAPI_KEY: [REDACTED]',
      count: 2
    });
  });

  it("counts an assigned Gemini key once and leaves masked values alone", () => {
    const result = redactSecrets(`GEMINI_API_KEY="${geminiKey}"`);
    expect(result).toEqual({ value: 'GEMINI_API_KEY="[REDACTED_GEMINI_KEY]"', count: 1 });
    expect(redactSecrets(result.value)).toEqual({ value: result.value, count: 0 });
  });

  it("redacts provider tokens and common assignments", () => {
    const result = redactSecrets(
      "OPENROUTER=sk-or-v1-abcdefghijklmnopqrstuvwxyz\npassword=supersecretvalue"
    );
    expect(result.value).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(result.value).not.toContain("supersecretvalue");
    expect(result.count).toBe(2);
  });

  it("blocks common secret file paths", () => {
    expect(isSensitivePath(".env.production")).toBe(true);
    expect(isSensitivePath("certs/server.pem")).toBe(true);
    expect(isSensitivePath("src/config.ts")).toBe(false);
  });
});
