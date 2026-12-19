import React, { useState } from "react";
import { ApiError } from "../../contracts/api";
import { useApp } from "../../state/AppContext";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";

export const AuthPage: React.FC = () => {
  const { setupRequired, authError, setupAdmin, login, triggerRefresh } = useApp();

  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedEmail = email.trim();
    const trimmedName = displayName.trim();

    if (!trimmedEmail || !trimmedEmail.includes("@")) {
      setErrorMsg("Please enter a valid email address.");
      return;
    }

    if (setupRequired) {
      if (!trimmedName) {
        setErrorMsg("Display name is required.");
        return;
      }
      if (password.length < 6) {
        setErrorMsg("Password must be at least 6 characters.");
        return;
      }
    } else if (!password) {
      setErrorMsg("Password is required.");
      return;
    }

    setSubmitting(true);
    try {
      if (setupRequired) {
        await setupAdmin({
          display_name: trimmedName,
          email: trimmedEmail,
          password,
        });
      } else {
        await login({
          email: trimmedEmail,
          password,
        });
      }
      setPassword("");
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMsg(err.message);
      } else if (err instanceof Error) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg("Authentication failed. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-shell">
      <div className="card auth-card">
        <div className="auth-header">
          <div className="brand-lockup">
            <HearthEmblem size={24} />
            <span>Hearth Money</span>
          </div>
          <span className="badge badge-local">
            <Icon name="shield" size={11} />
            Read-Only · SQLCipher
          </span>
        </div>

        <div style={{ marginBottom: 16 }}>
          <h1 className="card-title" style={{ fontSize: 18 }}>
            {setupRequired ? "Initialize Household Vault" : "Sign In"}
          </h1>
          <p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
            {setupRequired
              ? "Create the first household administrator account to initialize encrypted local storage."
              : "Sign in with your household account to access your private ledger."}
          </p>
        </div>

        {authError && (
          <div className="auth-alert" role="alert" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span>{authError}</span>
              <button type="button" className="btn btn-sm" onClick={triggerRefresh}>
                Retry
              </button>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="auth-alert" role="alert" style={{ marginBottom: 14 }}>
            {errorMsg}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} noValidate style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {setupRequired && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              <span className="section-label">Display Name</span>
              <input
                id="auth-display-name"
                type="text"
                className="input"
                placeholder="Jordan Lee"
                value={displayName}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                disabled={submitting}
                autoComplete="name"
                required
              />
            </label>
          )}

          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            <span className="section-label">Email</span>
            <input
              id="auth-email"
              type="email"
              className="input"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              disabled={submitting}
              autoComplete="email"
              required
            />
          </label>

          <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label htmlFor="auth-password" className="section-label">
                Password
              </label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: "1px 6px", fontSize: 11 }}
                onClick={() => setShowPassword((prev) => !prev)}
                disabled={submitting}
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
            <input
              id="auth-password"
              type={showPassword ? "text" : "password"}
              className="input"
              placeholder={setupRequired ? "Minimum 6 characters" : "Enter your password"}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              disabled={submitting}
              autoComplete={setupRequired ? "new-password" : "current-password"}
              minLength={setupRequired ? 6 : undefined}
              required
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={submitting} style={{ marginTop: 4 }}>
            {submitting
              ? setupRequired
                ? "Initializing Vault..."
                : "Signing In..."
              : setupRequired
                ? "Create Admin Account"
                : "Sign In"}
          </button>
        </form>
      </div>
    </div>
  );
};
