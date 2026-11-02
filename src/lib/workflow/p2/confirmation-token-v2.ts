/**
 * T07-P2 confirmation token v2（R20：与 envelope hash 分离；实施接 HMAC secret）。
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

function b64url(data: string): string {
  return Buffer.from(data, "utf8").toString("base64url");
}

function fromB64url(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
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
): { ok: true; claims: ConfirmationTokenV2Claims } | { ok: false; reason: string } {
  const [body, sig] = token.split(".");
  if (!body || !sig) return { ok: false, reason: "MALFORMED" };
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return { ok: false, reason: "BAD_SIG" };
    }
  } catch {
    return { ok: false, reason: "BAD_SIG" };
  }
  const claims = JSON.parse(fromB64url(body)) as ConfirmationTokenV2Claims;
  if (claims.v !== 2 || claims.scope !== "workflow_confirm") return { ok: false, reason: "SCOPE" };
  if (claims.exp < nowSec) return { ok: false, reason: "EXPIRED" };
  return { ok: true, claims };
}
