import { Hono, type MiddlewareHandler } from "hono";
import { base64UrlDecode, timingSafeEqual } from "../crypto";
import { computeEntitlement } from "../entitlements";
import { urlToOriginTriple } from "../security";
import type { Env, HouseholdRecord } from "../types";
import type { AppEnv } from "./auth";
import { requireSession } from "./auth";
import { authenticateVaultBearer } from "./vaults";

export type PlaidFetch = (input: string, init: RequestInit) => Promise<Response>;

const PLAID_WEBHOOK_TOLERANCE_SECONDS = 300;
const PLAID_JWK_CACHE_TTL_MS = 15 * 60 * 1000;
const PLAID_JWK_CACHE_MAX_ENTRIES = 64;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Managed Plaid is disabled by default for Phase 1. Set `MANAGED_PLAID_ENABLED`
 * to `"true"` (or `"1"`) to expose managed Plaid routes and webhooks.
 */
export function isManagedPlaidEnabled(env?: Env): boolean {
  const raw = env?.MANAGED_PLAID_ENABLED?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export const requireManagedPlaidEnabled: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isManagedPlaidEnabled(c.env)) {
    return c.json({ error: "Managed Plaid is disabled.", code: "managed_plaid_disabled" }, 403);
  }
  await next();
};

function isAllowedPlaidRedirectUri(raw: unknown, publicUrl: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const candidate = urlToOriginTriple(trimmed, true);
  const expected = urlToOriginTriple(publicUrl, true);
  if (!candidate || !expected) return null;
  if (
    candidate.scheme !== expected.scheme ||
    candidate.host !== expected.host ||
    candidate.port !== expected.port
  ) {
    return null;
  }
  return trimmed;
}

function sanitizeInstitutionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readOptionalJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}
function plaidBaseUrl(env?: Env): { environment: "sandbox" | "production"; baseUrl: string } {
  const raw = env?.PLAID_ENV?.trim().toLowerCase();
  if (raw === "production") {
    return { environment: "production", baseUrl: "https://production.plaid.com" };
  }
  return { environment: "sandbox", baseUrl: "https://sandbox.plaid.com" };
}

/**
 * Managed Plaid carries per-connection recurring COGS, so it is strictly gated
 * to active `pro_managed_sync` subscribers or explicitly `comped` households.
 */
export function hasManagedPlaidEntitlement(
  household: Pick<HouseholdRecord, "subscription_status" | "plan_code">,
): boolean {
  if (household.subscription_status === "comped") return true;
  return (
    household.subscription_status === "active" && household.plan_code === "pro_managed_sync"
  );
}

