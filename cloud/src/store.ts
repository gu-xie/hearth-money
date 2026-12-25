import { normalizeEmail, randomHex } from "./crypto";
import { computeEntitlement } from "./entitlements";
import type {
  AdminHouseholdOverview,
  AiUsageRecord,
  CloudUser,
  DbExecutor,
  HouseholdInviteRecord,
  HouseholdMemberView,
  HouseholdRecord,
  HouseholdRole,
  PlanCode,
  PlatformInviteRecord,
  PlatformRole,
  SessionContext,
  StorageMode,
  SubscriptionStatus,
  VaultAuthContext,
  VaultOs,
  VaultRecord,
  WaitlistRequestRecord,
  WaitlistStatus,
} from "./types";

export class ExistingPrimaryVaultError extends Error {
  readonly existingDeviceName: string;
  constructor(existingDeviceName: string, customMessage?: string) {
    super(
      customMessage ??
        `A primary Privacy Vault (${existingDeviceName}) is already paired. Explicitly confirm replacement to revoke it.`,
    );
    this.name = "ExistingPrimaryVaultError";
    this.existingDeviceName = existingDeviceName;
  }
}

export class CloudVaultPairingForbiddenError extends Error {
  constructor() {
    super("Managed Cloud Vault households do not pair local Privacy Vault devices.");
    this.name = "CloudVaultPairingForbiddenError";
  }
}

export interface ControlPlaneStore {
  // Users & Sessions
  findUserByGoogleSub(sub: string): Promise<CloudUser | null>;
  findPrimaryMembershipForUser(
    userId: string,
  ): Promise<{ household: HouseholdRecord; role: HouseholdRole } | null>;
  updateUserLogin(userId: string, displayName: string, avatarUrl: string | null): Promise<CloudUser>;
  createUserWithNewHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    platformRole: PlatformRole;
    householdName: string;
    maxMembers: number;
    trialDays: number | null;
    comped: boolean;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }>;
  createUserInExistingHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    householdId: string;
    role: HouseholdRole;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }>;
  createSession(params: {
    userId: string;
    activeHouseholdId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<string>;
  findSessionByTokenHash(tokenHash: string, nowIso: string): Promise<SessionContext | null>;
  deleteSessionByTokenHash(tokenHash: string): Promise<void>;

  // Platform invites (whitelist)
  findPendingPlatformInviteByEmail(email: string): Promise<PlatformInviteRecord | null>;
  markPlatformInviteAccepted(inviteId: string): Promise<void>;
  createPlatformInvite(params: {
    email: string;
    invitedByUserId: string | null;
    trialDays: number;
    comped: boolean;
    note: string;
  }): Promise<PlatformInviteRecord>;

  // Household members & partner invites
  listHouseholdMembers(householdId: string): Promise<HouseholdMemberView[]>;
  countHouseholdSeatsUsed(householdId: string, nowIso: string): Promise<number>;
  findPendingHouseholdInviteByEmail(
    email: string,
    nowIso: string,
  ): Promise<HouseholdInviteRecord | null>;
  listHouseholdInvites(householdId: string): Promise<HouseholdInviteRecord[]>;
  createHouseholdInvite(params: {
    householdId: string;
    email: string;
    role: HouseholdRole;
    invitedByUserId: string;
    expiresAt: string;
  }): Promise<HouseholdInviteRecord>;
  revokeHouseholdInvite(householdId: string, inviteId: string): Promise<boolean>;
  markHouseholdInviteAccepted(inviteId: string): Promise<void>;

  // Waitlist
  upsertWaitlistRequest(params: {
    email: string;
    name: string;
    note: string;
  }): Promise<{ record: WaitlistRequestRecord; created: boolean }>;
  markWaitlistApprovedByEmail(email: string): Promise<void>;

  // Admin & Household Lifecycle
  listWaitlistRequests(): Promise<WaitlistRequestRecord[]>;
  updateWaitlistStatus(
    id: string,
    status: WaitlistStatus,
    reviewerUserId: string,
  ): Promise<WaitlistRequestRecord | null>;
  listPlatformInvites(): Promise<PlatformInviteRecord[]>;
  revokePlatformInvite(id: string): Promise<boolean>;
  listHouseholdsOverview(): Promise<AdminHouseholdOverview[]>;
  extendHouseholdTrial(householdId: string, addDays: number): Promise<HouseholdRecord | null>;
  setHouseholdComped(householdId: string, comped: boolean): Promise<HouseholdRecord | null>;
  setHouseholdStorageMode(householdId: string, mode: StorageMode): Promise<HouseholdRecord | null>;
  syncStripeSubscription(params: {
    householdId?: string | null;
    stripeCustomerId: string;
    stripeSubscriptionId: string | null;
    status: SubscriptionStatus;
    planCode?: PlanCode;
  }): Promise<HouseholdRecord | null>;
  softDeleteHousehold(householdId: string): Promise<boolean>;

  // Privacy Vault pairing & registry
  createPairingCode(params: {
    codeHash: string;
    tempSecretHash: string;
    deviceName: string;
    os: VaultOs;
    appVersion: string;
    expiresAt: string;
  }): Promise<string>;
  confirmPairingCode(params: {
    codeHash: string;
    householdId: string;
    userId: string;
    deviceNameOverride?: string;
    replacePrimary?: boolean;
    expectedPrimaryVaultId?: string;
    nowIso: string;
  }): Promise<VaultRecord | null>;
  pollAndConsumePairingCode(params: {
    tempSecretHash: string;
    newTokenHash: string;
    nowIso: string;
  }): Promise<
    | { status: "not_found" }
    | { status: "pending" }
    | { status: "claimed"; vault: VaultRecord }
  >;
  findActiveVaultByTokenHash(tokenHash: string): Promise<VaultAuthContext | null>;
  touchVaultLastSeen(vaultId: string, appVersion?: string): Promise<void>;
  listHouseholdVaults(householdId: string): Promise<VaultRecord[]>;
  findPrimaryVault(householdId: string): Promise<VaultRecord | null>;
  revokeVault(householdId: string, vaultId: string): Promise<boolean>;

  // Managed AI usage ledger
  tryIncrementAiUsage(params: {
    householdId: string;
    yearMonth: string;
    kind: "decision" | "insights";
    limit: number;
  }): Promise<{ allowed: boolean; usage: AiUsageRecord }>;
}

function makeId(prefix: string): string {
  return `${prefix}-${randomHex(12)}`;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

function mapUser(r: Record<string, unknown>): CloudUser {
  return {
    id: String(r.id),
    google_sub: String(r.google_sub),
    email: String(r.email),
    display_name: String(r.display_name),
    avatar_url: r.avatar_url == null ? null : String(r.avatar_url),
    platform_role: (r.platform_role === "superadmin" ? "superadmin" : "user") as PlatformRole,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    last_login_at: toIsoOrNull(r.last_login_at),
  };
}

function mapHousehold(r: Record<string, unknown>): HouseholdRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    storage_mode: r.storage_mode === "cloud_vault" ? "cloud_vault" : "privacy_vault",
    plan_code: String(r.plan_code) as HouseholdRecord["plan_code"],
    subscription_status: String(r.subscription_status) as HouseholdRecord["subscription_status"],
    trial_ends_at: toIsoOrNull(r.trial_ends_at),
    stripe_customer_id: r.stripe_customer_id == null ? null : String(r.stripe_customer_id),
    stripe_subscription_id:
      r.stripe_subscription_id == null ? null : String(r.stripe_subscription_id),
    max_members: Number(r.max_members),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    deleted_at: toIsoOrNull(r.deleted_at),
  };
}

function mapPlatformInvite(r: Record<string, unknown>): PlatformInviteRecord {
  return {
    id: String(r.id),
    email: String(r.email),
    invited_by_user_id: r.invited_by_user_id == null ? null : String(r.invited_by_user_id),
    trial_days: Number(r.trial_days),
    comped: Boolean(r.comped),
    note: String(r.note ?? ""),
    status: String(r.status) as PlatformInviteRecord["status"],
    created_at: toIso(r.created_at),
    accepted_at: toIsoOrNull(r.accepted_at),
  };
}

