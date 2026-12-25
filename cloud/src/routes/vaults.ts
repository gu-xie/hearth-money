import { Hono } from "hono";
import { randomHex, sha256Hex } from "../crypto";
import { releaseStoreDb } from "../db";
import { CloudVaultPairingForbiddenError, ExistingPrimaryVaultError } from "../store";
import { generatePairingCode, normalizePairingCode } from "../tunnelProtocol";
import type { VaultAuthContext, VaultOs } from "../types";
import {
  evaluateVaultUpdateStatus,
  fetchLatestVaultRelease,
  type ReleaseFetch,
} from "../vaultRelease";
import type { AppEnv } from "./auth";
import { requireSession } from "./auth";

const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token || null;
}

export async function authenticateVaultBearer(
  c: { req: { raw: Request }; get: (k: "store") => AppEnv["Variables"]["store"] },
): Promise<VaultAuthContext | null> {
  const token = extractBearerToken(c.req.raw);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  return c.get("store").findActiveVaultByTokenHash(tokenHash);
}

function parseVaultOs(raw: unknown): VaultOs {
  if (raw === "windows") return "windows";
  if (raw === "linux") return "linux";
  return "macos";
}

export function createVaultsRouter(releaseFetch?: ReleaseFetch) {
  const router = new Hono<AppEnv>();

  // Called by the unauthenticated Mac/Windows `hearth-vault` app to start browser pairing.
  router.post("/pair/init", async (c) => {
    let body: { device_name?: unknown; os?: unknown; app_version?: unknown };
    try {
      body = (await c.req.json()) as {
        device_name?: unknown;
        os?: unknown;
        app_version?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const deviceName =
      typeof body.device_name === "string" && body.device_name.trim()
        ? body.device_name.trim().slice(0, 80)
        : "Hearth Vault";
    const os = parseVaultOs(body.os);
    const appVersion =
      typeof body.app_version === "string" ? body.app_version.trim().slice(0, 32) : "";

    const code = generatePairingCode();
    const pollToken = randomHex(32);
    const [codeHash, tempSecretHash] = await Promise.all([
      sha256Hex(code),
      sha256Hex(pollToken),
    ]);
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();

    await c.get("store").createPairingCode({
      codeHash,
      tempSecretHash,
      deviceName,
      os,
      appVersion,
      expiresAt,
    });

    const publicUrl = (c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app").replace(/\/+$/, "");
    return c.json(
      {
        code,
        poll_token: pollToken,
        verification_url: `${publicUrl}/#/vault/pair?code=${encodeURIComponent(code)}`,
        expires_at: expiresAt,
        poll_interval_seconds: 1,
      },
      201,
    );
  });

  // Called by `hearth-vault` until the user confirms pairing in their browser.
  // Mints the raw vault device token ONCE when claimed; never persisted in plaintext.
  router.post("/pair/poll", async (c) => {
    let body: { poll_token?: unknown };
    try {
      body = (await c.req.json()) as { poll_token?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const pollToken = typeof body.poll_token === "string" ? body.poll_token.trim() : "";
    if (!pollToken) {
      return c.json({ error: "poll_token is required" }, 400);
    }

    const tempSecretHash = await sha256Hex(pollToken);
    const rawVaultToken = randomHex(32);
    const newTokenHash = await sha256Hex(rawVaultToken);
    const result = await c.get("store").pollAndConsumePairingCode({
      tempSecretHash,
      newTokenHash,
      nowIso: new Date().toISOString(),
    });

    if (result.status === "not_found") {
      return c.json({ error: "pairing code expired or not found" }, 404);
    }
    if (result.status === "pending") {
      return c.json({ status: "pending" }, 200);
    }

    const publicUrl = (c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app").replace(/\/+$/, "");
    const wsUrl = publicUrl.replace(/^http/, "ws") + "/api/v1/vault-tunnel";
    return c.json({
      status: "paired",
      vault_token: rawVaultToken,
      tunnel_url: wsUrl,
      vault: result.vault,
    });
  });

  // Called by the logged-in household admin in the browser to approve pairing.
  router.post("/pair/confirm", requireSession, async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required to pair a vault" }, 403);
    }
    if (session.household.storage_mode === "cloud_vault") {
      return c.json(
        { error: "Managed Cloud Vault households do not pair local Privacy Vault devices." },
        409,
      );
    }

    let body: {
      code?: unknown;
      device_name?: unknown;
      replace_primary?: unknown;
      expected_primary_vault_id?: unknown;
    };
    try {
      body = (await c.req.json()) as {
        code?: unknown;
        device_name?: unknown;
        replace_primary?: unknown;
        expected_primary_vault_id?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const normalized = typeof body.code === "string" ? normalizePairingCode(body.code) : "";
    if (!normalized) {
      return c.json({ error: "valid pairing code (XXXX-XXXX) is required" }, 400);
    }
    const deviceNameOverride =
      typeof body.device_name === "string" && body.device_name.trim()
        ? body.device_name.trim().slice(0, 80)
        : undefined;
    const replacePrimary = body.replace_primary === true;
    const expectedPrimaryVaultId =
      typeof body.expected_primary_vault_id === "string" && body.expected_primary_vault_id.trim()
        ? body.expected_primary_vault_id.trim()
        : undefined;

    const codeHash = await sha256Hex(normalized);
    let vault;
    try {
      vault = await c.get("store").confirmPairingCode({
        codeHash,
        householdId: session.household.id,
        userId: session.user.id,
        deviceNameOverride,
        replacePrimary,
        expectedPrimaryVaultId,
        nowIso: new Date().toISOString(),
      });
    } catch (err) {
      if (
        err instanceof ExistingPrimaryVaultError ||
        err instanceof CloudVaultPairingForbiddenError
      ) {
        return c.json({ error: err.message }, 409);
      }
      throw err;
    }

    if (!vault) {
      return c.json({ error: "pairing code is invalid, expired, or already claimed" }, 404);
    }

    // Disconnect any previous primary vault tunnel cleanly.
    if (c.env?.VAULT_RELAY) {
      await releaseStoreDb(c.get("store"));
      const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(session.household.id));
      await stub.fetch("https://vault-relay.internal/disconnect").catch(() => {});
    }

    return c.json({ ok: true, vault });
  });

  router.get("/", requireSession, async (c) => {
    const session = c.get("session")!;
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const store = c.get("store");
    const [vaults, relayStatus, latestRelease] = await Promise.all([
      store.listHouseholdVaults(session.household.id).finally(() => releaseStoreDb(store)),
      (async (): Promise<{
        connected: boolean;
        app_version: string | null;
        supports_remote_update: boolean;
      }> => {
        if (!c.env?.VAULT_RELAY) {
          return { connected: false, app_version: null, supports_remote_update: false };
        }
        try {
          const stub = c.env.VAULT_RELAY.get(
            c.env.VAULT_RELAY.idFromName(session.household.id),
          );
          const resp = await stub.fetch("https://vault-relay.internal/status");
          if (resp.ok) {
            const data = (await resp.json()) as {
              connected?: boolean;
              app_version?: string | null;
              supports_remote_update?: boolean;
            };
            return {
              connected: Boolean(data.connected),
              app_version:
                typeof data.app_version === "string" && data.app_version.trim()
                  ? data.app_version.trim()
                  : null,
              supports_remote_update: Boolean(data.supports_remote_update),
            };
          }
        } catch {
          // Ignore relay probe errors.
        }
        return { connected: false, app_version: null, supports_remote_update: false };
      })(),
      fetchLatestVaultRelease(c.env, releaseFetch, forceRefresh),
    ]);

    return c.json({
      connected: relayStatus.connected,
      latest_release: latestRelease,
      vaults: vaults.map((v) => {
        const isActivePrimary = v.is_primary && !v.revoked_at;
        const isVaultConnected = isActivePrimary ? relayStatus.connected : false;
        const effectiveVersion =
          isVaultConnected && relayStatus.app_version ? relayStatus.app_version : v.app_version;
        const { update_status, is_outdated } = evaluateVaultUpdateStatus(
          effectiveVersion,
          latestRelease?.version,
        );
        return {
          ...v,
          app_version: effectiveVersion,
          connected: isVaultConnected,
          update_status,
          is_outdated,
          supports_remote_update: isVaultConnected ? relayStatus.supports_remote_update : false,
        };
      }),
    });
  });

  // Trigger a remote self-update on the household's currently connected primary vault.
  // Security: the vault still verifies Ed25519 signature, codesign/Gatekeeper, and smoke test locally.
  router.post("/:id/update", requireSession, async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required to update a vault" }, 403);
    }
    const vaultId = c.req.param("id");
    const primaryVault = await c.get("store").findPrimaryVault(session.household.id);
    if (!primaryVault || primaryVault.id !== vaultId) {
      return c.json({ error: "active primary vault not found" }, 404);
    }
    if (!c.env?.VAULT_RELAY) {
      return c.json(
        {
          error: "Your Privacy Vault relay is temporarily unavailable.",
          code: "vault_offline",
        },
        503,
      );
    }

    await releaseStoreDb(c.get("store"));
    const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(session.household.id));
    let statusData: {
      connected?: boolean;
      app_version?: string | null;
      supports_remote_update?: boolean;
    } = {};
    try {
      const statusResp = await stub.fetch("https://vault-relay.internal/status");
      if (statusResp.ok) {
        statusData = (await statusResp.json()) as typeof statusData;
      }
    } catch {
      statusData = { connected: false };
    }

    if (!statusData.connected) {
      return c.json(
        {
          error: `Your Privacy Vault (${primaryVault.device_name}) is currently offline. Bring it online before triggering a remote update.`,
          code: "vault_offline",
        },
        503,
      );
    }

    if (!statusData.supports_remote_update) {
      return c.json(
        {
          error:
            "This Privacy Vault version does not support remote updates yet. Update it once from the Hearth Vault app or download the latest release.",
          code: "remote_update_unsupported",
        },
        409,
      );
    }

    const cmdResp = await stub.fetch(
      new Request("https://vault-relay.internal/command", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "trigger_update" }),
      }),
    );
    const bodyText = await cmdResp.text();
    return new Response(bodyText, {
      status: cmdResp.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  });

  // Called by a paired `hearth-vault` agent using its own bearer token during Reset/Unpair.
  router.post("/self/revoke", async (c) => {
    const auth = await authenticateVaultBearer(c);
    if (!auth) {
      return c.json({ error: "invalid or revoked vault token" }, 401);
    }
    await c.get("store").revokeVault(auth.household.id, auth.vault.id);
    if (c.env?.VAULT_RELAY) {
      await releaseStoreDb(c.get("store"));
      const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(auth.household.id));
      await stub.fetch("https://vault-relay.internal/disconnect").catch(() => {});
    }
    return c.json({ ok: true });
  });

  router.delete("/:id", requireSession, async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required" }, 403);
    }
    const vaultId = c.req.param("id");
    const revoked = await c.get("store").revokeVault(session.household.id, vaultId);
    if (!revoked) {
      return c.json({ error: "active vault not found" }, 404);
    }
    if (c.env?.VAULT_RELAY) {
      await releaseStoreDb(c.get("store"));
      const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(session.household.id));
      await stub.fetch("https://vault-relay.internal/disconnect").catch(() => {});
    }
    return c.json({ ok: true });
  });

  return router;
}

export function createVaultTunnelRouter() {
  const router = new Hono<AppEnv>();

  router.get("/", async (c) => {
    const auth = await authenticateVaultBearer(c);
    if (!auth) {
      return c.json({ error: "invalid or revoked vault token" }, 401);
    }
    if (!c.env?.VAULT_RELAY) {
      return c.json({ error: "VAULT_RELAY Durable Object is not bound" }, 503);
    }
    const vaultVersion =
      c.req.header("x-hearth-vault-version")?.trim().slice(0, 32) || undefined;
    await c.get("store").touchVaultLastSeen(auth.vault.id, vaultVersion);
    await releaseStoreDb(c.get("store"));
    const stub = c.env.VAULT_RELAY.get(c.env.VAULT_RELAY.idFromName(auth.household.id));
    return stub.fetch(
      new Request("https://vault-relay.internal/tunnel/connect", {
        method: "GET",
        headers: c.req.raw.headers,
      }),
    );
  });

  return router;
}