export function createPlaidRouter(plaidFetch: PlaidFetch = fetch) {
  const router = new Hono<AppEnv>();
  router.use("*", requireManagedPlaidEnabled);
  router.use("*", requireSession);

  router.get("/status", (c) => {
    const session = c.get("session")!;
    const env = c.env ?? {};
    const configured = Boolean(env.PLAID_CLIENT_ID?.trim() && env.PLAID_SECRET?.trim());
    const { environment } = plaidBaseUrl(env);
    const eligible = hasManagedPlaidEntitlement(session.household);
    return c.json({
      configured,
      environment,
      eligible,
      reason: eligible
        ? null
        : "Managed Plaid Link requires the Pro Managed Sync plan (BYO SimpleFIN & imports remain available on all plans).",
    });
  });

  router.post("/link-token", async (c) => {
    const session = c.get("session")!;
    if (!hasManagedPlaidEntitlement(session.household)) {
      return c.json(
        {
          error: "Managed Plaid Link requires the Pro Managed Sync plan.",
          code: "plan_upgrade_required",
          required_plan: "pro_managed_sync",
        },
        403,
      );
    }
    const env = c.env ?? {};
    const clientId = env.PLAID_CLIENT_ID?.trim();
    const secret = env.PLAID_SECRET?.trim();
    if (!clientId || !secret) {
      return c.json({ error: "Managed Plaid is not configured", code: "plaid_unconfigured" }, 503);
    }
    const { baseUrl } = plaidBaseUrl(env);
    const publicUrl = (env.PUBLIC_URL?.trim() || "https://hearthmoney.app").replace(/\/+$/, "");

    let reqBody: { redirect_uri?: unknown; institution_id?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          reqBody = parsed as { redirect_uri?: unknown; institution_id?: unknown };
        }
      }
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const redirectUri = isAllowedPlaidRedirectUri(reqBody.redirect_uri, publicUrl);
    if (reqBody.redirect_uri !== undefined && reqBody.redirect_uri !== null && reqBody.redirect_uri !== "" && !redirectUri) {
      return c.json({ error: "redirect_uri must match the Hearth Money origin" }, 400);
    }
    const institutionId = sanitizeInstitutionId(reqBody.institution_id);

    const plaidPayload: Record<string, unknown> = {
      client_id: clientId,
      secret,
      client_name: "Hearth Money",
      language: "en",
      country_codes: ["US"],
      products: ["transactions"],
      user: { client_user_id: session.user.id },
      webhook: `${publicUrl}/api/v1/webhooks/plaid`,
    };
    if (redirectUri) {
      plaidPayload.redirect_uri = redirectUri;
    }
    if (institutionId) {
      plaidPayload.institution_id = institutionId;
    }

    const resp = await plaidFetch(`${baseUrl}/link/token/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plaidPayload),
    });
    if (!resp.ok) {
      return c.json({ error: `Plaid link token creation failed (HTTP ${resp.status})` }, 502);
    }
    const data = (await resp.json()) as { link_token?: string; expiration?: string };
    return c.json({ link_token: data.link_token, expiration: data.expiration });
  });

  router.post("/exchange", async (c) => {
    const session = c.get("session")!;
    if (!hasManagedPlaidEntitlement(session.household)) {
      return c.json(
        {
          error: "Managed Plaid Link requires the Pro Managed Sync plan.",
          code: "plan_upgrade_required",
          required_plan: "pro_managed_sync",
        },
        403,
      );
    }
    const env = c.env ?? {};
    const clientId = env.PLAID_CLIENT_ID?.trim();
    const secret = env.PLAID_SECRET?.trim();
    if (!clientId || !secret) {
      return c.json({ error: "Managed Plaid is not configured", code: "plaid_unconfigured" }, 503);
    }

    let body: { public_token?: unknown; institution_name?: unknown; institution_id?: unknown };
    try {
      body = (await c.req.json()) as {
        public_token?: unknown;
        institution_name?: unknown;
        institution_id?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const publicToken = typeof body.public_token === "string" ? body.public_token.trim() : "";
    if (!publicToken) {
      return c.json({ error: "public_token is required" }, 400);
    }
    const displayName =
      typeof body.institution_name === "string" && body.institution_name.trim()
        ? body.institution_name.trim().slice(0, 80)
        : "Plaid Bank Connection";
    const institutionId = sanitizeInstitutionId(body.institution_id);

    const { environment, baseUrl } = plaidBaseUrl(env);

    // Capture the household vault's generation BEFORE performing the upstream Plaid
    // token exchange so a concurrent Reset Vault invalidates this in-flight connection.
    const makeVaultHeaders = (targetPath: string, method: string): Headers => {
      const h = new Headers({
        "Content-Type": "application/json",
        "x-hearth-target-path": targetPath,
        "x-hearth-target-query": "",
        "x-hearth-target-method": method,
        "x-hearth-household-id": session.household.id,
        "x-hearth-user-id": session.user.id,
        "x-hearth-user-email": session.user.email,
        "x-hearth-user-name": session.user.display_name,
        "x-hearth-user-role": session.household_role,
      });
      if (
        session.household.storage_mode === "cloud_vault" &&
        env.CLOUD_VAULT_SHARED_SECRET?.trim()
      ) {
        h.set("x-hearth-tunnel-secret", env.CLOUD_VAULT_SHARED_SECRET.trim());
      }
      return h;
    };

    const callVault = async (
      targetPath: string,
      method: string,
      payload?: string,
    ): Promise<Response | null> => {
      const h = makeVaultHeaders(targetPath, method);
      if (session.household.storage_mode === "cloud_vault") {
        // H98: Managed Cloud Vault MUST fail closed when CLOUD_VAULT_ORIGIN is unavailable
        // and must NEVER fall through to a legacy Privacy Vault relay.
        const origin = env.CLOUD_VAULT_ORIGIN?.trim().replace(/\/+$/, "");
        if (!origin) return null;
        return plaidFetch(`${origin}${targetPath}`, {
          method,
          headers: h,
          body: payload,
        });
      }
      if (!env.VAULT_RELAY) return null;
      const stub = env.VAULT_RELAY.get(env.VAULT_RELAY.idFromName(session.household.id));
      return stub.fetch(
        new Request("https://vault-relay.internal/proxy", {
          method,
          headers: h,
          body: payload,
        }),
      );
    };

    // Fail closed: require both a live vault_generation AND vault_instance_id precondition
    // BEFORE exchanging the single-use Plaid public_token so a transient outage, concurrent
    // Reset Vault, or replacement vault at the same generation can never receive stale credentials (H27/H54).
    let expectedVaultGeneration: number;
    let expectedVaultInstanceId: string;
    try {
      const genRes = await callVault("/api/v1/connections/plaid/config", "GET");
      if (!genRes || !genRes.ok) {
        return c.json(
          {
            error:
              session.household.storage_mode === "cloud_vault"
                ? "Managed Cloud Vault is unavailable to verify vault state before linking Plaid."
                : "Your Privacy Vault must be online before linking a Plaid connection.",
            code: "vault_offline",
          },
          503,
        );
      }
      const meta = (await genRes.json().catch(() => null)) as {
        vault_generation?: unknown;
        vault_instance_id?: unknown;
      } | null;
      const instanceId =
        typeof meta?.vault_instance_id === "string" ? meta.vault_instance_id.trim() : "";
      if (
        typeof meta?.vault_generation !== "number" ||
        !Number.isInteger(meta.vault_generation) ||
        meta.vault_generation < 0 ||
        !instanceId
      ) {
        return c.json(
          {
            error:
              "Vault did not report a valid vault_generation and vault_instance_id; update your vault before linking Plaid.",
            code: "vault_generation_unavailable",
          },
          503,
        );
      }
      expectedVaultGeneration = meta.vault_generation;
      expectedVaultInstanceId = instanceId;
    } catch {
      return c.json(
        {
          error: "Could not reach household vault before linking Plaid.",
          code: "vault_offline",
        },
        503,
      );
    }

    const exchangeResp = await plaidFetch(`${baseUrl}/item/public_token/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        secret,
        public_token: publicToken,
      }),
    });
    if (!exchangeResp.ok) {
      return c.json({ error: `Plaid token exchange failed (HTTP ${exchangeResp.status})` }, 502);
    }
    const exchanged = (await exchangeResp.json()) as { access_token?: string; item_id?: string };
    if (!exchanged.access_token || !exchanged.item_id) {
      return c.json({ error: "Plaid exchange response missing credentials" }, 502);
    }

    // Never return raw `access_token` to the browser, and never forward platform
    // `PLAID_CLIENT_ID` / `PLAID_SECRET` credentials into household vaults.
    const config: Record<string, unknown> = {
      environment,
      item_id: exchanged.item_id,
      institution_name: displayName,
      managed: true,
    };
    if (institutionId) {
      config.institution_id = institutionId;
    }
    const payloadObj: Record<string, unknown> = {
      connector_kind: "plaid",
      display_name: displayName,
      credentials: {
        access_token: exchanged.access_token,
      },
      config,
      expected_vault_generation: expectedVaultGeneration,
      expected_vault_instance_id: expectedVaultInstanceId,
    };
    const connectionPayload = JSON.stringify(payloadObj);

    const saveRes = await callVault("/api/v1/connections", "POST", connectionPayload);
    if (!saveRes) {
      return c.json(
        {
          error:
            session.household.storage_mode === "cloud_vault"
              ? "Managed Cloud Vault is unavailable"
              : "Privacy Vault relay is unavailable",
          code: "vault_offline",
        },
        503,
      );
    }
    if (saveRes.status === 409) {
      const errBody = (await saveRes.json().catch(() => null)) as { error?: string } | null;
      return c.json(
        {
          error:
            errBody?.error ??
            "Vault was reset while connecting this Plaid feed. Please reconnect again.",
          code: "vault_reset_conflict",
        },
        409,
      );
    }
    if (!saveRes.ok) {
      if (session.household.storage_mode === "cloud_vault") {
        return c.json({ error: "failed to save Plaid connection in Cloud Vault" }, 502);
      }
      return c.json(
        {
          error: "Your Privacy Vault must be online to store the newly linked Plaid connection.",
          code: "vault_offline",
        },
        503,
      );
    }

    const saved = (await saveRes.json().catch(() => null)) as { id?: string } | null;
    return c.json({
      ok: true,
      item_id: exchanged.item_id,
      display_name: displayName,
      connection_id: saved?.id ?? null,
    });
  });

  return router;
}

