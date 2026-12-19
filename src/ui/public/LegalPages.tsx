import React from "react";
import { HearthEmblem } from "../shared/HearthEmblem";

const LegalShell: React.FC<{
  title: string;
  onBack: () => void;
  children: React.ReactNode;
}> = ({ title, onBack, children }) => (
  <div style={{ minHeight: "100vh", background: "var(--bg-canvas)", color: "var(--text-primary)", padding: "32px 24px" }}>
    <div style={{ maxWidth: 760, margin: "0 auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div className="brand-lockup">
          <HearthEmblem size={22} />
          <span>Hearth Money</span>
        </div>
        <button type="button" className="btn btn-sm" onClick={onBack}>
          Back to Home
        </button>
      </div>
      <div className="card" style={{ padding: 28, lineHeight: 1.65, fontSize: 14 }}>
        <h1 style={{ fontSize: 24, marginTop: 0 }}>{title}</h1>
        <p style={{ color: "var(--text-muted)", fontSize: 12 }}>Last updated: December 17, 2026 · hearthmoney.app</p>
        {children}
      </div>
    </div>
  </div>
);

export const PrivacyPolicyPage: React.FC<{
  onBack: () => void;
  onNavigateTerms?: () => void;
}> = ({ onBack, onNavigateTerms }) => (
  <LegalShell title="Privacy Policy" onBack={onBack}>
    <h3>1. What Hearth Money Collects</h3>
    <p>
      When you sign in with Google, we request only the basic OpenID Connect scopes (<code>openid</code>,{" "}
      <code>email</code>, and <code>profile</code>) to verify your identity, check invite-only
      eligibility, and display your name and avatar inside your household. We do not request access
      to Gmail, Google Drive, or Contacts.
    </p>
    <h3>2. Financial Data &amp; Privacy Vault</h3>
    <p>
      In the hosted Privacy Vault beta, your bank connections, encrypted credentials, accounts,
      transactions, and rules remain strictly inside the SQLCipher database on your own Mac or
      Windows device. Connections between your browser, Cloudflare, and your paired vault use TLS,
      and TLS terminates at Cloudflare. Our Cloudflare relay processes request and response
      contents in transit, does not store your transaction ledger at rest, and end-to-end encryption
      between your browser and vault is not yet available.
    </p>
    <h3>3. Control-Plane Records</h3>
    <p>
      We store only the metadata needed to operate the service: your Google subject ID, verified
      email address, display name, household memberships, invite records, waitlist requests, paired
      vault device identifiers (with SHA-256 hashed tokens), trial/subscription status, and monthly
      AI quota counters if you opt into Hearth Managed AI.
    </p>
    <h3>4. Data Export &amp; Deletion</h3>
    <p>
      You may export your data (JSON/CSV) or permanently delete your household at any time, including
      after a free trial ends. Deleting a household immediately revokes paired vault tokens, active
      sessions, and pending invites. See also our{" "}
      {onNavigateTerms ? (
        <button
          type="button"
          className="btn-link"
          style={{
            background: "none",
            border: "none",
            padding: 0,
            color: "inherit",
            textDecoration: "underline",
            cursor: "pointer",
            font: "inherit",
          }}
          onClick={onNavigateTerms}
        >
          Terms of Service
        </button>
      ) : (
        <a href="#/terms" style={{ color: "inherit", textDecoration: "underline" }}>
          Terms of Service
        </a>
      )}
      .
    </p>
  </LegalShell>
);

export const TermsOfServicePage: React.FC<{
  onBack: () => void;
  onNavigatePrivacy?: () => void;
}> = ({ onBack, onNavigatePrivacy }) => (
  <LegalShell title="Terms of Service" onBack={onBack}>
    <h3>1. Invite-Only Beta Service</h3>
    <p>
      Hearth Money (<code>hearthmoney.app</code>) is provided as an invite-only personal finance
      platform. During the Phase 1 hosted beta, the service uses the Privacy Vault relay as
      described in our{" "}
      {onNavigatePrivacy ? (
        <button
          type="button"
          style={{
            background: "none",
            border: "none",
            padding: 0,
            color: "inherit",
            textDecoration: "underline",
            cursor: "pointer",
            font: "inherit",
          }}
          onClick={onNavigatePrivacy}
        >
          Privacy Policy
        </button>
      ) : (
        <a href="#/privacy" style={{ color: "inherit", textDecoration: "underline" }}>
          Privacy Policy
        </a>
      )}
      . Read-only bank connections and budgeting analytics are for informational purposes only and
      do not constitute financial, tax, or legal advice.
    </p>
    <h3>2. Read-Only Access</h3>
    <p>
      Hearth Money never initiates payments, wires, or transfers from your financial institutions.
      You are responsible for safeguarding your own Privacy Vault recovery key and any third-party
      connector credentials you provide.
    </p>
    <h3>3. Free Trials &amp; Subscriptions</h3>
    <p>
      Invited households receive a 14-day free trial with no credit card required. If a trial ends
      without an active subscription, your household enters read-only mode; viewing and exporting
      your data remain available.
    </p>
    <h3>4. Acceptable Use</h3>
    <p>
      You agree not to bypass invite-only access controls, abuse platform AI quotas, or attempt to
      access another household&apos;s vault or data.
    </p>
  </LegalShell>
);
