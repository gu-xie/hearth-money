import { Hono, type MiddlewareHandler } from "hono";
import { defaultGoogleOAuthClient } from "./crypto";
import {
  probeDatabase,
  registerStoreReleaser,
  resolveConnectionString,
  withDbClient,
} from "./db";
import { resolveEmailSender } from "./email";
import { enforceWritableEntitlement } from "./entitlements";
import { createAdminRouter } from "./routes/admin";
import type { AppEnv } from "./routes/auth";
import { createAuthRouter, requireSession } from "./routes/auth";
import { createBillingRouter, createStripeWebhookRouter, type StripeFetch } from "./routes/billing";
import { createCloudAiRouter, type UpstreamFetch } from "./routes/cloudAi";
import { createHouseholdRouter } from "./routes/household";
import {
  createPlaidRouter,
  createPlaidVaultProxyRouter,
  createPlaidWebhookRouter,
  requireManagedPlaidEnabled,
  type PlaidFetch,
} from "./routes/plaid";
import { createVaultProxyHandler, isVaultProxiedPath, type CloudVaultFetch } from "./routes/vaultProxy";
import { createVaultsRouter, createVaultTunnelRouter } from "./routes/vaults";
import { createWaitlistRouter } from "./routes/waitlist";
import { csrfOriginMiddleware, securityHeadersMiddleware } from "./security";
import type { ControlPlaneStore } from "./store";
import { PostgresControlPlaneStore } from "./store";
import type { DbExecutor, EmailSender, Env, GoogleOAuthClient } from "./types";
import type { ReleaseFetch } from "./vaultRelease";

export const CLOUD_VERSION = "0.1.0";

export interface CreateAppOptions {
  /** Optional DB executor override for `/healthz` tests (`null` simulates unconfigured DB). */
  db?: DbExecutor | null;
  /** Optional `ControlPlaneStore` override for deterministic tests. */
  store?: ControlPlaneStore;
  /** Optional Google OAuth code-exchange/ID-token verifier override for tests. */
  oauthClient?: GoogleOAuthClient;
  /** Optional transactional email sender (no-op in Phase 1). */
  emailSender?: EmailSender;
  /** Optional upstream fetch override for Managed AI Proxy tests. */
  aiUpstreamFetch?: UpstreamFetch;
  /** Optional upstream fetch override for Phase 2 Cloud Vault routing tests. */
  cloudVaultFetch?: CloudVaultFetch;
  /** Optional upstream fetch override for Stripe API tests. */
  stripeFetch?: StripeFetch;
  /** Optional upstream fetch override for Plaid API tests. */
  plaidFetch?: PlaidFetch;
  /** Optional upstream fetch override for GitHub latest vault release checks. */
  releaseFetch?: ReleaseFetch;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<AppEnv>();
  const oauthClient = options.oauthClient ?? defaultGoogleOAuthClient;
  const getEmailSender = (env?: Env): EmailSender =>
    options.emailSender ?? resolveEmailSender(env);

  app.use("*", securityHeadersMiddleware);
  app.use("/api/v1/*", csrfOriginMiddleware);

  app.get("/healthz", async (c) => {
    const dbProbe = await probeDatabase(c.env ?? {}, options.db);
    const edition = c.env?.EDITION?.trim() || "saas";
    const publicUrl = c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app";

    if (dbProbe.status === "error") {
      return c.json(
        {
          status: "error",
          service: "hearth-money-cloud",
          edition,
          version: CLOUD_VERSION,
          public_url: publicUrl,
          db: dbProbe.status,
          error: dbProbe.error,
        },
        503,
      );
    }

    return c.json({
      status: "ok",
      service: "hearth-money-cloud",
      edition,
      version: CLOUD_VERSION,
      public_url: publicUrl,
      db: dbProbe.status,
    });
  });