/**
 * Stateless credential-injection proxy used exclusively by paired Privacy Vaults
 * (`Authorization: Bearer <vault_token>`) to sync Managed Plaid connections without
 * ever storing user `access_token`s or financial rows in the cloud, and without ever
 * exposing platform `PLAID_CLIENT_ID` / `PLAID_SECRET` to household vaults.
 */
export function createPlaidVaultProxyRouter(plaidFetch: PlaidFetch = fetch) {
  const router = new Hono<AppEnv>();
  router.use("*", requireManagedPlaidEnabled);

  const authorizeVault = async (c: Parameters<typeof authenticateVaultBearer>[0] & { env?: Env }) => {
    const auth = await authenticateVaultBearer(c);
    if (!auth) {
      return { ok: false as const, status: 401 as const, body: { error: "invalid or revoked vault token" } };
    }
    const entitlement = computeEntitlement(auth.household);
    if (!entitlement.is_writable) {
      return {
        ok: false as const,
        status: 402 as const,
        body: {
          error: entitlement.read_only_reason ?? "Subscription required for Managed Plaid",
          code: entitlement.is_trial_expired ? "trial_expired" : "subscription_inactive",
        },
      };
    }
    if (!hasManagedPlaidEntitlement(auth.household)) {
      return {
        ok: false as const,
        status: 403 as const,
        body: {
          error: "Managed Plaid Link requires the Pro Managed Sync plan.",
          code: "plan_upgrade_required",
          required_plan: "pro_managed_sync",
        },
      };
    }
    const env = c.env ?? {};
    const clientId = env.PLAID_CLIENT_ID?.trim();
    const secret = env.PLAID_SECRET?.trim();
    if (!clientId || !secret) {
      return {
        ok: false as const,
        status: 503 as const,
        body: { error: "Managed Plaid is not configured", code: "plaid_unconfigured" },
      };
    }
    return { ok: true as const, auth, env, clientId, secret, ...plaidBaseUrl(env) };
  };

  const forwardJson = async (url: string, payload: Record<string, unknown>) => {
    const upstream = await plaidFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { "Content-Type": "application/json" },
    });
  };

  router.post("/accounts/get", async (c) => {
    const check = await authorizeVault(c);
    if (!check.ok) return c.json(check.body, check.status);

    let body: { access_token?: unknown; options?: unknown };
    try {
      body = (await c.req.json()) as { access_token?: unknown; options?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
    if (!accessToken) {
      return c.json({ error: "access_token is required" }, 400);
    }
    const payload: Record<string, unknown> = {
      client_id: check.clientId,
      secret: check.secret,
      access_token: accessToken,
    };
    const options = readOptionalJsonObject(body.options);
    if (options) payload.options = options;

    return forwardJson(`${check.baseUrl}/accounts/get`, payload);
  });

  router.post("/transactions/sync", async (c) => {
    const check = await authorizeVault(c);
    if (!check.ok) return c.json(check.body, check.status);

    let body: { access_token?: unknown; cursor?: unknown; count?: unknown; options?: unknown };
    try {
      body = (await c.req.json()) as {
        access_token?: unknown;
        cursor?: unknown;
        count?: unknown;
        options?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
    if (!accessToken) {
      return c.json({ error: "access_token is required" }, 400);
    }
    const rawCount = typeof body.count === "number" && Number.isFinite(body.count) ? Math.trunc(body.count) : 250;
    const count = Math.max(1, Math.min(500, rawCount));

    const payload: Record<string, unknown> = {
      client_id: check.clientId,
      secret: check.secret,
      access_token: accessToken,
      count,
    };
    if (typeof body.cursor === "string" && body.cursor.trim()) {
      payload.cursor = body.cursor.trim();
    }
    const options = readOptionalJsonObject(body.options);
    if (options) payload.options = options;

    return forwardJson(`${check.baseUrl}/transactions/sync`, payload);
  });

  // Update-mode link token creation so the Privacy Vault can re-authenticate an existing
  // item without exposing its `access_token` to the browser or persisting it in the cloud.
  router.post("/link/token/create", async (c) => {
    const check = await authorizeVault(c);
    if (!check.ok) return c.json(check.body, check.status);

    let body: {
      access_token?: unknown;
      user?: { client_user_id?: unknown };
      redirect_uri?: unknown;
    };
    try {
      body = (await c.req.json()) as {
        access_token?: unknown;
        user?: { client_user_id?: unknown };
        redirect_uri?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
    if (!accessToken) {
      return c.json({ error: "access_token is required for vault update-mode link tokens" }, 400);
    }
    const clientUserId =
      typeof body.user?.client_user_id === "string" && body.user.client_user_id.trim()
        ? body.user.client_user_id.trim().slice(0, 128)
        : check.auth.household.id;

    const publicUrl = (check.env.PUBLIC_URL?.trim() || "https://hearthmoney.app").replace(/\/+$/, "");
    const redirectUri = isAllowedPlaidRedirectUri(body.redirect_uri, publicUrl);
    if (body.redirect_uri !== undefined && body.redirect_uri !== null && body.redirect_uri !== "" && !redirectUri) {
      return c.json({ error: "redirect_uri must match the Hearth Money origin" }, 400);
    }

    const payload: Record<string, unknown> = {
      client_id: check.clientId,
      secret: check.secret,
      client_name: "Hearth Money",
      language: "en",
      country_codes: ["US"],
      access_token: accessToken,
      user: { client_user_id: clientUserId },
      webhook: `${publicUrl}/api/v1/webhooks/plaid`,
    };
    if (redirectUri) {
      payload.redirect_uri = redirectUri;
    }

    return forwardJson(`${check.baseUrl}/link/token/create`, payload);
  });

  return router;
}

interface PlaidWebhookJwk extends JsonWebKey {
  alg?: string;
  crv: string;
  kid?: string;
  kty: string;
  use?: string;
  x: string;
  y: string;
  created_at?: number;
  expired_at?: number | null;
}

interface CachedPlaidJwk {
  key: PlaidWebhookJwk;
  expiresAtMs: number;
}

export type PlaidWebhookVerifyResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string; code?: string };

function decodeBase64UrlStrict(segment: string): Uint8Array | null {
  if (!segment || !BASE64URL_RE.test(segment) || segment.length % 4 === 1) {
    return null;
  }
  try {
    return base64UrlDecode(segment);
  } catch {
    return null;
  }
}

function decodeJwtJsonObject(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlStrict(segment);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isValidPlaidEs256Jwk(
  candidate: unknown,
  expectedKid: string,
  nowSec: number,
): candidate is PlaidWebhookJwk {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const key = candidate as Partial<PlaidWebhookJwk>;
  if (key.kty !== "EC" || key.crv !== "P-256") return false;
  if (typeof key.x !== "string" || typeof key.y !== "string" || !key.x || !key.y) return false;
  if (key.alg !== undefined && key.alg !== "ES256") return false;
  if (key.use !== undefined && key.use !== "sig") return false;
  if (key.kid !== undefined && key.kid !== expectedKid) return false;
  if (typeof key.expired_at === "number" && key.expired_at <= nowSec) return false;
  return true;
}

async function fetchPlaidWebhookJwk(params: {
  baseUrl: string;
  clientId: string;
  secret: string;
  kid: string;
  nowSec: number;
  plaidFetch: PlaidFetch;
  cache: Map<string, CachedPlaidJwk>;
}): Promise<PlaidWebhookJwk | null> {
  const { baseUrl, clientId, secret, kid, nowSec, plaidFetch, cache } = params;
  const nowMs = nowSec * 1000;
  const cacheKey = `${baseUrl}:${kid}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    if (cached.expiresAtMs > nowMs && isValidPlaidEs256Jwk(cached.key, kid, nowSec)) {
      return cached.key;
    }
    cache.delete(cacheKey);
  }

  let resp: Response;
  try {
    resp = await plaidFetch(`${baseUrl}/webhook_verification_key/get`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: clientId,
        secret,
        key_id: kid,
      }),
    });
  } catch {
    return null;
  }
  if (!resp.ok) {
    return null;
  }

  let data: { key?: unknown };
  try {
    data = (await resp.json()) as { key?: unknown };
  } catch {
    return null;
  }
  if (!isValidPlaidEs256Jwk(data.key, kid, nowSec)) {
    return null;
  }

  const defaultExpiryMs = nowMs + PLAID_JWK_CACHE_TTL_MS;
  const keyExpiryMs =
    typeof data.key.expired_at === "number" ? data.key.expired_at * 1000 : defaultExpiryMs;
  const expiresAtMs = Math.min(defaultExpiryMs, keyExpiryMs);
  if (expiresAtMs > nowMs) {
    if (cache.size >= PLAID_JWK_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(cacheKey, { key: data.key, expiresAtMs });
  }
  return data.key;
}

export async function verifyPlaidWebhook(params: {
  header: string | undefined;
  rawBodyBytes: Uint8Array;
  env: Env;
  plaidFetch: PlaidFetch;
  keyCache: Map<string, CachedPlaidJwk>;
  nowSec?: number;
}): Promise<PlaidWebhookVerifyResult> {
  const { header, rawBodyBytes, env, plaidFetch, keyCache } = params;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const token = header?.trim();
  if (!token) {
    return { ok: false, status: 401, error: "missing Plaid-Verification header" };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, status: 401, error: "malformed Plaid-Verification JWT" };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const headerObj = decodeJwtJsonObject(headerB64);
  const claimsObj = decodeJwtJsonObject(payloadB64);
  const signature = decodeBase64UrlStrict(sigB64);
  if (!headerObj || !claimsObj || !signature) {
    return { ok: false, status: 401, error: "malformed Plaid-Verification JWT" };
  }

  if (headerObj.alg !== "ES256") {
    return { ok: false, status: 401, error: "unsupported Plaid-Verification algorithm" };
  }
  const kid = typeof headerObj.kid === "string" ? headerObj.kid.trim() : "";
  if (!kid) {
    return { ok: false, status: 401, error: "missing Plaid-Verification key id" };
  }

  if (typeof claimsObj.iat !== "number" || !Number.isFinite(claimsObj.iat)) {
    return { ok: false, status: 401, error: "missing or invalid iat claim" };
  }
  if (Math.abs(nowSec - claimsObj.iat) > PLAID_WEBHOOK_TOLERANCE_SECONDS) {
    return {
      ok: false,
      status: 401,
      error: "Plaid-Verification token is outside the allowed time window",
    };
  }
  if (typeof claimsObj.request_body_sha256 !== "string" || !claimsObj.request_body_sha256) {
    return { ok: false, status: 401, error: "missing request_body_sha256 claim" };
  }
  if (signature.byteLength !== 64) {
    return { ok: false, status: 401, error: "invalid Plaid-Verification signature" };
  }

  const clientId = env.PLAID_CLIENT_ID?.trim();
  const secret = env.PLAID_SECRET?.trim();
  if (!clientId || !secret) {
    return {
      ok: false,
      status: 503,
      error: "Managed Plaid is not configured",
      code: "plaid_unconfigured",
    };
  }

  const { baseUrl } = plaidBaseUrl(env);
  const jwk = await fetchPlaidWebhookJwk({
    baseUrl,
    clientId,
    secret,
    kid,
    nowSec,
    plaidFetch,
    cache: keyCache,
  });
  if (!jwk) {
    return { ok: false, status: 401, error: "unable to verify Plaid webhook key" };
  }

  let validSignature = false;
  try {
    const publicJwk: JsonWebKey = {
      kty: jwk.kty,
      crv: jwk.crv,
      x: jwk.x,
      y: jwk.y,
      ...(jwk.alg ? { alg: jwk.alg } : {}),
      ...(jwk.use ? { use: jwk.use } : {}),
    };
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    validSignature = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      signature,
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
  } catch {
    validSignature = false;
  }
  if (!validSignature) {
    return { ok: false, status: 401, error: "invalid Plaid-Verification signature" };
  }

  const expectedHash = await sha256HexBytes(rawBodyBytes);
  if (!timingSafeEqual(claimsObj.request_body_sha256.toLowerCase(), expectedHash)) {
    return { ok: false, status: 401, error: "Plaid-Verification body hash mismatch" };
  }

  return { ok: true };
}

export function createPlaidWebhookRouter(plaidFetch: PlaidFetch = fetch) {
  const router = new Hono<AppEnv>();
  const keyCache = new Map<string, CachedPlaidJwk>();
  router.use("*", requireManagedPlaidEnabled);

  router.post("/", async (c) => {
    const env = c.env ?? {};
    const rawBodyBytes = new Uint8Array(await c.req.arrayBuffer());
    const verification = await verifyPlaidWebhook({
      header: c.req.header("plaid-verification"),
      rawBodyBytes,
      env,
      plaidFetch,
      keyCache,
    });
    if (!verification.ok) {
      return c.json(
        verification.code
          ? { error: verification.error, code: verification.code }
          : { error: verification.error },
        verification.status,
      );
    }

    let body: { webhook_type?: unknown; webhook_code?: unknown; item_id?: unknown };
    try {
      body = JSON.parse(new TextDecoder("utf-8").decode(rawBodyBytes)) as {
        webhook_type?: unknown;
        webhook_code?: unknown;
        item_id?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    return c.json({
      received: true,
      webhook_type: typeof body.webhook_type === "string" ? body.webhook_type : "unknown",
      webhook_code: typeof body.webhook_code === "string" ? body.webhook_code : "unknown",
    });
  });

  return router;
}
