import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { base64UrlEncode, sha256Hex } from "../crypto";
import { SESSION_COOKIE_NAME } from "../routes/auth";
import { InMemoryControlPlaneStore } from "../store";
import { buildContentSecurityPolicy, PLAID_ENABLED_CSP, STRICT_CSP } from "../security";
import type { Env, PlanCode } from "../types";

const TEST_CLIENT_ID = "plaid-client-test-platform-id";
const TEST_SECRET = "plaid-secret-test-platform-secret";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_URL: "https://hearthmoney.app",
    EDITION: "saas",
    PLAID_CLIENT_ID: TEST_CLIENT_ID,
    PLAID_SECRET: TEST_SECRET,
    PLAID_ENV: "sandbox",
    ...overrides,
  };
}

async function createSessionForPlan(
  store: InMemoryControlPlaneStore,
  plan: PlanCode,
  token: string,
  storageMode: "privacy_vault" | "cloud_vault" = "privacy_vault",
) {
  const { user, household } = await store.createUserWithNewHousehold({
    googleSub: `sub-${token}`,
    email: `${token}@example.com`,
    displayName: `User ${token}`,
    avatarUrl: null,
    platformRole: "user",
    householdName: `HH ${token}`,
    maxMembers: 4,
    trialDays: plan === "beta_trial" ? 14 : null,
    comped: plan === "comped",
  });

  if (plan === "founding_member" || plan === "pro_managed_sync") {
    await store.syncStripeSubscription({
      householdId: household.id,
      stripeCustomerId: `cus_${token}`,
      stripeSubscriptionId: `sub_${token}`,
      status: "active",
      planCode: plan,
    });
  }

  if (storageMode === "cloud_vault") {
    await store.setHouseholdStorageMode(household.id, "cloud_vault");
  }

  await store.createSession({
    userId: user.id,
    activeHouseholdId: household.id,
    tokenHash: await sha256Hex(token),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });

  return { user, household };
}

function makeFakeRelay(onFetch?: (req: Request) => Promise<Response>) {
  const relayFetch = vi.fn(
    onFetch ??
      (async () => {
        return Response.json({ id: "conn-1" });
      }),
  );
  const namespace = {
    idFromName: (id: string) => id as unknown as DurableObjectId,
    get: () =>
      ({
        fetch: relayFetch,
      }) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;
  return { namespace, relayFetch };
}

interface TestSigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string; expired_at?: number | null };
}

async function generateEs256TestKey(
  kid = "test-kid-1",
  expiredAt: number | null = null,
): Promise<TestSigningKey> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: {
      kty: exported.kty,
      crv: exported.crv,
      x: exported.x,
      y: exported.y,
      alg: "ES256",
      use: "sig",
      kid,
      expired_at: expiredAt,
    },
  };
}

