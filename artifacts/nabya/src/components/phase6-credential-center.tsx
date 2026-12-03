import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  getGetDriverCredentialStatusQueryKey,
  getGetProviderCredentialStatusQueryKey,
  getListDriverCredentialsQueryKey,
  getListProviderCredentialsQueryKey,
  useGetDriverCredentialStatus,
  useGetProviderCredentialStatus,
  useListDriverCredentials,
  useListProviderCredentials,
  useSubmitDriverCredential,
  useSubmitProviderCredential,
  type Phase5Service,
} from '@workspace/api-client-react';
import { useUser } from '@clerk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';
import { getUserScopedQueryKey } from '@/lib/queryClient';

type CredentialSubject = 'provider' | 'courier';

type Phase6CredentialCenterProps = {
  subjectType: CredentialSubject;
  tradeCategory?: string;
};

const serviceLabels: Record<Phase5Service, string> = {
  food: 'Food',
  rides: 'Rides',
  pharmacy: 'Pharmacy',
  grocery: 'Grocery',
  parcel: 'Parcel',
  laundry: 'Laundry',
  trades: 'Trades',
  shopping: 'Shopping',
};

const today = () => new Date().toISOString().slice(0, 10);
const nextYear = () => {
  const date = new Date();
  date.setFullYear(date.getFullYear() + 1);
  return date.toISOString().slice(0, 10);
};

const readableStatus = (status: string) =>
  status.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

