/**
 * T07-P2 confirmation token v2（R20/R24：严格两段 + claims schema）。
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type ConfirmationTokenV2Claims = {
  v: 2;
  userId: string;
  saveId: string;
  workflowId: string;
  contentRevision: number;
  envelopeFp: string;
  exp: number;
  scope: "workflow_confirm";
};

export type ConfirmationTokenV2Expected = {
  userId: string;
  saveId: string;
  workflowId: string;
  contentRevision: number;
  envelopeFp: string;
};

function b64url(data: string): string {
  return Buffer.from(data, "utf8").toString("base64url");
}

function fromB64url(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function parseClaims(raw: unknown): ConfirmationTokenV2Claims | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (c.v !== 2 || c.scope !== "workflow_confirm") return null;
  if (!isNonEmptyString(c.userId) || !isNonEmptyString(c.saveId) || !isNonEmptyString(c.workflowId)) {
    return null;
  }
  if (!isNonEmptyString(c.envelopeFp)) return null;
  if (typeof c.contentRevision !== "number" || !Number.isInteger(c.contentRevision)) return null;
  if (typeof c.exp !== "number" || !Number.isInteger(c.exp)) return null;
  return c as ConfirmationTokenV2Claims;
}

export function signConfirmationTokenV2(
  claims: ConfirmationTokenV2Claims,
  secret: string,
): string {
  const body = b64url(JSON.stringify(claims));
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyConfirmationTokenV2(
  token: string,
  secret: string,
  nowSec: number,
  expected?: ConfirmationTokenV2Expected,
): { ok: true; claims: ConfirmationTokenV2Claims } | { ok: false; reason: string } {
  return verifyConfirmationTokenV2Internal(token, secret, nowSec, expected, false);
}

/** R27：锁内调用方必须传入 expected，比对 scope/revision/envelope 并防重放。 */
export function verifyConfirmationTokenV2InLock(
  token: string,
  secret: string,
  nowSec: number,
  expected: ConfirmationTokenV2Expected,
): { ok: true; claims: ConfirmationTokenV2Claims } | { ok: false; reason: string } {
  return verifyConfirmationTokenV2Internal(token, secret, nowSec, expected, true);
}

function verifyConfirmationTokenV2Internal(
  token: string,
  secret: string,
  nowSec: number,
  expected: ConfirmationTokenV2Expected | undefined,
  requireExpected: boolean,
): { ok: true; claims: ConfirmationTokenV2Claims } | { ok: false; reason: string } {
  if (requireExpected && !expected) return { ok: false, reason: "EXPECTED_REQUIRED" };
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "MALFORMED" };
  const [body, sig] = parts;
  const expectedSig = createHmac("sha256", secret).update(body).digest("base64url");
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      return { ok: false, reason: "BAD_SIG" };
    }
  } catch {
    return { ok: false, reason: "BAD_SIG" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromB64url(body));
  } catch {
    return { ok: false, reason: "BAD_JSON" };
  }
  const claims = parseClaims(parsed);
  if (!claims) return { ok: false, reason: "INVALID_CLAIMS" };
  if (claims.exp <= nowSec) return { ok: false, reason: "EXPIRED" };
  if (expected) {
    if (claims.userId !== expected.userId) return { ok: false, reason: "USER_MISMATCH" };
    if (claims.saveId !== expected.saveId) return { ok: false, reason: "SAVE_MISMATCH" };
    if (claims.workflowId !== expected.workflowId) return { ok: false, reason: "WORKFLOW_MISMATCH" };
    if (claims.contentRevision !== expected.contentRevision) return { ok: false, reason: "REVISION_MISMATCH" };
    if (claims.envelopeFp !== expected.envelopeFp) return { ok: false, reason: "ENVELOPE_MISMATCH" };
  }
  return { ok: true, claims };
}
