import type { MiddlewareHandler } from "hono";
import { releaseStoreDb } from "../db";
import type { AppEnv } from "./auth";

const VAULT_PROXY_PREFIXES = [
  "/api/v1/accounts",
  "/api/v1/transactions",
  "/api/v1/connections",
  "/api/v1/rules",
  "/api/v1/analytics",
  "/api/v1/spend-pulse",
  "/api/v1/import",
  "/api/v1/ai",
  "/api/v1/privacy",
  "/api/v1/sandbox",
  "/api/v1/categories",
  "/api/v1/tags",
  "/api/v1/recurring",
  "/api/v1/reports",
  "/api/v1/export",
  "/api/v1/undo",
  "/api/v1/events",
];

export function isVaultProxiedPath(pathname: string): boolean {
  return VAULT_PROXY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export type CloudVaultFetch = (input: Request) => Promise<Response>;

/**
 * Forwards authenticated browser API requests for `privacy_vault` households
 * into `VaultRelayDO`, or for `cloud_vault` households to the stateless Rust
 * Cloud Vault container (after `requireSession` and `enforceWritableEntitlement`).
 */
export function createVaultProxyHandler(
  cloudVaultFetch: CloudVaultFetch = (req) => fetch(req),
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const url = new URL(c.req.url);
    if (!isVaultProxiedPath(url.pathname)) {
      return next();
    }

    const session = c.get("session")!;

    if (session.household.storage_mode === "cloud_vault") {
      const origin = c.env?.CLOUD_VAULT_ORIGIN?.trim().replace(/\/+$/, "");
      if (!origin) {
        return c.json(
          { error: "Managed Cloud Vault is not configured", code: "cloud_vault_unconfigured" },
          503,
        );
      }
      const targetUrl = `${origin}${url.pathname}${url.search}`;
      const forwardHeaders = new Headers(c.req.raw.headers);
      forwardHeaders.delete("cookie");
      forwardHeaders.set("x-hearth-household-id", session.household.id);
      forwardHeaders.set("x-hearth-user-id", session.user.id);
      forwardHeaders.set("x-hearth-user-email", session.user.email);
      forwardHeaders.set("x-hearth-user-name", session.user.display_name);
      forwardHeaders.set("x-hearth-user-role", session.household_role);
      if (c.env?.CLOUD_VAULT_SHARED_SECRET?.trim()) {
        forwardHeaders.set("x-hearth-tunnel-secret", c.env.CLOUD_VAULT_SHARED_SECRET.trim());
      }
      const hasBody = !["GET", "HEAD"].includes(c.req.method.toUpperCase());
      await releaseStoreDb(c.get("store"));
      return cloudVaultFetch(
        new Request(targetUrl, {
          method: c.req.method,
          headers: forwardHeaders,
          body: hasBody ? await c.req.raw.arrayBuffer() : undefined,
        }),
      );
    }
  const primaryVault = await c.get("store").findPrimaryVault(session.household.id);
  if (!primaryVault) {
    return c.json(
      {
        error: "No Privacy Vault is paired to this household yet. Install and pair Hearth Vault to begin.",
        code: "vault_not_paired",
      },
      503,
    );
  }

  if (!c.env?.VAULT_RELAY) {
    return c.json(
      {
        error: "Your Privacy Vault relay is temporarily unavailable.",
        code: "vault_offline",
        device_name: primaryVault.device_name,
        last_seen_at: primaryVault.last_seen_at,
      },
      503,
    );
  }

  await releaseStoreDb(c.get("store"));

  const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(session.household.id));

  if (url.pathname === "/api/v1/events" && c.req.method === "GET") {
    return stub.fetch("https://vault-relay.internal/events");
  }

  const forwardHeaders = new Headers(c.req.raw.headers);
  forwardHeaders.set("x-hearth-target-path", url.pathname);
  forwardHeaders.set("x-hearth-target-query", url.search);
  forwardHeaders.set("x-hearth-target-method", c.req.method);
  forwardHeaders.set("x-hearth-user-id", session.user.id);
  forwardHeaders.set("x-hearth-user-email", session.user.email);
  forwardHeaders.set("x-hearth-user-name", session.user.display_name);
  forwardHeaders.set("x-hearth-user-role", session.household_role);

  const hasBody = !["GET", "HEAD"].includes(c.req.method.toUpperCase());
  const resp = await stub.fetch(
    new Request("https://vault-relay.internal/proxy", {
      method: "POST",
      headers: forwardHeaders,
      body: hasBody ? await c.req.raw.arrayBuffer() : undefined,
    }),
  );

  if (resp.status === 503) {
    const clone = resp.clone();
    try {
      const data = (await clone.json()) as { code?: string; error?: string };
      if (data.code === "vault_offline") {
        return c.json(
          {
            error: `Your Privacy Vault (${primaryVault.device_name}) is currently offline.`,
            code: "vault_offline",
            device_name: primaryVault.device_name,
            last_seen_at: primaryVault.last_seen_at,
          },
          503,
        );
      }
    } catch {
      // Return original 503 response.
    }
  }

  return resp;
  };
}
