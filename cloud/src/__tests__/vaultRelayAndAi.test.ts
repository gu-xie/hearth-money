import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { sha256Hex } from "../crypto";
import { SESSION_COOKIE_NAME } from "../routes/auth";
import {
  CloudVaultPairingForbiddenError,
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
} from "../store";
import { base64ToBytes, bytesToBase64, normalizePairingCode } from "../tunnelProtocol";
import type { Env } from "../types";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_URL: "https://hearthmoney.app",
    EDITION: "saas",
    DEFAULT_TRIAL_DAYS: "14",
    MAX_HOUSEHOLD_MEMBERS: "4",
    PLATFORM_AI_DECISION_URL: "https://ai.example.com/decide",
    PLATFORM_AI_INSIGHTS_URL: "https://ai.example.com/insights",
    PLATFORM_AI_API_KEY: "sk-platform-test",
    TRIAL_AI_DECIDE_QUOTA: "2",
    TRIAL_AI_INSIGHTS_QUOTA: "1",
    ...overrides,
  };
}

function makeFakeRelayNamespace(
  handler: (req: Request, householdId: string) => Response | Promise<Response>,
): DurableObjectNamespace {
  return {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req = input instanceof Request ? input : new Request(String(input), init);
          return Promise.resolve(handler(req, String(id)));
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

describe("Vault Pairing, Relay Proxy & Managed AI Proxy", () => {
  it("encodes/decodes tunnel base64 payloads and normalizes pairing codes", () => {
    const sample = new TextEncoder().encode("date,amount,merchant\n2026-12-17,-6.75,Blue Bottle");
    const encoded = bytesToBase64(sample);
    expect(new TextDecoder().decode(base64ToBytes(encoded))).toContain("Blue Bottle");
    expect(normalizePairingCode("ab12 cd34")).toBe("AB12-CD34");
    expect(normalizePairingCode("short")).toBe("");
  });

  it("completes the full device pairing lifecycle and mints the vault token only once", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-alex",
      email: "alex@example.com",
      displayName: "Alex",
      avatarUrl: null,
      platformRole: "user",
      householdName: "Alex Household",
      maxMembers: 4,
      trialDays: 14,
      comped: false,
    });
    await store.createSession({
      userId: user.id,
      activeHouseholdId: household.id,
      tokenHash: await sha256Hex("sess-alex"),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const app = createApp({ store });
    const env = makeEnv();
    const userHeaders = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-alex`,
      "content-type": "application/json",
    };

    // 1. Vault initiates pairing
    const initRes = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/init",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_name: "Mac Mini", os: "macos", app_version: "0.1.0" }),
      },
      env,
    );
    expect(initRes.status).toBe(201);
    const initBody = (await initRes.json()) as {
      code: string;
      poll_token: string;
      verification_url: string;
    };
    expect(initBody.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(initBody.verification_url).toContain("https://hearthmoney.app/#/vault/pair?code=");

    // 2. Poll before confirm -> pending
    const poll1 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/poll",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ poll_token: initBody.poll_token }),
      },
      env,
    );
    expect(poll1.status).toBe(200);
    expect(await poll1.json()).toEqual({ status: "pending" });

    // 3. Admin confirms pairing in browser
    const confirmRes = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      {
        method: "POST",
        headers: userHeaders,
        body: JSON.stringify({ code: initBody.code.toLowerCase(), device_name: "Home Mac Mini" }),
      },
      env,
    );
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as { vault: { id: string; device_name: string } };
    expect(confirmBody.vault.device_name).toBe("Home Mac Mini");

    // 4. Poll after confirm -> receives raw token ONCE + tunnel URL
    const poll2 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/poll",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ poll_token: initBody.poll_token }),
      },
      env,
    );
    expect(poll2.status).toBe(200);
    const poll2Body = (await poll2.json()) as {
      status: string;
      vault_token: string;
      tunnel_url: string;
    };
    expect(poll2Body.status).toBe("paired");
    expect(poll2Body.vault_token).toHaveLength(64);
    expect(poll2Body.tunnel_url).toBe("wss://hearthmoney.app/api/v1/vault-tunnel");

    // 5. Second poll fails with 404 (token cannot be retrieved twice)
    const poll3 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/poll",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ poll_token: initBody.poll_token }),
      },
      env,
    );
    expect(poll3.status).toBe(404);

    // 6. Vault can self-revoke using its own bearer token (used by Reset/Unpair)
    const badRevoke = await app.request(
      "https://hearthmoney.app/api/v1/vaults/self/revoke",
      { method: "POST", headers: { authorization: "Bearer invalid-token" } },
      env,
    );
    expect(badRevoke.status).toBe(401);

    const selfRevoke = await app.request(
      "https://hearthmoney.app/api/v1/vaults/self/revoke",
      { method: "POST", headers: { authorization: `Bearer ${poll2Body.vault_token}` } },
      env,
    );
    expect(selfRevoke.status).toBe(200);
    expect(await selfRevoke.json()).toEqual({ ok: true });

    // Token is no longer accepted after self-revoke
    const repeatRevoke = await app.request(
      "https://hearthmoney.app/api/v1/vaults/self/revoke",
      { method: "POST", headers: { authorization: `Bearer ${poll2Body.vault_token}` } },
      env,
    );
    expect(repeatRevoke.status).toBe(401);
  });

  it("proxies browser API requests through trial gate into VaultRelayDO with verified user headers", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-alex",
      email: "alex@example.com",
      displayName: "Alex",
      avatarUrl: null,
      platformRole: "user",
      householdName: "Alex Household",
      maxMembers: 4,
      trialDays: -1, // expired trial
      comped: false,
    });
    await store.createSession({
      userId: user.id,
      activeHouseholdId: household.id,
      tokenHash: await sha256Hex("sess-alex"),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const capturedHeaders: Array<Record<string, string>> = [];
    const fakeRelay = makeFakeRelayNamespace((req) => {
      capturedHeaders.push({
        path: req.headers.get("x-hearth-target-path") ?? "",
        method: req.headers.get("x-hearth-target-method") ?? "",
        userId: req.headers.get("x-hearth-user-id") ?? "",
        userRole: req.headers.get("x-hearth-user-role") ?? "",
      });
      return Response.json([{ id: "acct-1", name: "Checking" }]);
    });

    const app = createApp({ store });
    const env = makeEnv({ VAULT_RELAY: fakeRelay });
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-alex`,
    };

    // Unpaired household gets 503 vault_not_paired on GET /accounts
    const unpairedRes = await app.request("https://hearthmoney.app/api/v1/accounts", { headers }, env);
    expect(unpairedRes.status).toBe(503);
    expect(await unpairedRes.json()).toMatchObject({ code: "vault_not_paired" });

    // Pair a vault
    const codeHash = await sha256Hex("ABCD-2345");
    await store.createPairingCode({
      codeHash,
      tempSecretHash: await sha256Hex("poll-1"),
      deviceName: "Studio Mac",
      os: "macos",
      appVersion: "0.1.0",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await store.confirmPairingCode({
      codeHash,
      householdId: household.id,
      userId: user.id,
      nowIso: new Date().toISOString(),
    });

    // POST /accounts is blocked with 402 because trial is expired (never hits relay)
    const mutRes = await app.request(
      "https://hearthmoney.app/api/v1/accounts",
      { method: "POST", headers, body: JSON.stringify({ name: "Savings" }) },
      env,
    );
    expect(mutRes.status).toBe(402);
    expect(capturedHeaders.length).toBe(0);

    // GET /accounts is allowed during expired trial and forwarded with verified user headers
    const getRes = await app.request("https://hearthmoney.app/api/v1/accounts", { headers }, env);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual([{ id: "acct-1", name: "Checking" }]);
    expect(capturedHeaders[0]).toEqual({
      path: "/api/v1/accounts",
      method: "GET",
      userId: user.id,
      userRole: "admin",
    });

    // GET /spend-pulse is also proxied into the vault (not 404)
    const pulseRes = await app.request(
      "https://hearthmoney.app/api/v1/spend-pulse?month=2026-12&baseline=avg_6m&pace_adjusted=true",
      { headers },
      env,
    );
    expect(pulseRes.status).toBe(200);
    expect(capturedHeaders[1]).toEqual({
      path: "/api/v1/spend-pulse",
      method: "GET",
      userId: user.id,
      userRole: "admin",
    });
  });

  it("enforces vault auth, trial state, and monthly quotas on /api/v1/cloud-ai/*", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-ai",
      email: "ai@example.com",
      displayName: "AI User",
      avatarUrl: null,
      platformRole: "user",
      householdName: "AI Household",
      maxMembers: 4,
      trialDays: 14,
      comped: false,
    });
    const codeHash = await sha256Hex("WXYZ-6789");
    const pollHash = await sha256Hex("poll-ai");
    await store.createPairingCode({
      codeHash,
      tempSecretHash: pollHash,
      deviceName: "Mac",
      os: "macos",
      appVersion: "0.1.0",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await store.confirmPairingCode({
      codeHash,
      householdId: household.id,
      userId: user.id,
      nowIso: new Date().toISOString(),
    });
    const rawVaultToken = "vault-token-secret-123";
    await store.pollAndConsumePairingCode({
      tempSecretHash: pollHash,
      newTokenHash: await sha256Hex(rawVaultToken),
      nowIso: new Date().toISOString(),
    });

    const app = createApp({
      store,
      aiUpstreamFetch: async () => Response.json({ label: "Coffee & Cafes", confidence: 0.94 }),
    });
    const env = makeEnv({ TRIAL_AI_DECIDE_QUOTA: "2" });

    // Missing/bad token -> 401
    const unauth = await app.request(
      "https://hearthmoney.app/api/v1/cloud-ai/decide",
      { method: "POST", body: JSON.stringify({}) },
      env,
    );
    expect(unauth.status).toBe(401);

    const authHeaders = {
      authorization: `Bearer ${rawVaultToken}`,
      "content-type": "application/json",
    };

    // Calls 1 and 2 succeed (quota = 2)
    expect(
      (await app.request("https://hearthmoney.app/api/v1/cloud-ai/decide", { method: "POST", headers: authHeaders, body: "{}" }, env)).status,
    ).toBe(200);
    expect(
      (await app.request("https://hearthmoney.app/api/v1/cloud-ai/decide", { method: "POST", headers: authHeaders, body: "{}" }, env)).status,
    ).toBe(200);

    // Call 3 hits 429 ai_quota_exceeded
    const over = await app.request(
      "https://hearthmoney.app/api/v1/cloud-ai/decide",
      { method: "POST", headers: authHeaders, body: "{}" },
      env,
    );
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ code: "ai_quota_exceeded" });
  });

  it("tracks live vault version, flags outdated vaults, and dispatches admin remote updates", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user: admin, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-ver-admin",
      email: "admin@example.com",
      displayName: "Admin",
      avatarUrl: null,
      platformRole: "user",
      householdName: "Version Household",
      maxMembers: 4,
      trialDays: 14,
      comped: false,
    });
    const { user: member } = await store.createUserInExistingHousehold({
      googleSub: "sub-ver-member",
      email: "member@example.com",
      displayName: "Member",
      avatarUrl: null,
      householdId: household.id,
      role: "member",
    });
    await store.createSession({
      userId: admin.id,
      activeHouseholdId: household.id,
      tokenHash: await sha256Hex("sess-ver-admin"),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await store.createSession({
      userId: member.id,
      activeHouseholdId: household.id,
      tokenHash: await sha256Hex("sess-ver-member"),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const codeHash = await sha256Hex("UPDT-2345");
    const pollHash = await sha256Hex("poll-updt");
    await store.createPairingCode({
      codeHash,
      tempSecretHash: pollHash,
      deviceName: "Studio Mac",
      os: "macos",
      appVersion: "0.2.0",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const pairedVault = await store.confirmPairingCode({
      codeHash,
      householdId: household.id,
      userId: admin.id,
      nowIso: new Date().toISOString(),
    });
    const rawVaultToken = "vault-token-version-test";
    await store.pollAndConsumePairingCode({
      tempSecretHash: pollHash,
      newTokenHash: await sha256Hex(rawVaultToken),
      nowIso: new Date().toISOString(),
    });

    let relayConnected = true;
    let relayVersion: string | null = "0.3.1";
    let relaySupportsRemoteUpdate = true;
    let lastCommandBody: unknown = null;

    const relay = makeFakeRelayNamespace(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/tunnel/connect") {
        return new Response("ok", { status: 200 });
      }
      if (url.pathname === "/status") {
        return Response.json({
          connected: relayConnected,
          vault_sockets: relayConnected ? 1 : 0,
          sse_clients: 0,
          service: "VaultRelayDO",
          app_version: relayVersion,
          supports_remote_update: relaySupportsRemoteUpdate,
        });
      }
      if (url.pathname === "/command") {
        lastCommandBody = await req.json();
        return Response.json({
          type: "vault_command_response",
          request_id: "cmd-1",
          ok: true,
          status: "updating",
          current_version: "0.3.1",
          target_version: "0.4.0",
          message: "Downloading and installing update...",
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    const app = createApp({
      store,
      releaseFetch: async () =>
        Response.json({
          tag_name: "v0.4.0",
          html_url: "https://github.com/gu-xie/hearth-money/releases/tag/v0.4.0",
          body: "Improved remote updates",
          draft: false,
          prerelease: false,
          published_at: "2026-12-18T00:00:00Z",
        }),
    });
    const env = makeEnv({ VAULT_RELAY: relay });

    // 1. Tunnel connect updates persisted app_version in store from 0.2.0 -> 0.3.1
    const tunnelRes = await app.request(
      "https://hearthmoney.app/api/v1/vault-tunnel",
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${rawVaultToken}`,
          "x-hearth-vault-version": "0.3.1",
          "x-hearth-vault-capabilities": "remote_update",
        },
      },
      env,
    );
    expect(tunnelRes.status).toBe(200);
    const updatedPrimary = await store.findPrimaryVault(household.id);
    expect(updatedPrimary?.app_version).toBe("0.3.1");

    const adminHeaders = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie: `${SESSION_COOKIE_NAME}=sess-ver-admin`,
    };

    // 2. GET /api/v1/vaults reports live version, latest_release, is_outdated, and supports_remote_update
    const listRes = await app.request(
      "https://hearthmoney.app/api/v1/vaults",
      { method: "GET", headers: adminHeaders },
      env,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      connected: boolean;
      latest_release: { version: string; tag: string };
      vaults: Array<{
        id: string;
        app_version: string;
        is_outdated: boolean;
        update_status: string;
        supports_remote_update: boolean;
      }>;
    };
    expect(listBody.connected).toBe(true);
    expect(listBody.latest_release).toMatchObject({ version: "0.4.0", tag: "v0.4.0" });
    expect(listBody.vaults[0]).toMatchObject({
      id: pairedVault!.id,
      app_version: "0.3.1",
      is_outdated: true,
      update_status: "outdated",
      supports_remote_update: true,
    });

    // 3. Non-admin cannot trigger remote update (403)
    const memberRes = await app.request(
      `https://hearthmoney.app/api/v1/vaults/${pairedVault!.id}/update`,
      {
        method: "POST",
        headers: {
          host: "hearthmoney.app",
          origin: "https://hearthmoney.app",
          cookie: `${SESSION_COOKIE_NAME}=sess-ver-member`,
        },
      },
      env,
    );
    expect(memberRes.status).toBe(403);

    // 4. Admin triggers remote update -> relayed to VaultRelayDO /command
    const updateRes = await app.request(
      `https://hearthmoney.app/api/v1/vaults/${pairedVault!.id}/update`,
      { method: "POST", headers: adminHeaders },
      env,
    );
    expect(updateRes.status).toBe(200);
    expect(lastCommandBody).toEqual({ command: "trigger_update" });
    expect(await updateRes.json()).toMatchObject({
      ok: true,
      status: "updating",
      target_version: "0.4.0",
    });

    // 5. Vault without remote_update capability returns 409 remote_update_unsupported
    relaySupportsRemoteUpdate = false;
    const unsupportedRes = await app.request(
      `https://hearthmoney.app/api/v1/vaults/${pairedVault!.id}/update`,
      { method: "POST", headers: adminHeaders },
      env,
    );
    expect(unsupportedRes.status).toBe(409);
    expect(await unsupportedRes.json()).toMatchObject({ code: "remote_update_unsupported" });

    // 6. Offline vault returns 503 vault_offline
    relayConnected = false;
    const offlineRes = await app.request(
      `https://hearthmoney.app/api/v1/vaults/${pairedVault!.id}/update`,
      { method: "POST", headers: adminHeaders },
      env,
    );
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({ code: "vault_offline" });
  });

  it("H93: requires explicit replace_primary to replace an existing primary vault and blocks pairing in Managed Cloud mode", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-h93-admin",
      email: "h93-admin@example.com",
      displayName: "H93 Admin",
      avatarUrl: null,
      platformRole: "user",
      householdName: "H93 Home",
      maxMembers: 5,
      trialDays: 30,
      comped: false,
    });
    const sessionToken = "sess-h93-admin";
    await store.createSession({
      tokenHash: await sha256Hex(sessionToken),
      userId: user.id,
      activeHouseholdId: household.id,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    const app = createApp({ store });
    const env = makeEnv();
    const adminHeaders = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
    };

    // 1. Pair first primary vault
    const init1 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/init",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_name: "Original Mac", os: "macos", app_version: "0.15.0" }),
      },
      env,
    );
    const { code: code1 } = (await init1.json()) as { code: string };
    const confirm1 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      { method: "POST", headers: adminHeaders, body: JSON.stringify({ code: code1 }) },
      env,
    );
    expect(confirm1.status).toBe(200);
    const { vault: vault1 } = (await confirm1.json()) as { vault: { id: string } };

    // 2. Second device initiates pairing; confirming WITHOUT replace_primary: true MUST fail 409
    //    without revoking Original Mac and without consuming code2.
    const init2 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/init",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_name: "Replacement Mac", os: "macos", app_version: "0.15.0" }),
      },
      env,
    );
    const { code: code2 } = (await init2.json()) as { code: string };
    const unapproved = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      { method: "POST", headers: adminHeaders, body: JSON.stringify({ code: code2 }) },
      env,
    );
    expect(unapproved.status).toBe(409);
    const primaryAfterBlocked = await store.findPrimaryVault(household.id);
    expect(primaryAfterBlocked?.id).toBe(vault1.id);

    // 3. Explicit replace_primary: true WITHOUT expected_primary_vault_id fails 409 (H107)
    const missingExpected = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ code: code2, replace_primary: true }),
      },
      env,
    );
    expect(missingExpected.status).toBe(409);

    // 4. Explicit replace_primary: true WITH matching expected_primary_vault_id succeeds
    const approved = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          code: code2,
          replace_primary: true,
          expected_primary_vault_id: vault1.id,
        }),
      },
      env,
    );
    expect(approved.status).toBe(200);
    const primaryAfterApproved = await store.findPrimaryVault(household.id);
    expect(primaryAfterApproved?.device_name).toBe("Replacement Mac");

    // 4b. H107: Second admin tab still holding stale expected_primary_vault_id = vault1.id
    //     MUST fail 409 without revoking Replacement Mac and without consuming code2b.
    const init2b = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/init",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_name: "Stale Tab Mac", os: "macos", app_version: "0.15.0" }),
      },
      env,
    );
    const { code: code2b } = (await init2b.json()) as { code: string };
    const staleReplace = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          code: code2b,
          replace_primary: true,
          expected_primary_vault_id: vault1.id,
        }),
      },
      env,
    );
    expect(staleReplace.status).toBe(409);
    expect((await store.findPrimaryVault(household.id))?.id).toBe(primaryAfterApproved?.id);

    // 5. Managed Cloud Vault households reject local vault pairing with 409
    await store.setHouseholdStorageMode(household.id, "cloud_vault");
    const init3 = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/init",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_name: "Cloud Blocked Mac", os: "macos", app_version: "0.15.0" }),
      },
      env,
    );
    const { code: code3 } = (await init3.json()) as { code: string };
    const cloudBlocked = await app.request(
      "https://hearthmoney.app/api/v1/vaults/pair/confirm",
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ code: code3, replace_primary: true }),
      },
      env,
    );
    expect(cloudBlocked.status).toBe(409);

    // 5. H97: PostgresControlPlaneStore locks household row (`FOR UPDATE`) and checks live
    //    `storage_mode` BEFORE reading/revoking vaults or consuming the pairing code.
    const seenSql: string[] = [];
    const pgStore = new PostgresControlPlaneStore({
      async query<T extends Record<string, unknown>>(sql: string) {
        seenSql.push(sql.replace(/\s+/g, " ").trim());
        if (sql.includes("FROM households WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ storage_mode: "cloud_vault" } as unknown as T], rowCount: 1 };
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    });
    await expect(
      pgStore.confirmPairingCode({
        codeHash: "hash-h97",
        householdId: "hh-h97",
        userId: "u-h97",
        replacePrimary: false,
        nowIso: new Date().toISOString(),
      }),
    ).rejects.toBeInstanceOf(CloudVaultPairingForbiddenError);
    expect(seenSql[0]).toBe("BEGIN");
    expect(seenSql[1]).toContain("SELECT storage_mode FROM households WHERE id = $1 FOR UPDATE");
    expect(seenSql[2]).toBe("ROLLBACK");
  });
});
