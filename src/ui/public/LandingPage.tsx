import React, { useMemo, useState } from "react";
import "../../styles/landing.css";
import { api, ApiError } from "../../contracts/api";
import { useApp } from "../../state/AppContext";
import { HearthEmblem } from "../shared/HearthEmblem";
import { ProductTour } from "./ProductTour";
import { Icon } from "../shared/Icon";

import { NetWorthChart, type NetWorthTimeframe } from "../shared/NetWorthChart";
import { formatCents } from "../shared/MoneyCell";
import { readPendingPairCode } from "../../utils/pairing";

const sample = [98420, 102300, 101600, 108900, 110500, 108200, 114600, 116700, 115400, 121900, 123100, 128640]
  .map((amount, i) => ({
    date: `2025-${String(i + 1).padStart(2, "0")}-01`,
    net_worth_cents: amount * 100,
    assets_cents: (amount + 12400) * 100,
    liabilities_cents: 1240000,
  }));

function PortfolioPreview({ onTryDemo }: { onTryDemo: () => void }) {
  const [range, setRange] = useState<NetWorthTimeframe>("1Y");
  const last = sample[sample.length - 1];
  return (
    <ProductTour onTryDemo={onTryDemo}>
      <div className="portfolio-row">
        <span>Household net worth</span>
        <div className="segmented" role="group" aria-label="Sample chart period">
          {(["3M", "6M", "1Y"] as const).map(period => (
            <button key={period} type="button" aria-pressed={range === period}
              className={`segmented-btn ${range === period ? "active" : ""}`}
              onClick={() => setRange(period)}>{period}</button>
          ))}
        </div>
      </div>
      <strong className="hero-figure">{formatCents(last.net_worth_cents)}</strong>
      <NetWorthChart key={range} points={sample} timeframe={range} height={178} />
      <div className="portfolio-row">
        <span>Assets <b>{formatCents(last.assets_cents)}</b></span>
        <span>Liabilities <b>{formatCents(last.liabilities_cents)}</b></span>
      </div>
    </ProductTour>
  );
}

const RELEASES_URL = "https://github.com/gu-xie/hearth-money/releases/latest";

type VaultPlatform = "macos" | "windows";

function detectPlatform(): VaultPlatform {
  if (typeof navigator === "undefined") return "macos";
  return /windows|win32|win64/i.test(navigator.userAgent) ? "windows" : "macos";
}

