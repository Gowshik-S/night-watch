import { describe, expect, it } from "vitest";
import { LEGACY_DECOY_KEY_PREFIX, decoyKeyId, newDecoyKey, type TrapLogLine } from "./decoys.js";
import {
  REDACTED,
  decoyKeyMarker,
  isSecretField,
  isSecretHeader,
  maskDecoyKeys,
  redactHeaderValue,
  redactPath,
  redactText,
  redactTrapLogLine,
  secretValue,
} from "./redact.js";

const key = newDecoyKey();
const marker = `[decoy-key:${decoyKeyId(key)}]`;

describe("credential redaction", () => {
  it("knows which header and field names carry credentials", () => {
    for (const name of [
      "x-api-key",
      "authorization",
      "proxy-authorization",
      "cookie",
      "set-cookie",
      "x-auth-token",
      "x-session-id",
      "x-client-secret",
    ])
      expect(isSecretHeader(name)).toBe(true);
    for (const name of ["user-agent", "accept", "content-type", "x-visitor-id"])
      expect(isSecretHeader(name)).toBe(false);
    for (const name of ["pwd", "pass", "password", "PassWord", "secret", "token", "api_key"])
      expect(isSecretField(name)).toBe(true);
    expect(isSecretField("pass%77ord")).toBe(true);
    expect(isSecretField("%E0%A4%A")).toBe(false);
    for (const name of ["username", "email", "q"]) expect(isSecretField(name)).toBe(false);
  });

  it("keeps a decoy key only as its 12-digit key ID", () => {
    expect(decoyKeyMarker(key)).toBe(marker);
    expect(maskDecoyKeys(`a ${key} b ${key}`)).toBe(`a ${marker} b ${marker}`);
    const legacy = `${LEGACY_DECOY_KEY_PREFIX}${"ab".repeat(16)}`;
    expect(maskDecoyKeys(legacy)).toBe(`[decoy-key:${"ab".repeat(6)}]`);
    expect(secretValue("hunter2")).toBe(REDACTED);
    expect(secretValue(`Bearer ${key}`)).toBe(marker);
  });

  it("redacts credential header values and masks decoy keys in the others", () => {
    expect(redactHeaderValue("x-api-key", "abc")).toBe(REDACTED);
    expect(redactHeaderValue("x-api-key", key)).toBe(marker);
    expect(redactHeaderValue("referer", `https://x.invalid/?k=${key}`)).toBe(
      `https://x.invalid/?k=${marker}`,
    );
    expect(redactHeaderValue("accept", "text/html")).toBe("text/html");
  });

  it("masks password-like fields in form and JSON bodies", () => {
    expect(redactText("user=admin&password=hunter2&pwd=x&next=%2F")).toBe(
      `user=admin&password=${REDACTED}&pwd=${REDACTED}&next=%2F`,
    );
    expect(redactText("password=&user=a")).toBe("password=&user=a");
    expect(redactText('{"username":"admin","password":"hun\\"ter2","n":1}')).toBe(
      `{"username":"admin","password":"${REDACTED}","n":1}`,
    );
    expect(redactText('{"token": 12345, "nested": {"secret": true}}')).toBe(
      `{"token": "${REDACTED}", "nested": {"secret": "${REDACTED}"}}`,
    );
    // A preview cut short in the middle of a password still hides it.
    expect(redactText('{"user":"a","password":"hunter2hunt')).toBe(
      `{"user":"a","password":"${REDACTED}"`,
    );
    expect(redactText(`{"note":"my key is ${key}"}`)).toBe(`{"note":"my key is ${marker}"}`);
    expect(redactText(`{"api_key":"${key}"}`)).toBe(`{"api_key":"${marker}"}`);
    expect(redactText("a=1; pass=x\npwd=y")).toBe(`a=1; pass=${REDACTED}\npwd=${REDACTED}`);
  });

  it("redacts the query string of a path and decoy keys anywhere in it", () => {
    expect(redactPath("/wp-login.php")).toBe("/wp-login.php");
    expect(redactPath(`/keys/${key}`)).toBe(`/keys/${marker}`);
    expect(redactPath(`/api?token=abc&page=2&key=${key}`)).toBe(
      `/api?token=${REDACTED}&page=2&key=${marker}`,
    );
    expect(redactPath("/pass=x")).toBe("/pass=x");
  });

  it("redacts a whole trap log line", () => {
    const line: TrapLogLine = {
      ts: "2026-12-18T02:00:00.000Z",
      seq: 0,
      visitor_id: null,
      method: "POST",
      path: "/login?password=a",
      status: 200,
      headers: { "x-api-key": "k", "user-agent": `bot ${key}` },
      body_bytes: 10,
      body_preview: "pwd=b",
      delay_ms: 0,
    };
    expect(redactTrapLogLine(line)).toEqual({
      ...line,
      path: `/login?password=${REDACTED}`,
      headers: { "x-api-key": REDACTED, "user-agent": `bot ${marker}` },
      body_preview: `pwd=${REDACTED}`,
    });
  });
});
