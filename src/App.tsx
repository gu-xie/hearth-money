import React, { useEffect, useState } from "react";
import type { RouteId } from "./contracts/types";
import { AppProvider, useApp } from "./state/AppContext";
import { AccountsPage } from "./ui/accounts/AccountsPage";
import { AdminPage } from "./ui/admin/AdminPage";
import { AuthPage } from "./ui/auth/AuthPage";
import { DashboardPage } from "./ui/dashboard/DashboardPage";
import { ImportPage } from "./ui/import/ImportPage";
import { AppShell } from "./ui/layout/AppShell";
import { LandingPage } from "./ui/public/LandingPage";
import { PrivacyPolicyPage, TermsOfServicePage } from "./ui/public/LegalPages";
import { RecurringPage } from "./ui/recurring/RecurringPage";
import { ReportsPage } from "./ui/reports/ReportsPage";
import { RulesPage } from "./ui/rules/RulesPage";
import { SettingsPage } from "./ui/settings/SettingsPage";
import { SpendPulsePage } from "./ui/spend-pulse/SpendPulsePage";
import { TransactionsPage } from "./ui/transactions/TransactionsPage";

type PublicLegalPage = "privacy" | "terms" | null;

function detectLegalPage(): PublicLegalPage {
  if (typeof window === "undefined") return null;
  const path = window.location.pathname.replace(/\/+$/, "");
  const hash = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  if (path === "/privacy" || hash === "privacy") return "privacy";
  if (path === "/terms" || hash === "terms") return "terms";
  return null;
}

const ActiveView: React.FC = () => {
  const { route } = useApp();

  switch (route) {
    case "dashboard":
      return <DashboardPage />;
    case "transactions":
      return <TransactionsPage />;
    case "spend-pulse":
      return <SpendPulsePage />;
    case "accounts":
      return <AccountsPage />;
    case "rules":
      return <RulesPage />;
    case "reports":
      return <ReportsPage />;
    case "recurring":
      return <RecurringPage />;
    case "import":
      return <ImportPage />;
    case "settings":
    case "vault":
      return <SettingsPage />;
    case "admin":
      return <AdminPage />;
  }
};

const AppContent: React.FC = () => {
  const { authLoading, authInitialized, authError, demoMode, setupRequired, currentUser, edition, triggerRefresh } = useApp();
  const [legalPage, setLegalPage] = useState<PublicLegalPage>(() => detectLegalPage());

  useEffect(() => {
    const sync = () => setLegalPage(detectLegalPage());
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, []);

  const navigateLegal = (page: "privacy" | "terms" | null) => {
    setLegalPage(page);
    if (typeof window !== "undefined") {
      if (page === null) {
        const cleanPath = window.location.pathname.replace(/\/+$/, "");
        if (cleanPath === "/privacy" || cleanPath === "/terms") {
          window.history.pushState({}, "", "/");
        }
        window.location.hash = "";
      } else {
        window.location.hash = `#/${page}`;
      }
      window.scrollTo(0, 0);
    }
  };

  if (legalPage === "privacy") {
    return (
      <PrivacyPolicyPage
        onBack={() => navigateLegal(null)}
        onNavigateTerms={() => navigateLegal("terms")}
      />
    );
  }
  if (legalPage === "terms") {
    return (
      <TermsOfServicePage
        onBack={() => navigateLegal(null)}
        onNavigatePrivacy={() => navigateLegal("privacy")}
      />
    );
  }

  if (authLoading) {
    return (
      <div className="auth-shell">
        <div className="card auth-card" style={{ textAlign: "center", color: "var(--text-muted)" }}>
          Loading Hearth Money...
        </div>
      </div>
    );
  }

  if (!demoMode && !authInitialized && authError) {
    return (
      <div className="auth-shell">
        <div className="card auth-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <h1 className="card-title" style={{ fontSize: 18, margin: 0 }}>
            Could not connect to Hearth Money
          </h1>
          <div className="auth-alert" role="alert">
            {authError}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button type="button" className="btn btn-primary" onClick={triggerRefresh}>
              Retry Connection
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!demoMode && (setupRequired || !currentUser)) {
    if (edition === "saas") {
      return <LandingPage onNavigateLegal={(p) => navigateLegal(p)} />;
    }
    return <AuthPage />;
  }

  return (
    <AppShell>
      <ActiveView />
    </AppShell>
  );
};

export const App: React.FC<{ initialRoute?: RouteId }> = ({ initialRoute }) => (
  <AppProvider initialRoute={initialRoute}>
    <AppContent />
  </AppProvider>
);

export default App;
