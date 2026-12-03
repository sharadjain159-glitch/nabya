import { useEffect, useRef } from "react";
import { ClerkProvider, SignIn, SignUp, Show, useClerk, useUser } from '@clerk/react';
import { publishableKeyFromHost } from '@clerk/react/internal';
import { shadcn } from '@clerk/themes';
import { Switch, Route, useLocation, Router as WouterRouter, Redirect } from 'wouter';
import { queryClient } from "@/lib/queryClient";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { AppProvider } from "@/lib/app-context";
import { AppLayout } from "@/components/layout";
import { RuntimeProvider, RuntimeRouter } from "@/lib/runtime-shell";
import { Toaster } from "@/components/ui/toaster";
import { ConversionLifecycle } from "@/lib/conversions";
import { MetaPixel } from "@/lib/meta-pixel";
import { CookieBanner } from "@/legal/cookie-banner";
import { RegistrationAgreement } from "@/legal/acceptance";
import { LegalAcceptanceRecordsPage } from "@/legal/records-page";
import {
  FinalMarketplaceTermsPage, FinalPrivacyPolicyPage, WebsiteTermsPage,
  CookiesPolicyPage, EmailDisclaimerPage,
} from "@/legal/document-page";

// Setup Clerk
const clerkPubKey = publishableKeyFromHost(
  window.location.hostname,
  import.meta.env.VITE_CLERK_PUBLISHABLE_KEY,
);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;
const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || "/"
    : path;
}

if (!clerkPubKey) {
  throw new Error('Missing VITE_CLERK_PUBLISHABLE_KEY');
}

const clerkAppearance = {
  theme: shadcn,
  cssLayerName: "clerk",
  options: {
    logoPlacement: "inside" as const,
    logoLinkUrl: basePath || "/",
    logoImageUrl: `${window.location.origin}${basePath}/logo.svg`,
  },
  variables: {
    colorPrimary: "hsl(258 55% 44%)", // Primary Plum
    colorForeground: "hsl(250 30% 12%)",
    colorMutedForeground: "hsl(250 15% 45%)",
    colorDanger: "hsl(350 80% 55%)",
    colorBackground: "hsl(0 0% 100%)",
    colorInput: "hsl(35 20% 98%)",
    colorInputForeground: "hsl(250 30% 12%)",
    colorNeutral: "hsl(35 20% 90%)",
    fontFamily: "'Plus Jakarta Sans', sans-serif",
    borderRadius: "1rem",
  },
  elements: {
    rootBox: "w-full flex justify-center",
    cardBox: "bg-card border border-border shadow-xl rounded-2xl w-[440px] max-w-full overflow-hidden",
    card: "!shadow-none !border-0 !bg-transparent !rounded-none",
    footer: "!shadow-none !border-0 !bg-transparent !rounded-none",
    headerTitle: "font-display font-bold text-2xl",
    headerSubtitle: "text-muted-foreground",
    socialButtonsBlockButtonText: "font-medium text-foreground",
    formFieldLabel: "font-semibold text-foreground",
    footerActionLink: "text-primary hover:text-primary/90 font-semibold",
    footerActionText: "text-muted-foreground",
    dividerText: "text-muted-foreground text-xs font-semibold uppercase",
    formButtonPrimary: "bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm",
    formFieldInput: "bg-muted border-border rounded-xl px-3 py-2 text-foreground focus:ring-2 focus:ring-primary focus:border-transparent",
  },
};

// Pages
import HomePage from "@/pages/home";
import JoinPage from "@/pages/join";
import NewsletterPage from "@/pages/newsletter";
import ApplicationPage from "@/pages/application";
import FoodPage from "@/pages/food";
import PharmacyPage from "@/pages/pharmacy";
import GroceryPage from "@/pages/grocery";
import ParcelPage from "@/pages/parcel";
import LaundryPage from "@/pages/laundry";
import TradesPage from "@/pages/trades";
import ShoppingPage from "@/pages/shopping";
import RidePage from "@/pages/ride";
import OrdersPage from "@/pages/orders";
import AccountPage from "@/pages/account";
import {
  PaymentMethodsPage,
  PreferencesPage,
  PrivacySecurityPage,
} from "@/pages/account-tools";
import ProviderPage from "@/pages/provider";
import DriverPage from "@/pages/driver";
import AdminPage from "@/pages/admin";
import {
  ContactPage,
  FeesPage,
  IndependentProviderPage,
  MarketplaceTermsPage,
  PharmacyDisclaimerPage,
  PrivacyPolicyPage,
  ProviderTermsPage,
  RefundsPage,
  RidesDisclaimerPage,
} from "@/pages/legal";