function SetupGuide() {
  const [platform, setPlatform] = useState<VaultPlatform>(() => detectPlatform());

  return (
    <section id="how-it-works" className="setup-guide" aria-label="How setup works">
      <div className="setup-guide-header">
        <div>
          <span className="beta-label">Step-by-step setup</span>
          <h2>Up and running in five minutes.</h2>
          <p>
            Your browser is the interface; Hearth Vault on your computer holds your encrypted
            SQLCipher ledger. Follow these four steps to provision your household.
          </p>
        </div>
        <div className="setup-platform-toggle" role="group" aria-label="Choose computer platform">
          <button
            type="button"
            className={`segmented-btn ${platform === "macos" ? "active" : ""}`}
            aria-pressed={platform === "macos"}
            onClick={() => setPlatform("macos")}
          >
            macOS (Apple Silicon)
          </button>
          <button
            type="button"
            className={`segmented-btn ${platform === "windows" ? "active" : ""}`}
            aria-pressed={platform === "windows"}
            onClick={() => setPlatform("windows")}
          >
            Windows (x64)
          </button>
        </div>
      </div>

      <ol className="setup-steps">
        <li className="setup-step">
          <span className="setup-step-num" aria-hidden="true">01</span>
          <h3>Sign in to your household</h3>
          <p>
            Once invited, click <strong>Continue with Google</strong> to create your household
            space and start your 14-day beta trial.
          </p>
          <div className="setup-step-footer">
            <a className="setup-link" href="/api/v1/auth/google/start">
              Continue with Google →
            </a>
          </div>
        </li>

        <li className="setup-step setup-step-featured">
          <span className="setup-step-num" aria-hidden="true">02</span>
          <h3>Provision Hearth Vault</h3>
          {platform === "macos" ? (
            <>
              <p>
                Download the signed macOS disk image, drag <strong>Hearth Vault.app</strong> to
                Applications, and open it from your menu bar.
              </p>
              <p className="setup-step-note">
                Hearth Vault creates an encrypted local database and checks for signed updates
                automatically.
              </p>
            </>
          ) : (
            <>
              <p>
                Download and run the Windows installer (<code>Hearth-Vault-*-x64-setup.exe</code>)
                and open <strong>Hearth Vault</strong> from your Start Menu or System Tray.
              </p>
              <p className="setup-step-note">
                Hearth Vault creates an encrypted local database, stores keys in Windows Credential
                Manager, and checks for signed updates automatically.
              </p>
            </>
          )}
          <div className="setup-step-footer">
            <a
              className="setup-link"
              href={RELEASES_URL}
              target="_blank"
              rel="noreferrer"
            >
              Download Hearth Vault ({platform === "macos" ? "macOS DMG" : "Windows Installer"}) ↗
            </a>
          </div>
        </li>

        <li className="setup-step">
          <span className="setup-step-num" aria-hidden="true">03</span>
          <h3>Pair in one click</h3>
          {platform === "macos" ? (
            <p>
              Open <strong>Hearth Vault</strong> from your menu bar and click{" "}
              <strong>Pair Vault</strong>. It opens hearthmoney.app and links your Mac automatically.
            </p>
          ) : (
            <p>
              Open <strong>Hearth Vault</strong> from your Windows System Tray and click{" "}
              <strong>Pair Vault</strong>. It opens hearthmoney.app and links your PC automatically.
            </p>
          )}
          <div className="setup-step-footer">
            <span className="setup-step-meta">
              Enable <strong>Launch at Login</strong> on macOS or Windows to stay connected.
            </span>
          </div>
        </li>

        <li className="setup-step">
          <span className="setup-step-num" aria-hidden="true">04</span>
          <h3>Bring in your accounts</h3>
          <p>
            Connect read-only bank feeds (SimpleFIN, Teller, or Plaid), import Monarch Money or
            CSV/OFX history, or explore with reversible 12-month sample data.
          </p>
          <div className="setup-step-footer">
            <span className="setup-step-meta">
              Invite up to 4 household members with per-account privacy controls.
            </span>
          </div>
        </li>
      </ol>
    </section>
  );
}

function readQueryParams(): { authError: string | null; email: string } {
  if (typeof window === "undefined") return { authError: null, email: "" };
  const params = new URLSearchParams(window.location.search);
  return {
    authError: params.get("auth_error"),
    email: params.get("email") ?? "",
  };
}

function describeAuthError(code: string | null, email: string): string | null {
  if (!code) return null;
  if (code === "not_invited") {
    return email
      ? `${email} is not on the private beta allowlist yet. Join the waitlist below and we'll let you in.`
      : "That Google account is not on the private beta allowlist yet. Join the waitlist below.";
  }
  if (code === "access_denied") {
    return "Google sign-in was canceled. You can try again whenever you're ready.";
  }
  if (code === "no_household") {
    return "Your account isn't attached to an active household yet. Ask your household admin for an invite or join the waitlist below.";
  }
  if (code === "oauth_failed") {
    return "Google sign-in ran into a temporary issue. Please try Continue with Google again.";
  }
  if (code === "email_unverified") {
    return "Your Google account email must be verified before signing in.";
  }
  if (code === "invalid_state") {
    return "Your sign-in session expired. Please try Continue with Google again.";
  }
  if (code === "oauth_unconfigured") {
    return "Google sign-in is not yet configured on this server.";
  }
  return `Sign-in could not be completed (${code}). Please try again.`;
}