function mapHouseholdInvite(r: Record<string, unknown>): HouseholdInviteRecord {
  return {
    id: String(r.id),
    household_id: String(r.household_id),
    email: String(r.email),
    role: r.role === "admin" ? "admin" : "member",
    invited_by_user_id: String(r.invited_by_user_id),
    status: String(r.status) as HouseholdInviteRecord["status"],
    expires_at: toIso(r.expires_at),
    created_at: toIso(r.created_at),
  };
}

function mapWaitlist(r: Record<string, unknown>): WaitlistRequestRecord {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name ?? ""),
    note: String(r.note ?? ""),
    status: String(r.status) as WaitlistRequestRecord["status"],
    created_at: toIso(r.created_at),
    reviewed_at: toIsoOrNull(r.reviewed_at),
    reviewed_by_user_id: r.reviewed_by_user_id == null ? null : String(r.reviewed_by_user_id),
  };
}

function mapVault(r: Record<string, unknown>): VaultRecord {
  const osRaw = String(r.os);
  const os: VaultOs = osRaw === "windows" ? "windows" : osRaw === "linux" ? "linux" : "macos";
  return {
    id: String(r.id),
    household_id: String(r.household_id),
    device_name: String(r.device_name),
    os,
    app_version: String(r.app_version ?? ""),
    is_primary: Boolean(r.is_primary),
    last_seen_at: toIsoOrNull(r.last_seen_at),
    revoked_at: toIsoOrNull(r.revoked_at),
    created_at: toIso(r.created_at),
  };
}

export class PostgresControlPlaneStore implements ControlPlaneStore {
  constructor(private readonly db: DbExecutor) {}

  async findUserByGoogleSub(sub: string): Promise<CloudUser | null> {
    const res = await this.db.query("SELECT * FROM users WHERE google_sub = $1", [sub]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async findPrimaryMembershipForUser(
    userId: string,
  ): Promise<{ household: HouseholdRecord; role: HouseholdRole } | null> {
    const res = await this.db.query(
      `SELECT h.*, hm.role AS member_role
       FROM household_members hm
       JOIN households h ON h.id = hm.household_id
       WHERE hm.user_id = $1 AND h.deleted_at IS NULL
       ORDER BY hm.joined_at ASC
       LIMIT 1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      household: mapHousehold(row),
      role: row.member_role === "admin" ? "admin" : "member",
    };
  }

  async updateUserLogin(
    userId: string,
    displayName: string,
    avatarUrl: string | null,
  ): Promise<CloudUser> {
    const res = await this.db.query(
      `UPDATE users
       SET display_name = $2, avatar_url = $3, last_login_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [userId, displayName, avatarUrl],
    );
    return mapUser(res.rows[0]);
  }

  async createUserWithNewHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    platformRole: PlatformRole;
    householdName: string;
    maxMembers: number;
    trialDays: number | null;
    comped: boolean;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }> {
    const userId = makeId("user");
    const householdId = makeId("hh");
    const email = normalizeEmail(params.email);
    const planCode = params.comped ? "comped" : "beta_trial";
    const status = params.comped ? "comped" : "trialing";
    const trialEndsAt =
      params.comped || params.trialDays === null
        ? null
        : new Date(Date.now() + params.trialDays * 86_400_000).toISOString();

    await this.db.query("BEGIN");
    try {
      const userRes = await this.db.query(
        `INSERT INTO users (id, google_sub, email, display_name, avatar_url, platform_role, last_login_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         RETURNING *`,
        [
          userId,
          params.googleSub,
          email,
          params.displayName,
          params.avatarUrl,
          params.platformRole,
        ],
      );
      const hhRes = await this.db.query(
        `INSERT INTO households (id, name, storage_mode, plan_code, subscription_status, trial_ends_at, max_members)
         VALUES ($1, $2, 'privacy_vault', $3, $4, $5, $6)
         RETURNING *`,
        [householdId, params.householdName, planCode, status, trialEndsAt, params.maxMembers],
      );
      await this.db.query(
        `INSERT INTO household_members (household_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [householdId, userId],
      );
      await this.db.query("COMMIT");
      return {
        user: mapUser(userRes.rows[0]),
        household: mapHousehold(hhRes.rows[0]),
        role: "admin",
      };
    } catch (err) {
      await this.db.query("ROLLBACK");
      throw err;
    }
  }

  async createUserInExistingHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    householdId: string;
    role: HouseholdRole;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }> {
    const userId = makeId("user");
    const email = normalizeEmail(params.email);

    await this.db.query("BEGIN");
    try {
      const userRes = await this.db.query(
        `INSERT INTO users (id, google_sub, email, display_name, avatar_url, platform_role, last_login_at)
         VALUES ($1, $2, $3, $4, $5, 'user', NOW())
         RETURNING *`,
        [userId, params.googleSub, email, params.displayName, params.avatarUrl],
      );
      await this.db.query(
        `INSERT INTO household_members (household_id, user_id, role)
         VALUES ($1, $2, $3)`,
        [params.householdId, userId, params.role],
      );
      const hhRes = await this.db.query(
        `SELECT * FROM households WHERE id = $1 AND deleted_at IS NULL`,
        [params.householdId],
      );
      if (!hhRes.rows[0]) {
        throw new Error("Target household not found");
      }
      await this.db.query("COMMIT");
      return {
        user: mapUser(userRes.rows[0]),
        household: mapHousehold(hhRes.rows[0]),
        role: params.role,
      };
    } catch (err) {
      await this.db.query("ROLLBACK");
      throw err;
    }
  }

  async createSession(params: {
    userId: string;
    activeHouseholdId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<string> {
    const id = makeId("sess");
    await this.db.query(
      `INSERT INTO sessions (id, user_id, active_household_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, params.userId, params.activeHouseholdId, params.tokenHash, params.expiresAt],
    );
    return id;
  }

  async findSessionByTokenHash(tokenHash: string, nowIso: string): Promise<SessionContext | null> {
    const res = await this.db.query(
      `SELECT
         s.id AS session_id,
         s.expires_at AS session_expires_at,
         u.id AS u_id, u.google_sub AS u_google_sub, u.email AS u_email,
         u.display_name AS u_display_name, u.avatar_url AS u_avatar_url,
         u.platform_role AS u_platform_role, u.created_at AS u_created_at,
         u.updated_at AS u_updated_at, u.last_login_at AS u_last_login_at,
         h.id AS h_id, h.name AS h_name, h.storage_mode AS h_storage_mode,
         h.plan_code AS h_plan_code, h.subscription_status AS h_subscription_status,
         h.trial_ends_at AS h_trial_ends_at, h.stripe_customer_id AS h_stripe_customer_id,
         h.stripe_subscription_id AS h_stripe_subscription_id, h.max_members AS h_max_members,
         h.created_at AS h_created_at, h.updated_at AS h_updated_at, h.deleted_at AS h_deleted_at,
         hm.role AS member_role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN households h ON h.id = s.active_household_id AND h.deleted_at IS NULL
       JOIN household_members hm ON hm.household_id = h.id AND hm.user_id = u.id
       WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [tokenHash, nowIso],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      session_id: String(r.session_id),
      expires_at: toIso(r.session_expires_at),
      user: mapUser({
        id: r.u_id,
        google_sub: r.u_google_sub,
        email: r.u_email,
        display_name: r.u_display_name,
        avatar_url: r.u_avatar_url,
        platform_role: r.u_platform_role,
        created_at: r.u_created_at,
        updated_at: r.u_updated_at,
        last_login_at: r.u_last_login_at,
      }),
      household: mapHousehold({
        id: r.h_id,
        name: r.h_name,
        storage_mode: r.h_storage_mode,
        plan_code: r.h_plan_code,
        subscription_status: r.h_subscription_status,
        trial_ends_at: r.h_trial_ends_at,
        stripe_customer_id: r.h_stripe_customer_id,
        stripe_subscription_id: r.h_stripe_subscription_id,
        max_members: r.h_max_members,
        created_at: r.h_created_at,
        updated_at: r.h_updated_at,
        deleted_at: r.h_deleted_at,
      }),
      household_role: r.member_role === "admin" ? "admin" : "member",
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    await this.db.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  }

  async findPendingPlatformInviteByEmail(email: string): Promise<PlatformInviteRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM platform_invites WHERE email = $1 AND status = 'pending'`,
      [normalizeEmail(email)],
    );
    return res.rows[0] ? mapPlatformInvite(res.rows[0]) : null;
  }

  async markPlatformInviteAccepted(inviteId: string): Promise<void> {
    await this.db.query(
      `UPDATE platform_invites SET status = 'accepted', accepted_at = NOW() WHERE id = $1`,
      [inviteId],
    );
  }

  async createPlatformInvite(params: {
    email: string;
    invitedByUserId: string | null;
    trialDays: number;
    comped: boolean;
    note: string;
  }): Promise<PlatformInviteRecord> {
    const id = makeId("pinv");
    const res = await this.db.query(
      `INSERT INTO platform_invites (id, email, invited_by_user_id, trial_days, comped, note, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       ON CONFLICT (email) DO UPDATE SET
         invited_by_user_id = EXCLUDED.invited_by_user_id,
         trial_days = EXCLUDED.trial_days,
         comped = EXCLUDED.comped,
         note = EXCLUDED.note,
         status = 'pending',
         accepted_at = NULL
       RETURNING *`,
      [
        id,
        normalizeEmail(params.email),
        params.invitedByUserId,
        params.trialDays,
        params.comped,
        params.note,
      ],
    );
    return mapPlatformInvite(res.rows[0]);
  }

  async listHouseholdMembers(householdId: string): Promise<HouseholdMemberView[]> {
    const res = await this.db.query(
      `SELECT u.id AS user_id, u.email, u.display_name, u.avatar_url, hm.role, hm.joined_at
       FROM household_members hm
       JOIN users u ON u.id = hm.user_id
       WHERE hm.household_id = $1
       ORDER BY hm.joined_at ASC`,
      [householdId],
    );
    return res.rows.map((r) => ({
      user_id: String(r.user_id),
      email: String(r.email),
      display_name: String(r.display_name),
      avatar_url: r.avatar_url == null ? null : String(r.avatar_url),
      role: r.role === "admin" ? "admin" : "member",
      joined_at: toIso(r.joined_at),
    }));
  }

  async countHouseholdSeatsUsed(householdId: string, nowIso: string): Promise<number> {
    const res = await this.db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM household_members WHERE household_id = $1) +
         (SELECT COUNT(*)::int FROM household_invites
          WHERE household_id = $1 AND status = 'pending' AND expires_at > $2) AS total`,
      [householdId, nowIso],
    );
    return Number(res.rows[0]?.total ?? 0);
  }

  async findPendingHouseholdInviteByEmail(
    email: string,
    nowIso: string,
  ): Promise<HouseholdInviteRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM household_invites
       WHERE email = $1 AND status = 'pending' AND expires_at > $2
       ORDER BY created_at ASC
       LIMIT 1`,
      [normalizeEmail(email), nowIso],
    );
    return res.rows[0] ? mapHouseholdInvite(res.rows[0]) : null;
  }