function encodeJsonSegment(obj: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

async function signPlaidWebhookJwt(params: {
  key: TestSigningKey;
  rawBody: string;
  iat?: number;
  alg?: string;
  kid?: string | null;
  bodySha256Override?: string;
}): Promise<string> {
  const header: Record<string, unknown> = {
    alg: params.alg ?? "ES256",
    typ: "JWT",
  };
  if (params.kid !== null) {
    header.kid = params.kid ?? params.key.kid;
  }
  const payload = {
    iat: params.iat ?? Math.floor(Date.now() / 1000),
    request_body_sha256: params.bodySha256Override ?? (await sha256Hex(params.rawBody)),
  };
  const headerB64 = encodeJsonSegment(header);
  const payloadB64 = encodeJsonSegment(payload);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    params.key.privateKey,
    signingInput,
  );
  const sigB64 = base64UrlEncode(new Uint8Array(sigBuf));
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

describe("Phase 1 gate: Managed Plaid disabled by default", () => {
  const plans: PlanCode[] = ["beta_trial", "founding_member", "comped", "pro_managed_sync"];

  it.each([
    ["unset", undefined],
    ["false", "false"],
    ["0", "0"],
    ["empty", ""],
  ])("blocks all managed Plaid routes and webhooks when MANAGED_PLAID_ENABLED is %s", async (_label, flagValue) => {
    const store = new InMemoryControlPlaneStore();
    const plaidFetch = vi.fn(async () => Response.json({ should_never_be_called: true }));
    const { namespace: fakeRelay, relayFetch } = makeFakeRelay();
    const app = createApp({ store, plaidFetch });
    const env = makeEnv({
      MANAGED_PLAID_ENABLED: flagValue,
      VAULT_RELAY: fakeRelay,
      CLOUD_VAULT_ORIGIN: "https://vault.internal.test",
    });

    for (const plan of plans) {
      const token = `sess-${plan}-${flagValue ?? "unset"}`;
      await createSessionForPlan(store, plan, token);
      const headers = {
        host: "hearthmoney.app",
        origin: "https://hearthmoney.app",
        cookie: `${SESSION_COOKIE_NAME}=${token}`,
        "content-type": "application/json",
      };

      const statusRes = await app.request("https://hearthmoney.app/api/v1/plaid/status", { headers }, env);
      expect(statusRes.status).toBe(403);
      expect(await statusRes.json()).toMatchObject({ code: "managed_plaid_disabled" });

      const linkRes = await app.request(
        "https://hearthmoney.app/api/v1/plaid/link-token",
        { method: "POST", headers },
        env,
      );
      expect(linkRes.status).toBe(403);
      expect(await linkRes.json()).toMatchObject({ code: "managed_plaid_disabled" });

      const exchangeRes = await app.request(
        "https://hearthmoney.app/api/v1/plaid/exchange",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ public_token: "public-sandbox-xyz", institution_name: "Chase" }),
        },
        env,
      );
      expect(exchangeRes.status).toBe(403);
      expect(await exchangeRes.json()).toMatchObject({ code: "managed_plaid_disabled" });
    }

    for (const plaidEnv of ["sandbox", "production"]) {
      const webhookRes = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": "header.payload.signature",
          },
          body: JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE" }),
        },
        makeEnv({ MANAGED_PLAID_ENABLED: flagValue, PLAID_ENV: plaidEnv, VAULT_RELAY: fakeRelay }),
      );
      expect(webhookRes.status).toBe(403);
      expect(await webhookRes.json()).toMatchObject({ code: "managed_plaid_disabled" });
    }

    expect(plaidFetch).not.toHaveBeenCalled();
    expect(relayFetch).not.toHaveBeenCalled();
  });

  it("blocks /api/v1/plaid/* without opening a database when disabled", async () => {
    const plaidFetch = vi.fn(async () => Response.json({}));
    const app = createApp({ plaidFetch });
    const res = await app.request(
      "https://hearthmoney.app/api/v1/plaid/status",
      { headers: { host: "hearthmoney.app" } },
      makeEnv(),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "managed_plaid_disabled" });
    expect(plaidFetch).not.toHaveBeenCalled();
  });
});

