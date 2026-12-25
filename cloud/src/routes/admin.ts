import { Hono, type MiddlewareHandler } from "hono";
import { isValidEmail, normalizeEmail } from "../crypto";
import { releaseStoreDb } from "../db";
import { buildPlatformInviteMessage } from "../email";
import type { EmailSender, Env } from "../types";
import type { AppEnv } from "./auth";
import { requireSession } from "./auth";

export const requireSuperadmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = c.get("session");
  if (!session) {
    return c.json({ error: "authentication required" }, 401);
  }
  if (session.user.platform_role !== "superadmin") {
    return c.json({ error: "superadmin privileges required" }, 403);
  }
  return next();
};

export function createAdminRouter(getEmailSender: (env?: Env) => EmailSender) {
  const router = new Hono<AppEnv>();
  router.use("*", requireSession, requireSuperadmin);

  router.get("/waitlist", async (c) => {
    const items = await c.get("store").listWaitlistRequests();
    return c.json(items);
  });

  router.post("/waitlist/:id/approve", async (c) => {
    const session = c.get("session")!;
    const id = c.req.param("id");
    let body: { trial_days?: unknown; comped?: unknown; note?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as { trial_days?: unknown; comped?: unknown; note?: unknown };
      }
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const store = c.get("store");
    const entry = await store.updateWaitlistStatus(id, "approved", session.user.id);
    if (!entry) {
      return c.json({ error: "waitlist request not found" }, 404);
    }

    const defaultTrialDays = Number(c.env?.DEFAULT_TRIAL_DAYS ?? "14") || 14;
    const trialDays =
      typeof body.trial_days === "number" && Number.isInteger(body.trial_days) && body.trial_days > 0
        ? Math.min(body.trial_days, 3650)
        : defaultTrialDays;
    const comped = body.comped === true;
    const note = typeof body.note === "string" ? body.note.slice(0, 300) : entry.note;

    const invite = await store.createPlatformInvite({
      email: entry.email,
      invitedByUserId: session.user.id,
      trialDays,
      comped,
      note,
    });

    await releaseStoreDb(store);
    const publicUrl = c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app";
    await getEmailSender(c.env).sendPlatformInvite({
      to: invite.email,
      publicUrl,
      trialDays: invite.trial_days,
      comped: invite.comped,
    });

    return c.json({
      waitlist: entry,
      invite,
      invite_message: buildPlatformInviteMessage(publicUrl, invite.email),
    });
  });

  router.post("/waitlist/:id/dismiss", async (c) => {
    const session = c.get("session")!;
    const id = c.req.param("id");
    const entry = await c.get("store").updateWaitlistStatus(id, "dismissed", session.user.id);
    if (!entry) {
      return c.json({ error: "waitlist request not found" }, 404);
    }
    return c.json(entry);
  });

  router.get("/invites", async (c) => {
    const invites = await c.get("store").listPlatformInvites();
    return c.json(invites);
  });

  router.post("/invites", async (c) => {
    const session = c.get("session")!;
    let body: { email?: unknown; trial_days?: unknown; comped?: unknown; note?: unknown };
    try {
      body = (await c.req.json()) as {
        email?: unknown;
        trial_days?: unknown;
        comped?: unknown;
        note?: unknown;
      };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const rawEmail = typeof body.email === "string" ? body.email : "";
    if (!isValidEmail(rawEmail)) {
      return c.json({ error: "a valid email address is required" }, 400);
    }
    const email = normalizeEmail(rawEmail);
    const defaultTrialDays = Number(c.env?.DEFAULT_TRIAL_DAYS ?? "14") || 14;
    const trialDays =
      typeof body.trial_days === "number" && Number.isInteger(body.trial_days) && body.trial_days > 0
        ? Math.min(body.trial_days, 3650)
        : defaultTrialDays;
    const comped = body.comped === true;
    const note = typeof body.note === "string" ? body.note.slice(0, 300) : "";

    const store = c.get("store");
    const [invite] = await Promise.all([
      store.createPlatformInvite({
        email,
        invitedByUserId: session.user.id,
        trialDays,
        comped,
        note,
      }),
      store.markWaitlistApprovedByEmail(email),
    ]);

    await releaseStoreDb(store);
    const publicUrl = c.env?.PUBLIC_URL?.trim() || "https://hearthmoney.app";
    await getEmailSender(c.env).sendPlatformInvite({
      to: email,
      publicUrl,
      trialDays,
      comped,
    });

    return c.json(
      {
        invite,
        invite_message: buildPlatformInviteMessage(publicUrl, email),
      },
      201,
    );
  });

  router.delete("/invites/:id", async (c) => {
    const id = c.req.param("id");
    const revoked = await c.get("store").revokePlatformInvite(id);
    if (!revoked) {
      return c.json({ error: "pending invite not found" }, 404);
    }
    return c.json({ ok: true });
  });

  router.get("/households", async (c) => {
    const households = await c.get("store").listHouseholdsOverview();
    return c.json(households);
  });

  router.post("/households/:id/extend-trial", async (c) => {
    const id = c.req.param("id");
    let body: { days?: unknown };
    try {
      body = (await c.req.json()) as { days?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    const days =
      typeof body.days === "number" && Number.isInteger(body.days) && body.days >= 1 && body.days <= 365
        ? body.days
        : null;
    if (!days) {
      return c.json({ error: "days must be an integer between 1 and 365" }, 400);
    }
    const updated = await c.get("store").extendHouseholdTrial(id, days);
    if (!updated) {
      return c.json({ error: "household not found" }, 404);
    }
    return c.json(updated);
  });

  router.patch("/households/:id/comped", async (c) => {
    const id = c.req.param("id");
    let body: { comped?: unknown };
    try {
      body = (await c.req.json()) as { comped?: unknown };
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.comped !== "boolean") {
      return c.json({ error: "comped must be a boolean" }, 400);
    }
    const updated = await c.get("store").setHouseholdComped(id, body.comped);
    if (!updated) {
      return c.json({ error: "household not found" }, 404);
    }
    return c.json(updated);
  });

  return router;
}
