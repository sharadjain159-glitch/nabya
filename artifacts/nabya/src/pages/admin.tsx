import { acquisitionStageOptions } from '@/lib/admin-navigation';
import { getUserScopedQueryKey } from '@/lib/queryClient';
import { AdminDisputes } from '@/components/admin-disputes';
import { AdminProviderReadiness } from '@/components/admin-provider-readiness';
import { AdminServiceSetup } from '@/components/admin-service-setup';
import React, { useEffect, useState } from 'react';
import { AdminProviderDirectory } from '@/components/admin-provider-directory';
import { AdminNavigation, AdminPanelBoundary, AdminSystemStatus, currentAdminSection, type AdminSection } from '@/components/admin-workspace';
import {
  getGetDashboardSummaryQueryKey,
  getGetWorkerCoverageScopeQueryKey,
  getGetAdminWorkerInsuranceQueryKey,
  getListPendingDriverProfilesQueryKey,
  getListPendingProviderProfilesQueryKey,
  getListAcquisitionLeadsQueryKey,
  getListAcquisitionSupportCasesQueryKey,
  getListAcquisitionOutreachTemplatesQueryKey,
  useGetDashboardSummary,
  useGetWorkerCoverageScope,
  useGetAdminWorkerInsurance,
  useListPendingDriverProfiles,
  useListPendingProviderProfiles,
  useReviewDriverProfile,
  useReviewAdminWorkerInsuranceEvidence,
  useRecordAdminWorkerInsuranceReminder,
  useUpdateCommission,
  useListAcquisitionLeads,
  useCreateAcquisitionLead,
  useUpdateAcquisitionLead,
  useTransitionAcquisitionLead,
  useSetAcquisitionDriverEligibility,
  useLinkAcquisitionLead,
  useListAcquisitionSupportCases,
  useUpdateAcquisitionSupportCase,
  useListAcquisitionOutreachTemplates,
  getGetAdminCredentialQueryKey,
  getListAdminCredentialsQueryKey,
  getListAdminServiceReadinessQueryKey,
  useListAdminCredentials,
  useGetAdminCredential,
  useReviewAdminCredential,
  useListAdminServiceReadiness,
  useUpdateAdminServiceReadiness,
  type Phase5Service,
  type CredentialReviewInputLifecycle,
} from '@workspace/api-client-react';
import { Users, Store, Pill, Bike, DollarSign, Activity, Percent, Settings, Check, ShoppingBag, Truck, Shirt, Wrench, ChevronDown, Mail, Save, Plus, FileText, Link2, Inbox } from 'lucide-react';
import { format } from 'date-fns';
import { useToast } from '@/hooks/use-toast';
import { AdminTrustPanel } from '@/components/phase5-trust';
import { AdminPaymentRefunds } from '@/components/admin-payment-refunds';
import { AdminOperations } from '@/components/admin-operations';
import { AdminNewsletter } from '@/components/admin-newsletter';
import { AdminCompletions } from '@/components/admin-completions';
import { useUser } from '@clerk/react';
import { useQueryClient } from '@tanstack/react-query';

const providerReviewChecks: Record<string, string[]> = {
  food: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'food_business_registration_verified', 'food_safety_verified'],
  pharmacy: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'pharmacy_licence_verified', 'pharmacist_registration_verified', 'pharmacy_otc_scope_verified', 'pharmacy_insurance_verified'],
  grocery: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'food_business_registration_verified', 'food_safety_verified'],
  parcel: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'parcel_prohibited_goods_controls_verified', 'parcel_insurance_verified'],
  laundry: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'laundry_premises_safety_verified', 'laundry_custody_policy_verified'],
  trades: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'trade_licence_verified', 'trade_insurance_verified'],
  shopping: ['business_identity_verified', 'contact_verified', 'service_area_verified', 'offerings_verified', 'shopping_restricted_goods_controls_verified', 'shopping_returns_policy_verified'],
};


const courierCommonChecks = ['identity_verified', 'driver_licence_verified', 'vehicle_registration_verified', 'transport_requirements_verified', 'courier_insurance_verified'];
const courierServiceChecks: Record<string, string[]> = {
  food: ['safe_goods_handling_verified'],
  pharmacy: ['safe_goods_handling_verified', 'pharmacy_delivery_protocol_verified'],
  grocery: ['safe_goods_handling_verified'],
  parcel: ['dangerous_goods_controls_verified'],
  laundry: ['laundry_custody_controls_verified'],
  shopping: ['shopping_restricted_goods_controls_verified'],
  rides: ['rideshare_accreditation_verified', 'rides_vehicle_inspection_verified', 'rides_ctp_verified', 'rideshare_insurance_verified'],
};

const readableCheck = (value: string) => value.replaceAll('_', ' ').replace(/\bverified\b/g, '').trim();
const courierApprovalBlockerLabels = {
  ownership_missing: 'No persisted courier ownership account is linked to this profile.',
  ownership_suspended: 'The linked courier ownership account is suspended.',
  acquisition_link_missing: 'No acquisition application is linked to this courier profile.',
  acquisition_owner_mismatch: 'The acquisition application and courier ownership account belong to different users.',
  acquisition_category_service_mismatch: 'The acquisition category does not match this courier or driver service path.',
  acquisition_stage_not_under_review: 'The acquisition application is not ready for an operational review decision.',
  payout_not_ready: 'The courier must complete Stripe Connect payout onboarding before approval.',
} as const;

