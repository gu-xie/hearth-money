import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { setDemoAdapterMode } from "../contracts/api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SaaS Trial Banners & Superadmin Console", () => {
  afterEach(() => {
    setDemoAdapterMode(true);
    vi.restoreAllMocks();
    window.location.hash = "";
  });

  it("renders read-only expired trial banner with export links and hides Admin Console for regular users", async () => {
    setDemoAdapterMode(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u1",
              email: "alex@example.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            entitlement: {
              status: "trialing",
              plan_code: "beta_trial",
              is_writable: false,
              is_trial_expired: true,
              trial_ends_at: "2026-12-15T00:00:00Z",
              days_remaining: 0,
              read_only_reason: "Your 14-day free trial has ended.",
            },
          });
        }
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        if (url.endsWith("/accounts")) return jsonResponse([]);
        if (url.endsWith("/connections")) return jsonResponse([]);
        if (url.includes("/analytics/")) return jsonResponse([]);
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="dashboard" />);

    const banner = await screen.findByTestId("trial-expired-banner");
    expect(banner.textContent).toContain("Read-Only Mode");
    expect(screen.getByText("Export JSON")).toBeInTheDocument();
    expect(screen.getByText("Export CSV")).toBeInTheDocument();
    expect(screen.queryByText("Admin Console")).not.toBeInTheDocument();
  });

  it("shows Admin Console for superadmin and approves a waitlist entry", async () => {
    setDemoAdapterMode(false);
    let waitlistStatus: "pending" | "approved" = "pending";
    const invites: Array<{
      id: string;
      email: string;
      trial_days: number;
      comped: boolean;
      note: string;
      status: string;
      created_at: string;
      accepted_at: null;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/auth/status")) {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u-owner",
              email: "owner@hearthmoney.app",
              display_name: "Owner",
              role: "admin",
              platform_role: "superadmin",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            entitlement: {
              status: "comped",
              plan_code: "comped",
              is_writable: true,
              is_trial_expired: false,
              trial_ends_at: null,
              days_remaining: null,
              read_only_reason: null,
            },
          });
        }
        if (url.endsWith("/admin/waitlist")) {
          return jsonResponse([
            {
              id: "wl-1",
              email: "beta@example.com",
              name: "Beta User",
              note: "Monarch import",
              status: waitlistStatus,
              created_at: "2026-12-17T00:00:00Z",
              reviewed_at: null,
            },
          ]);
        }
        if (url.endsWith("/admin/waitlist/wl-1/approve") && method === "POST") {
          waitlistStatus = "approved";
          const invite = {
            id: "pinv-1",
            email: "beta@example.com",
            trial_days: 14,
            comped: false,
            note: "Monarch import",
            status: "pending",
            created_at: "2026-12-17T00:00:00Z",
            accepted_at: null,
          };
          invites.push(invite);
          return jsonResponse({
            waitlist: { id: "wl-1", email: "beta@example.com", status: "approved" },
            invite,
            invite_message:
              "You're invited to Hearth Money! Sign in with Google (beta@example.com) at https://hearthmoney.app",
          });
        }
        if (url.endsWith("/admin/invites")) return jsonResponse(invites);
        if (url.endsWith("/admin/households")) return jsonResponse([]);
        if (url.endsWith("/household/users")) return jsonResponse([]);
        if (url.includes("/transactions")) return jsonResponse([]);
        if (url.endsWith("/sandbox/status")) return jsonResponse({ has_sample_data: false });
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="admin" />);

    expect(await screen.findByText("Admin Console")).toBeInTheDocument();
    expect(await screen.findByText(/beta@example\.com/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(screen.getByText(/You're invited to Hearth Money!/)).toBeInTheDocument();
    });
  });

  it("invites household members by Google email without a password in SaaS mode and revokes pending invites", async () => {
    setDemoAdapterMode(false);
    const createdPayloads: Array<Record<string, unknown>> = [];
    const revokedIds: string[] = [];
    let pendingInvites: Array<{
      id: string;
      household_id: string;
      email: string;
      role: "admin" | "member";
      invited_by_user_id: string;
      status: "pending" | "accepted" | "revoked";
      expires_at: string;
      created_at: string;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
        const path = url.pathname;
        const method = init?.method ?? "GET";

        if (path === "/api/v1/auth/status") {
          return jsonResponse({
            edition: "saas",
            auth_mode: "google_oauth",
            setup_required: false,
            vault_locked: false,
            demo_mode: false,
            current_user: {
              id: "u-alex",
              email: "alex@gmail.com",
              display_name: "Alex",
              role: "admin",
              platform_role: "user",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            household: {
              id: "hh-1",
              name: "Alex's Household",
              storage_mode: "privacy_vault",
              plan_code: "beta_trial",
              subscription_status: "trialing",
              trial_ends_at: "2026-12-30T00:00:00Z",
              max_members: 4,
            },
            entitlement: {
              status: "trialing",
              plan_code: "beta_trial",
              is_writable: true,
              is_trial_expired: false,
              trial_ends_at: "2026-12-30T00:00:00Z",
              days_remaining: 12,
              read_only_reason: null,
            },
          });
        }
        if (path === "/api/v1/household/users") {
          return jsonResponse([
            {
              id: "u-alex",
              email: "alex@gmail.com",
              display_name: "Alex",
              role: "admin",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
          ]);
        }
        if (path === "/api/v1/household/invites" && method === "GET") {
          return jsonResponse({
            invites: pendingInvites,
            seats_used: 1 + pendingInvites.filter((i) => i.status === "pending").length,
            max_members: 4,
          });
        }
        if (path === "/api/v1/household/invites" && method === "POST") {
          const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          createdPayloads.push(payload);
          const invite = {
            id: "hinv-1",
            household_id: "hh-1",
            email: String(payload.email).toLowerCase(),
            role: (payload.role === "admin" ? "admin" : "member") as "admin" | "member",
            invited_by_user_id: "u-alex",
            status: "pending" as const,
            expires_at: "2027-01-01T00:00:00Z",
            created_at: "2026-12-18T00:00:00Z",
          };
          pendingInvites = [invite];
          return jsonResponse(
            {
              invite,
              invite_message: `Alex invited you to join "Alex's Household" on Hearth Money. Sign in with Google (${invite.email}) at https://hearthmoney.app`,
            },
            201,
          );
        }
        if (path === "/api/v1/household/invites/hinv-1" && method === "DELETE") {
          revokedIds.push("hinv-1");
          pendingInvites = [];
          return jsonResponse({ ok: true });
        }
        if (path === "/api/v1/vaults") {
          return jsonResponse({ connected: false, vaults: [] });
        }
        // Vault-proxied endpoints fail while offline; household members must still load.
        if (path === "/api/v1/ai/status" || path === "/api/v1/privacy/network-log") {
          return jsonResponse({ error: "Vault offline", code: "vault_offline" }, 503);
        }
        if (path === "/api/v1/sandbox/status") return jsonResponse({ has_sample_data: false });
        if (path.startsWith("/api/v1/transactions")) return jsonResponse([]);
        return jsonResponse({});
      }),
    );

    render(<App initialRoute="vault" />);

    // Switching from Vault tab to Household tab on the vault route must stick
    fireEvent.click(await screen.findByRole("tab", { name: /Household/i }));
    expect(await screen.findByText("alex@gmail.com")).toBeInTheDocument();
    expect(await screen.findByText("1 / 4 seats")).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Display Name")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Google Email"), {
      target: { value: "partner@gmail.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add Member/i }));

    await waitFor(() => {
      expect(createdPayloads).toHaveLength(1);
    });
    expect(createdPayloads[0]).toEqual({
      email: "partner@gmail.com",
      role: "member",
    });

    expect(
      await screen.findByText(/Sign in with Google \(partner@gmail\.com\)/),
    ).toBeInTheDocument();
    expect(await screen.findByText("2 / 4 seats")).toBeInTheDocument();
    expect(screen.getByText("Pending Google Invites (1)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
    await waitFor(() => {
      expect(revokedIds).toEqual(["hinv-1"]);
    });
    await waitFor(() => {
      expect(screen.queryByText("partner@gmail.com")).not.toBeInTheDocument();
    });
  });
});