describe("Phase 2: Managed Plaid Link, Tier Gating & Secret Scrubbing (gate enabled)", () => {
  it("blocks beta_trial and founding_member households with 403 plan_upgrade_required", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "beta_trial", "sess-trial");

    const app = createApp({ store });
    const env = makeEnv({ MANAGED_PLAID_ENABLED: "true" });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-trial`,
    };

    const status = (await (
      await app.request("https://hearthmoney.app/api/v1/plaid/status", { headers }, env)
    ).json()) as { eligible: boolean };
    expect(status.eligible).toBe(false);

    const linkRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/link-token",
      { method: "POST", headers },
      env,
    );
    expect(linkRes.status).toBe(403);
    expect(await linkRes.json()).toMatchObject({ code: "plan_upgrade_required" });
  });

  it("forwards access_token to Privacy Vault relay without platform PLAID_CLIENT_ID or PLAID_SECRET", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "comped", "sess-pro", "privacy_vault");

    let forwardedBody = "";
    const { namespace: fakeRelay } = makeFakeRelay(async (req) => {
      if (req.headers.get("x-hearth-target-path") === "/api/v1/connections/plaid/config") {
        return Response.json({ vault_generation: 3, vault_instance_id: "vault-inst-pro" });
      }
      forwardedBody = await req.text();
      return Response.json({ id: "conn-1" });
    });

    const app = createApp({
      store,
      plaidFetch: async (url) => {
        if (url.endsWith("/link/token/create")) {
          return Response.json({ link_token: "link-sandbox-abc", expiration: "2026-12-18T00:00:00Z" });
        }
        return Response.json({ access_token: "access-sandbox-TOPSECRET", item_id: "item-123" });
      },
    });
    const env = makeEnv({ MANAGED_PLAID_ENABLED: "true", VAULT_RELAY: fakeRelay });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-pro`,
      "content-type": "application/json",
    };

    const linkRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/link-token",
      { method: "POST", headers },
      env,
    );
    expect(linkRes.status).toBe(200);
    expect(await linkRes.json()).toMatchObject({ link_token: "link-sandbox-abc" });

    const exRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "public-sandbox-xyz", institution_name: "Chase" }),
      },
      env,
    );
    expect(exRes.status).toBe(200);
    const exText = await exRes.text();
    expect(exText).toContain("item-123");
    expect(exText).not.toContain("TOPSECRET");

    expect(forwardedBody).toContain("access-sandbox-TOPSECRET");
    expect(forwardedBody).not.toContain(TEST_CLIENT_ID);
    expect(forwardedBody).not.toContain(TEST_SECRET);
    const parsed = JSON.parse(forwardedBody) as {
      credentials: Record<string, unknown>;
      expected_vault_generation?: number;
      expected_vault_instance_id?: string;
    };
    expect(parsed.credentials).toEqual({ access_token: "access-sandbox-TOPSECRET" });
    expect(parsed.expected_vault_generation).toBe(3);
    expect(parsed.expected_vault_instance_id).toBe("vault-inst-pro");
  });

  it("forwards access_token to CLOUD_VAULT_ORIGIN without platform PLAID_CLIENT_ID or PLAID_SECRET", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "pro_managed_sync", "sess-cloud-pro", "cloud_vault");

    let forwardedBody = "";
    const app = createApp({
      store,
      plaidFetch: async (url, init) => {
        if (url === "https://cloud-vault.internal/api/v1/connections/plaid/config") {
          return Response.json({ vault_generation: 7, vault_instance_id: "vault-inst-cloud" });
        }
        if (url === "https://sandbox.plaid.com/item/public_token/exchange") {
          return Response.json({ access_token: "access-sandbox-CLOUDSECRET", item_id: "item-456" });
        }
        if (url === "https://cloud-vault.internal/api/v1/connections") {
          forwardedBody = typeof init.body === "string" ? init.body : "";
          return Response.json({ id: "conn-2" });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
    });
    const env = makeEnv({
      MANAGED_PLAID_ENABLED: "true",
      CLOUD_VAULT_ORIGIN: "https://cloud-vault.internal",
      CLOUD_VAULT_SHARED_SECRET: "tunnel-secret",
    });

    const exRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers: {
          host: "hearthmoney.app",
          origin: "https://hearthmoney.app",
          cookie: `${SESSION_COOKIE_NAME}=sess-cloud-pro`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ public_token: "public-sandbox-xyz", institution_name: "Ally" }),
      },
      env,
    );
    expect(exRes.status).toBe(200);
    expect(forwardedBody).toContain("access-sandbox-CLOUDSECRET");
    expect(forwardedBody).not.toContain(TEST_CLIENT_ID);
    expect(forwardedBody).not.toContain(TEST_SECRET);
    const parsed = JSON.parse(forwardedBody) as {
      credentials: Record<string, unknown>;
      expected_vault_generation?: number;
      expected_vault_instance_id?: string;
    };
    expect(parsed.credentials).toEqual({ access_token: "access-sandbox-CLOUDSECRET" });
    expect(parsed.expected_vault_generation).toBe(7);
    expect(parsed.expected_vault_instance_id).toBe("vault-inst-cloud");
  });

  it("fails closed before calling Plaid exchange if vault generation preflight fails or is malformed", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "pro_managed_sync", "sess-fail-closed", "privacy_vault");

    let plaidExchangeCalled = false;
    const { namespace: offlineRelay } = makeFakeRelay(async () =>
      Response.json({ error: "Vault offline" }, { status: 503 }),
    );
    const app = createApp({
      store,
      plaidFetch: async (url) => {
        if (url.endsWith("/item/public_token/exchange")) {
          plaidExchangeCalled = true;
        }
        return Response.json({ access_token: "should-not-happen", item_id: "item-never" });
      },
    });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-fail-closed`,
      "content-type": "application/json",
    };

    const offlineRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "pub-offline", institution_name: "Chase" }),
      },
      makeEnv({ MANAGED_PLAID_ENABLED: "true", VAULT_RELAY: offlineRelay }),
    );
    expect(offlineRes.status).toBe(503);
    expect(plaidExchangeCalled).toBe(false);

    const { namespace: malformedRelay } = makeFakeRelay(async () =>
      Response.json({ configured: true, vault_generation: 0 }),
    );
    const malformedRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "pub-malformed", institution_name: "Chase" }),
      },
      makeEnv({ MANAGED_PLAID_ENABLED: "true", VAULT_RELAY: malformedRelay }),
    );
    expect(malformedRes.status).toBe(503);
    expect(await malformedRes.json()).toMatchObject({ code: "vault_generation_unavailable" });
    expect(plaidExchangeCalled).toBe(false);

    // If vault was reset or replaced between preflight and save, propagate 409 conflict cleanly.
    const { namespace: conflictRelay } = makeFakeRelay(async (req) => {
      if (req.headers.get("x-hearth-target-path") === "/api/v1/connections/plaid/config") {
        return Response.json({ vault_generation: 2, vault_instance_id: "vault-inst-conflict" });
      }
      return Response.json({ error: "Vault was reset while linking." }, { status: 409 });
    });
    const conflictRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "pub-conflict", institution_name: "Chase" }),
      },
      makeEnv({ MANAGED_PLAID_ENABLED: "true", VAULT_RELAY: conflictRelay }),
    );
    expect(conflictRes.status).toBe(409);
  });
});

describe.each(["sandbox", "production"] as const)(
  "Plaid webhook JWT verification (%s)",
  (plaidEnv) => {
    const expectedBaseUrl =
      plaidEnv === "production" ? "https://production.plaid.com" : "https://sandbox.plaid.com";

    it("accepts a valid ES256 signed webhook and caches the fetched JWK by kid", async () => {
      const key = await generateEs256TestKey("kid-valid");
      const plaidFetch = vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe(`${expectedBaseUrl}/webhook_verification_key/get`);
        const reqBody = JSON.parse(init.body as string) as Record<string, unknown>;
        expect(reqBody).toEqual({
          client_id: TEST_CLIENT_ID,
          secret: TEST_SECRET,
          key_id: "kid-valid",
        });
        return Response.json({ key: key.publicJwk, request_id: "req-1" });
      });

      const app = createApp({ plaidFetch });
      const env = makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv });
      const rawBody = '{\n  "webhook_type": "TRANSACTIONS",\n  "webhook_code": "SYNC_UPDATES_AVAILABLE"\n}';
      const jwt = await signPlaidWebhookJwt({ key, rawBody });

      const res1 = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        env,
      );
      expect(res1.status).toBe(200);
      expect(await res1.json()).toEqual({
        received: true,
        webhook_type: "TRANSACTIONS",
        webhook_code: "SYNC_UPDATES_AVAILABLE",
      });
      expect(plaidFetch).toHaveBeenCalledTimes(1);

      // Second webhook with same kid reuses cached JWK without refetching.
      const res2 = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        env,
      );
      expect(res2.status).toBe(200);
      expect(plaidFetch).toHaveBeenCalledTimes(1);
    });

    it("rejects missing plaid-verification header with 401", async () => {
      const plaidFetch = vi.fn(async () => Response.json({}));
      const app = createApp({ plaidFetch });
      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: { host: "hearthmoney.app", "content-type": "application/json" },
          body: JSON.stringify({ webhook_type: "TRANSACTIONS" }),
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).not.toHaveBeenCalled();
    });

    it.each([
      "not-a-jwt",
      "only.two",
      "one.two.three.four",
      "!!!.@@@.###",
      `${encodeJsonSegment("not-an-object")}.${encodeJsonSegment({ iat: 1 })}.AAAA`,
      `${encodeJsonSegment({ alg: "ES256", kid: "k" })}.${encodeJsonSegment(["arr"])}.AAAA`,
      `${encodeJsonSegment({ alg: "ES256", kid: "k" })}==.${encodeJsonSegment({ iat: 1 })}.AAAA`,
    ])("rejects malformed JWT (%s) with 401", async (badToken) => {
      const plaidFetch = vi.fn(async () => Response.json({}));
      const app = createApp({ plaidFetch });
      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": badToken,
          },
          body: "{}",
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).not.toHaveBeenCalled();
    });

    it.each(["HS256", "RS256", "ES384", "none"])("rejects wrong alg (%s) with 401", async (alg) => {
      const key = await generateEs256TestKey("kid-alg");
      const plaidFetch = vi.fn(async () => Response.json({ key: key.publicJwk }));
      const app = createApp({ plaidFetch });
      const rawBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({ key, rawBody, alg });

      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).not.toHaveBeenCalled();
    });

    it("rejects missing kid with 401", async () => {
      const key = await generateEs256TestKey("kid-missing");
      const plaidFetch = vi.fn(async () => Response.json({ key: key.publicJwk }));
      const app = createApp({ plaidFetch });
      const rawBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({ key, rawBody, kid: null });

      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).not.toHaveBeenCalled();
    });

    it.each([
      ["expired", -301],
      ["future-skewed", 301],
    ])("rejects %s iat with 401", async (_label, offsetSec) => {
      const key = await generateEs256TestKey("kid-iat");
      const plaidFetch = vi.fn(async () => Response.json({ key: key.publicJwk }));
      const app = createApp({ plaidFetch });
      const rawBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({
        key,
        rawBody,
        iat: Math.floor(Date.now() / 1000) + offsetSec,
      });

      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).not.toHaveBeenCalled();
    });

    it("rejects wrong signing key with 401", async () => {
      const signingKey = await generateEs256TestKey("kid-shared");
      const differentKey = await generateEs256TestKey("kid-shared");
      const plaidFetch = vi.fn(async () => Response.json({ key: differentKey.publicJwk }));
      const app = createApp({ plaidFetch });
      const rawBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({ key: signingKey, rawBody });

      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).toHaveBeenCalledTimes(1);
    });

    it("rejects unknown kid and expired JWK with 401", async () => {
      const key = await generateEs256TestKey("kid-unknown");
      const rawBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({ key, rawBody });

      const appUnknown = createApp({
        plaidFetch: async () => new Response(JSON.stringify({ error_code: "INVALID_FIELD" }), { status: 400 }),
      });
      const resUnknown = await appUnknown.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(resUnknown.status).toBe(401);

      const expiredKey = await generateEs256TestKey("kid-expired", Math.floor(Date.now() / 1000) - 10);
      const expiredJwt = await signPlaidWebhookJwt({ key: expiredKey, rawBody });
      const appExpired = createApp({
        plaidFetch: async () => Response.json({ key: expiredKey.publicJwk }),
      });
      const resExpired = await appExpired.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": expiredJwt,
          },
          body: rawBody,
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(resExpired.status).toBe(401);
    });

    it("rejects body hash mismatch (including whitespace-only change) with 401", async () => {
      const key = await generateEs256TestKey("kid-body");
      const plaidFetch = vi.fn(async () => Response.json({ key: key.publicJwk }));
      const app = createApp({ plaidFetch });
      const signedBody = '{"webhook_type":"TRANSACTIONS"}';
      const jwt = await signPlaidWebhookJwt({ key, rawBody: signedBody });

      const res = await app.request(
        "https://hearthmoney.app/api/v1/webhooks/plaid",
        {
          method: "POST",
          headers: {
            host: "hearthmoney.app",
            "content-type": "application/json",
            "plaid-verification": jwt,
          },
          body: '{ "webhook_type": "TRANSACTIONS" }',
        },
        makeEnv({ MANAGED_PLAID_ENABLED: "true", PLAID_ENV: plaidEnv }),
      );
      expect(res.status).toBe(401);
      expect(plaidFetch).toHaveBeenCalledTimes(1);
    });
  },
);

async function pairVaultForHousehold(
  store: InMemoryControlPlaneStore,
  householdId: string,
  userId: string,
  rawToken: string,
) {
  const codeHash = await sha256Hex(`CODE-${rawToken}`);
  const pollHash = await sha256Hex(`POLL-${rawToken}`);
  await store.createPairingCode({
    codeHash,
    tempSecretHash: pollHash,
    deviceName: "Test Mac",
    os: "macos",
    appVersion: "0.7.1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await store.confirmPairingCode({
    codeHash,
    householdId,
    userId,
    nowIso: new Date().toISOString(),
  });
  await store.pollAndConsumePairingCode({
    tempSecretHash: pollHash,
    newTokenHash: await sha256Hex(rawToken),
    nowIso: new Date().toISOString(),
  });
}

describe("Managed Plaid Vault Proxy (/api/v1/plaid-vault) & CSP", () => {
  it("keeps STRICT_CSP when disabled and allows Plaid Link origins when enabled", () => {
    expect(buildContentSecurityPolicy({})).toBe(STRICT_CSP);
    expect(buildContentSecurityPolicy({ MANAGED_PLAID_ENABLED: "false" })).toBe(STRICT_CSP);
    expect(buildContentSecurityPolicy({ MANAGED_PLAID_ENABLED: "true" })).toBe(PLAID_ENABLED_CSP);
    expect(PLAID_ENABLED_CSP).toContain("https://cdn.plaid.com");
    expect(PLAID_ENABLED_CSP).toContain("frame-src 'self' https://cdn.plaid.com");
  });

  it("blocks /api/v1/plaid-vault/* when MANAGED_PLAID_ENABLED is false", async () => {
    const plaidFetch = vi.fn(async () => Response.json({}));
    const app = createApp({ plaidFetch });
    const res = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/accounts/get",
      {
        method: "POST",
        headers: { host: "hearthmoney.app", authorization: "Bearer some-token", "content-type": "application/json" },
        body: JSON.stringify({ access_token: "access-sandbox-1" }),
      },
      makeEnv({ MANAGED_PLAID_ENABLED: "false" }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "managed_plaid_disabled" });
    expect(plaidFetch).not.toHaveBeenCalled();
  });

  it("rejects missing/invalid vault tokens with 401 and ineligible plans with 403", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await createSessionForPlan(store, "founding_member", "sess-founding");
    await pairVaultForHousehold(store, household.id, user.id, "vt-founding");

    const plaidFetch = vi.fn(async () => Response.json({}));
    const app = createApp({ store, plaidFetch });
    const env = makeEnv({ MANAGED_PLAID_ENABLED: "true" });

    const unauth = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/transactions/sync",
      {
        method: "POST",
        headers: { host: "hearthmoney.app", authorization: "Bearer bad-token", "content-type": "application/json" },
        body: JSON.stringify({ access_token: "access-sandbox-1" }),
      },
      env,
    );
    expect(unauth.status).toBe(401);

    const ineligible = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/transactions/sync",
      {
        method: "POST",
        headers: { host: "hearthmoney.app", authorization: "Bearer vt-founding", "content-type": "application/json" },
        body: JSON.stringify({ access_token: "access-sandbox-1" }),
      },
      env,
    );
    expect(ineligible.status).toBe(403);
    expect(await ineligible.json()).toMatchObject({ code: "plan_upgrade_required" });
    expect(plaidFetch).not.toHaveBeenCalled();
  });

  it("injects platform client_id/secret for authorized vault on /accounts/get, /transactions/sync, and update-mode /link/token/create", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await createSessionForPlan(store, "pro_managed_sync", "sess-pro-vault");
    await pairVaultForHousehold(store, household.id, user.id, "vt-pro-valid");

    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const plaidFetch = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      seen.push({ url, body });
      if (url.endsWith("/accounts/get")) {
        return Response.json({ accounts: [{ account_id: "a1", name: "Checking" }] });
      }
      if (url.endsWith("/transactions/sync")) {
        return Response.json({ accounts: [], added: [], modified: [], removed: [], next_cursor: "c2", has_more: false });
      }
      if (url.endsWith("/link/token/create")) {
        return Response.json({ link_token: "link-update-tok", expiration: "2026-12-19T00:00:00Z" });
      }
      return new Response("not found", { status: 404 });
    });

    const app = createApp({ store, plaidFetch });
    const env = makeEnv({ MANAGED_PLAID_ENABLED: "true" });
    const headers = {
      host: "hearthmoney.app",
      authorization: "Bearer vt-pro-valid",
      "content-type": "application/json",
    };

    const acctRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/accounts/get",
      { method: "POST", headers, body: JSON.stringify({ access_token: "access-sandbox-user-tok", evil: "drop-me" }) },
      env,
    );
    expect(acctRes.status).toBe(200);
    const acctText = await acctRes.text();
    expect(acctText).not.toContain(TEST_CLIENT_ID);
    expect(acctText).not.toContain(TEST_SECRET);
    expect(seen[0]).toEqual({
      url: "https://sandbox.plaid.com/accounts/get",
      body: { client_id: TEST_CLIENT_ID, secret: TEST_SECRET, access_token: "access-sandbox-user-tok" },
    });

    const syncRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/transactions/sync",
      { method: "POST", headers, body: JSON.stringify({ access_token: "access-sandbox-user-tok", cursor: "c1", count: 9999 }) },
      env,
    );
    expect(syncRes.status).toBe(200);
    expect(seen[1]).toEqual({
      url: "https://sandbox.plaid.com/transactions/sync",
      body: {
        client_id: TEST_CLIENT_ID,
        secret: TEST_SECRET,
        access_token: "access-sandbox-user-tok",
        cursor: "c1",
        count: 500,
      },
    });

    // Update-mode link token requires access_token
    const missingTok = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/link/token/create",
      { method: "POST", headers, body: JSON.stringify({ user: { client_user_id: "u1" } }) },
      env,
    );
    expect(missingTok.status).toBe(400);

    const updRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid-vault/link/token/create",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          access_token: "access-sandbox-user-tok",
          user: { client_user_id: "u1" },
          redirect_uri: "https://hearthmoney.app/",
        }),
      },
      env,
    );
    expect(updRes.status).toBe(200);
    expect(await updRes.json()).toMatchObject({ link_token: "link-update-tok" });
    expect(seen[2]?.body).toMatchObject({
      client_id: TEST_CLIENT_ID,
      secret: TEST_SECRET,
      access_token: "access-sandbox-user-tok",
      redirect_uri: "https://hearthmoney.app/",
    });
    expect(seen[2]?.body.products).toBeUndefined();
  });

  it("returns connection_id from /exchange and validates redirect_uri on /link-token", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "pro_managed_sync", "sess-ex-id");
    const { namespace: fakeRelay } = makeFakeRelay(async (req) => {
      if (req.headers.get("x-hearth-target-path") === "/api/v1/connections/plaid/config") {
        return Response.json({ vault_generation: 0, vault_instance_id: "vault-inst-ex-id" });
      }
      return Response.json({ id: "conn-new-42" });
    });

    const app = createApp({
      store,
      plaidFetch: async (url) => {
        if (url.endsWith("/link/token/create")) {
          return Response.json({ link_token: "link-sandbox-ok" });
        }
        return Response.json({ access_token: "access-sandbox-ok", item_id: "item-ok" });
      },
    });
    const env = makeEnv({ MANAGED_PLAID_ENABLED: "true", VAULT_RELAY: fakeRelay });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-ex-id`,
      "content-type": "application/json",
    };

    const badRedirect = await app.request(
      "https://hearthmoney.app/api/v1/plaid/link-token",
      { method: "POST", headers, body: JSON.stringify({ redirect_uri: "https://evil.example/cb" }) },
      env,
    );
    expect(badRedirect.status).toBe(400);

    const exRes = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "pub-1", institution_name: "Chase", institution_id: "ins_56" }),
      },
      env,
    );
    expect(exRes.status).toBe(200);
    expect(await exRes.json()).toEqual({
      ok: true,
      item_id: "item-ok",
      display_name: "Chase",
      connection_id: "conn-new-42",
    });
  });

  it("H98: Managed Cloud household fails closed without exchanging public_token when CLOUD_VAULT_ORIGIN is missing even if VAULT_RELAY is connected", async () => {
    const store = new InMemoryControlPlaneStore();
    await createSessionForPlan(store, "pro_managed_sync", "sess-h98-cloud", "cloud_vault");

    let relayCalls = 0;
    const { namespace: fakeRelay } = makeFakeRelay(async () => {
      relayCalls += 1;
      return Response.json({ vault_generation: 0, vault_instance_id: "stale-privacy-vault" });
    });

    let plaidExchangeCalls = 0;
    const app = createApp({
      store,
      plaidFetch: async (url) => {
        if (url.includes("/item/public_token/exchange")) {
          plaidExchangeCalls += 1;
        }
        return Response.json({ access_token: "access-should-never-issue", item_id: "item-nope" });
      },
    });
    const env = makeEnv({
      MANAGED_PLAID_ENABLED: "true",
      VAULT_RELAY: fakeRelay,
      CLOUD_VAULT_ORIGIN: undefined,
    });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-h98-cloud`,
      "content-type": "application/json",
    };

    const res = await app.request(
      "https://hearthmoney.app/api/v1/plaid/exchange",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ public_token: "pub-h98-single-use", institution_name: "Chase" }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(relayCalls).toBe(0);
    expect(plaidExchangeCalls).toBe(0);
  });
});