  app.get("/api/v1/meta", (c) => {
    const edition = c.env?.EDITION?.trim() || "saas";
    const publicUrl = c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app";
    const defaultTrialDays = Number(c.env?.DEFAULT_TRIAL_DAYS ?? "14") || 14;
    const maxHouseholdMembers = Number(c.env?.MAX_HOUSEHOLD_MEMBERS ?? "4") || 4;

    const storageModes = c.env?.CLOUD_VAULT_ORIGIN?.trim()
      ? ["privacy_vault", "cloud_vault"]
      : ["privacy_vault"];

    c.header("Cache-Control", "public, max-age=300, s-maxage=300");
    return c.json({
      name: "Hearth Money",
      edition,
      version: CLOUD_VERSION,
      public_url: publicUrl,
      auth_mode: "google_oauth",
      invite_only: true,
      storage_modes: storageModes,
      default_trial_days: defaultTrialDays,
      max_household_members: maxHouseholdMembers,
    });
  });

  // Explicitly block legacy self-hosted password endpoints in SaaS edition.
  app.post("/api/v1/auth/setup", (c) =>
    c.json({ error: "password setup is disabled in SaaS mode; sign in with Google" }, 403),
  );
  app.post("/api/v1/auth/login", (c) =>
    c.json({ error: "password login is disabled in SaaS mode; sign in with Google" }, 403),
  );

  // Bind ControlPlaneStore for all control-plane API routes.
  const bindStore: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (options.store) {
      c.set("store", options.store);
      await next();
      return;
    }
    if (!resolveConnectionString(c.env ?? {})) {
      return c.json({ error: "control plane database is not configured" }, 503);
    }
    return withDbClient(c.env ?? {}, async (db) => {
      const store = new PostgresControlPlaneStore(db);
      registerStoreReleaser(store, () => db.release());
      c.set("store", store);
      await next();
    });
  };

  app.use("/api/v1/auth/*", bindStore);
  app.use("/api/v1/waitlist", bindStore);
  app.use("/api/v1/waitlist/*", bindStore);
  app.use("/api/v1/household", bindStore);
  app.use("/api/v1/household/*", bindStore);
  app.use("/api/v1/admin/*", bindStore);
  app.use("/api/v1/vaults", bindStore);
  app.use("/api/v1/vaults/*", bindStore);
  app.use("/api/v1/vault-tunnel", bindStore);
  app.use("/api/v1/cloud-ai/*", bindStore);
  app.use("/api/v1/billing/*", bindStore);
  app.use("/api/v1/webhooks/stripe", bindStore);
  app.use("/api/v1/plaid/*", requireManagedPlaidEnabled, bindStore);
  app.use("/api/v1/plaid-vault/*", requireManagedPlaidEnabled, bindStore);

  app.route("/api/v1/auth", createAuthRouter(oauthClient));
  app.route("/api/v1/waitlist", createWaitlistRouter());
  app.route("/api/v1/household", createHouseholdRouter(getEmailSender));
  app.route("/api/v1/admin", createAdminRouter(getEmailSender));
  app.route("/api/v1/vaults", createVaultsRouter(options.releaseFetch));
  app.route("/api/v1/vault-tunnel", createVaultTunnelRouter());
  app.route("/api/v1/cloud-ai", createCloudAiRouter(options.aiUpstreamFetch));
  app.route("/api/v1/billing", createBillingRouter(options.stripeFetch));
  app.route("/api/v1/webhooks/stripe", createStripeWebhookRouter());
  app.route("/api/v1/plaid", createPlaidRouter(options.plaidFetch));
  app.route("/api/v1/plaid-vault", createPlaidVaultProxyRouter(options.plaidFetch));
  app.route("/api/v1/webhooks/plaid", createPlaidWebhookRouter(options.plaidFetch));

  // Proxy all financial/domain routes through Session -> Trial Gate -> VaultRelayDO.
  const onlyVaultProxied =
    (mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> =>
    async (c, next) => {
      if (!isVaultProxiedPath(c.req.path)) {
        return next();
      }
      return mw(c, next);
    };

  const vaultProxyHandler = createVaultProxyHandler(options.cloudVaultFetch);
  app.all(
    "/api/v1/*",
    onlyVaultProxied(bindStore),
    onlyVaultProxied(requireSession),
    onlyVaultProxied(enforceWritableEntitlement),
    onlyVaultProxied(vaultProxyHandler),
  );

  app.all("/api/v1/*", (c) => {
    return c.json({ error: "API endpoint not found" }, 404);
  });

  app.all("*", async (c) => {
    if (c.env?.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text("Not Found", 404);
  });

  return app;
}
