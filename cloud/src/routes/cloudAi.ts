import { Hono, type Context } from "hono";
import { releaseStoreDb } from "../db";
import { computeEntitlement } from "../entitlements";
import type { Env } from "../types";
import type { AppEnv } from "./auth";
import { authenticateVaultBearer } from "./vaults";

function resolveQuota(env: Env, kind: "decision" | "insights", isPaidOrComped: boolean): number {
  if (kind === "decision") {
    return isPaidOrComped
      ? Number(env.PAID_AI_DECIDE_QUOTA ?? "5000") || 5000
      : Number(env.TRIAL_AI_DECIDE_QUOTA ?? "500") || 500;
  }
  return isPaidOrComped
    ? Number(env.PAID_AI_INSIGHTS_QUOTA ?? "300") || 300
    : Number(env.TRIAL_AI_INSIGHTS_QUOTA ?? "30") || 30;
}

export type UpstreamFetch = (input: string, init: RequestInit) => Promise<Response>;

export function createCloudAiRouter(upstreamFetch: UpstreamFetch = fetch) {
  const router = new Hono<AppEnv>();

  const handleProxy = (kind: "decision" | "insights") => async (c: Context<AppEnv>) => {
    const auth = await authenticateVaultBearer(c);
    if (!auth) {
      return c.json({ error: "invalid or revoked vault token" }, 401);
    }

    const entitlement = computeEntitlement(auth.household);
    if (!entitlement.is_writable) {
      return c.json(
        {
          error: entitlement.read_only_reason ?? "Subscription required for Managed AI",
          code: entitlement.is_trial_expired ? "trial_expired" : "subscription_inactive",
        },
        402,
      );
    }

    const env = c.env ?? {};
    const upstreamUrl =
      kind === "decision"
        ? env.PLATFORM_AI_DECISION_URL?.trim()
        : env.PLATFORM_AI_INSIGHTS_URL?.trim();
    if (!upstreamUrl) {
      return c.json(
        { error: `Platform managed AI (${kind}) is not configured`, code: "ai_unconfigured" },
        503,
      );
    }

    const isPaidOrComped =
      auth.household.subscription_status === "active" ||
      auth.household.subscription_status === "comped";
    const limit = resolveQuota(env, kind, isPaidOrComped);
    const yearMonth = new Date().toISOString().slice(0, 7);

    const quotaResult = await c.get("store").tryIncrementAiUsage({
      householdId: auth.household.id,
      yearMonth,
      kind,
      limit,
    });
    if (!quotaResult.allowed) {
      return c.json(
        {
          error: `Monthly managed AI ${kind} quota reached (${limit}/${yearMonth}).`,
          code: "ai_quota_exceeded",
          limit,
          usage: quotaResult.usage,
        },
        429,
      );
    }

    await releaseStoreDb(c.get("store"));

    const bodyText = await c.req.text();
    const headers: Record<string, string> = {
      "Content-Type": c.req.header("content-type") || "application/json",
    };
    if (env.PLATFORM_AI_API_KEY?.trim()) {
      headers.Authorization = `Bearer ${env.PLATFORM_AI_API_KEY.trim()}`;
    }

    try {
      const upstreamResp = await upstreamFetch(upstreamUrl, {
        method: "POST",
        headers,
        body: bodyText,
      });
      const respBody = await upstreamResp.arrayBuffer();
      const respHeaders = new Headers();
      const ct = upstreamResp.headers.get("content-type");
      if (ct) respHeaders.set("Content-Type", ct);
      return new Response(respBody, {
        status: upstreamResp.status,
        headers: respHeaders,
      });
    } catch (err) {
      return c.json(
        {
          error: err instanceof Error ? err.message : "upstream AI provider unreachable",
          code: "ai_upstream_error",
        },
        502,
      );
    }
  };

  router.post("/decide", handleProxy("decision"));
  router.post("/insights", handleProxy("insights"));

  return router;
}
