import { createHmac, timingSafeEqual } from "node:crypto";
import { envPasswordEnabled, readStoredPasswordHash } from "./remote-access-config";

export const PI_WEB_SESSION_COOKIE_NAME = "pi_web_session";
export const DEFAULT_PI_WEB_REMEMBER_DAYS = 30;

const SESSION_VERSION = "v1";
const SECONDS_PER_DAY = 24 * 60 * 60;
const MILLISECONDS_PER_DAY = SECONDS_PER_DAY * 1000;
const SIGNING_KEY_CONTEXT = "pi-web-session-signing-key:v1";
const TOKEN_PATTERN = /^v1\.(\d+)\.([A-Za-z0-9_-]+)$/;

export type SessionCookieOptions = {
  now?: number;
  rememberDays?: number;
};

export function parseRememberDays(
  value: string | undefined = process.env.PI_WEB_REMEMBER_DAYS,
): number {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_PI_WEB_REMEMBER_DAYS;
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days <= 0) return DEFAULT_PI_WEB_REMEMBER_DAYS;
  if (days > Math.floor(Number.MAX_SAFE_INTEGER / MILLISECONDS_PER_DAY)) {
    return DEFAULT_PI_WEB_REMEMBER_DAYS;
  }
  return days;
}

export function getRememberDays(): number {
  return parseRememberDays();
}

/**
 * Session cookies are signed with a key derived from the currently effective
 * password secret. Changing PI_WEB_PASSWORD or rewriting the stored password
 * hash therefore invalidates existing cookies, while the derived secret stays
 * stable across server restarts.
 */
export function getSessionSigningSecret(): string | undefined {
  const envPassword = process.env.PI_WEB_PASSWORD;
  if (envPasswordEnabled(envPassword)) return envPassword;
  return readStoredPasswordHash();
}

function deriveSigningKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(SIGNING_KEY_CONTEXT, "utf8").digest();
}

function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", deriveSigningKey(secret)).update(payload, "utf8").digest("base64url");
}

export function isSecureSessionRequest(request: Request): boolean {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // Fall through to the forwarded protocol check for malformed request URLs.
  }
  const forwarded = request.headers.get("x-forwarded-proto");
  const first = forwarded?.split(",", 1)[0]?.trim().toLowerCase();
  return first === "https";
}

function cookieAttributes(request: Request, maxAgeSeconds: number): string {
  return [
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
    ...(isSecureSessionRequest(request) ? ["Secure"] : []),
  ].join("; ");
}

export function createSessionToken(options: SessionCookieOptions = {}): string | undefined {
  const secret = getSessionSigningSecret();
  if (!secret) return undefined;
  const now = options.now ?? Date.now();
  const rememberDays = options.rememberDays ?? getRememberDays();
  const expiresAt = Math.floor(now + rememberDays * MILLISECONDS_PER_DAY);
  const payload = `${SESSION_VERSION}.${expiresAt}`;
  return `${payload}.${signPayload(payload, secret)}`;
}

export function createSessionSetCookie(
  request: Request,
  options: SessionCookieOptions = {},
): string | undefined {
  const token = createSessionToken(options);
  if (!token) return undefined;
  const rememberDays = options.rememberDays ?? getRememberDays();
  const maxAgeSeconds = rememberDays * SECONDS_PER_DAY;
  return `${PI_WEB_SESSION_COOKIE_NAME}=${token}; ${cookieAttributes(request, maxAgeSeconds)}`;
}

export function clearSessionSetCookie(request: Request): string {
  return `${PI_WEB_SESSION_COOKIE_NAME}=; ${cookieAttributes(request, 0)}`;
}

function readSessionCookieValue(request: Request): string | undefined {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== PI_WEB_SESSION_COOKIE_NAME) continue;
    return part.slice(separator + 1).trim();
  }
  return undefined;
}

export function isValidSessionToken(token: string | null | undefined, now = Date.now()): boolean {
  if (typeof token !== "string" || token.length === 0) return false;
  const secret = getSessionSigningSecret();
  if (!secret) return false;

  const match = TOKEN_PATTERN.exec(token);
  if (!match) return false;
  const expiresAt = Number(match[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;

  const expected = Buffer.from(
    signPayload(`${SESSION_VERSION}.${match[1]}`, secret),
    "utf8",
  );
  const actual = Buffer.from(match[2], "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function validateSessionCookie(request: Request, now = Date.now()): boolean {
  return isValidSessionToken(readSessionCookieValue(request), now);
}