export function Phase6CredentialCenter({
  subjectType,
  tradeCategory,
}: Phase6CredentialCenterProps) {
  const { user, isSignedIn } = useUser();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const providerListKey = getUserScopedQueryKey(
    getListProviderCredentialsQueryKey(),
    user?.id,
    'provider',
  );
  const driverListKey = getUserScopedQueryKey(
    getListDriverCredentialsQueryKey(),
    user?.id,
    'courier',
  );
  const providerStatusKey = getUserScopedQueryKey(
    getGetProviderCredentialStatusQueryKey(),
    user?.id,
    'provider',
  );
  const driverStatusKey = getUserScopedQueryKey(
    getGetDriverCredentialStatusQueryKey(),
    user?.id,
    'courier',
  );

  // Both hooks are called unconditionally; enabled and user-scoped keys keep
  // provider and courier records isolated across role and account changes.
  const providerStatus = useGetProviderCredentialStatus(undefined, {
    query: {
      enabled: Boolean(isSignedIn && subjectType === 'provider'),
      queryKey: providerStatusKey,
      refetchOnMount: 'always',
    },
  });
  const driverStatus = useGetDriverCredentialStatus(undefined, {
    query: {
      enabled: Boolean(isSignedIn && subjectType === 'courier'),
      queryKey: driverStatusKey,
      refetchOnMount: 'always',
    },
  });
  const providerCredentials = useListProviderCredentials({
    query: {
      enabled: Boolean(isSignedIn && subjectType === 'provider'),
      queryKey: providerListKey,
      refetchOnMount: 'always',
    },
  });
  const driverCredentials = useListDriverCredentials({
    query: {
      enabled: Boolean(isSignedIn && subjectType === 'courier'),
      queryKey: driverListKey,
      refetchOnMount: 'always',
    },
  });
  const submitProvider = useSubmitProviderCredential();
  const submitDriver = useSubmitDriverCredential();

  const statusData =
    subjectType === 'provider' ? providerStatus.data : driverStatus.data;
  const [selectedService, setSelectedService] = useState<Phase5Service | ''>('');
  const [selectedRequirement, setSelectedRequirement] = useState('');
  const [jurisdiction, setJurisdiction] = useState('');
  const [issueDate, setIssueDate] = useState(today);
  const [expiryDate, setExpiryDate] = useState(nextYear);

  const enrolledServices = useMemo(
    () => statusData?.services ?? [],
    [statusData],
  );
  const serviceStatus =
    enrolledServices.find((item) => item.service === selectedService) ??
    enrolledServices[0];
  const requirements = serviceStatus?.requirements ?? [];

  useEffect(() => {
    if (!serviceStatus) {
      setSelectedService('');
      setSelectedRequirement('');
      return;
    }
    if (selectedService !== serviceStatus.service) {
      setSelectedService(serviceStatus.service);
      setSelectedRequirement('');
    }
    if (
      selectedRequirement &&
      !requirements.some((requirement) => requirement.id === selectedRequirement)
    ) {
      setSelectedRequirement('');
    }
  }, [requirements, selectedRequirement, selectedService, serviceStatus]);

  if (!isSignedIn) return null;

  const credentials =
    subjectType === 'provider'
      ? providerCredentials.data
      : driverCredentials.data;
  const submit = subjectType === 'provider' ? submitProvider : submitDriver;
  const isTradeLicence =
    selectedService === 'trades' && selectedRequirement === 'trade_licence';

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedService || !selectedRequirement) return;
    const privateMetadata =
      isTradeLicence && tradeCategory?.trim()
        ? { tradeCategory: tradeCategory.trim() }
        : undefined;
    submit.mutate(
      {
        data: {
          service: selectedService,
          credentialType: selectedRequirement,
          frameworkVersion: 'phase6',
          ...(jurisdiction.trim()
            ? { jurisdiction: jurisdiction.trim().toUpperCase() }
            : {}),
          issueDate,
          expiryDate,
          ...(privateMetadata ? { privateMetadata } : {}),
        },
      },
      {
        onSuccess: async () => {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey:
                subjectType === 'provider' ? providerListKey : driverListKey,
            }),
            queryClient.invalidateQueries({
              queryKey:
                subjectType === 'provider'
                  ? providerStatusKey
                  : driverStatusKey,
            }),
          ]);
          setSelectedRequirement('');
          setJurisdiction('');
          toast({
            title: 'Credential submitted for NABYA review',
            description:
              'NABYA records and reviews evidence; it does not certify credentials or imply government endorsement.',
          });
        },
        onError: (error) =>
          toast({
            title: 'Unable to submit credential',
            description: error instanceof Error ? error.message : String(error),
            variant: 'destructive',
          }),
      },
    );
  };

  return (
    <section
      className="mt-8 rounded-3xl border border-border bg-card p-6 shadow-sm"
      aria-labelledby={`${subjectType}-phase6-credentials-heading`}
      data-testid={`panel-phase6-credentials-${subjectType}`}
    >
      <div>
        <h2
          id={`${subjectType}-phase6-credentials-heading`}
          className="mt-1 font-display text-2xl font-black"
        >
          Service credential status
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          NABYA records and reviews evidence. It does not certify credentials or
          imply government endorsement. Pharmacy remains OTC/non-prescription
          only; restricted goods are not enabled.
        </p>
      </div>

      {providerStatus.isError || driverStatus.isError ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Credential status could not be loaded. Please try again.
        </p>
      ) : statusData?.services.length ? (
        <>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {enrolledServices.map((service) => (
              <article
                key={service.service}
                className="rounded-2xl border border-border bg-background p-4"
                data-testid={`card-credential-service-${service.service}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-bold">{serviceLabels[service.service]}</h3>
                  <span className="text-xs font-bold text-primary">
                    {service.eligible ? 'Ready when verified' : 'Action required'}
                  </span>
                </div>
                {service.requirements.map((requirement) => (
                  <div
                    key={requirement.id}
                    className="mt-3 border-t border-border pt-2 text-sm"
                    data-testid={`status-credential-requirement-${requirement.id}`}
                  >
                    <div className="flex justify-between gap-2">
                      <span>{requirement.label}</span>
                      <span className="font-semibold">
                        {readableStatus(requirement.status)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Expiry: {requirement.expiryDate ?? 'Not recorded'} · Review:{' '}
                      {requirement.reviewReminderDate ?? 'Not scheduled'}
                    </p>
                  </div>
                ))}
              </article>
            ))}
          </div>

          <form
            onSubmit={handleSubmit}
            className="mt-6 grid gap-4 rounded-2xl border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2"
            data-testid={`form-submit-credential-${subjectType}`}
          >
            <label className="text-sm font-bold">
              Service
              <select
                value={selectedService}
                onChange={(event) => {
                  setSelectedService(event.target.value as Phase5Service);
                  setSelectedRequirement('');
                }}
                className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2"
                data-testid={`select-credential-service-${subjectType}`}
              >
                {enrolledServices.map((service) => (
                  <option key={service.service} value={service.service}>
                    {serviceLabels[service.service]}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm font-bold">
              Requirement
              <select
                required
                value={selectedRequirement}
                onChange={(event) => setSelectedRequirement(event.target.value)}
                className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2"
                data-testid={`select-credential-requirement-${subjectType}`}
              >
                <option value="">Select applicable requirement</option>
                {requirements.map((requirement) => (
                  <option key={requirement.id} value={requirement.id}>
                    {requirement.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm font-bold">
              Australian jurisdiction (when required)
              <input
                value={jurisdiction}
                onChange={(event) => setJurisdiction(event.target.value)}
                placeholder="e.g. NSW"
                maxLength={3}
                className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2 uppercase"
                data-testid={`input-credential-jurisdiction-${subjectType}`}
              />
            </label>
            <label className="text-sm font-bold">
              Issue date
              <input
                required
                type="date"
                value={issueDate}
                onChange={(event) => setIssueDate(event.target.value)}
                className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2"
                data-testid={`input-credential-issue-date-${subjectType}`}
              />
            </label>
            <label className="text-sm font-bold">
              Expiry date
              <input
                required
                type="date"
                value={expiryDate}
                onChange={(event) => setExpiryDate(event.target.value)}
                className="mt-2 w-full rounded-xl border border-border bg-background px-3 py-2"
                data-testid={`input-credential-expiry-date-${subjectType}`}
              />
            </label>
            {isTradeLicence && tradeCategory ? (
              <p className="self-end text-xs text-muted-foreground">
                Trade category is supplied from your provider profile and is
                kept private for review.
              </p>
            ) : null}
            <p className="sm:col-span-2 text-xs text-muted-foreground">
              Credential and policy numbers are private evidence fields and are
              not displayed here or redisplayed to owners.
            </p>
            <button
              type="submit"
              disabled={!selectedRequirement || submit.isPending}
              className="sm:col-span-2 rounded-xl bg-primary px-4 py-3 font-bold text-primary-foreground disabled:opacity-50"
              data-testid={`button-submit-credential-${subjectType}`}
            >
              {submit.isPending ? 'Submitting…' : 'Submit evidence for review'}
            </button>
          </form>
        </>
      ) : (
        <p className="mt-5 rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
          No enrolled service requirements are available for this profile.
        </p>
      )}

      {credentials?.length ? (
        <p className="mt-4 text-xs text-muted-foreground">
          {credentials.length} owner-safe credential record
          {credentials.length === 1 ? '' : 's'} on file.
        </p>
      ) : null}
    </section>
  );
}
