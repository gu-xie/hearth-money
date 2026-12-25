import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { resolveConnectionString, withDbClient, type ClosableDbClient } from "../db";
import { STRICT_CSP, urlToOriginTriple } from "../security";
import { PostgresControlPlaneStore } from "../store";
import type { DbExecutor, Env } from "../types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cloudRoot = path.resolve(__dirname, "..", "..");

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_URL: "https://hearthmoney.app",
    EDITION: "saas",
    DEFAULT_TRIAL_DAYS: "14",
    MAX_HOUSEHOLD_MEMBERS: "4",
    ...overrides,
  };
}

describe("hearth-money-cloud worker", () => {
  it("reports healthy status when database probe succeeds", async () => {
    const mockDb: DbExecutor = {
      async query<T>() {
        return { rows: [{ ok: 1 }] as unknown as T[], rowCount: 1 };
      },
    };
    const app = createApp({ db: mockDb });
    const res = await app.request("/healthz", {}, makeEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(STRICT_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      service: "hearth-money-cloud",
      edition: "saas",
      public_url: "https://hearthmoney.app",
      db: "ok",
    });
  });

  it("reports unconfigured database cleanly on /healthz", async () => {
    const app = createApp({ db: null });
    const res = await app.request("/healthz", {}, makeEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.db).toBe("unconfigured");
  });

  it("returns 503 on /healthz when database probe fails", async () => {
    const failingDb: DbExecutor = {
      async query() {
        throw new Error("connection refused");
      },
    };
    const app = createApp({ db: failingDb });
    const res = await app.request("/healthz", {}, makeEnv());
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "error",
      db: "error",
      error: "connection refused",
    });
  });

  it("exposes SaaS capabilities on /api/v1/meta", async () => {
    const app = createApp({ db: null });
    const res = await app.request("/api/v1/meta", {}, makeEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "Hearth Money",
      edition: "saas",
      public_url: "https://hearthmoney.app",
      auth_mode: "google_oauth",
      invite_only: true,
      storage_modes: ["privacy_vault"],
      default_trial_days: 14,
      max_household_members: 4,
    });
  });

  it("returns JSON 404 for unknown /api/v1/* routes instead of SPA HTML", async () => {
    const app = createApp({ db: null });
    const res = await app.request("/api/v1/nonexistent", {}, makeEnv());
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "API endpoint not found" });
  });

  it("delegates non-API routes to ASSETS when bound", async () => {
    const app = createApp({ db: null });
    const fakeAssets = {
      fetch: async () => new Response("<html>Hearth Money</html>", { status: 200 }),
    } as unknown as Fetcher;

    const res = await app.request("/", {}, makeEnv({ ASSETS: fakeAssets }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>Hearth Money</html>");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("CSRF Origin middleware", () => {
  const app = createApp({ db: null });

  it("blocks cross-origin mutating requests to /api/v1/*", async () => {
    const res = await app.request(
      "https://hearthmoney.app/api/v1/waitlist",
      {
        method: "POST",
        headers: {
          host: "hearthmoney.app",
          origin: "https://evil.example",
        },
      },
      makeEnv(),
    );
    expect(res.status).toBe(403);
  });

  it("allows same-origin mutating requests matching PUBLIC_URL or Host", async () => {
    const res = await app.request(
      "https://hearthmoney.app/api/v1/nonexistent-mutation",
      {
        method: "POST",
        headers: {
          host: "hearthmoney.app",
          origin: "https://hearthmoney.app",
        },
      },
      makeEnv(),
    );
    // Passes CSRF middleware and hits the API 404 fallback (not 403).
    expect(res.status).toBe(404);
  });

  it("rejects malformed or comma-joined Origin headers", async () => {
    const res = await app.request(
      "https://hearthmoney.app/api/v1/waitlist",
      {
        method: "POST",
        headers: {
          host: "hearthmoney.app",
          origin: "https://hearthmoney.app, https://evil.example",
        },
      },
      makeEnv(),
    );
    expect(res.status).toBe(403);
  });

  it("allows safe GET requests regardless of Origin", async () => {
    const res = await app.request(
      "https://hearthmoney.app/api/v1/meta",
      {
        method: "GET",
        headers: {
          host: "hearthmoney.app",
          origin: "https://other.example",
        },
      },
      makeEnv(),
    );
    expect(res.status).toBe(200);
  });

  it("normalizes default ports in urlToOriginTriple", () => {
    expect(urlToOriginTriple("https://hearthmoney.app:443", false)).toEqual({
      scheme: "https",
      host: "hearthmoney.app",
      port: 443,
    });
    expect(urlToOriginTriple("https://hearthmoney.app/path", false)).toBeNull();
    expect(urlToOriginTriple("https://hearthmoney.app/path", true)).toEqual({
      scheme: "https",
      host: "hearthmoney.app",
      port: 443,
    });
  });
});

describe("Database connection resolution & control-plane schema", () => {
  it("prefers Hyperdrive connection string over DATABASE_URL", () => {
    const env = makeEnv({
      HYPERDRIVE: { connectionString: "postgres://hd-host/db" } as Hyperdrive,
      DATABASE_URL: "postgres://direct-host/db",
    });
    expect(resolveConnectionString(env)).toBe("postgres://hd-host/db");
    expect(resolveConnectionString(makeEnv({ DATABASE_URL: "postgres://direct/db" }))).toBe(
      "postgres://direct/db",
    );
    expect(resolveConnectionString(makeEnv())).toBeNull();
  });

  it("defines all Phase 1 control-plane tables and constraints in 0001_control_plane.sql", () => {
    const sql = fs.readFileSync(
      path.join(cloudRoot, "migrations", "0001_control_plane.sql"),
      "utf8",
    );
    const expectedTables = [
      "schema_migrations",
      "users",
      "households",
      "household_members",
      "platform_invites",
      "household_invites",
      "waitlist_requests",
      "sessions",
      "vaults",
      "vault_pairing_codes",
      "ai_usage_monthly",
    ];
    for (const table of expectedTables) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sql).toContain("idx_vaults_primary_active");
    expect(sql).toContain("WHERE is_primary = TRUE AND revoked_at IS NULL");
  });

  it("configures the production Hyperdrive binding in wrangler.jsonc", () => {
    const raw = fs.readFileSync(path.join(cloudRoot, "wrangler.jsonc"), "utf8");
    const jsonText = raw.replace(/^\s*\/\/.*$/gm, "");
    const config = JSON.parse(jsonText) as {
      env?: {
        production?: {
          hyperdrive?: Array<{ binding?: string; id?: string }>;
        };
      };
    };
    const hyperdrive = config.env?.production?.hyperdrive ?? [];
    const binding = hyperdrive.find((entry) => entry.binding === "HYPERDRIVE");
    expect(binding).toBeDefined();
    expect(binding?.id).toMatch(/^[a-f0-9]{32}$/);
  });

  it("defers Postgres connect on zero-query routes, deduplicates concurrent connects, and supports early release", async () => {
    let connectCount = 0;
    let endCount = 0;
    let queryCount = 0;
    const makeFakeClient = (): ClosableDbClient => {
      let connected = false;
      return {
        async connect() {
          if (connected) throw new Error("Client has already been connected");
          connectCount += 1;
          await new Promise((r) => setTimeout(r, 5));
          connected = true;
        },
        async query() {
          if (!connected) throw new Error("not connected");
          queryCount += 1;
          return { rows: [], rowCount: 0 };
        },
        async end() {
          endCount += 1;
          connected = false;
        },
      };
    };

    const env = makeEnv({ DATABASE_URL: "postgres://local/test" });

    // 1. Zero queries -> never connects or closes.
    await withDbClient(env, async () => "noop", makeFakeClient);
    expect(connectCount).toBe(0);
    expect(endCount).toBe(0);

    // 2. Concurrent queries share a single connect(), early release closes before I/O, and later queries reconnect.
    await withDbClient(
      env,
      async (db) => {
        await Promise.all([db.query("SELECT 1"), db.query("SELECT 2")]);
        expect(connectCount).toBe(1);
        expect(queryCount).toBe(2);
        expect(endCount).toBe(0);

        await db.release();
        expect(endCount).toBe(1);

        await db.query("SELECT 3");
        expect(connectCount).toBe(2);
        expect(queryCount).toBe(3);
      },
      makeFakeClient,
    );
    expect(endCount).toBe(2);
  });

  it("uses single-trip SQL for pending pairing poll, AI usage increment, waitlist upsert, and explicit vault columns", async () => {
    const queries: string[] = [];
    const mockDb: DbExecutor = {
      async query(sql) {
        queries.push(sql);
        let rows: Array<Record<string, unknown>> = [];
        if (sql.includes("FROM vault_pairing_codes")) {
          rows = [{ id: "pair_1", issued_vault_id: null }];
        } else if (sql.includes("INTO ai_usage_monthly")) {
          rows = [
            { household_id: "hh_1", year_month: "2026-12", decision_calls: 1, insights_calls: 0 },
          ];
        } else if (sql.includes("FROM ai_usage_monthly")) {
          rows = [
            { household_id: "hh_1", year_month: "2026-12", decision_calls: 0, insights_calls: 0 },
          ];
        } else if (sql.includes("INTO waitlist_requests")) {
          rows = [
            {
              id: "wl_1",
              email: "a@example.com",
              name: "Alex",
              note: "",
              status: "pending",
              created_at: "2026-12-25T00:00:00.000Z",
              reviewed_at: null,
              reviewed_by_user_id: null,
              created: true,
            },
          ];
        }
        return { rows: rows as never[], rowCount: rows.length };
      },
    };
    const store = new PostgresControlPlaneStore(mockDb);

    // 1. Pending pairing poll: 1 query, no BEGIN/FOR UPDATE, includes CLOCK_TIMESTAMP()
    queries.length = 0;
    const pollRes = await store.pollAndConsumePairingCode({
      tempSecretHash: "h",
      newTokenHash: "t",
      nowIso: "2026-12-25T00:00:00.000Z",
    });
    expect(pollRes).toEqual({ status: "pending" });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("CLOCK_TIMESTAMP() IS NOT NULL");
    expect(queries[0]).not.toContain("FOR UPDATE");

    // 2. Allowed AI usage increment: 1 atomic upsert query
    queries.length = 0;
    const aiOk = await store.tryIncrementAiUsage({
      householdId: "hh_1",
      yearMonth: "2026-12",
      kind: "decision",
      limit: 500,
    });
    expect(aiOk.allowed).toBe(true);
    expect(queries).toHaveLength(1);

    // 3. Zero-limit AI usage: guarded before upsert -> 1 SELECT, denied
    queries.length = 0;
    const aiZero = await store.tryIncrementAiUsage({
      householdId: "hh_1",
      yearMonth: "2026-12",
      kind: "decision",
      limit: 0,
    });
    expect(aiZero.allowed).toBe(false);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("INSERT");

    // 4. Waitlist upsert: 1 atomic ON CONFLICT query
    queries.length = 0;
    const wl = await store.upsertWaitlistRequest({
      email: "a@example.com",
      name: "Alex",
      note: "",
    });
    expect(wl.created).toBe(true);
    expect(queries).toHaveLength(1);

    // 5. Vault list & primary vault: explicit columns without SELECT * or token_hash
    queries.length = 0;
    await store.listHouseholdVaults("hh_1");
    await store.findPrimaryVault("hh_1");
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q).not.toContain("SELECT *");
      expect(q).not.toContain("token_hash");
      expect(q).toContain("CLOCK_TIMESTAMP() IS NOT NULL");
    }
  });
});
