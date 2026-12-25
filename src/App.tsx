import React, { Suspense, lazy, useEffect, useState } from "react";
import type { RouteId } from "./contracts/types";
import { AppProvider, useApp } from "./state/AppContext";
import { DashboardPage } from "./ui/dashboard/DashboardPage";
import { AppShell } from "./ui/layout/AppShell";
import { TransactionsPage } from "./ui/transactions/TransactionsPage";

const AccountsPage = lazy(() =>
  import("./ui/accounts/AccountsPage").then((m) => ({ default: m.AccountsPage })),
);
const AdminPage = lazy(() =>
  import("./ui/admin/AdminPage").then((m) => ({ default: m.AdminPage })),
);
const AuthPage = lazy(() =>
  import("./ui/auth/AuthPage").then((m) => ({ default: m.AuthPage })),
);
const ImportPage = lazy(() =>
  import("./ui/import/ImportPage").then((m) => ({ default: m.ImportPage })),
);
const LandingPage = lazy(() =>
  import("./ui/public/LandingPage").then((m) => ({ default: m.LandingPage })),
);
const PrivacyPolicyPage = lazy(() =>
  import("./ui/public/LegalPages").then((m) => ({ default: m.PrivacyPolicyPage })),
);
const TermsOfServicePage = lazy(() =>
  import("./ui/public/LegalPages").then((m) => ({ default: m.TermsOfServicePage })),
);
const RecurringPage = lazy(() =>
  import("./ui/recurring/RecurringPage").then((m) => ({ default: m.RecurringPage })),
);
const ReportsPage = lazy(() =>
  import("./ui/reports/ReportsPage").then((m) => ({ default: m.ReportsPage })),
);
const RulesPage = lazy(() =>
  import("./ui/rules/RulesPage").then((m) => ({ default: m.RulesPage })),
);
const SettingsPage = lazy(() =>
  import("./ui/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const SpendPulsePage = lazy(() =>
  import("./ui/spend-pulse/SpendPulsePage").then((m) => ({ default: m.SpendPulsePage })),
);

const RouteFallback: React.FC = () => (
  <div className="auth-shell">
    <div className="card auth-card" style={{ textAlign: "center", color: "var(--text-muted)" }}>
      Loading Hearth Money...
    </div>
  </div>
);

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
      <Suspense fallback={<RouteFallback />}>
        <PrivacyPolicyPage
          onBack={() => navigateLegal(null)}
          onNavigateTerms={() => navigateLegal("terms")}
        />
      </Suspense>
    );
  }
  if (legalPage === "terms") {
    return (
      <Suspense fallback={<RouteFallback />}>
        <TermsOfServicePage
          onBack={() => navigateLegal(null)}
          onNavigatePrivacy={() => navigateLegal("privacy")}
        />
      </Suspense>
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
      return (
        <Suspense fallback={<RouteFallback />}>
          <LandingPage onNavigateLegal={(p) => navigateLegal(p)} />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={<RouteFallback />}>
        <AuthPage />
      </Suspense>
    );
  }

  return (
    <AppShell>
      <Suspense fallback={null}>
        <ActiveView />
      </Suspense>
    </AppShell>
  );
};

export const App: React.FC<{ initialRoute?: RouteId }> = ({ initialRoute }) => (
  <AppProvider initialRoute={initialRoute}>
    <AppContent />
  </AppProvider>
);

export default App;
