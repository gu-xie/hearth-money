import React from "react";
import type { AccountType, User } from "../../contracts/types";
import { usePrivacyBlurOptional } from "../../state/AppContext";
import { Icon, type IconName } from "./Icon";
import { MoneyCell } from "./MoneyCell";

export type BadgeTone = "green" | "amber" | "red" | "violet" | "blue" | "neutral";

interface BoardColumnProps {
  icon: IconName;
  title: string;
  count: number;
  action?: React.ReactNode;
  addLabel?: string;
  onAdd?: () => void;
  emptyText?: string;
  children: React.ReactNode;
}

/**
 * Recessed well column for grouped household board views (Dashboard Board & Recurring Board).
 */
export const BoardColumn: React.FC<BoardColumnProps> = ({
  icon,
  title,
  count,
  action,
  addLabel,
  onAdd,
  emptyText,
  children,
}) => {
  const hasChildren = React.Children.toArray(children).length > 0;
  return (
    <section className="board-column" aria-label={title}>
      <header className="board-col-header">
        <div className="board-col-title-wrap">
          <Icon name={icon} size={14} className="board-col-icon" />
          <h3 className="board-col-title">{title}</h3>
          <span className="board-col-count tabular-nums">{count}</span>
        </div>
        {action}
      </header>

      <div className="board-col-body">
        {hasChildren ? (
          children
        ) : (
          <div className="board-col-empty">{emptyText ?? "Nothing here right now."}</div>
        )}
      </div>

      {addLabel && onAdd && (
        <button type="button" className="board-add-slot" onClick={onAdd}>
          <Icon name="plus" size={12} />
          <span>{addLabel}</span>
        </button>
      )}
    </section>
  );
};

interface FinanceCardProps {
  categoryLabel: string;
  categoryIcon?: IconName;
  badgeLabel?: string;
  badgeTone?: BadgeTone;
  title: string;
  amountCents: number;
  showSign?: boolean;
  colorizeAmount?: boolean;
  amountSuffix?: React.ReactNode;
  /** Optional 0–100 progress bar value (e.g., Spend Pulse baseline or goal progress). */
  progressPct?: number;
  progressTone?: BadgeTone;
  footerLeft?: React.ReactNode;
  footerRight?: React.ReactNode;
  onClick?: () => void;
}

/**
 * Tactile 3-part financial card:
 * 1) Micro uppercase category + soft semantic status pill
 * 2) Title + prominent tabular figure (+ optional progress bar)
 * 3) 1px hairline divider + compact metadata footer
 */
export const FinanceCard: React.FC<FinanceCardProps> = ({
  categoryLabel,
  categoryIcon,
  badgeLabel,
  badgeTone = "neutral",
  title,
  amountCents,
  showSign = false,
  colorizeAmount = false,
  amountSuffix,
  progressPct,
  progressTone = "green",
  footerLeft,
  footerRight,
  onClick,
}) => {
  const privacyBlur = usePrivacyBlurOptional();
  const inner = (
    <>
      <div className="finance-card-top">
        <span className="finance-card-cat">
          {categoryIcon && <Icon name={categoryIcon} size={12} />}
          <span>{categoryLabel}</span>
        </span>
        {badgeLabel && <span className={`pill-badge tone-${badgeTone}`}>{badgeLabel}</span>}
      </div>

      <div className="finance-card-main">
        <div className="finance-card-title" title={title}>
          {title}
        </div>
        <div className="finance-card-amount-row">
          <span className="finance-card-amount">
            <MoneyCell cents={amountCents} showSign={showSign} colorize={colorizeAmount} />
          </span>
          {amountSuffix && <span className="finance-card-suffix">{amountSuffix}</span>}
        </div>
        {progressPct !== undefined && (
          <div
            className={`finance-card-bar-track ${privacyBlur ? "privacy-blur" : ""}`}
            aria-hidden="true"
          >
            <div
              className={`finance-card-bar-fill tone-${progressTone}`}
              style={{
                width: `${progressPct <= 0 ? 0 : Math.max(4, Math.min(100, progressPct))}%`,
              }}
            />
          </div>
        )}
      </div>

      {(footerLeft || footerRight) && (
        <div className="finance-card-footer">
          <span className="finance-card-meta-left">{footerLeft}</span>
          <span className="finance-card-meta-right">{footerRight}</span>
        </div>
      )}
    </>
  );

  if (onClick) {
    return (
      <button type="button" className="finance-card interactive" onClick={onClick}>
        {inner}
      </button>
    );
  }
  return <div className="finance-card">{inner}</div>;
};

interface AccountTypeTileProps {
  accountType: AccountType;
  size?: "sm" | "md";
}

const ACCOUNT_TILE_META: Record<AccountType, { icon: IconName; tone: string }> = {
  checking: { icon: "credit-card", tone: "tile-slate" },
  savings: { icon: "piggy-bank", tone: "tile-blue" },
  investment: { icon: "trending-up", tone: "tile-orange" },
  credit: { icon: "credit-card", tone: "tile-red" },
  loan: { icon: "accounts", tone: "tile-amber" },
  mortgage: { icon: "accounts", tone: "tile-violet" },
  cash: { icon: "wallet", tone: "tile-green" },
  other: { icon: "wallet", tone: "tile-slate" },
};

/**
 * Small color-coded rounded square identifying account categories across sidebar and Accounts tables.
 */
export const AccountTypeTile: React.FC<AccountTypeTileProps> = ({ accountType, size = "sm" }) => {
  const meta = ACCOUNT_TILE_META[accountType] ?? ACCOUNT_TILE_META.other;
  return (
    <span className={`acct-tile ${meta.tone} acct-tile-${size}`} aria-hidden="true">
      <Icon name={meta.icon} size={size === "sm" ? 12 : 14} />
    </span>
  );
};

interface HouseholdAvatarsProps {
  users: User[];
  currentUser: User | null;
}

const AVATAR_TONES = ["av-emerald", "av-blue", "av-violet", "av-orange"];

/**
 * Overlapping 24px household member avatars beside the Dashboard heading (+N overflow pill).
 */
export const HouseholdAvatars: React.FC<HouseholdAvatarsProps> = ({ users, currentUser }) => {
  const list = users.length > 0 ? users : currentUser ? [currentUser] : [];
  if (list.length === 0) return null;

  const visible = list.slice(0, 3);
  const overflow = list.length - visible.length;

  return (
    <div
      className="household-avatars"
      title={list.map((u) => u.display_name).join(", ")}
      aria-label={`Household members: ${list.map((u) => u.display_name).join(", ")}`}
    >
      {visible.map((u, idx) => {
        const initials = u.display_name
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((part) => part[0]?.toUpperCase() ?? "")
          .join("");
        return (
          <span
            key={u.id}
            className={`household-avatar-dot ${AVATAR_TONES[idx % AVATAR_TONES.length]}`}
            title={`${u.display_name} (${u.role})`}
          >
            {initials || "?"}
          </span>
        );
      })}
      {overflow > 0 && <span className="household-avatar-dot av-overflow">+{overflow}</span>}
    </div>
  );
};