export const LandingPage: React.FC<{ onNavigateLegal: (page: "privacy" | "terms") => void }> = ({
  onNavigateLegal,
}) => {
  const { theme, themePreference, toggleTheme, enterInteractiveDemo } = useApp();
  const initial = useMemo(() => readQueryParams(), []);
  const pendingPairCode = useMemo(() => readPendingPairCode(), []);
  const [authBanner, setAuthBanner] = useState<string | null>(() =>
    describeAuthError(initial.authError, initial.email),
  );

  React.useEffect(() => {
    if (typeof window === "undefined" || !initial.authError) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("auth_error");
    url.searchParams.delete("email");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }, [initial.authError]);

  const [email, setEmail] = useState(initial.email);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submittedMsg, setSubmittedMsg] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const handleWaitlistSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmittedMsg(null);
    const trimmed = email.trim();
    if (!trimmed || !trimmed.includes("@")) {
      setFormError("Please enter a valid email address.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.submitWaitlist({
        email: trimmed,
        name: name.trim() || undefined,
        note: note.trim() || undefined,
      });
      setSubmittedMsg(
        res.already_requested
          ? `${res.email} is already on the waitlist (${res.status}).`
          : `You're on the waitlist! We'll whitelist ${res.email} when your spot opens.`,
      );
      setEmail("");
      setName("");
      setNote("");
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Could not submit waitlist request.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="landing">
      <header>
        <div className="brand-lockup"><HearthEmblem size={34} /> Hearth Money</div>
        <nav aria-label="Landing page">
          <a href="#tour">Product tour</a>
          <a href="#features">Features</a>
          <a href="#how-it-works">Setup</a>
          <a href="#waitlist">Join waitlist</a>
        </nav>
        <div className="landing-header-actions">
          <button
            type="button"
            className="btn btn-icon landing-theme-btn"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            title={
              themePreference === "system"
                ? `Theme: System (${theme}) — click to switch`
                : `Switch to ${theme === "dark" ? "light" : "dark"} mode`
            }
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
          </button>
          <a className="btn" href="/api/v1/auth/google/start">Continue with Google</a>
        </div>
      </header>
      <main>
        {pendingPairCode && !authBanner && (
          <div
            className="auth-alert landing-pair-banner"
            role="status"
            data-testid="landing-pair-banner"
          >
            <span>
              <strong>Hearth Vault is ready to pair</strong> (code <code>{pendingPairCode}</code>).
              Sign in with Google to finish connecting your computer.
            </span>
            <a className="btn btn-primary btn-sm" href="/api/v1/auth/google/start">
              Continue with Google →
            </a>
          </div>
        )}
        {authBanner && (
          <div
            className="auth-alert"
            role="alert"
            data-testid="landing-auth-error"
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}
          >
            <span>{authBanner}</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setAuthBanner(null)}
              aria-label="Dismiss sign-in notice"
            >
              <Icon name="x" size={12} />
            </button>
          </div>
        )}
        <div className="landscape">
          <svg className="valley" viewBox="0 0 1440 280" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <path id="pine" d="M0 0l-10 24h5l-10 19h7l-12 21h40L8 43h7L5 24h5Z" />
            </defs>
            <circle className="valley-orb" cx="528" cy="150" r="74" />
            <path className="valley-ridge-1" d="M0 132L170 88 340 146 435 119 582 160 825 68 1070 150 1440 15V280H0Z" />
            <path className="valley-ridge-2" d="M0 58Q190 82 360 176T840 134T1440 104V280H0Z" />
            <path className="valley-ridge-3" d="M0 212Q242 100 540 200T1120 153T1440 92V280H0Z" />
            <path className="valley-ridge-4" d="M0 124Q186 234 562 236T1110 214T1440 142V280H0Z" />
            <g className="valley-ridge-5">
              {[10, 44, 73, 102, 142, 1250, 1282, 1330, 1370, 1410, 1440].map((x,i) => (
                <use key={x} href="#pine" transform={`translate(${x} ${225 - (i % 3 + 2) * 35}) scale(${(i % 3 + 2) * .65})`} />
              ))}
              <path d="M0 182Q440 301 940 243T1440 166V280H0Z" />
            </g>
          </svg>
          <div className="landing-hero">
            <div>
              <span className="beta-label">Invite-only beta</span>
              <h1>Money feels<br />better <em>at home.</em></h1>
              <p>Track net worth, catch rising bills, and see where your household spends. Your encrypted ledger stays on your computer.</p>
              <div className="landing-hero-actions">
                <a href="#waitlist" className="btn btn-primary">Request early access <span aria-hidden="true">↗</span></a>
                <button
                  type="button"
                  className="btn"
                  data-testid="landing-try-demo-btn"
                  onClick={enterInteractiveDemo}
                >
                  <Icon name="sparkles" size={14} /> Try live demo
                </button>
                <a href="#tour" className="btn btn-ghost">Explore the app ↓</a>
              </div>
            </div>
            <PortfolioPreview onTryDemo={enterInteractiveDemo} />
          </div>
        </div>
        <section id="features" className="benefits" aria-label="Features">
          <article>
            <Icon name="shield" size={26} />
            <h2>Keep your ledger close</h2>
            <p>Store your encrypted records on your Mac or PC. Browser access uses TLS. Our Cloudflare relay processes financial data in transit until end-to-end encryption ships. We store no financial rows at rest on our servers.</p>
          </article>
          <article>
            <Icon name="pulse" size={26} />
            <h2>Spot spending shifts</h2>
            <p>Spend Pulse compares this month’s pace with past months. Open a category to see which purchases made the difference.</p>
          </article>
          <article>
            <Icon name="accounts" size={26} />
            <h2>Choose what to share</h2>
            <p>Invite up to four household members. Keep individual accounts private and track shared expenses together.</p>
          </article>
        </section>
        <SetupGuide />
        <section id="waitlist">
          <div>
            <span className="beta-label">Founding member beta</span>
            <h2>Bring your history with you.</h2>
            <p>Connect through SimpleFIN, move from Monarch Money, or import CSV, OFX, QFX, and QIF files.</p>
            <p>Invited households get a 14-day trial without a credit card. You can always read your ledger and export JSON or CSV after the trial.</p>
            <p>Early testers lock in founding member pricing when public billing opens.</p>
          </div>
          <div className="card">
            <h2 className="card-title">Request early access</h2>
            {submittedMsg && (
              <div
                className="card"
                role="status"
                style={{ padding: 10, marginBottom: 12, borderColor: "var(--green)", fontSize: 13 }}
              >
                {submittedMsg}
              </div>
            )}
            {formError && (
              <div className="auth-alert" role="alert" style={{ marginBottom: 12 }}>
                {formError}
              </div>
            )}
            <form
              onSubmit={(e) => void handleWaitlistSubmit(e)}
              noValidate
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span className="section-label">Google Email</span>
                <input
                  type="email"
                  className="input"
                  placeholder="you@gmail.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span className="section-label">Name (optional)</span>
                <input
                  type="text"
                  className="input"
                  placeholder="Alex"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span className="section-label">What are you migrating from? (optional)</span>
                <input
                  type="text"
                  className="input"
                  placeholder="Monarch, Copilot, spreadsheets..."
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <button type="submit" className="btn btn-primary" disabled={submitting} style={{ marginTop: 4 }}>
                {submitting ? "Submitting..." : "Join Waitlist"}
              </button>
            </form>
          </div>
        </section>
      </main>

      <footer>
        <span>© {new Date().getFullYear()} Hearth Money · hearthmoney.app</span>
        <div style={{ display: "flex", gap: 16 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onNavigateLegal("privacy")}
          >
            Privacy Policy
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onNavigateLegal("terms")}
          >
            Terms of Service
          </button>
        </div>
      </footer>
    </div>
  );
};