export default function AdminPage() {
  const { user, isLoaded, isSignedIn } = useUser();
  const [activeSection, setActiveSection] = useState<AdminSection>(currentAdminSection);
  useEffect(() => { const update = () => setActiveSection(currentAdminSection()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  const navigate = (section: AdminSection) => { setActiveSection(section); window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${section}`); };

  const canAccessAdmin =
    user?.publicMetadata?.role === 'admin' ||
    user?.publicMetadata?.nabyaAdmin === true;
  const { data: summary, isLoading, isError, error, refetch, isFetching: fetchingSummary, dataUpdatedAt: summaryUpdatedAt } = useGetDashboardSummary({
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin),
      queryKey: getUserScopedQueryKey(getGetDashboardSummaryQueryKey(), user?.id, 'admin'),
      refetchInterval: false,
      refetchOnWindowFocus: false,
    },
  });
  const { data: coverageScope, isError: isCoverageScopeError } = useGetWorkerCoverageScope({
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'compliance'),
      queryKey: getUserScopedQueryKey(getGetWorkerCoverageScopeQueryKey(), user?.id, 'admin'),
    },
  });
  const updateCommission = useUpdateCommission();
  const queryClient = useQueryClient();
  const {
    data: pendingProviderProfiles = [],
    isError: isProviderReviewError,
    isLoading: loadingProviders,
    isFetching: fetchingProviders,
    refetch: refreshProviders,
    dataUpdatedAt: providersUpdatedAt,
  } = useListPendingProviderProfiles({
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin),
      queryKey: getUserScopedQueryKey(getListPendingProviderProfilesQueryKey(), user?.id, 'admin'),
      refetchInterval: false,
      refetchOnWindowFocus: false,
    },
  });
  const {
    data: pendingDriverProfiles = [],
    isError: isDriverReviewError,
    isLoading: loadingDrivers,
    isFetching: fetchingDrivers,
    refetch: refreshDrivers,
    dataUpdatedAt: driversUpdatedAt,
  } = useListPendingDriverProfiles({
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin),
      queryKey: getUserScopedQueryKey(getListPendingDriverProfilesQueryKey(), user?.id, 'admin'),
      refetchInterval: false,
      refetchOnWindowFocus: false,
    },
  });
  const reviewDriverProfile = useReviewDriverProfile();
  const reviewInsurance = useReviewAdminWorkerInsuranceEvidence();
  const recordInsuranceReminder = useRecordAdminWorkerInsuranceReminder();
  const { toast } = useToast();

  const [editingCommission, setEditingCommission] = useState(false);
  const [commissionVal, setCommissionVal] = useState('');
  const [verifiedExternalRequirements, setVerifiedExternalRequirements] = useState<Set<string>>(new Set());
  const [reviewReasons, setReviewReasons] = useState<Record<string, string>>({});
  const [reviewEvidence, setReviewEvidence] = useState<Record<string, string>>({});
  const [insuranceDriverId, setInsuranceDriverId] = useState('');
  const [selectedEvidenceId, setSelectedEvidenceId] = useState('');
  const [insuranceReviewStatus, setInsuranceReviewStatus] = useState<'under_review' | 'verified' | 'rejected' | 'unable_to_verify'>('under_review');
  const [insuranceReviewNotes, setInsuranceReviewNotes] = useState('');
  const {
    data: workerInsurance,
    isError: isWorkerInsuranceError,
    isFetching: isWorkerInsuranceFetching,
  } = useGetAdminWorkerInsurance(insuranceDriverId, {
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'compliance' && insuranceDriverId),
      queryKey: getUserScopedQueryKey(getGetAdminWorkerInsuranceQueryKey(insuranceDriverId), user?.id, 'admin'),
    },
  });
  const [credentialServiceFilter, setCredentialServiceFilter] = useState<Phase5Service | ''>('');
  const [credentialSubjectFilter, setCredentialSubjectFilter] = useState<'provider' | 'courier' | ''>('');
  const [selectedCredentialId, setSelectedCredentialId] = useState('');
  const [credentialReviewStatus, setCredentialReviewStatus] = useState<CredentialReviewInputLifecycle>('under_review');
  const [credentialReviewNotes, setCredentialReviewNotes] = useState('');
  const credentialParams = {
    ...(credentialServiceFilter ? { service: credentialServiceFilter } : {}),
    ...(credentialSubjectFilter ? { subjectType: credentialSubjectFilter } : {}),
  };
  const {
    data: adminCredentials = [],
    isError: isCredentialListError,
  } = useListAdminCredentials(credentialParams, {
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'compliance'),
      queryKey: getUserScopedQueryKey(getListAdminCredentialsQueryKey(credentialParams), user?.id, 'admin'),
      refetchOnMount: 'always',
    },
  });
  const { data: selectedCredentialDetail } = useGetAdminCredential(selectedCredentialId, {
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'compliance' && selectedCredentialId),
      queryKey: getUserScopedQueryKey(getGetAdminCredentialQueryKey(selectedCredentialId), user?.id, 'admin'),
    },
  });
  const reviewAdminCredential = useReviewAdminCredential();
  const {
    data: serviceReadiness,
    isError: isServiceReadinessError,
    refetch: refreshServiceReadiness,
  } = useListAdminServiceReadiness({
    query: {
      enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'services'),
      queryKey: getUserScopedQueryKey(getListAdminServiceReadinessQueryKey(), user?.id, 'admin'),
      refetchOnMount: 'always',
    },
  });
  const updateServiceReadiness = useUpdateAdminServiceReadiness();

  // ACQUISITION QUERIES
  const { data: acquisitionLeads = [], isLoading: loadingLeads, isError: leadsError, refetch: refreshLeads } = useListAcquisitionLeads({
    query: { enabled: Boolean(isSignedIn && canAccessAdmin && ['support', 'couriers'].includes(activeSection)), queryKey: getUserScopedQueryKey(getListAcquisitionLeadsQueryKey(), user?.id, 'admin') }
  });
  const { data: acquisitionSupport = [], isLoading: loadingSupport, isError: supportError, isFetching: fetchingSupport, refetch: refreshSupport, dataUpdatedAt: supportUpdatedAt } = useListAcquisitionSupportCases({
    query: { enabled: Boolean(isSignedIn && canAccessAdmin), queryKey: getUserScopedQueryKey(getListAcquisitionSupportCasesQueryKey(), user?.id, 'admin'), refetchOnWindowFocus: false }
  });
  const { data: acquisitionTemplates = [] } = useListAcquisitionOutreachTemplates({
    query: { enabled: Boolean(isSignedIn && canAccessAdmin && activeSection === 'support'), queryKey: getUserScopedQueryKey(getListAcquisitionOutreachTemplatesQueryKey(), user?.id, 'admin') }
  });

  // ACQUISITION MUTATIONS
  const createLead = useCreateAcquisitionLead();
  const updateLead = useUpdateAcquisitionLead();
  const transitionLead = useTransitionAcquisitionLead();
  const setDriverEligibility = useSetAcquisitionDriverEligibility();
  const linkLead = useLinkAcquisitionLead();
  const updateSupportCase = useUpdateAcquisitionSupportCase();

  // ACQUISITION STATE
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [showNewLeadForm, setShowNewLeadForm] = useState(false);
  const [newLeadForm, setNewLeadForm] = useState({
    businessName: '', contactName: '', email: '', phone: '', category: 'food' as const, website: '', source: 'Manual Admin Entry', notes: '', independentProviderAcknowledged: true as const
  });
  const [showTemplates, setShowTemplates] = useState(false);
  const [templateCategory, setTemplateCategory] = useState('food');
  const [templateKind, setTemplateKind] = useState<'intro'|'follow_up'|'final_follow_up'|'interested_response'>('intro');

  const refreshWorkerInsurance = () => queryClient.invalidateQueries({
    queryKey: getGetAdminWorkerInsuranceQueryKey(insuranceDriverId),
  });

  const handleCredentialReview = (credentialId: string) => {
    reviewAdminCredential.mutate({
      id: credentialId,
      data: {
        lifecycle: credentialReviewStatus,
        ...(credentialReviewNotes.trim()
          ? { privateReviewNotes: credentialReviewNotes.trim() }
          : {}),
      },
    }, {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getListAdminCredentialsQueryKey(credentialParams) }),
          queryClient.invalidateQueries({ queryKey: getGetAdminCredentialQueryKey(credentialId) }),
        ]);
        toast({ title: 'Credential review recorded' });
      },
      onError: (err) => toast({
        title: 'Credential review failed',
        description: String(err),
        variant: 'destructive',
      }),
    });
  };

  const handleServiceReadinessUpdate = (
    service: Phase5Service,
    status: 'draft' | 'compliance_review' | 'ready' | 'live',
  ) => {
    updateServiceReadiness.mutate({
      service,
      data: { status },
    }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListAdminServiceReadinessQueryKey() });
        toast({
          title: `${service} readiness updated`,
          description: 'This control never auto-promotes a provider, driver, or credential.',
        });
      },
      onError: (err) => toast({
        title: 'Readiness update failed',
        description: String(err),
        variant: 'destructive',
      }),
    });
  };

  // Dashboard responses from newer servers include the saved commission.
  // Never seed an editable value with a client-side default.
  useEffect(() => {
    const serverCommission = (summary as (typeof summary & { commission?: number }) | undefined)?.commission;
    if (typeof serverCommission === 'number') setCommissionVal(String(serverCommission));
  }, [summary]);

  const handleSaveCommission = () => {
    const val = parseFloat(commissionVal);
    if (isNaN(val) || val < 0 || val > 100) {
      toast({ title: 'Invalid commission', description: 'Must be between 0 and 100', variant: 'destructive' });
      return;
    }

    if (!window.confirm(`Apply ${val}% to NEW provider item/service subtotals (excluding delivery and customer fee) and NEW ride fares? Existing quotes and payments stay unchanged. Courier commission stays 20%; the customer fee stays A$2.20. This does not enable LIVE payments.`)) return;
    updateCommission.mutate({ data: {
      commission: val, expectedCommission: summary?.commission, confirmedProspective: true,
    } }, {
      onSuccess: () => {
        setCommissionVal(String(val));
        toast({ title: 'Commission updated for new quotes only', description: 'Existing quotes and payments are unchanged. LIVE payment gates are unchanged.' });
        setEditingCommission(false);
        refetch();
      },
      onError: (err) => {
        toast({ title: 'Failed to update', description: String(err), variant: 'destructive' });
      }
    });
  };


  const handleDriverDecision = (
    driverId: string,
    decision: 'approve' | 'reject',
  ) => {
    const profile = pendingDriverProfiles.find(candidate => candidate.driverId === driverId);
    const reason = reviewReasons[driverId]?.trim() ?? '';
    const evidenceReference = reviewEvidence[driverId]?.trim() ?? '';
    const checklist = [...new Set([
      ...courierCommonChecks,
      ...(profile?.services.flatMap(service => courierServiceChecks[service] ?? []) ?? []),
    ])];
    if (reason.length < 10) {
      toast({ title: 'Review reason required', description: 'Record at least 10 characters explaining the decision.', variant: 'destructive' });
      return;
    }
    if (decision === 'approve' && (!verifiedExternalRequirements.has(driverId) || !evidenceReference)) {
      toast({
        title: 'Compliance evidence required',
        description: 'Complete the service checklist and record the external evidence reference before approval.',
        variant: 'destructive',
      });
      return;
    }
    reviewDriverProfile.mutate(
      {
        driverId,
        data: {
          decision,
          reason,
          checklist: decision === 'approve' ? checklist : [],
          evidenceReferences: decision === 'approve'
            ? checklist.map(check => ({ check, reference: evidenceReference }))
            : [],
        },
      },
      {
        onSuccess: async () => {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: getListPendingDriverProfilesQueryKey(),
            }),
            queryClient.invalidateQueries({
              queryKey: getGetDashboardSummaryQueryKey(),
            }),
          ]);
          toast({
            title: decision === 'approve' ? 'Courier or driver approved' : 'Courier or driver rejected',
            description: decision === 'approve'
              ? 'The profile can now receive matching marketplace work.'
              : 'The profile cannot receive marketplace work.',
          });
        },
        onError: err => toast({
          title: 'Courier or driver review failed',
          description: String(err),
          variant: 'destructive',
        }),
      },
    );
  };



  const handleCreateLead = (e: React.FormEvent) => {
    e.preventDefault();
    createLead.mutate({ data: newLeadForm }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: getListAcquisitionLeadsQueryKey() });
        setShowNewLeadForm(false);
        setNewLeadForm({
          businessName: '', contactName: '', email: '', phone: '', category: 'food', website: '', source: 'Manual Admin Entry', notes: '', independentProviderAcknowledged: true
        });
        toast({ title: 'Lead created' });
      },
      onError: (err) => toast({ title: 'Error creating lead', description: String(err), variant: 'destructive' })
    });
  };

  const handleUpdateLeadField = (leadId: string, updates: any) => {
    updateLead.mutate({ leadId, data: updates }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListAcquisitionLeadsQueryKey() });
        toast({ title: 'Lead updated' });
      },
      onError: (err) => toast({ title: 'Update failed', description: String(err), variant: 'destructive' })
    });
  };

  const handleTransitionLead = (leadId: string, stage: any) => {
    transitionLead.mutate({ leadId, data: { stage } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListAcquisitionLeadsQueryKey() });
        toast({ title: `Moved to ${stage.replace(/_/g, ' ')}` });
      },
      onError: (err) => toast({ title: 'Transition failed', description: String(err), variant: 'destructive' })
    });
  };

  const handleDriverEligibility = (leadId: string, approved: boolean) => {
    setDriverEligibility.mutate({ leadId, data: { approved } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListAcquisitionLeadsQueryKey() });
        toast({ title: approved ? 'Driver onboarding approved' : 'Driver onboarding approval revoked' });
      },
      onError: (err) => toast({ title: 'Driver approval failed', description: String(err), variant: 'destructive' }),
    });
  };

  if (!isLoaded) {
    return <div className="p-8 text-center animate-pulse">Checking admin access...</div>;
  }

  if (!isSignedIn || !canAccessAdmin) {
    return <div role="alert" className="container mx-auto max-w-xl px-4 py-16 pb-24 text-center">
      <Settings className="mx-auto mb-5 h-12 w-12 text-primary" />
      <h1 className="font-display text-3xl font-black">Admin access required</h1>
      <p className="mt-3 text-muted-foreground">This dashboard is restricted to authorized NABYA operations accounts.</p>
    </div>;
  }

  return <div className="mx-auto w-full max-w-[1440px] px-4 py-6 pb-24 sm:px-6 md:pb-8">
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div><h1 className="text-3xl font-bold tracking-tight">Marketplace Admin</h1><p className="mt-2 text-sm text-muted-foreground">Manage partners, service availability and customer payments.</p></div>
      <span className="rounded-lg border border-border bg-card px-3 py-2 text-sm font-semibold">{summary?.reportMode ? `${summary.reportMode.toUpperCase()} workspace` : 'Mode being checked'}</span>
    </header>
    <AdminSystemStatus />
    <div className="grid min-w-0 gap-6 xl:grid-cols-[220px_minmax(0,1fr)]">
      <aside className="min-w-0 self-start xl:sticky xl:top-24"><AdminNavigation active={activeSection} onChange={navigate} /></aside>
      <section className="min-w-0" aria-label="Admin section"><AdminPanelBoundary key={activeSection}>
{activeSection === 'overview' && <>{isLoading && <p role="status" className="mb-5 text-sm">Loading marketplace totals…</p>}
{isError && <div role="alert" className="mb-5 rounded-xl border border-border bg-card p-5"><h2 className="font-semibold">Marketplace totals could not be loaded</h2><p className="mt-2 text-sm text-muted-foreground">The other sections remain available.</p><button type="button" onClick={() => void refetch()} className="mt-3 rounded-lg border border-border px-3 py-2 text-sm font-semibold">Retry totals</button></div>}
      <AdminOperations
        snapshot={{
          activeRequests: summary?.activeRequests,
          completedTransactions: summary?.completedTransactions,
          refundExceptions: summary?.refundReconciliationPendingCount,
          pendingProviders: loadingProviders || isProviderReviewError ? undefined : pendingProviderProfiles.length,
          pendingCouriers: loadingDrivers || isDriverReviewError ? undefined : pendingDriverProfiles.length,
          openSupport: loadingSupport || supportError ? undefined : acquisitionSupport.filter(item => item.status !== 'resolved').length,
          summaryState: isError ? 'error' : isLoading || !summary ? 'loading' : 'available',
          providerState: isProviderReviewError ? 'error' : loadingProviders ? 'loading' : 'available',
          courierState: isDriverReviewError ? 'error' : loadingDrivers ? 'loading' : 'available',
          supportState: supportError ? 'error' : loadingSupport ? 'loading' : 'available',
          observedAt: summaryUpdatedAt && providersUpdatedAt && driversUpdatedAt && supportUpdatedAt
            ? Math.min(summaryUpdatedAt, providersUpdatedAt, driversUpdatedAt, supportUpdatedAt) : undefined,
        }}
        refreshing={fetchingSummary || fetchingProviders || fetchingDrivers || fetchingSupport}
        onRefresh={() => { void Promise.allSettled([refetch(), refreshProviders(), refreshDrivers(), refreshSupport()]); }}
      />
<section aria-label="Recorded marketplace totals" className="mb-6 rounded-xl border border-border bg-card p-5">
<h2 className="text-xl font-bold">Marketplace totals</h2><p className="mt-1 text-sm text-muted-foreground">{summary?.reportMode?.toUpperCase() ?? 'Unknown mode'} · captured amounts before refunds. TEST amounts are not real revenue.</p>
<dl className="mt-5 grid gap-5 sm:grid-cols-3">
<div><dt className="text-sm text-muted-foreground">Captured marketplace value</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{summary ? `A$${summary.grossMarketplaceValue.toFixed(2)}` : 'Unavailable'}</dd></div>
<div><dt className="text-sm text-muted-foreground">Gross captured commission</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{summary ? `A$${summary.commissionEarned.toFixed(2)}` : 'Unavailable'}</dd></div>
<div><dt className="text-sm text-muted-foreground">Customer refunds</dt><dd className="mt-1 text-2xl font-semibold tabular-nums">{summary?.customerRefunded !== undefined ? `A$${summary.customerRefunded.toFixed(2)}` : 'Unavailable'}</dd></div>
</dl></section>      <div className="mt-12 bg-card border border-border rounded-3xl p-8 shadow-sm">
        <h2 className="text-2xl font-bold font-display mb-6">Captured Service Value History</h2>
        <p className="mb-4 text-sm text-muted-foreground">Gross captured service value before refunds, excluding the customer fee, in the active Stripe mode.</p>
        {summary && summary.revenue.length === 0 && <p className="text-sm text-muted-foreground">No captured payments in this mode.</p>}
        <div className="h-64 flex items-end gap-2 w-full">
          {summary?.revenue?.map((point, i) => {
            const max = Math.max(1, ...summary.revenue.map(r => r.value));
            const height = Math.max((point.value / max) * 100, 2);
            return (
              <div key={i} className="h-full flex-1 flex flex-col justify-end items-center group relative">
                {/* Tooltip */}
                <div className="absolute -top-10 opacity-0 group-hover:opacity-100 transition-opacity bg-foreground text-background text-xs font-bold px-2 py-1 rounded z-10 whitespace-nowrap">
                  ${point.value.toFixed(2)}
                </div>
                <div
                  className="w-full bg-primary/20 hover:bg-primary transition-all rounded-t-sm"
                  style={{ height: `${height}%` }}
                />
                <div className="text-[10px] font-medium text-muted-foreground mt-2 truncate w-full text-center">
                  {point.label}
                </div>
              </div>
            );
          })}
        </div>
      </div>
</>}
{activeSection === 'providers' && <><AdminProviderDirectory /></>}
{activeSection === 'couriers' && <>      <section aria-labelledby="driver-approvals" className="mb-8">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h2 id="driver-approvals" className="font-display text-2xl font-bold">Courier & driver approvals</h2>
            <p className="mt-1 text-sm text-muted-foreground">Review operational capabilities and confirm external evidence before enabling jobs.</p>
          </div>
          <span className="rounded-full bg-amber-500/10 px-3 py-1 text-sm font-bold text-amber-700 dark:text-amber-300">
            {pendingDriverProfiles.length} pending
          </span>
        </div>
        {isDriverReviewError ? (
          <div role="alert" className="rounded-2xl border border-destructive/30 bg-destructive/5 p-5 text-sm text-destructive">
            We couldn’t load courier and driver applications. Please try again.
          </div>
        ) : pendingDriverProfiles.length === 0 ? (
          <div className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground">
            No courier or driver applications are waiting for review.
          </div>
        ) : (
          <div className="grid gap-4">
            {pendingDriverProfiles.map(profile => (
              <article key={profile.driverId} className="rounded-2xl border border-border bg-card p-5 shadow-sm">
                <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-display text-xl font-black">{profile.name}</h3>
                      <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-black uppercase tracking-wider text-primary">
                        {profile.services.includes('rides') ? 'Courier + rides' : 'Courier'}
                      </span>

                    </div>
                    <p className="mt-2 text-sm text-muted-foreground">{profile.serviceArea}</p>
                    <div className="mt-3 grid gap-1 text-sm">
                      <span><strong>Email:</strong> {profile.contactEmail}</span>
                      <span><strong>Phone:</strong> {profile.contactPhone}</span>
                      <span><strong>Vehicle:</strong> {profile.vehicle}</span>
                      <span><strong>Registration:</strong> {profile.registration}</span>
                      <span><strong>Capabilities:</strong> {profile.services.join(', ')}</span>
                      <span><strong>Available after approval:</strong> {profile.available ? 'Yes' : 'No'}</span>
                      <span><strong>Requirements acknowledged:</strong> {profile.transportRequirementsAcknowledged ? 'Yes' : 'No'}</span>
                    </div>
                    {profile.approvalBlockers.length > 0 && (
                      <div role="status" className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-100">
                        <p className="font-bold">Approval is not ready</p>
                        <ul className="mt-1 list-disc space-y-1 pl-5">
                          {profile.approvalBlockers.map(blocker => (
                            <li key={blocker}>{courierApprovalBlockerLabels[blocker]}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <div className="mt-4 rounded-xl border border-border bg-muted/30 p-3">
                      <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Required compliance checklist</p>
                      <ul className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
                        {[...new Set([...courierCommonChecks, ...profile.services.flatMap(service => courierServiceChecks[service] ?? [])])].map(check => <li key={check}>• {readableCheck(check)}</li>)}
                      </ul>
                      <label className="mt-3 flex items-start gap-2 text-sm font-medium">
                      <input
                        type="checkbox"
                        checked={verifiedExternalRequirements.has(profile.driverId)}
                        onChange={event => setVerifiedExternalRequirements(current => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(profile.driverId);
                          else next.delete(profile.driverId);
                          return next;
                        })}
                        className="mt-0.5 h-4 w-4 accent-primary"
                      />
                      <span>I completed every listed check against genuine external evidence.</span>
                      </label>
                      <label className="mt-3 block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                        Evidence reference
                        <input value={reviewEvidence[profile.driverId] ?? ''} onChange={event => setReviewEvidence(current => ({ ...current, [profile.driverId]: event.target.value }))} placeholder="Licence, insurance, vehicle, registry, or review case ID" className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm font-normal normal-case tracking-normal text-foreground" />
                      </label>
                      <label className="mt-3 block text-xs font-bold uppercase tracking-wider text-muted-foreground">
                        Decision reason
                        <textarea value={reviewReasons[profile.driverId] ?? ''} onChange={event => setReviewReasons(current => ({ ...current, [profile.driverId]: event.target.value }))} minLength={10} maxLength={1000} className="mt-1 min-h-20 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm font-normal normal-case tracking-normal text-foreground" />
                      </label>

                    </div>
                  </div>
                  <div className="flex shrink-0 flex-row gap-2 lg:flex-col">

                    <button
                      type="button"
                      onClick={() => handleDriverDecision(profile.driverId, 'approve')}
                      disabled={reviewDriverProfile.isPending || !profile.approvalReady}
                      title={!profile.approvalReady ? 'Resolve the listed approval requirements first.' : undefined}
                      className="rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDriverDecision(profile.driverId, 'reject')}
                      disabled={reviewDriverProfile.isPending || !profile.rejectionReady}
                      title={!profile.rejectionReady ? 'Resolve the ownership and acquisition-link requirements first.' : undefined}
                      className="rounded-xl border border-destructive/40 px-4 py-2.5 text-sm font-bold text-destructive hover:bg-destructive/10 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

</>}
{activeSection === 'services' && <><AdminServiceSetup /><section className="my-6 rounded-xl border border-border bg-card p-5">        <div className="mt-6 border-t border-border pt-5">
          <h2 className="text-xl font-bold">Service readiness controls</h2>
          <p className="mt-1 text-xs text-muted-foreground">Controls are administrative only and never auto-promote profiles or evidence.</p>
          {isServiceReadinessError ? <div role="alert" className="mt-3 text-sm text-destructive">Service readiness could not be loaded. <button type="button" onClick={() => void refreshServiceReadiness()} className="ml-2 font-semibold underline">Retry service settings</button></div> : (
            <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {(serviceReadiness?.services ?? []).map((item) => (
                <label key={item.service} className="rounded-xl border border-border bg-background p-3 text-sm font-semibold">
                  <span className="block capitalize">{item.service}</span>
                  <select
                    value={item.status}
                    onChange={(event) => handleServiceReadinessUpdate(item.service, event.target.value as 'draft' | 'compliance_review' | 'ready' | 'live')}
                    className="mt-2 w-full rounded-lg border border-border bg-card px-2 py-1 font-normal"
                    data-testid={`select-service-readiness-${item.service}`}
                  >
                    {(['draft', 'compliance_review', 'ready', 'live'] as const).map((status) => <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>)}
                  </select>
                </label>
              ))}
            </div>
          )}
        </div>
</section><AdminProviderReadiness /></>}
{activeSection === 'payments' && <><AdminPaymentRefunds /><AdminDisputes activeMode={summary?.reportMode} /><AdminCompletions />      <section className="mb-8 rounded-xl border border-border bg-card p-4 text-sm" aria-label="Recorded pricing and payment accounting">
        <p className="font-bold">Recorded payment accounting — not net revenue or bank payouts</p>
        <p>Amounts below cover {summary?.reportMode ? summary.reportMode.toUpperCase() : 'Unavailable'} payments only; TEST and LIVE are never added together. TEST amounts are not real revenue. Payments with no recorded mode are excluded ({summary?.excludedUnclassifiedPaymentCount ?? 'Unavailable'}).</p>
        <p>Captured commission (gross): A${summary?.capturedCommissionGross?.toFixed(2) ?? 'Unavailable'}; customer fees (gross): A${summary?.customerFeeGross?.toFixed(2) ?? 'Unavailable'}.</p>
        <p>Verified customer refunds: A${summary?.customerRefunded?.toFixed(2) ?? 'Unavailable'}; disputed gross: A${summary?.disputedGross?.toFixed(2) ?? 'Unavailable'}; refunds needing reconciliation: {summary?.refundReconciliationPendingCount ?? 'Unavailable'}.</p>
        <p>Gross marketplace value is captured service value before refunds, excluding the customer fee. Commission is gross captured commission.</p>
        <p>Captured TEST payments: {summary?.capturedTestCount ?? 'Unavailable'}; LIVE payments: {summary?.capturedLiveCount ?? 'Unavailable'}. Historical totals use recorded amounts, not the current rate.</p>
      </section>

</>}
{activeSection === 'support' && <>      {/* PROVIDER ACQUISITION CRM */}
      <section aria-labelledby="provider-acquisition" className="mb-8">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-4">
          <div>
            <h2 id="provider-acquisition" className="text-2xl font-bold font-display flex items-center gap-2">
              <Users className="w-6 h-6 text-primary" />
              Acquisition Leads & Interest
            </h2>
            <p className="text-sm text-muted-foreground mt-1">Manage prospective providers, track outreach, and support applicants before onboarding.</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={() => setShowTemplates(!showTemplates)} className="px-4 py-2 bg-muted text-foreground font-bold rounded-xl text-sm border border-border hover:bg-muted/80 flex items-center gap-2">
              <Mail className="w-4 h-4" /> Templates
            </button>
            <button onClick={() => setShowNewLeadForm(!showNewLeadForm)} className="px-4 py-2 bg-primary text-primary-foreground font-bold rounded-xl text-sm shadow-sm hover:bg-primary/90 flex items-center gap-2">
              <Plus className="w-4 h-4" /> Add Lead
            </button>
          </div>
        </div>

        {showTemplates && (
          <div className="mb-6 p-5 bg-card border border-border rounded-2xl shadow-sm">
            <h3 className="font-bold mb-4 flex items-center gap-2"><Mail className="w-5 h-5 text-muted-foreground" /> Draft Outreach Templates</h3>
            <div className="flex flex-wrap gap-4 mb-4">
              <div className="flex-1 min-w-[200px]">
                <label className="text-xs font-bold uppercase text-muted-foreground mb-1 block">Category</label>
                <select value={templateCategory} onChange={e => setTemplateCategory(e.target.value)} className="w-full p-2 border border-border rounded-lg bg-background text-sm font-medium">
                  {['food', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping', 'rides'].map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>
              <div className="flex-1 min-w-[200px]">
                <label className="text-xs font-bold uppercase text-muted-foreground mb-1 block">Kind</label>
                <select value={templateKind} onChange={e => setTemplateKind(e.target.value as any)} className="w-full p-2 border border-border rounded-lg bg-background text-sm font-medium">
                  <option value="intro">Initial Introduction</option>
                  <option value="follow_up">Short Follow-up</option>
                  <option value="final_follow_up">Final Follow-up</option>
                  <option value="interested_response">Interested Response</option>
                </select>
              </div>
            </div>

            {acquisitionTemplates.filter(t => t.category === templateCategory && t.kind === templateKind).map(t => (
              <div key={`${t.category}-${t.kind}`} className="bg-muted/30 p-4 rounded-xl border border-border">
                <div className="flex items-center gap-2 mb-3">
                  <span className="px-2 py-0.5 bg-amber-500/10 text-amber-700 text-xs font-bold uppercase tracking-wider rounded-md border border-amber-500/20">Draft Only - No Send</span>
                  <span className="text-xs text-muted-foreground">Previewing template</span>
                </div>
                <div className="font-bold text-sm mb-2">Subject: {t.subject}</div>
                <div className="text-sm bg-background p-4 rounded-lg border border-border whitespace-pre-wrap">{t.body}</div>
              </div>
            ))}
          </div>
        )}

        {showNewLeadForm && (
          <form onSubmit={handleCreateLead} className="mb-6 p-5 bg-card border border-border rounded-2xl shadow-sm">
            <h3 className="font-bold mb-4">Add Manual Lead</h3>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 mb-4">
              <input required value={newLeadForm.businessName} onChange={e => setNewLeadForm({...newLeadForm, businessName: e.target.value})} placeholder="Business Name *" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <input value={newLeadForm.contactName} onChange={e => setNewLeadForm({...newLeadForm, contactName: e.target.value})} placeholder="Contact Name" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <input required type="email" value={newLeadForm.email} onChange={e => setNewLeadForm({...newLeadForm, email: e.target.value})} placeholder="Email *" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <input value={newLeadForm.phone} onChange={e => setNewLeadForm({...newLeadForm, phone: e.target.value})} placeholder="Phone" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <select required value={newLeadForm.category} onChange={e => setNewLeadForm({...newLeadForm, category: e.target.value as any})} className="p-2 border border-border rounded-lg bg-background text-sm">
                {['food', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping', 'rides'].map(c => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              <input value={newLeadForm.website} onChange={e => setNewLeadForm({...newLeadForm, website: e.target.value})} placeholder="Website URL" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <input required value={newLeadForm.source} onChange={e => setNewLeadForm({...newLeadForm, source: e.target.value})} placeholder="Source *" className="p-2 border border-border rounded-lg bg-background text-sm" />
              <input value={newLeadForm.notes} onChange={e => setNewLeadForm({...newLeadForm, notes: e.target.value})} placeholder="Internal Notes" className="p-2 border border-border rounded-lg bg-background text-sm sm:col-span-2" />
            </div>
            <div className="flex gap-2">
              <button type="submit" disabled={createLead.isPending} className="px-4 py-2 bg-primary text-primary-foreground font-bold rounded-lg text-sm shadow-sm disabled:opacity-50">Save Lead</button>
              <button type="button" onClick={() => setShowNewLeadForm(false)} className="px-4 py-2 bg-muted text-foreground font-bold rounded-lg text-sm">Cancel</button>
            </div>
          </form>
        )}

        {leadsError ? <div role="alert" className="rounded-xl border border-border p-5 text-sm">Applications could not be loaded. <button type="button" onClick={() => void refreshLeads()} className="ml-2 font-semibold underline">Retry applications</button></div> : loadingLeads ? (
          <div className="text-center p-8 bg-card rounded-2xl border border-border animate-pulse text-muted-foreground text-sm font-bold">Loading leads...</div>
        ) : acquisitionLeads.length === 0 ? (
          <div className="text-center p-8 bg-card rounded-2xl border border-border text-muted-foreground text-sm">No leads in the pipeline.</div>
        ) : (
          <div className="space-y-4">
            {acquisitionLeads.map(lead => {
              const isSelected = selectedLeadId === lead.id;

              return (
                <div key={lead.id} className="bg-card border border-border rounded-2xl overflow-hidden shadow-sm">
                  <div
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 cursor-pointer hover:bg-muted/30 transition-colors"
                    onClick={() => setSelectedLeadId(isSelected ? null : lead.id)}
                  >
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-bold text-lg">{lead.businessName}</span>
                        <span className="px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-bold uppercase tracking-wider">{lead.category}</span>
                        <span className="px-2 py-0.5 rounded-full bg-muted text-foreground text-[10px] font-bold uppercase tracking-wider">{lead.stage.replace(/_/g, ' ')}</span>
                        {lead.accountCreated && <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold uppercase tracking-wider">Account</span>}
                        {lead.driverEligibilityApproved && <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold uppercase tracking-wider">Driver track approved</span>}
                      </div>
                      <div className="text-sm text-muted-foreground flex gap-4">
                        <span>{lead.email}</span>
                        {lead.phone && <span>{lead.phone}</span>}
                        <span>Created {format(new Date(lead.createdAt), 'MMM d, yyyy')}</span>
                      </div>
                    </div>
                    <ChevronDown className={`w-5 h-5 text-muted-foreground transition-transform ${isSelected ? 'rotate-180' : ''}`} />
                  </div>

                  {isSelected && (
                    <div className="p-4 border-t border-border bg-muted/10 grid md:grid-cols-2 gap-6">
                      <div className="space-y-4">
                        {(['application_started', 'more_information_required'].includes(lead.stage) && !lead.linkedProviderId && !lead.linkedDriverId && lead.category !== 'trades') && (
                          <div>
                            <label className="text-xs font-bold uppercase text-muted-foreground block mb-1">Driver onboarding eligibility</label>
                            <p className="text-xs text-muted-foreground mb-2">Approve only after verifying this is a courier or driver application. An invitation alone does not grant access.</p>
                            <button
                              type="button"
                              className="px-3 py-2 border border-border rounded-lg text-sm font-semibold hover:bg-muted disabled:opacity-50"
                              disabled={setDriverEligibility.isPending}
                              onClick={() => handleDriverEligibility(lead.id, !lead.driverEligibilityApproved)}
                            >
                              {lead.driverEligibilityApproved ? 'Revoke driver approval' : 'Approve driver onboarding'}
                            </button>
                          </div>
                        )}
                        <div>
                          <label className="text-xs font-bold uppercase text-muted-foreground block mb-1">Application stage</label>
                          <div className="flex gap-2">
                            <select
                              aria-label={`Application stage for ${lead.businessName}`}
                              value={lead.stage}
                              onChange={(e) => handleTransitionLead(lead.id, e.target.value)}
                              className="p-2 border border-border rounded-lg bg-background text-sm flex-1 font-medium"
                              disabled={transitionLead.isPending || acquisitionStageOptions(lead.stage, Boolean(lead.linkedProviderId)).length === 0}
                            >
                              <option value={lead.stage}>{lead.stage.replaceAll('_', ' ')}</option>
                              {acquisitionStageOptions(lead.stage, Boolean(lead.linkedProviderId)).map(stage => <option key={stage} value={stage}>{stage.replaceAll('_', ' ')}</option>)}
                            </select>
                          </div>
                          {lead.linkedProviderId && <p className="mt-2 text-xs text-muted-foreground">Use Providers to review, approve or suspend this business. Application stages do not activate a provider.</p>}
                        </div>

                        <div>
                          <label className="text-xs font-bold uppercase text-muted-foreground block mb-1">Notes</label>
                          <textarea
                            defaultValue={lead.notes || ''}
                            onBlur={(e) => {
                              if (e.target.value !== lead.notes) {
                                handleUpdateLeadField(lead.id, { notes: e.target.value });
                              }
                            }}
                            className="w-full p-2 border border-border rounded-lg bg-background text-sm resize-none"
                            rows={3}
                            placeholder="Add internal notes..."
                          />
                        </div>

                        {(!lead.accountCreated || !lead.ownershipLinked) && (
                          <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl">
                            <label className="text-xs font-bold uppercase text-amber-800 block mb-2"><Link2 className="w-3 h-3 inline mr-1"/> Link User / Provider</label>
                            <div className="flex gap-2 mb-2">
                              <input id={`clerk-${lead.id}`} placeholder="Clerk User ID" className="flex-1 p-2 border border-amber-500/20 rounded-lg bg-background text-sm" />
                            </div>
                            <div className="flex gap-2 mb-2">
                              <input id={`prov-${lead.id}`} placeholder={lead.category === 'rides' ? "Driver ID" : "Provider ID"} className="flex-1 p-2 border border-amber-500/20 rounded-lg bg-background text-sm" />
                            </div>
                            <button
                              onClick={() => {
                                const cId = (document.getElementById(`clerk-${lead.id}`) as HTMLInputElement).value;
                                const pId = (document.getElementById(`prov-${lead.id}`) as HTMLInputElement).value;
                                if (!cId) {
                                  toast({ title: 'Clerk User ID required', variant: 'destructive'});
                                  return;
                                }
                                const payload: any = { clerkUserId: cId };
                                if (pId) {
                                  if (lead.category === 'rides') payload.driverId = pId;
                                  else payload.providerId = pId;
                                }
                                linkLead.mutate({ leadId: lead.id, data: payload }, {
                                  onSuccess: () => {
                                    queryClient.invalidateQueries({ queryKey: getListAcquisitionLeadsQueryKey() });
                                    toast({ title: 'Lead linked successfully' });
                                  },
                                  onError: (err) => toast({ title: 'Link failed', description: String(err), variant: 'destructive' })
                                });
                              }}
                              disabled={linkLead.isPending}
                              className="px-3 py-1.5 bg-amber-100 text-amber-800 font-bold rounded-lg text-xs"
                            >
                              Link Account
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="space-y-4">
                        <div>
                          <label className="text-xs font-bold uppercase text-muted-foreground block mb-1">Applicant Next Step</label>
                          <textarea
                            defaultValue={lead.nextStep || ''}
                            onBlur={(e) => {
                              if (e.target.value !== lead.nextStep) {
                                handleUpdateLeadField(lead.id, { nextStep: e.target.value });
                              }
                            }}
                            className="w-full p-2 border border-border rounded-lg bg-background text-sm resize-none"
                            rows={2}
                            placeholder="What should the applicant do next? (Visible to them)"
                          />
                        </div>

                        <div>
                          <label className="text-xs font-bold uppercase text-muted-foreground block mb-1">Requested Information</label>
                          <div className="bg-background border border-border p-2 rounded-lg mb-2 text-sm">
                            {(lead.requestedInformation || []).map((info, idx) => (
                              <div key={idx} className="flex justify-between items-center bg-muted p-1 px-2 rounded mb-1">
                                <span>{info}</span>
                                <button onClick={() => {
                                  const filtered = lead.requestedInformation?.filter((_, i) => i !== idx);
                                  handleUpdateLeadField(lead.id, { requestedInformation: filtered });
                                }} className="text-muted-foreground hover:text-destructive">&times;</button>
                              </div>
                            ))}
                            {(!lead.requestedInformation || lead.requestedInformation.length === 0) && <span className="text-muted-foreground px-2">None</span>}
                          </div>
                          <div className="flex gap-2">
                            <input id={`req-${lead.id}`} placeholder="Add request..." className="flex-1 p-2 border border-border rounded-lg bg-background text-sm" />
                            <button onClick={() => {
                              const input = document.getElementById(`req-${lead.id}`) as HTMLInputElement;
                              const val = input.value.trim();
                              if (val) {
                                const current = lead.requestedInformation || [];
                                handleUpdateLeadField(lead.id, { requestedInformation: [...current, val] });
                                input.value = '';
                              }
                            }} className="px-3 py-1.5 bg-muted font-bold rounded-lg text-xs">Add</button>
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={lead.pendingLegalConfirmation}
                            onChange={(e) => handleUpdateLeadField(lead.id, { pendingLegalConfirmation: e.target.checked })}
                            className="w-4 h-4 accent-amber-600"
                          />
                          <label className="text-sm font-bold text-amber-800 dark:text-amber-300">Unresolved category-specific legal/regulatory review (not final-document delivery)</label>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* SUPPORT CASES */}
      <section aria-labelledby="acquisition-support" className="mb-8">
        <h2 id="acquisition-support" className="text-xl font-bold font-display flex items-center gap-2 mb-4">
          <Inbox className="w-5 h-5 text-primary" />
          Acquisition Support Cases
        </h2>

        {supportError ? <div role="alert" className="rounded-xl border border-border p-5 text-sm">Applicant support could not be loaded. <button type="button" onClick={() => void refreshSupport()} className="ml-2 font-semibold underline">Retry applicant support</button></div> : loadingSupport ? (
          <div className="text-center p-6 bg-card rounded-xl border border-border animate-pulse text-muted-foreground text-sm font-bold">Loading cases...</div>
        ) : acquisitionSupport.length === 0 ? (
          <div className="text-center p-6 bg-card rounded-xl border border-border text-muted-foreground text-sm">No support cases found.</div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {acquisitionSupport.map(c => (
              <div key={c.id} className="bg-card border border-border rounded-xl p-4 shadow-sm">
                <div className="flex justify-between items-start mb-2">
                  <h3 className="font-bold text-sm pr-2">{c.subject}</h3>
                  <select
                    value={c.status}
                    onChange={(e) => updateSupportCase.mutate({ caseId: c.id, data: { status: e.target.value as any } }, {
                      onSuccess: () => queryClient.invalidateQueries({ queryKey: getListAcquisitionSupportCasesQueryKey() })
                    })}
                    disabled={updateSupportCase.isPending}
                    className={`text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full outline-none border-0 ${
                      c.status === 'open' ? 'bg-primary/10 text-primary' :
                      c.status === 'in_progress' ? 'bg-amber-100 text-amber-800' :
                      'bg-muted text-muted-foreground'
                    }`}
                  >
                    <option value="open">Open</option>
                    <option value="in_progress">In Progress</option>
                    <option value="resolved">Resolved</option>
                  </select>
                </div>
                <div className="text-xs text-muted-foreground mb-3">Lead ID: {c.leadId.slice(0,8)}...</div>

                <div className="space-y-2 mb-3 max-h-32 overflow-y-auto">
                  {c.messages.map(m => (
                    <div key={m.id} className={`p-2 rounded-lg text-xs ${m.authorType === 'admin' ? 'bg-primary/10 ml-4' : 'bg-muted mr-4'}`}>
                      <div className="font-bold mb-1">{m.authorType === 'admin' ? 'NABYA' : 'Applicant'}</div>
                      <div className="whitespace-pre-wrap break-words">{m.body}</div>
                    </div>
                  ))}
                </div>

                <div className="flex gap-2">
                  <input id={`msg-${c.id}`} placeholder="Reply..." className="flex-1 p-2 border border-border rounded-lg bg-background text-xs" />
                  <button onClick={() => {
                    const input = document.getElementById(`msg-${c.id}`) as HTMLInputElement;
                    const val = input.value.trim();
                    if (val) {
                      updateSupportCase.mutate({ caseId: c.id, data: { message: val } }, {
                        onSuccess: () => {
                          queryClient.invalidateQueries({ queryKey: getListAcquisitionSupportCasesQueryKey() });
                          input.value = '';
                        }
                      });
                    }
                  }} className="px-3 py-1.5 bg-primary text-primary-foreground font-bold rounded-lg text-xs">Reply</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

<AdminTrustPanel /></>}
{activeSection === 'newsletter' && <AdminNewsletter />}
{activeSection === 'compliance' && <>      <section className="mb-8 rounded-3xl border border-border bg-card p-6" aria-labelledby="phase6-credential-review-heading">
        <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
          <div>

            <h2 id="phase6-credential-review-heading" className="mt-1 text-2xl font-bold font-display">Marketplace credentials</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
              Review service-specific evidence, expiry and jurisdiction. NABYA records and reviews evidence; it does not certify credentials or imply government endorsement.
            </p>
          </div>
          <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-black uppercase tracking-wide text-amber-800">Admin-only private records</span>
        </div>

        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold">Service filter
            <select
              value={credentialServiceFilter}
              onChange={(event) => setCredentialServiceFilter(event.target.value as Phase5Service | '')}
              className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal"
              data-testid="select-admin-credential-service"
            >
              <option value="">All services</option>
              {(['food', 'rides', 'pharmacy', 'grocery', 'parcel', 'laundry', 'trades', 'shopping'] as Phase5Service[]).map((service) => (
                <option key={service} value={service}>{service}</option>
              ))}
            </select>
          </label>
          <label className="text-sm font-semibold">Owner type
            <select
              value={credentialSubjectFilter}
              onChange={(event) => setCredentialSubjectFilter(event.target.value as 'provider' | 'courier' | '')}
              className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal"
              data-testid="select-admin-credential-owner"
            >
              <option value="">Providers and drivers</option>
              <option value="provider">Provider</option>
              <option value="courier">Driver</option>
            </select>
          </label>
        </div>

        {isCredentialListError ? (
          <p role="alert" className="mt-4 text-sm text-destructive">Credential records could not be loaded.</p>
        ) : (
          <div className="mt-5 space-y-3">
            {adminCredentials.length ? adminCredentials.map((credential) => (
              <article key={credential.id} className="rounded-2xl border border-border bg-background p-4" data-testid={`row-admin-credential-${credential.id}`}>
                <button type="button" onClick={() => {
                  setSelectedCredentialId(credential.id);
                  setCredentialReviewStatus(credential.lifecycle === 'superseded' ? 'under_review' : credential.lifecycle as CredentialReviewInputLifecycle);
                  setCredentialReviewNotes(credential.privateReviewNotes ?? '');
                }} className="w-full text-left" data-testid={`button-view-admin-credential-${credential.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold">{credential.service} · {credential.credentialType}</span>
                    <span className="text-xs font-black uppercase tracking-wide text-primary">{credential.lifecycle.replaceAll('_', ' ')}</span>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {credential.subjectType} · {credential.jurisdiction ?? 'Jurisdiction not recorded'} · expires {credential.expiryDate}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Private credential ref: {credential.credentialNumber ?? 'Not supplied'} · policy ref: {credential.insurancePolicyReference ?? 'Not supplied'}
                  </p>
                </button>
                {selectedCredentialId === credential.id && (
                  <div className="mt-4 border-t border-border pt-4">
                    <label className="block text-sm font-semibold">Review decision
                      <select
                        value={credentialReviewStatus}
                        onChange={(event) => setCredentialReviewStatus(event.target.value as CredentialReviewInputLifecycle)}
                        className="mt-1 w-full rounded-xl border border-border bg-card px-3 py-2 font-normal"
                        data-testid={`select-review-status-${credential.id}`}
                      >
                        {(['verified', 'rejected', 'more_information_required', 'under_review'] as CredentialReviewInputLifecycle[]).map((status) => (
                          <option key={status} value={status}>{status.replaceAll('_', ' ')}</option>
                        ))}
                      </select>
                    </label>
                    <label className="mt-3 block text-sm font-semibold">Private review notes
                      <textarea
                        value={credentialReviewNotes}
                        onChange={(event) => setCredentialReviewNotes(event.target.value)}
                        maxLength={5000}
                        className="mt-1 min-h-20 w-full rounded-xl border border-border bg-card px-3 py-2 font-normal"
                        data-testid={`textarea-review-notes-${credential.id}`}
                      />
                    </label>
                    <button type="button" onClick={() => handleCredentialReview(credential.id)} disabled={reviewAdminCredential.isPending} className="mt-3 rounded-xl bg-primary px-4 py-2 font-bold text-primary-foreground disabled:opacity-50" data-testid={`button-review-credential-${credential.id}`}>
                      {reviewAdminCredential.isPending ? 'Saving…' : 'Save credential review'}
                    </button>
                    {selectedCredentialDetail?.audit.length ? (
                      <div className="mt-4 rounded-xl border border-border bg-muted/40 p-3 text-xs">
                        <p className="font-bold">Audit history</p>
                        {selectedCredentialDetail.audit.slice(0, 5).map((event) => (
                          <p key={event.id} className="mt-1 text-muted-foreground">{event.eventType} · {event.occurredAt}</p>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}
              </article>
            )) : <p className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">No credential records match this filter.</p>}
          </div>
        )}

      </section>
      <section className="mb-8 rounded-3xl border border-primary/20 bg-primary/5 p-6" aria-labelledby="worker-coverage-scope-heading">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div>
            <p className="text-xs font-black uppercase tracking-wider text-primary">2026 workplace-relations scope</p>
            <h2 id="worker-coverage-scope-heading" className="mt-1 text-2xl font-bold font-display">
              On-demand delivery coverage
            </h2>
            <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
              {coverageScope?.orderName ?? 'Coverage scope'} · effective 17 August 2026. This read-only classification record does not enable statutory calculations.
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-black uppercase tracking-wide text-amber-800">
            Calculations disabled
          </span>
        </div>
        {isCoverageScopeError ? (
          <p role="alert" className="mt-4 text-sm text-destructive">The approved coverage scope could not be loaded.</p>
        ) : coverageScope ? (
          <>
            <div className="mt-5 grid gap-3 md:grid-cols-2">
              <div className="rounded-2xl border border-border bg-card p-4">
                <h3 className="font-bold">Employee-like worker test</h3>
                <p className="mt-1 text-sm text-muted-foreground">{coverageScope.employeeLikeWorkerTest.description}</p>
                <p className="mt-3 text-sm font-semibold">At least {coverageScope.employeeLikeWorkerTest.minimumQualifyingFactors} qualifying factors:</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                  {coverageScope.employeeLikeWorkerTest.qualifyingFactors.map(factor => <li key={factor}>{factor}</li>)}
                </ul>
              </div>
              <div className="rounded-2xl border border-border bg-card p-4">
                <h3 className="font-bold">Operator finding</h3>
                <p className="mt-1 text-sm text-muted-foreground">{coverageScope.operatorFinding.rationale}</p>
                <p className="mt-3 text-sm font-semibold text-amber-700">{coverageScope.calculationGate.reason}</p>
              </div>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {coverageScope.categoryTreatment.map(item => (
                <article key={item.category} className="rounded-2xl border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-bold capitalize">{item.category}</h3>
                    <span className="text-[10px] font-black uppercase tracking-wide text-primary">{item.status.replaceAll('_', ' ')}</span>
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">{item.rule}</p>
                </article>
              ))}
            </div>
            <div className="mt-4 rounded-2xl border border-border bg-card p-4">
              <h3 className="font-bold">Mixed earnings periods</h3>
              <p className="mt-1 text-sm text-muted-foreground">{coverageScope.mixedEarningsPeriodPolicy.rule}</p>
              <p className="mt-2 text-sm text-muted-foreground">{coverageScope.mixedEarningsPeriodPolicy.ambiguity}</p>
            </div>
          </>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">Loading the approved coverage scope…</p>
        )}
      </section>

      <section className="mb-8 rounded-3xl border border-border bg-card p-6" aria-labelledby="insurance-review-heading">
        <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
          <div>
            <p className="text-xs font-black uppercase tracking-wider text-primary">Private authorised review</p>
            <h2 id="insurance-review-heading" className="mt-1 text-2xl font-bold font-display">Courier insurance evidence</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
              Review records and reminder metadata only. Insurance readiness is informational and does not restrict offers, claims or work starts.
            </p>
          </div>
          <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-black uppercase tracking-wide text-amber-800">Enforcement disabled</span>
        </div>

        <label className="mt-5 block text-sm font-semibold">Courier driver ID
          <input value={insuranceDriverId} onChange={(event) => { setInsuranceDriverId(event.target.value.trim()); setSelectedEvidenceId(''); }} placeholder="driver-…" className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal md:max-w-lg" />
        </label>

        {isWorkerInsuranceFetching && <p className="mt-3 text-sm text-muted-foreground">Loading private insurance records…</p>}
        {isWorkerInsuranceError && <p role="alert" className="mt-3 text-sm text-destructive">Insurance records could not be loaded for that courier.</p>}

        {workerInsurance && (
          <div className="mt-5 space-y-5">
            <div className="grid gap-3 sm:grid-cols-2">
              {workerInsurance.categoryReadiness.map((item) => (
                <article key={item.category} className="rounded-xl bg-muted/60 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-semibold capitalize">{item.category}</p>
                    <span className="text-xs font-bold text-primary">{item.readiness.replaceAll('_', ' ')}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">{item.reason}</p>
                </article>
              ))}
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-2">
                <h3 className="font-bold">Evidence history</h3>
                {workerInsurance.evidence.length ? workerInsurance.evidence.map((item) => (
                  <button key={item.id} type="button" onClick={() => setSelectedEvidenceId(item.id)} className={`w-full rounded-xl border p-3 text-left text-sm ${selectedEvidenceId === item.id ? 'border-primary bg-primary/5' : 'border-border bg-background'}`}>
                    <div className="flex justify-between gap-2">
                      <span className="font-semibold">{item.providerName} · {item.documentName}</span>
                      <span className="text-xs font-bold">{item.effectiveStatus.replaceAll('_', ' ')}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{item.policyReference} · {item.coverageStartDate} to {item.coverageExpiryDate}</p>
                  </button>
                )) : <p className="text-sm text-muted-foreground">No evidence submitted.</p>}
              </div>

              <form className="space-y-3 rounded-xl border border-border p-4" onSubmit={(event) => {
                event.preventDefault();
                if (!selectedEvidenceId) return;
                reviewInsurance.mutate({
                  driverId: insuranceDriverId,
                  evidenceId: selectedEvidenceId,
                  data: { status: insuranceReviewStatus, notes: insuranceReviewNotes },
                }, {
                  onSuccess: () => {
                    setInsuranceReviewNotes('');
                    void refreshWorkerInsurance();
                    toast({ title: 'Insurance review recorded', description: 'No delivery restriction was enabled.' });
                  },
                  onError: (reviewError) => toast({ title: 'Could not record review', description: String(reviewError), variant: 'destructive' }),
                });
              }}>
                <h3 className="font-bold">Record review decision</h3>
                <select value={insuranceReviewStatus} onChange={(event) => setInsuranceReviewStatus(event.target.value as typeof insuranceReviewStatus)} className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm">
                  <option value="under_review">Under review</option>
                  <option value="verified">Verified evidence record</option>
                  <option value="rejected">Rejected</option>
                  <option value="unable_to_verify">Unable to verify</option>
                </select>
                <textarea required minLength={3} value={insuranceReviewNotes} onChange={(event) => setInsuranceReviewNotes(event.target.value)} placeholder="Review notes and checklist outcome" className="min-h-24 w-full rounded-xl border border-border bg-background p-3 text-sm" />
                <button type="submit" disabled={!selectedEvidenceId || reviewInsurance.isPending} className="w-full rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50">Record review</button>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(['expiry_30_day', 'expiry_7_day'] as const).map((reminderType) => (
                    <button key={reminderType} type="button" disabled={!selectedEvidenceId || recordInsuranceReminder.isPending} onClick={() => recordInsuranceReminder.mutate({
                      driverId: insuranceDriverId,
                      evidenceId: selectedEvidenceId,
                      data: { reminderType, notes: `${reminderType.replaceAll('_', ' ')} recorded by admin` },
                    }, {
                      onSuccess: () => { void refreshWorkerInsurance(); toast({ title: 'Reminder recorded' }); },
                      onError: (reminderError) => toast({ title: 'Could not record reminder', description: String(reminderError), variant: 'destructive' }),
                    })} className="rounded-xl border border-border px-3 py-2 text-xs font-bold disabled:opacity-50">
                      Record {reminderType === 'expiry_30_day' ? '30-day' : '7-day'} reminder
                    </button>
                  ))}
                </div>
              </form>
            </div>
          </div>
        )}
      </section>

</>}
{activeSection === 'settings' && <section className="rounded-xl border border-border bg-card p-5"><h2 className="text-2xl font-bold">Marketplace settings</h2><p className="mb-6 mt-2 text-sm text-muted-foreground">Pricing changes apply prospectively. Review the confirmation before saving.</p>        <div className="flex items-center gap-4 bg-card border border-border p-2 pr-4 rounded-xl shadow-sm">
          <div className="w-10 h-10 rounded-lg bg-accent/10 text-accent flex items-center justify-center">
            <Percent className="w-5 h-5" />
          </div>
          <div className="flex flex-col">
                <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Provider / rides commission</span>
            {editingCommission ? (
              <div className="flex items-center gap-2">
                <input
                  aria-label="Provider and rides commission percentage"
                  type="number"
                  value={commissionVal}
                  onChange={(e) => setCommissionVal(e.target.value)}
                  className="w-16 h-7 bg-muted border border-border rounded px-2 text-sm font-bold focus:outline-none focus:ring-1 focus:ring-primary"
                />
                  <button aria-label="Save commission" onClick={handleSaveCommission} disabled={updateCommission.isPending} className="text-primary hover:text-primary/80 disabled:opacity-50"><Check className="w-4 h-4" /></button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <span className="font-bold">{commissionVal ? `${commissionVal}%` : 'Unavailable'}</span>
                <button aria-label="Edit commission" onClick={() => setEditingCommission(true)} disabled={!commissionVal} className="text-muted-foreground hover:text-foreground disabled:opacity-50"><Settings className="w-3.5 h-3.5" /></button>
              </div>
            )}
            <span className="text-xs text-muted-foreground mt-1">
              {summary?.courierCommissionLabel ?? 'NABYA courier commission'}: {summary?.courierCommissionRatePercent ?? 'Unavailable'}% on new delivery quotes
            </span>
          </div>
        </div>
<p className="mt-6 text-sm text-muted-foreground">NABYA operates as a technology platform connecting independent businesses, couriers, tradespeople, and customers. Providers operate independently.</p></section>}
      </AdminPanelBoundary></section>
    </div>
  </div>;
}
