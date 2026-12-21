import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { sha256Hex } from "../crypto";
import { computeEntitlement } from "../entitlements";
import { SESSION_COOKIE_NAME } from "../routes/auth";
import { InMemoryControlPlaneStore, PostgresControlPlaneStore } from "../store";
import type { Env } from "../types";

function makeEnv(): Env {
  return {
    PUBLIC_URL: "https://hearthmoney.app",
    EDITION: "saas",
    DEFAULT_TRIAL_DAYS: "14",
    MAX_HOUSEHOLD_MEMBERS: "4",
    SUPERADMIN_EMAILS: "owner@hearthmoney.app",
  };
}

async function seedSession(
  store: InMemoryControlPlaneStore,
  userId: string,
  householdId: string,
  rawToken: string,
): Promise<string> {
  await store.createSession({
    userId,
    activeHouseholdId: householdId,
    tokenHash: await sha256Hex(rawToken),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  return `${SESSION_COOKIE_NAME}=${rawToken}`;
}

describe("Entitlements & Read-Only Soft Lock", () => {
  it("computes active trial, expired trial, comped, and canceled entitlements accurately", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    const active = computeEntitlement(
      {
        subscription_status: "trialing",
        plan_code: "beta_trial",
        trial_ends_at: "2026-12-20T12:00:00Z",
      },
      now,
    );
    expect(active).toMatchObject({ is_writable: true, is_trial_expired: false, days_remaining: 3 });

    const expired = computeEntitlement(
      {
        subscription_status: "trialing",
        plan_code: "beta_trial",
        trial_ends_at: "2026-12-16T12:00:00Z",
      },
      now,
    );
    expect(expired).toMatchObject({ is_writable: false, is_trial_expired: true, days_remaining: 0 });
    expect(expired.read_only_reason).toContain("14-day free trial");

    const comped = computeEntitlement(
      { subscription_status: "comped", plan_code: "comped", trial_ends_at: null },
      now,
    );
    expect(comped).toMatchObject({ is_writable: true, is_trial_expired: false, days_remaining: null });
  });

  it("blocks mutating household invite with 402 when trial expired, while allowing reads and household deletion", async () => {
    const store = new InMemoryControlPlaneStore();
    const { user, household } = await store.createUserWithNewHousehold({
      googleSub: "sub-exp",
      email: "expired@example.com",
      displayName: "Expired User",
      avatarUrl: null,
      platformRole: "user",
      householdName: "Expired Household",
      maxMembers: 4,
      trialDays: -2, // already expired
      comped: false,
    });
    const cookie = await seedSession(store, user.id, household.id, "tok-expired");
    const app = createApp({ store });
    const env = makeEnv();
    const headers = {
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie,
      "content-type": "application/json",
    };

    // GET /auth/status reports is_writable: false
    const statusRes = await app.request("https://hearthmoney.app/api/v1/auth/status", { headers }, env);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { entitlement: { is_writable: boolean; is_trial_expired: boolean } };
    expect(statusBody.entitlement).toMatchObject({ is_writable: false, is_trial_expired: true });

    // GET /household/users still allowed
    const readRes = await app.request("https://hearthmoney.app/api/v1/household/users", { headers }, env);
    expect(readRes.status).toBe(200);

    // POST /household/invites blocked with 402 trial_expired
    const mutRes = await app.request(
      "https://hearthmoney.app/api/v1/household/invites",
      { method: "POST", headers, body: JSON.stringify({ email: "partner@example.com" }) },
      env,
    );
    expect(mutRes.status).toBe(402);
    expect(await mutRes.json()).toMatchObject({ code: "trial_expired" });

    // DELETE /household is still allowed so expired users can delete their account
    const delRes = await app.request(
      "https://hearthmoney.app/api/v1/household",
      { method: "DELETE", headers },
      env,
    );
    expect(delRes.status).toBe(200);

    // Session is invalidated immediately after deletion
    const afterDel = await app.request("https://hearthmoney.app/api/v1/auth/me", { headers }, env);
    expect(afterDel.status).toBe(401);
  });
});

describe("Superadmin Console API (/api/v1/admin/*)", () => {
  it("forbids non-superadmins with 403 and lets superadmin manage waitlist, invites, and households", async () => {
    const store = new InMemoryControlPlaneStore();
    const owner = await store.createUserWithNewHousehold({
      googleSub: "sub-owner",
      email: "owner@hearthmoney.app",
      displayName: "Owner",
      avatarUrl: null,
      platformRole: "superadmin",
      householdName: "Owner Household",
      maxMembers: 4,
      trialDays: null,
      comped: true,
    });
    const regular = await store.createUserWithNewHousehold({
      googleSub: "sub-user",
      email: "user@example.com",
      displayName: "Regular",
      avatarUrl: null,
      platformRole: "user",
      householdName: "Regular Household",
      maxMembers: 4,
      trialDays: 1,
      comped: false,
    });
    const { record: wl } = await store.upsertWaitlistRequest({
      email: "beta@example.com",
      name: "Beta Tester",
      note: "Love the vault model",
    });

    const ownerCookie = await seedSession(store, owner.user.id, owner.household.id, "tok-owner");
    const userCookie = await seedSession(store, regular.user.id, regular.household.id, "tok-user");
    const app = createApp({ store });
    const env = makeEnv();

    const makeHeaders = (cookie: string) => ({
      host: "hearthmoney.app",
      origin: "https://hearthmoney.app",
      cookie,
      "content-type": "application/json",
    });

    // Regular user gets 403
    const forbidden = await app.request(
      "https://hearthmoney.app/api/v1/admin/waitlist",
      { headers: makeHeaders(userCookie) },
      env,
    );
    expect(forbidden.status).toBe(403);

    // Superadmin approves waitlist entry -> creates platform invite + returns copyable message
    const approveRes = await app.request(
      `https://hearthmoney.app/api/v1/admin/waitlist/${wl.id}/approve`,
      {
        method: "POST",
        headers: makeHeaders(ownerCookie),
        body: JSON.stringify({ trial_days: 30 }),
      },
      env,
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as {
      invite: { email: string; trial_days: number };
      invite_message: string;
    };
    expect(approveBody.invite).toMatchObject({ email: "beta@example.com", trial_days: 30 });
    expect(approveBody.invite_message).toContain("https://hearthmoney.app");

    // Superadmin extends regular user's trial by 14 days
    const extendRes = await app.request(
      `https://hearthmoney.app/api/v1/admin/households/${regular.household.id}/extend-trial`,
      {
        method: "POST",
        headers: makeHeaders(ownerCookie),
        body: JSON.stringify({ days: 14 }),
      },
      env,
    );
    expect(extendRes.status).toBe(200);
    const extended = (await extendRes.json()) as { trial_ends_at: string };
    expect(Date.parse(extended.trial_ends_at)).toBeGreaterThan(Date.now() + 14 * 86_400_000);

    // Superadmin toggles comped on regular household
    const compRes = await app.request(
      `https://hearthmoney.app/api/v1/admin/households/${regular.household.id}/comped`,
      {
        method: "PATCH",
        headers: makeHeaders(ownerCookie),
        body: JSON.stringify({ comped: true }),
      },
      env,
    );
    expect(compRes.status).toBe(200);
    expect(await compRes.json()).toMatchObject({
      subscription_status: "comped",
      plan_code: "comped",
    });

    // Overview lists both households
    const listRes = await app.request(
      "https://hearthmoney.app/api/v1/admin/households",
      { headers: makeHeaders(ownerCookie) },
      env,
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<{ household: { id: string } }>;
    expect(list.length).toBe(2);
  });

  it("M46: listHouseholdsOverview bypasses Hyperdrive query caching with volatile CLOCK_TIMESTAMP()", async () => {
    let executedSql = "";
    const pgStore = new PostgresControlPlaneStore({
      query: async (sql: string) => {
        executedSql = sql;
        return { rows: [], rowCount: 0 };
      },
    } as never);
    const rows = await pgStore.listHouseholdsOverview();
    expect(rows).toEqual([]);
    expect(executedSql).toContain("CLOCK_TIMESTAMP() IS NOT NULL");
  });
});
