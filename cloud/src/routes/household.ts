import { Hono } from "hono";
import { isValidEmail, normalizeEmail } from "../crypto";
import { releaseStoreDb } from "../db";
import { buildHouseholdInviteMessage } from "../email";
import { enforceWritableEntitlement } from "../entitlements";
import type { EmailSender, Env, HouseholdRole } from "../types";
import type { AppEnv } from "./auth";
import { requireSession, SESSION_COOKIE_NAME } from "./auth";

const HOUSEHOLD_INVITE_TTL_DAYS = 14;

export function createHouseholdRouter(getEmailSender: (env?: Env) => EmailSender) {
  const router = new Hono<AppEnv>();
  router.use("*", requireSession);

  router.get("/users", async (c) => {
    const session = c.get("session")!;
    const members = await c.get("store").listHouseholdMembers(session.household.id);
    return c.json(
      members.map((m) => ({
        id: m.user_id,
        email: m.email,
        display_name: m.display_name,
        avatar_url: m.avatar_url,
        role: m.role,
        created_at: m.joined_at,
        updated_at: m.joined_at,
      })),
    );
  });

  router.get("/invites", async (c) => {
    const session = c.get("session")!;
    const store = c.get("store");
    const [invites, seatsUsed] = await Promise.all([
      store.listHouseholdInvites(session.household.id),
      store.countHouseholdSeatsUsed(session.household.id, new Date().toISOString()),
    ]);
    return c.json({
      invites,
      seats_used: seatsUsed,
      max_members: session.household.max_members,
    });
  });

  router.post("/invites", enforceWritableEntitlement, async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required" }, 403);
    }

    let body: { email?: unknown; role?: unknown };
    try {
      body = (await c.req.json()) as { email?: unknown; role?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const rawEmail = typeof body.email === "string" ? body.email : "";
    if (!isValidEmail(rawEmail)) {
      return c.json({ error: "a valid email address is required" }, 400);
    }
    const email = normalizeEmail(rawEmail);
    const role: HouseholdRole = body.role === "admin" ? "admin" : "member";
    const store = c.get("store");
    const nowIso = new Date().toISOString();

    const [members, seatsUsed] = await Promise.all([
      store.listHouseholdMembers(session.household.id),
      store.countHouseholdSeatsUsed(session.household.id, nowIso),
    ]);
    if (members.some((m) => m.email === email)) {
      return c.json({ error: "this email is already a member of your household" }, 409);
    }

    if (seatsUsed >= session.household.max_members) {
      return c.json(
        {
          error: `household member limit reached (${session.household.max_members} max including pending invites)`,
        },
        409,
      );
    }

    const expiresAt = new Date(Date.now() + HOUSEHOLD_INVITE_TTL_DAYS * 86_400_000).toISOString();
    let invite;
    try {
      invite = await store.createHouseholdInvite({
        householdId: session.household.id,
        email,
        role,
        invitedByUserId: session.user.id,
        expiresAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "failed to create invite";
      if (msg.toLowerCase().includes("duplicate") || msg.toLowerCase().includes("unique") || msg.includes("pending invite")) {
        return c.json({ error: "a pending invite already exists for this email" }, 409);
      }
      throw err;
    }

    await releaseStoreDb(store);
    const publicUrl = c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app";
    await getEmailSender(c.env).sendHouseholdInvite({
      to: email,
      publicUrl,
      householdName: session.household.name,
      inviterName: session.user.display_name,
    });

    return c.json(
      {
        invite,
        invite_message: buildHouseholdInviteMessage(
          publicUrl,
          session.household.name,
          session.user.display_name,
          email,
        ),
      },
      201,
    );
  });

  router.delete("/invites/:id", async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required" }, 403);
    }
    const inviteId = c.req.param("id");
    const revoked = await c.get("store").revokeHouseholdInvite(session.household.id, inviteId);
    if (!revoked) {
      return c.json({ error: "pending invite not found" }, 404);
    }
    return c.json({ ok: true });
  });

  router.patch("/storage-mode", enforceWritableEntitlement, async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required" }, 403);
    }
    let body: { storage_mode?: unknown };
    try {
      body = (await c.req.json()) as { storage_mode?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const mode =
      body.storage_mode === "cloud_vault"
        ? "cloud_vault"
        : body.storage_mode === "privacy_vault"
          ? "privacy_vault"
          : null;
    if (!mode) {
      return c.json({ error: "storage_mode must be 'privacy_vault' or 'cloud_vault'" }, 400);
    }
    if (mode === "cloud_vault" && !c.env?.CLOUD_VAULT_ORIGIN?.trim()) {
      return c.json(
        { error: "Managed Cloud Vault is not enabled on this deployment yet", code: "cloud_vault_unconfigured" },
        503,
      );
    }
    const updated = await c.get("store").setHouseholdStorageMode(session.household.id, mode);
    if (!updated) {
      return c.json({ error: "household not found" }, 404);
    }
    return c.json({ ok: true, storage_mode: updated.storage_mode });
  });

  // Always allowed even when trial is expired so users are never locked out of deleting their account.
  router.delete("/", async (c) => {
    const session = c.get("session")!;
    if (session.household_role !== "admin") {
      return c.json({ error: "household admin privileges required" }, 403);
    }
    const deleted = await c.get("store").softDeleteHousehold(session.household.id);
    if (!deleted) {
      return c.json({ error: "household not found" }, 404);
    }
    const secure =
      (c.env?.PUBLIC_URL?.trim() || c.req.raw.url).startsWith("https://");
    const clearParts = [
      `${SESSION_COOKIE_NAME}=`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      "Max-Age=0",
    ];
    if (secure) clearParts.push("Secure");
    c.header("Set-Cookie", clearParts.join("; "));
    return c.json({ ok: true, deleted_household_id: session.household.id });
  });

  return router;
}