function SignInPage() {
  const providerReturn = new URLSearchParams(window.location.search).get('returnTo') === 'provider';
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-12 relative overflow-hidden">
      <SignIn routing="path" path={`${basePath}/sign-in`} signUpUrl={`${basePath}/sign-up`} fallbackRedirectUrl={providerReturn ? `${basePath}/provider` : undefined} />
    </div>
  );
}

function SignUpPage() {
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-12 relative overflow-hidden">
      <RegistrationAgreement>
        <SignUp routing="path" path={`${basePath}/sign-up`} signInUrl={`${basePath}/sign-in`} />
      </RegistrationAgreement>
    </div>
  );
}

function RoleRouter() {
  const routes = (
    <Switch>
      <Route path="/" component={HomePage} />
      <Route path="/join" component={JoinPage} />
      <Route path="/newsletter" component={NewsletterPage} />
      <Route path="/newsletter/confirm" component={NewsletterPage} />
      <Route path="/newsletter/unsubscribe" component={NewsletterPage} />
      <Route path="/application" component={ApplicationPage} />
      <Route path="/food" component={FoodPage} />
      <Route path="/pharmacy" component={PharmacyPage} />
      <Route path="/grocery" component={GroceryPage} />
      <Route path="/parcel" component={ParcelPage} />
      <Route path="/laundry" component={LaundryPage} />
      <Route path="/trades" component={TradesPage} />
      <Route path="/shopping" component={ShoppingPage} />
      <Route path="/ride" component={RidePage} />
      <Route path="/orders" component={OrdersPage} />
      <Route path="/provider" component={ProviderPage} />
      <Route path="/driver" component={DriverPage} />
      <Route path="/admin" component={AdminPage} />
      <Route path="/account" component={AccountPage} />
      <Route path="/preferences" component={PreferencesPage} />
      <Route path="/payment-methods" component={PaymentMethodsPage} />
      <Route path="/privacy-security" component={PrivacySecurityPage} />
      <Route path="/:rest*" component={() => <Redirect to="/" />} />
    </Switch>
  );
  return <RuntimeRouter routes={routes} />;
}

function HomeRedirect() {
  return (
    <RuntimeProvider>
      <AppLayout>
        <RoleRouter />
      </AppLayout>
    </RuntimeProvider>
  );
}

function ClerkQueryClientCacheInvalidator() {
  const { addListener } = useClerk();
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const unsubscribe = addListener(({ user }) => {
      const userId = user?.id ?? null;
      if (
        prevUserIdRef.current !== undefined &&
        prevUserIdRef.current !== userId
      ) {
        queryClient.clear();
      }
      prevUserIdRef.current = userId;
    });
    return unsubscribe;
  }, [addListener, queryClient]);

  return null;
}

function ClerkProviderWithRoutes() {
  const [, setLocation] = useLocation();

  return (
    <ClerkProvider
      publishableKey={clerkPubKey}
      proxyUrl={clerkProxyUrl}
      appearance={clerkAppearance}
      signInUrl={`${basePath}/sign-in`}
      signUpUrl={`${basePath}/sign-up`}
      routerPush={(to) => setLocation(stripBase(to))}
      routerReplace={(to) => setLocation(stripBase(to), { replace: true })}
    >
      <QueryClientProvider client={queryClient}>
        <ClerkQueryClientCacheInvalidator />
        <ConversionLifecycle />
        <MetaPixel />
        <Switch>
          <Route path="/sign-in/*?" component={SignInPage} />
          <Route path="/sign-up/*?" component={SignUpPage} />
          <Route path="/terms" component={FinalMarketplaceTermsPage} />
          <Route path="/privacy" component={FinalPrivacyPolicyPage} />
          <Route path="/provider-terms" component={FinalMarketplaceTermsPage} />
          <Route path="/website-terms" component={WebsiteTermsPage} />
          <Route path="/cookies" component={CookiesPolicyPage} />
          <Route path="/email-disclaimer" component={EmailDisclaimerPage} />
          <Route path="/legal-acceptance" component={LegalAcceptanceRecordsPage} />
          <Route path="/refunds" component={RefundsPage} />
          <Route path="/fees" component={FeesPage} />
          <Route path="/contact" component={ContactPage} />
          <Route path="/independent-providers" component={IndependentProviderPage} />
          <Route path="/pharmacy-disclaimer" component={PharmacyDisclaimerPage} />
          <Route path="/rides-disclaimer" component={RidesDisclaimerPage} />
          <Route path="/" component={HomeRedirect} />
          <Route path="/:rest*" component={HomeRedirect} />
        </Switch>
        <Toaster />
        <CookieBanner />
      </QueryClientProvider>
    </ClerkProvider>
  );
}

function App() {
  return (
    <WouterRouter base={basePath}>
      <AppProvider>
        <ClerkProviderWithRoutes />
      </AppProvider>
    </WouterRouter>
  );
}

export default App;