  async listHouseholdInvites(householdId: string): Promise<HouseholdInviteRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM household_invites WHERE household_id = $1 ORDER BY created_at DESC`,
      [householdId],
    );
    return res.rows.map(mapHouseholdInvite);
  }

  async createHouseholdInvite(params: {
    householdId: string;
    email: string;
    role: HouseholdRole;
    invitedByUserId: string;
    expiresAt: string;
  }): Promise<HouseholdInviteRecord> {
    const id = makeId("hinv");
    const res = await this.db.query(
      `INSERT INTO household_invites (id, household_id, email, role, invited_by_user_id, expires_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       RETURNING *`,
      [
        id,
        params.householdId,
        normalizeEmail(params.email),
        params.role,
        params.invitedByUserId,
        params.expiresAt,
      ],
    );
    return mapHouseholdInvite(res.rows[0]);
  }

  async revokeHouseholdInvite(householdId: string, inviteId: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE household_invites
       SET status = 'revoked'
       WHERE id = $1 AND household_id = $2 AND status = 'pending'`,
      [inviteId, householdId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markHouseholdInviteAccepted(inviteId: string): Promise<void> {
    await this.db.query(`UPDATE household_invites SET status = 'accepted' WHERE id = $1`, [
      inviteId,
    ]);
  }

  async upsertWaitlistRequest(params: {
    email: string;
    name: string;
    note: string;
  }): Promise<{ record: WaitlistRequestRecord; created: boolean }> {
    const email = normalizeEmail(params.email);
    const id = makeId("wl");
    const res = await this.db.query(
      `INSERT INTO waitlist_requests (id, email, name, note, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (email) DO UPDATE
         SET name = COALESCE(NULLIF(EXCLUDED.name, ''), waitlist_requests.name),
             note = COALESCE(NULLIF(EXCLUDED.note, ''), waitlist_requests.note)
       RETURNING id, email, name, note, status, created_at, reviewed_at, reviewed_by_user_id,
                 (xmax = 0) AS created`,
      [id, email, params.name.trim(), params.note.trim()],
    );
    const row = res.rows[0];
    return { record: mapWaitlist(row), created: Boolean(row.created) };
  }

  async markWaitlistApprovedByEmail(email: string): Promise<void> {
    await this.db.query(
      `UPDATE waitlist_requests
       SET status = 'approved', reviewed_at = NOW()
       WHERE email = $1 AND status = 'pending'`,
      [normalizeEmail(email)],
    );
  }

  async listWaitlistRequests(): Promise<WaitlistRequestRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM waitlist_requests ORDER BY
         CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
         created_at DESC`,
    );
    return res.rows.map(mapWaitlist);
  }

  async updateWaitlistStatus(
    id: string,
    status: WaitlistStatus,
    reviewerUserId: string,
  ): Promise<WaitlistRequestRecord | null> {
    const res = await this.db.query(
      `UPDATE waitlist_requests
       SET status = $2, reviewed_at = NOW(), reviewed_by_user_id = $3
       WHERE id = $1
       RETURNING *`,
      [id, status, reviewerUserId],
    );
    return res.rows[0] ? mapWaitlist(res.rows[0]) : null;
  }

  async listPlatformInvites(): Promise<PlatformInviteRecord[]> {
    const res = await this.db.query(
      `SELECT * FROM platform_invites ORDER BY created_at DESC`,
    );
    return res.rows.map(mapPlatformInvite);
  }

  async revokePlatformInvite(id: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE platform_invites SET status = 'revoked' WHERE id = $1 AND status = 'pending'`,
      [id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listHouseholdsOverview(): Promise<AdminHouseholdOverview[]> {
    const yearMonth = new Date().toISOString().slice(0, 7);
    const res = await this.db.query(
      `SELECT
         h.id, h.name, h.storage_mode, h.plan_code, h.subscription_status,
         h.trial_ends_at, h.stripe_customer_id, h.stripe_subscription_id,
         h.max_members, h.created_at, h.updated_at, h.deleted_at,
         COALESCE(hm.member_count, 0) AS member_count,
         COALESCE(vc.vault_count, 0) AS vault_count,
         pv.device_name AS primary_vault_device_name,
         pv.last_seen_at AS primary_vault_last_seen_at,
         COALESCE(ai.decision_calls, 0) AS ai_decision_calls_month,
         COALESCE(ai.insights_calls, 0) AS ai_insights_calls_month
       FROM households h
       LEFT JOIN (
         SELECT household_id, COUNT(*)::int AS member_count
         FROM household_members
         GROUP BY household_id
       ) hm ON hm.household_id = h.id
       LEFT JOIN (
         SELECT household_id, COUNT(*)::int AS vault_count
         FROM vaults
         WHERE revoked_at IS NULL
         GROUP BY household_id
       ) vc ON vc.household_id = h.id
       LEFT JOIN vaults pv
         ON pv.household_id = h.id AND pv.is_primary = TRUE AND pv.revoked_at IS NULL
       LEFT JOIN ai_usage_monthly ai
         ON ai.household_id = h.id AND ai.year_month = $1
       WHERE h.deleted_at IS NULL AND CLOCK_TIMESTAMP() IS NOT NULL
       ORDER BY h.created_at DESC`,
      [yearMonth],
    );
    return res.rows.map((r) => {
      const household = mapHousehold(r);
      return {
        household,
        entitlement: computeEntitlement(household),
        member_count: Number(r.member_count ?? 0),
        vault_count: Number(r.vault_count ?? 0),
        primary_vault_device_name:
          r.primary_vault_device_name == null ? null : String(r.primary_vault_device_name),
        primary_vault_last_seen_at: toIsoOrNull(r.primary_vault_last_seen_at),
        ai_decision_calls_month: Number(r.ai_decision_calls_month ?? 0),
        ai_insights_calls_month: Number(r.ai_insights_calls_month ?? 0),
      };
    });
  }

  async extendHouseholdTrial(householdId: string, addDays: number): Promise<HouseholdRecord | null> {
    const res = await this.db.query(
      `UPDATE households
       SET subscription_status = CASE
             WHEN subscription_status IN ('comped', 'active') THEN subscription_status
             ELSE 'trialing'
           END,
           trial_ends_at = GREATEST(COALESCE(trial_ends_at, NOW()), NOW()) + ($2 || ' days')::interval,
           updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [householdId, String(addDays)],
    );
    return res.rows[0] ? mapHousehold(res.rows[0]) : null;
  }

  async setHouseholdComped(householdId: string, comped: boolean): Promise<HouseholdRecord | null> {
    const res = await this.db.query(
      `UPDATE households
       SET subscription_status = CASE WHEN $2 THEN 'comped' ELSE 'trialing' END,
           plan_code = CASE WHEN $2 THEN 'comped' ELSE 'beta_trial' END,
           trial_ends_at = CASE
             WHEN $2 THEN NULL
             ELSE GREATEST(COALESCE(trial_ends_at, NOW()), NOW() + interval '14 days')
           END,
           updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [householdId, comped],
    );
    return res.rows[0] ? mapHousehold(res.rows[0]) : null;
  }

  async setHouseholdStorageMode(
    householdId: string,
    mode: StorageMode,
  ): Promise<HouseholdRecord | null> {
    const res = await this.db.query(
      `UPDATE households SET storage_mode = $2, updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      [householdId, mode],
    );
    return res.rows[0] ? mapHousehold(res.rows[0]) : null;
  }

  async syncStripeSubscription(params: {
    householdId?: string | null;
    stripeCustomerId: string;
    stripeSubscriptionId: string | null;
    status: SubscriptionStatus;
    planCode?: PlanCode;
  }): Promise<HouseholdRecord | null> {
    const res = await this.db.query(
      `UPDATE households
       SET stripe_customer_id = $2,
           stripe_subscription_id = COALESCE($3, stripe_subscription_id),
           subscription_status = CASE WHEN subscription_status = 'comped' THEN 'comped' ELSE $4 END,
           plan_code = CASE
             WHEN subscription_status = 'comped' THEN 'comped'
             ELSE COALESCE($5, plan_code)
           END,
           updated_at = NOW()
       WHERE deleted_at IS NULL
         AND (id = $1 OR stripe_customer_id = $2)
       RETURNING *`,
      [
        params.householdId ?? "",
        params.stripeCustomerId,
        params.stripeSubscriptionId,
        params.status,
        params.planCode ?? null,
      ],
    );
    return res.rows[0] ? mapHousehold(res.rows[0]) : null;
  }

  async softDeleteHousehold(householdId: string): Promise<boolean> {
    await this.db.query("BEGIN");
    try {
      const res = await this.db.query(
        `UPDATE households SET deleted_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL`,
        [householdId],
      );
      if ((res.rowCount ?? 0) === 0) {
        await this.db.query("ROLLBACK");
        return false;
      }
      await this.db.query(`UPDATE vaults SET revoked_at = NOW() WHERE household_id = $1`, [
        householdId,
      ]);
      await this.db.query(`DELETE FROM sessions WHERE active_household_id = $1`, [householdId]);
      await this.db.query(
        `UPDATE household_invites SET status = 'revoked' WHERE household_id = $1 AND status = 'pending'`,
        [householdId],
      );
      await this.db.query("COMMIT");
      return true;
    } catch (err) {
      await this.db.query("ROLLBACK");
      throw err;
    }
  }

  async createPairingCode(params: {
    codeHash: string;
    tempSecretHash: string;
    deviceName: string;
    os: VaultOs;
    appVersion: string;
    expiresAt: string;
  }): Promise<string> {
    const id = makeId("pair");
    await this.db.query(
      `INSERT INTO vault_pairing_codes (id, code_hash, device_name, os, app_version, temp_secret_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        params.codeHash,
        params.deviceName,
        params.os,
        params.appVersion,
        params.tempSecretHash,
        params.expiresAt,
      ],
    );
    return id;
  }

  async confirmPairingCode(params: {
    codeHash: string;
    householdId: string;
    userId: string;
    deviceNameOverride?: string;
    replacePrimary?: boolean;
    expectedPrimaryVaultId?: string;
    nowIso: string;
  }): Promise<VaultRecord | null> {
    await this.db.query("BEGIN");
    try {
      // H97: Lock the household row first to serialize concurrent pairing confirmations
      // under READ COMMITTED isolation AND verify live storage_mode atomically.
      const hhRes = await this.db.query(
        `SELECT storage_mode FROM households WHERE id = $1 FOR UPDATE`,
        [params.householdId],
      );
      const hhRow = hhRes.rows[0];
      if (!hhRow) {
        await this.db.query("ROLLBACK");
        return null;
      }
      if (String(hhRow.storage_mode) === "cloud_vault") {
        await this.db.query("ROLLBACK");
        throw new CloudVaultPairingForbiddenError();
      }

      const codeRes = await this.db.query(
        `SELECT * FROM vault_pairing_codes
         WHERE code_hash = $1 AND expires_at > $2 AND issued_vault_id IS NULL
         FOR UPDATE`,
        [params.codeHash, params.nowIso],
      );
      const codeRow = codeRes.rows[0];
      if (!codeRow) {
        await this.db.query("ROLLBACK");
        return null;
      }

      const existingPrimaryRes = await this.db.query(
        `SELECT id, device_name FROM vaults
         WHERE household_id = $1 AND is_primary = TRUE AND revoked_at IS NULL
         FOR UPDATE`,
        [params.householdId],
      );
      if (existingPrimaryRes.rows.length > 0) {
        const existingId = String(existingPrimaryRes.rows[0].id);
        const existingName = String(existingPrimaryRes.rows[0].device_name ?? "Primary Vault");
        if (!params.replacePrimary) {
          await this.db.query("ROLLBACK");
          throw new ExistingPrimaryVaultError(existingName);
        }
        // H107: Replacement MUST match the exact primary vault ID reviewed by the administrator
        // so concurrent replacement tabs can never silently revoke a newly paired vault.
        if (!params.expectedPrimaryVaultId || params.expectedPrimaryVaultId !== existingId) {
          await this.db.query("ROLLBACK");
          throw new ExistingPrimaryVaultError(
            existingName,
            `The active primary Privacy Vault changed (${existingName}) before confirmation. Refresh and confirm replacement again.`,
          );
        }
      } else if (params.expectedPrimaryVaultId) {
        await this.db.query("ROLLBACK");
        throw new ExistingPrimaryVaultError(
          "",
          "The previously paired Privacy Vault is no longer active. Refresh and confirm pairing again.",
        );
      }

      // Revoke any previous active primary vault for this household.
      if (existingPrimaryRes.rows.length > 0) {
        await this.db.query(
          `UPDATE vaults SET revoked_at = NOW(), is_primary = FALSE
           WHERE household_id = $1 AND is_primary = TRUE AND revoked_at IS NULL`,
          [params.householdId],
        );
      }

      const vaultId = makeId("vault");
      const deviceName = params.deviceNameOverride?.trim() || String(codeRow.device_name);
      // Placeholder hash prevents authentication until the vault consumes the pairing code once.
      const pendingHash = `pending:${vaultId}`;
      const vaultRes = await this.db.query(
        `INSERT INTO vaults (id, household_id, device_name, os, app_version, token_hash, is_primary)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)
         RETURNING *`,
        [
          vaultId,
          params.householdId,
          deviceName,
          String(codeRow.os),
          String(codeRow.app_version ?? ""),
          pendingHash,
        ],
      );

      await this.db.query(
        `UPDATE vault_pairing_codes
         SET claimed_household_id = $2, claimed_by_user_id = $3, issued_vault_id = $4
         WHERE id = $1`,
        [String(codeRow.id), params.householdId, params.userId, vaultId],
      );

      await this.db.query("COMMIT");
      return mapVault(vaultRes.rows[0]);
    } catch (err) {
      await this.db.query("ROLLBACK");
      throw err;
    }
  }

  async pollAndConsumePairingCode(params: {
    tempSecretHash: string;
    newTokenHash: string;
    nowIso: string;
  }): Promise<
    | { status: "not_found" }
    | { status: "pending" }
    | { status: "claimed"; vault: VaultRecord }
  > {
    // Fast-path read avoids BEGIN/FOR UPDATE/COMMIT on the hundreds of pending
    // polls before the user confirms in the browser. CLOCK_TIMESTAMP() ensures
    // Cloudflare Hyperdrive never serves a stale cached pending status.
    const probe = await this.db.query(
      `SELECT id, issued_vault_id FROM vault_pairing_codes
       WHERE temp_secret_hash = $1 AND expires_at > $2
         AND CLOCK_TIMESTAMP() IS NOT NULL`,
      [params.tempSecretHash, params.nowIso],
    );
    const probeRow = probe.rows[0];
    if (!probeRow) {
      return { status: "not_found" };
    }
    if (!probeRow.issued_vault_id) {
      return { status: "pending" };
    }

    await this.db.query("BEGIN");
    try {
      const res = await this.db.query(
        `SELECT id, issued_vault_id FROM vault_pairing_codes
         WHERE temp_secret_hash = $1 AND expires_at > $2
         FOR UPDATE`,
        [params.tempSecretHash, params.nowIso],
      );
      const row = res.rows[0];
      if (!row) {
        await this.db.query("ROLLBACK");
        return { status: "not_found" };
      }
      if (!row.issued_vault_id) {
        await this.db.query("COMMIT");
        return { status: "pending" };
      }

      const vaultId = String(row.issued_vault_id);
      const vaultRes = await this.db.query(
        `UPDATE vaults
         SET token_hash = $2, last_seen_at = NOW()
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING id, household_id, device_name, os, app_version, is_primary,
                   last_seen_at, revoked_at, created_at`,
        [vaultId, params.newTokenHash],
      );
      await this.db.query(`DELETE FROM vault_pairing_codes WHERE id = $1`, [String(row.id)]);
      await this.db.query("COMMIT");
      if (!vaultRes.rows[0]) {
        return { status: "not_found" };
      }
      return { status: "claimed", vault: mapVault(vaultRes.rows[0]) };
    } catch (err) {
      await this.db.query("ROLLBACK");
      throw err;
    }
  }

  async findActiveVaultByTokenHash(tokenHash: string): Promise<VaultAuthContext | null> {
    const res = await this.db.query(
      `SELECT
         v.id AS v_id, v.household_id AS v_household_id, v.device_name AS v_device_name,
         v.os AS v_os, v.app_version AS v_app_version, v.is_primary AS v_is_primary,
         v.last_seen_at AS v_last_seen_at, v.revoked_at AS v_revoked_at, v.created_at AS v_created_at,
         h.id AS h_id, h.name AS h_name, h.storage_mode AS h_storage_mode,
         h.plan_code AS h_plan_code, h.subscription_status AS h_subscription_status,
         h.trial_ends_at AS h_trial_ends_at, h.stripe_customer_id AS h_stripe_customer_id,
         h.stripe_subscription_id AS h_stripe_subscription_id, h.max_members AS h_max_members,
         h.created_at AS h_created_at, h.updated_at AS h_updated_at, h.deleted_at AS h_deleted_at
       FROM vaults v
       JOIN households h ON h.id = v.household_id AND h.deleted_at IS NULL
       WHERE v.token_hash = $1 AND v.revoked_at IS NULL AND v.token_hash NOT LIKE 'pending:%'
         AND CLOCK_TIMESTAMP() IS NOT NULL`,
      [tokenHash],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      vault: mapVault({
        id: r.v_id,
        household_id: r.v_household_id,
        device_name: r.v_device_name,
        os: r.v_os,
        app_version: r.v_app_version,
        is_primary: r.v_is_primary,
        last_seen_at: r.v_last_seen_at,
        revoked_at: r.v_revoked_at,
        created_at: r.v_created_at,
      }),
      household: mapHousehold({
        id: r.h_id,
        name: r.h_name,
        storage_mode: r.h_storage_mode,
        plan_code: r.h_plan_code,
        subscription_status: r.h_subscription_status,
        trial_ends_at: r.h_trial_ends_at,
        stripe_customer_id: r.h_stripe_customer_id,
        stripe_subscription_id: r.h_stripe_subscription_id,
        max_members: r.h_max_members,
        created_at: r.h_created_at,
        updated_at: r.h_updated_at,
        deleted_at: r.h_deleted_at,
      }),
    };
  }

  async touchVaultLastSeen(vaultId: string, appVersion?: string): Promise<void> {
    const cleaned = appVersion?.trim().slice(0, 32);
    if (cleaned) {
      await this.db.query(
        `UPDATE vaults SET last_seen_at = NOW(), app_version = $2 WHERE id = $1`,
        [vaultId, cleaned],
      );
    } else {
      await this.db.query(`UPDATE vaults SET last_seen_at = NOW() WHERE id = $1`, [vaultId]);
    }
  }

  async listHouseholdVaults(householdId: string): Promise<VaultRecord[]> {
    // CLOCK_TIMESTAMP() is volatile in PostgreSQL, ensuring Cloudflare Hyperdrive
    // never serves a stale cached vault list right after pairing or revoking.
    const res = await this.db.query(
      `SELECT id, household_id, device_name, os, app_version, is_primary,
              last_seen_at, revoked_at, created_at
       FROM vaults
       WHERE household_id = $1 AND CLOCK_TIMESTAMP() IS NOT NULL
       ORDER BY created_at DESC`,
      [householdId],
    );
    return res.rows.map(mapVault);
  }

  async findPrimaryVault(householdId: string): Promise<VaultRecord | null> {
    const res = await this.db.query(
      `SELECT id, household_id, device_name, os, app_version, is_primary,
              last_seen_at, revoked_at, created_at
       FROM vaults
       WHERE household_id = $1 AND is_primary = TRUE AND revoked_at IS NULL
         AND CLOCK_TIMESTAMP() IS NOT NULL
       LIMIT 1`,
      [householdId],
    );
    return res.rows[0] ? mapVault(res.rows[0]) : null;
  }

  async revokeVault(householdId: string, vaultId: string): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE vaults SET revoked_at = NOW(), is_primary = FALSE
       WHERE id = $1 AND household_id = $2 AND revoked_at IS NULL`,
      [vaultId, householdId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async tryIncrementAiUsage(params: {
    householdId: string;
    yearMonth: string;
    kind: "decision" | "insights";
    limit: number;
  }): Promise<{ allowed: boolean; usage: AiUsageRecord }> {
    const col = params.kind === "decision" ? "decision_calls" : "insights_calls";
    if (params.limit > 0) {
      const initDecision = params.kind === "decision" ? 1 : 0;
      const initInsights = params.kind === "insights" ? 1 : 0;
      const upserted = await this.db.query(
        `INSERT INTO ai_usage_monthly (household_id, year_month, decision_calls, insights_calls)
         VALUES ($1, $2, $4, $5)
         ON CONFLICT (household_id, year_month) DO UPDATE
           SET ${col} = ai_usage_monthly.${col} + 1, updated_at = NOW()
           WHERE ai_usage_monthly.${col} < $3
         RETURNING household_id, year_month, decision_calls, insights_calls`,
        [params.householdId, params.yearMonth, params.limit, initDecision, initInsights],
      );
      if (upserted.rows[0]) {
        const r = upserted.rows[0];
        return {
          allowed: true,
          usage: {
            household_id: String(r.household_id),
            year_month: String(r.year_month),
            decision_calls: Number(r.decision_calls),
            insights_calls: Number(r.insights_calls),
          },
        };
      }
    }
    const current = await this.db.query(
      `SELECT household_id, year_month, decision_calls, insights_calls
       FROM ai_usage_monthly WHERE household_id = $1 AND year_month = $2`,
      [params.householdId, params.yearMonth],
    );
    const r = current.rows[0];
    return {
      allowed: false,
      usage: {
        household_id: params.householdId,
        year_month: params.yearMonth,
        decision_calls: Number(r?.decision_calls ?? 0),
        insights_calls: Number(r?.insights_calls ?? 0),
      },
    };
  }
}

/**
 * Complete in-memory `ControlPlaneStore` used by deterministic Vitest suites.
 */
export class InMemoryControlPlaneStore implements ControlPlaneStore {
  readonly users = new Map<string, CloudUser>();
  readonly households = new Map<string, HouseholdRecord>();
  readonly memberships: Array<{
    household_id: string;
    user_id: string;
    role: HouseholdRole;
    joined_at: string;
  }> = [];
  readonly platformInvites = new Map<string, PlatformInviteRecord>();
  readonly householdInvites = new Map<string, HouseholdInviteRecord>();
  readonly waitlist = new Map<string, WaitlistRequestRecord>();
  readonly sessions = new Map<
    string,
    { id: string; user_id: string; active_household_id: string; token_hash: string; expires_at: string }
  >();
  readonly vaults = new Map<string, VaultRecord & { token_hash: string }>();
  readonly pairingCodes = new Map<
    string,
    {
      id: string;
      code_hash: string;
      temp_secret_hash: string;
      device_name: string;
      os: VaultOs;
      app_version: string;
      expires_at: string;
      issued_vault_id: string | null;
    }
  >();
  readonly aiUsage = new Map<string, AiUsageRecord>();

  async findUserByGoogleSub(sub: string): Promise<CloudUser | null> {
    for (const u of this.users.values()) {
      if (u.google_sub === sub) return { ...u };
    }
    return null;
  }

  async findPrimaryMembershipForUser(
    userId: string,
  ): Promise<{ household: HouseholdRecord; role: HouseholdRole } | null> {
    const match = this.memberships.find((m) => {
      if (m.user_id !== userId) return false;
      const hh = this.households.get(m.household_id);
      return Boolean(hh && !hh.deleted_at);
    });
    if (!match) return null;
    const hh = this.households.get(match.household_id)!;
    return { household: { ...hh }, role: match.role };
  }

  async updateUserLogin(
    userId: string,
    displayName: string,
    avatarUrl: string | null,
  ): Promise<CloudUser> {
    const u = this.users.get(userId);
    if (!u) throw new Error("User not found");
    const now = new Date().toISOString();
    u.display_name = displayName;
    u.avatar_url = avatarUrl;
    u.last_login_at = now;
    u.updated_at = now;
    return { ...u };
  }

  async createUserWithNewHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    platformRole: PlatformRole;
    householdName: string;
    maxMembers: number;
    trialDays: number | null;
    comped: boolean;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }> {
    const now = new Date().toISOString();
    const user: CloudUser = {
      id: makeId("user"),
      google_sub: params.googleSub,
      email: normalizeEmail(params.email),
      display_name: params.displayName,
      avatar_url: params.avatarUrl,
      platform_role: params.platformRole,
      created_at: now,
      updated_at: now,
      last_login_at: now,
    };
    const household: HouseholdRecord = {
      id: makeId("hh"),
      name: params.householdName,
      storage_mode: "privacy_vault",
      plan_code: params.comped ? "comped" : "beta_trial",
      subscription_status: params.comped ? "comped" : "trialing",
      trial_ends_at:
        params.comped || params.trialDays === null
          ? null
          : new Date(Date.now() + params.trialDays * 86_400_000).toISOString(),
      stripe_customer_id: null,
      stripe_subscription_id: null,
      max_members: params.maxMembers,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    this.users.set(user.id, user);
    this.households.set(household.id, household);
    this.memberships.push({
      household_id: household.id,
      user_id: user.id,
      role: "admin",
      joined_at: now,
    });
    return { user: { ...user }, household: { ...household }, role: "admin" };
  }

  async createUserInExistingHousehold(params: {
    googleSub: string;
    email: string;
    displayName: string;
    avatarUrl: string | null;
    householdId: string;
    role: HouseholdRole;
  }): Promise<{ user: CloudUser; household: HouseholdRecord; role: HouseholdRole }> {
    const hh = this.households.get(params.householdId);
    if (!hh || hh.deleted_at) throw new Error("Target household not found");
    const now = new Date().toISOString();
    const user: CloudUser = {
      id: makeId("user"),
      google_sub: params.googleSub,
      email: normalizeEmail(params.email),
      display_name: params.displayName,
      avatar_url: params.avatarUrl,
      platform_role: "user",
      created_at: now,
      updated_at: now,
      last_login_at: now,
    };
    this.users.set(user.id, user);
    this.memberships.push({
      household_id: hh.id,
      user_id: user.id,
      role: params.role,
      joined_at: now,
    });
    return { user: { ...user }, household: { ...hh }, role: params.role };
  }

  async createSession(params: {
    userId: string;
    activeHouseholdId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<string> {
    const id = makeId("sess");
    this.sessions.set(params.tokenHash, {
      id,
      user_id: params.userId,
      active_household_id: params.activeHouseholdId,
      token_hash: params.tokenHash,
      expires_at: params.expiresAt,
    });
    return id;
  }

  async findSessionByTokenHash(tokenHash: string, nowIso: string): Promise<SessionContext | null> {
    const s = this.sessions.get(tokenHash);
    if (!s || s.expires_at <= nowIso) return null;
    const user = this.users.get(s.user_id);
    const household = this.households.get(s.active_household_id);
    const membership = this.memberships.find(
      (m) => m.household_id === s.active_household_id && m.user_id === s.user_id,
    );
    if (!user || !household || household.deleted_at || !membership) return null;
    return {
      session_id: s.id,
      expires_at: s.expires_at,
      user: { ...user },
      household: { ...household },
      household_role: membership.role,
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  async findPendingPlatformInviteByEmail(email: string): Promise<PlatformInviteRecord | null> {
    const target = normalizeEmail(email);
    for (const inv of this.platformInvites.values()) {
      if (inv.email === target && inv.status === "pending") return { ...inv };
    }
    return null;
  }

  async markPlatformInviteAccepted(inviteId: string): Promise<void> {
    const inv = this.platformInvites.get(inviteId);
    if (inv) {
      inv.status = "accepted";
      inv.accepted_at = new Date().toISOString();
    }
  }

  async createPlatformInvite(params: {
    email: string;
    invitedByUserId: string | null;
    trialDays: number;
    comped: boolean;
    note: string;
  }): Promise<PlatformInviteRecord> {
    const email = normalizeEmail(params.email);
    for (const existing of this.platformInvites.values()) {
      if (existing.email === email) {
        existing.invited_by_user_id = params.invitedByUserId;
        existing.trial_days = params.trialDays;
        existing.comped = params.comped;
        existing.note = params.note;
        existing.status = "pending";
        existing.accepted_at = null;
        return { ...existing };
      }
    }
    const rec: PlatformInviteRecord = {
      id: makeId("pinv"),
      email,
      invited_by_user_id: params.invitedByUserId,
      trial_days: params.trialDays,
      comped: params.comped,
      note: params.note,
      status: "pending",
      created_at: new Date().toISOString(),
      accepted_at: null,
    };
    this.platformInvites.set(rec.id, rec);
    return { ...rec };
  }

  async listHouseholdMembers(householdId: string): Promise<HouseholdMemberView[]> {
    return this.memberships
      .filter((m) => m.household_id === householdId)
      .map((m) => {
        const u = this.users.get(m.user_id)!;
        return {
          user_id: u.id,
          email: u.email,
          display_name: u.display_name,
          avatar_url: u.avatar_url,
          role: m.role,
          joined_at: m.joined_at,
        };
      });
  }

  async countHouseholdSeatsUsed(householdId: string, nowIso: string): Promise<number> {
    const members = this.memberships.filter((m) => m.household_id === householdId).length;
    let pending = 0;
    for (const inv of this.householdInvites.values()) {
      if (inv.household_id === householdId && inv.status === "pending" && inv.expires_at > nowIso) {
        pending++;
      }
    }
    return members + pending;
  }

  async findPendingHouseholdInviteByEmail(
    email: string,
    nowIso: string,
  ): Promise<HouseholdInviteRecord | null> {
    const target = normalizeEmail(email);
    for (const inv of this.householdInvites.values()) {
      if (inv.email === target && inv.status === "pending" && inv.expires_at > nowIso) {
        return { ...inv };
      }
    }
    return null;
  }

  async listHouseholdInvites(householdId: string): Promise<HouseholdInviteRecord[]> {
    return Array.from(this.householdInvites.values())
      .filter((i) => i.household_id === householdId)
      .map((i) => ({ ...i }));
  }

  async createHouseholdInvite(params: {
    householdId: string;
    email: string;
    role: HouseholdRole;
    invitedByUserId: string;
    expiresAt: string;
  }): Promise<HouseholdInviteRecord> {
    const email = normalizeEmail(params.email);
    for (const existing of this.householdInvites.values()) {
      if (
        existing.household_id === params.householdId &&
        existing.email === email &&
        existing.status === "pending"
      ) {
        throw new Error("A pending invite already exists for this email");
      }
    }
    const rec: HouseholdInviteRecord = {
      id: makeId("hinv"),
      household_id: params.householdId,
      email,
      role: params.role,
      invited_by_user_id: params.invitedByUserId,
      status: "pending",
      expires_at: params.expiresAt,
      created_at: new Date().toISOString(),
    };
    this.householdInvites.set(rec.id, rec);
    return { ...rec };
  }

  async revokeHouseholdInvite(householdId: string, inviteId: string): Promise<boolean> {
    const inv = this.householdInvites.get(inviteId);
    if (!inv || inv.household_id !== householdId || inv.status !== "pending") return false;
    inv.status = "revoked";
    return true;
  }

  async markHouseholdInviteAccepted(inviteId: string): Promise<void> {
    const inv = this.householdInvites.get(inviteId);
    if (inv) inv.status = "accepted";
  }

  async upsertWaitlistRequest(params: {
    email: string;
    name: string;
    note: string;
  }): Promise<{ record: WaitlistRequestRecord; created: boolean }> {
    const email = normalizeEmail(params.email);
    const existing = this.waitlist.get(email);
    if (existing) {
      if (params.name.trim()) existing.name = params.name.trim();
      if (params.note.trim()) existing.note = params.note.trim();
      return { record: { ...existing }, created: false };
    }
    const rec: WaitlistRequestRecord = {
      id: makeId("wl"),
      email,
      name: params.name.trim(),
      note: params.note.trim(),
      status: "pending",
      created_at: new Date().toISOString(),
      reviewed_at: null,
      reviewed_by_user_id: null,
    };
    this.waitlist.set(email, rec);
    return { record: { ...rec }, created: true };
  }

  async markWaitlistApprovedByEmail(email: string): Promise<void> {
    const rec = this.waitlist.get(normalizeEmail(email));
    if (rec && rec.status === "pending") {
      rec.status = "approved";
      rec.reviewed_at = new Date().toISOString();
    }
  }

  async listWaitlistRequests(): Promise<WaitlistRequestRecord[]> {
    const order: Record<WaitlistStatus, number> = { pending: 0, approved: 1, dismissed: 2 };
    return Array.from(this.waitlist.values())
      .sort((a, b) => order[a.status] - order[b.status] || b.created_at.localeCompare(a.created_at))
      .map((r) => ({ ...r }));
  }

  async updateWaitlistStatus(
    id: string,
    status: WaitlistStatus,
    reviewerUserId: string,
  ): Promise<WaitlistRequestRecord | null> {
    for (const rec of this.waitlist.values()) {
      if (rec.id === id) {
        rec.status = status;
        rec.reviewed_at = new Date().toISOString();
        rec.reviewed_by_user_id = reviewerUserId;
        return { ...rec };
      }
    }
    return null;
  }

  async listPlatformInvites(): Promise<PlatformInviteRecord[]> {
    return Array.from(this.platformInvites.values())
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((r) => ({ ...r }));
  }

  async revokePlatformInvite(id: string): Promise<boolean> {
    const inv = this.platformInvites.get(id);
    if (!inv || inv.status !== "pending") return false;
    inv.status = "revoked";
    return true;
  }

  async listHouseholdsOverview(): Promise<AdminHouseholdOverview[]> {
    return Array.from(this.households.values())
      .filter((h) => !h.deleted_at)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((h) => ({
        household: { ...h },
        entitlement: computeEntitlement(h),
        member_count: this.memberships.filter((m) => m.household_id === h.id).length,
        vault_count: 0,
        primary_vault_device_name: null,
        primary_vault_last_seen_at: null,
        ai_decision_calls_month: 0,
        ai_insights_calls_month: 0,
      }));
  }

  async extendHouseholdTrial(householdId: string, addDays: number): Promise<HouseholdRecord | null> {
    const h = this.households.get(householdId);
    if (!h || h.deleted_at) return null;
    if (h.subscription_status !== "comped" && h.subscription_status !== "active") {
      h.subscription_status = "trialing";
    }
    const baseMs = Math.max(h.trial_ends_at ? Date.parse(h.trial_ends_at) : 0, Date.now());
    h.trial_ends_at = new Date(baseMs + addDays * 86_400_000).toISOString();
    h.updated_at = new Date().toISOString();
    return { ...h };
  }

  async setHouseholdComped(householdId: string, comped: boolean): Promise<HouseholdRecord | null> {
    const h = this.households.get(householdId);
    if (!h || h.deleted_at) return null;
    h.subscription_status = comped ? "comped" : "trialing";
    h.plan_code = comped ? "comped" : "beta_trial";
    h.trial_ends_at = comped
      ? null
      : new Date(Math.max(h.trial_ends_at ? Date.parse(h.trial_ends_at) : 0, Date.now() + 14 * 86_400_000)).toISOString();
    h.updated_at = new Date().toISOString();
    return { ...h };
  }

  async setHouseholdStorageMode(
    householdId: string,
    mode: StorageMode,
  ): Promise<HouseholdRecord | null> {
    const h = this.households.get(householdId);
    if (!h || h.deleted_at) return null;
    h.storage_mode = mode;
    h.updated_at = new Date().toISOString();
    return { ...h };
  }

  async syncStripeSubscription(params: {
    householdId?: string | null;
    stripeCustomerId: string;
    stripeSubscriptionId: string | null;
    status: SubscriptionStatus;
    planCode?: PlanCode;
  }): Promise<HouseholdRecord | null> {
    let target: HouseholdRecord | null = null;
    for (const h of this.households.values()) {
      if (h.deleted_at) continue;
      if (
        (params.householdId && h.id === params.householdId) ||
        h.stripe_customer_id === params.stripeCustomerId
      ) {
        target = h;
        break;
      }
    }
    if (!target) return null;
    target.stripe_customer_id = params.stripeCustomerId;
    if (params.stripeSubscriptionId) {
      target.stripe_subscription_id = params.stripeSubscriptionId;
    }
    if (target.subscription_status !== "comped") {
      target.subscription_status = params.status;
      if (params.planCode) target.plan_code = params.planCode;
    }
    target.updated_at = new Date().toISOString();
    return { ...target };
  }

  async softDeleteHousehold(householdId: string): Promise<boolean> {
    const h = this.households.get(householdId);
    if (!h || h.deleted_at) return false;
    h.deleted_at = new Date().toISOString();
    h.updated_at = h.deleted_at;
    for (const [tokenHash, sess] of this.sessions.entries()) {
      if (sess.active_household_id === householdId) {
        this.sessions.delete(tokenHash);
      }
    }
    for (const inv of this.householdInvites.values()) {
      if (inv.household_id === householdId && inv.status === "pending") {
        inv.status = "revoked";
      }
    }
    for (const v of this.vaults.values()) {
      if (v.household_id === householdId && !v.revoked_at) {
        v.revoked_at = h.deleted_at;
        v.is_primary = false;
      }
    }
    return true;
  }

  async createPairingCode(params: {
    codeHash: string;
    tempSecretHash: string;
    deviceName: string;
    os: VaultOs;
    appVersion: string;
    expiresAt: string;
  }): Promise<string> {
    const id = makeId("pair");
    this.pairingCodes.set(id, {
      id,
      code_hash: params.codeHash,
      temp_secret_hash: params.tempSecretHash,
      device_name: params.deviceName,
      os: params.os,
      app_version: params.appVersion,
      expires_at: params.expiresAt,
      issued_vault_id: null,
    });
    return id;
  }

  async confirmPairingCode(params: {
    codeHash: string;
    householdId: string;
    userId: string;
    deviceNameOverride?: string;
    replacePrimary?: boolean;
    expectedPrimaryVaultId?: string;
    nowIso: string;
  }): Promise<VaultRecord | null> {
    const hh = this.households.get(params.householdId);
    if (!hh) return null;
    if (hh.storage_mode === "cloud_vault") {
      throw new CloudVaultPairingForbiddenError();
    }
    let target = null;
    for (const pc of this.pairingCodes.values()) {
      if (pc.code_hash === params.codeHash && pc.expires_at > params.nowIso && !pc.issued_vault_id) {
        target = pc;
        break;
      }
    }
    if (!target) return null;
    let activePrimary: (VaultRecord & { token_hash: string }) | null = null;
    for (const v of this.vaults.values()) {
      if (v.household_id === params.householdId && v.is_primary && !v.revoked_at) {
        activePrimary = v;
        break;
      }
    }
    if (activePrimary) {
      if (!params.replacePrimary) {
        throw new ExistingPrimaryVaultError(activePrimary.device_name);
      }
      if (!params.expectedPrimaryVaultId || params.expectedPrimaryVaultId !== activePrimary.id) {
        throw new ExistingPrimaryVaultError(
          activePrimary.device_name,
          `The active primary Privacy Vault changed (${activePrimary.device_name}) before confirmation. Refresh and confirm replacement again.`,
        );
      }
    } else if (params.expectedPrimaryVaultId) {
      throw new ExistingPrimaryVaultError(
        "",
        "The previously paired Privacy Vault is no longer active. Refresh and confirm pairing again.",
      );
    }
    const now = new Date().toISOString();
    for (const v of this.vaults.values()) {
      if (v.household_id === params.householdId && v.is_primary && !v.revoked_at) {
        v.revoked_at = now;
        v.is_primary = false;
      }
    }
    const vaultId = makeId("vault");
    const rec: VaultRecord & { token_hash: string } = {
      id: vaultId,
      household_id: params.householdId,
      device_name: params.deviceNameOverride?.trim() || target.device_name,
      os: target.os,
      app_version: target.app_version,
      is_primary: true,
      last_seen_at: null,
      revoked_at: null,
      created_at: now,
      token_hash: `pending:${vaultId}`,
    };
    this.vaults.set(vaultId, rec);
    target.issued_vault_id = vaultId;
    const { token_hash: _th, ...pub } = rec;
    return pub;
  }

  async pollAndConsumePairingCode(params: {
    tempSecretHash: string;
    newTokenHash: string;
    nowIso: string;
  }): Promise<
    | { status: "not_found" }
    | { status: "pending" }
    | { status: "claimed"; vault: VaultRecord }
  > {
    let target = null;
    for (const pc of this.pairingCodes.values()) {
      if (pc.temp_secret_hash === params.tempSecretHash && pc.expires_at > params.nowIso) {
        target = pc;
        break;
      }
    }
    if (!target) return { status: "not_found" };
    if (!target.issued_vault_id) return { status: "pending" };
    const v = this.vaults.get(target.issued_vault_id);
    this.pairingCodes.delete(target.id);
    if (!v || v.revoked_at) return { status: "not_found" };
    v.token_hash = params.newTokenHash;
    v.last_seen_at = new Date().toISOString();
    const { token_hash: _th, ...pub } = v;
    return { status: "claimed", vault: pub };
  }

  async findActiveVaultByTokenHash(tokenHash: string): Promise<VaultAuthContext | null> {
    for (const v of this.vaults.values()) {
      if (v.token_hash === tokenHash && !v.revoked_at && !v.token_hash.startsWith("pending:")) {
        const hh = this.households.get(v.household_id);
        if (!hh || hh.deleted_at) return null;
        const { token_hash: _th, ...pub } = v;
        return { vault: pub, household: { ...hh } };
      }
    }
    return null;
  }

  async touchVaultLastSeen(vaultId: string, appVersion?: string): Promise<void> {
    const v = this.vaults.get(vaultId);
    if (v) {
      v.last_seen_at = new Date().toISOString();
      const cleaned = appVersion?.trim().slice(0, 32);
      if (cleaned) {
        v.app_version = cleaned;
      }
    }
  }

  async listHouseholdVaults(householdId: string): Promise<VaultRecord[]> {
    return Array.from(this.vaults.values())
      .filter((v) => v.household_id === householdId)
      .map(({ token_hash: _th, ...pub }) => pub);
  }

  async findPrimaryVault(householdId: string): Promise<VaultRecord | null> {
    for (const v of this.vaults.values()) {
      if (v.household_id === householdId && v.is_primary && !v.revoked_at) {
        const { token_hash: _th, ...pub } = v;
        return pub;
      }
    }
    return null;
  }

  async revokeVault(householdId: string, vaultId: string): Promise<boolean> {
    const v = this.vaults.get(vaultId);
    if (!v || v.household_id !== householdId || v.revoked_at) return false;
    v.revoked_at = new Date().toISOString();
    v.is_primary = false;
    return true;
  }

  async tryIncrementAiUsage(params: {
    householdId: string;
    yearMonth: string;
    kind: "decision" | "insights";
    limit: number;
  }): Promise<{ allowed: boolean; usage: AiUsageRecord }> {
    const key = `${params.householdId}:${params.yearMonth}`;
    let rec = this.aiUsage.get(key);
    if (!rec) {
      rec = {
        household_id: params.householdId,
        year_month: params.yearMonth,
        decision_calls: 0,
        insights_calls: 0,
      };
      this.aiUsage.set(key, rec);
    }
    const current = params.kind === "decision" ? rec.decision_calls : rec.insights_calls;
    if (current >= params.limit) {
      return { allowed: false, usage: { ...rec } };
    }
    if (params.kind === "decision") {
      rec.decision_calls += 1;
    } else {
      rec.insights_calls += 1;
    }
    return { allowed: true, usage: { ...rec } };
  }
}
