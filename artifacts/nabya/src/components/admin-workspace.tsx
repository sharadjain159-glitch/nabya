import { Component, type ReactNode } from "react";
import { useUser } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import {
  Activity,
  Store,
  Bike,
  Layers,
  CreditCard,
  Inbox,
  ShieldCheck,
  Settings,
  RefreshCw,
  Mail,
} from "lucide-react";

export const adminSections = [
  { id: "overview", label: "Overview", icon: Activity },
  { id: "providers", label: "Providers", icon: Store },
  { id: "couriers", label: "Couriers", icon: Bike },
  { id: "services", label: "Services & areas", icon: Layers },
  { id: "payments", label: "Payments & refunds", icon: CreditCard },
  { id: "support", label: "Applications & support", icon: Inbox },
  { id: "newsletter", label: "Newsletter", icon: Mail },
  { id: "compliance", label: "Compliance", icon: ShieldCheck },
  { id: "settings", label: "Settings", icon: Settings },
] as const;
export type AdminSection = (typeof adminSections)[number]["id"];
export function currentAdminSection(): AdminSection {
  const hash = window.location.hash.slice(1);
  return adminSections.find((section) => section.id === hash)?.id ?? "overview";
}

export function AdminNavigation({
  active,
  onChange,
}: {
  active: AdminSection;
  onChange: (section: AdminSection) => void;
}) {
  return (
    <nav
      aria-label="Administration sections"
      className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-card p-2 sm:grid-cols-4 xl:grid-cols-1"
    >
      {adminSections.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          aria-current={active === id ? "page" : undefined}
          onClick={() => onChange(id)}
          className={`flex min-w-0 items-center gap-2 rounded-lg px-3 py-3 text-left text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${active === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"}`}
        >
          <Icon className="h-4 w-4 shrink-0" />
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}

type SystemStatus = {
  environment: string;
  paymentMode: "test" | "live" | "unavailable";
  liveFinancialActionsEnabled: boolean;
  database: {
    ready: boolean;
    missing: Array<{ id: string; title: string; migration: string }>;
  };
};
export function AdminSystemStatus() {
  const { user } = useUser();
  const query = useQuery({
    queryKey: ["/api/admin/system-status", user?.id],
    enabled: Boolean(user?.id),
    retry: false,
    queryFn: ({ signal }) =>
      customFetch<SystemStatus>("/api/admin/system-status", { signal }),
  });
  const data = query.isError ? undefined : query.data;
  return (
    <section
      aria-label="System setup"
      className="mb-6 rounded-xl border border-border bg-card px-4 py-3 sm:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <h2 className="font-semibold">System setup</h2>
          <span className="font-medium">
            {data
              ? `${data.paymentMode.toUpperCase()} payments`
              : "Payment mode unknown"}
          </span>
          <span
            className={
              data?.database.ready ? "text-foreground" : "text-muted-foreground"
            }
          >
            {query.isPending
              ? "Checking database…"
              : data
                ? data.database.ready
                  ? "Database current"
                  : "Database update required"
                : "System status unavailable"}
          </span>
          {data && (
            <span className="text-muted-foreground">
              {data.liveFinancialActionsEnabled
                ? "LIVE actions enabled"
                : "LIVE actions locked"}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
          className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm font-semibold hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw
            className={`h-4 w-4 ${query.isFetching ? "animate-spin" : ""}`}
          />
          {query.isFetching ? "Checking…" : "Check system setup"}
        </button>
      </div>
      {query.isError && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          System setup could not be checked. Retry here; the other sections
          remain available.
        </p>
      )}
      {data && !data.database.ready && (
        <div
          role="alert"
          className="mt-3 rounded-lg bg-destructive/10 p-3 text-sm"
        >
          <p className="font-semibold">
            A database update is required for some Admin tools.
          </p>
          <p className="mt-1">
            Apply the reviewed database changes, then choose Check system setup.
            Existing records must be retained.
          </p>
          <details className="mt-2">
            <summary className="cursor-pointer font-semibold">
              Required updates
            </summary>
            <ul className="mt-2 space-y-1">
              {data.database.missing.map((item) => (
                <li key={item.id} className="break-words">
                  {item.title}: <code>{item.migration}</code>
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </section>
  );
}

export class AdminPanelBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div role="alert" className="rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold">
          This section could not be displayed
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Try loading it again. You can continue using the other Admin sections.
        </p>
        <button
          type="button"
          onClick={() => this.setState({ failed: false })}
          className="mt-4 rounded-lg border border-border px-4 py-2 font-semibold"
        >
          Retry section
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}
