import { useEffect, useState } from 'react';
import {
  getGetWorkerComplianceQueryKey,
  getGetWorkerInsuranceQueryKey,
  useAcknowledgeWorkerComplianceNotice,
  useCreateWorkerComplianceDispute,
  useCreateWorkerFeedback,
  useGetWorkerCompliance,
  useGetWorkerInsurance,
  useRequestWorkerInsuranceUploadUrl,
  useSubmitWorkerInsuranceEvidence,
  useUpdateWorkerComplianceProfile,
  type WorkerComplianceProfileInput,
  type WorkerInsuranceEvidenceInput,
} from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { useUser } from '@clerk/react';
import { Download, FileCheck2, MessageSquareWarning, ShieldCheck } from 'lucide-react';
import { getUserScopedQueryKey } from '@/lib/queryClient';
import { useToast } from '@/hooks/use-toast';

const vehicleClasses: Array<{
  value: WorkerComplianceProfileInput['vehicleClass'];
  label: string;
}> = [
  { value: 'not_recorded', label: 'Not recorded' },
  { value: 'no_vehicle_or_pedal_bicycle', label: 'No vehicle or pedal bicycle' },
  { value: 'electric_bicycle_or_scooter', label: 'Electric bicycle or scooter' },
  { value: 'combustion_motorcycle_or_scooter', label: 'Combustion motorcycle or scooter' },
  { value: 'motor_vehicle_up_to_one_tonne', label: 'Motor vehicle up to one-tonne carrying capacity' },
  { value: 'over_one_tonne_or_other', label: 'Over one tonne or another class' },
];

export function WorkerComplianceCenter() {
  const { user, isSignedIn } = useUser();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const queryKey = getUserScopedQueryKey(
    getGetWorkerComplianceQueryKey(),
    user?.id,
    'worker-compliance',
  );
  const insuranceQueryKey = getUserScopedQueryKey(
    getGetWorkerInsuranceQueryKey(),
    user?.id,
    'worker-compliance',
  );
  const { data, isLoading, isError } = useGetWorkerCompliance({
    query: { enabled: Boolean(isSignedIn), queryKey },
  });
  const { data: insuranceData, isLoading: insuranceLoading, isError: insuranceError } = useGetWorkerInsurance({
    query: { enabled: Boolean(isSignedIn), queryKey: insuranceQueryKey },
  });
  const updateProfile = useUpdateWorkerComplianceProfile();
  const createFeedback = useCreateWorkerFeedback();
  const createDispute = useCreateWorkerComplianceDispute();
  const acknowledgeNotice = useAcknowledgeWorkerComplianceNotice();
  const submitInsurance = useSubmitWorkerInsuranceEvidence();
  const requestInsuranceUpload = useRequestWorkerInsuranceUploadUrl();
  const [insuranceUploadError, setInsuranceUploadError] = useState<string | null>(null);
  const [vehicleClass, setVehicleClass] = useState<WorkerComplianceProfileInput['vehicleClass']>('not_recorded');
  const [capacity, setCapacity] = useState('');
  const [feedback, setFeedback] = useState('');
  const [dispute, setDispute] = useState('');
  const [insurance, setInsurance] = useState<WorkerInsuranceEvidenceInput>({
    providerName: '',
    policyReference: '',
    coverageStartDate: '',
    coverageExpiryDate: '',
    documentReference: '',
    documentName: '',
    documentContentType: 'application/pdf',
    documentSizeBytes: 0,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const refreshInsurance = () => queryClient.invalidateQueries({ queryKey: insuranceQueryKey });

  const uploadInsuranceDocument = async (file: File) => {
    const documentContentType = file.type || 'application/octet-stream';
    setInsuranceUploadError(null);
    try {
      const issued = await requestInsuranceUpload.mutateAsync({
        data: {
          documentName: file.name,
          documentContentType,
          documentSizeBytes: file.size,
        },
      });
      const response = await fetch(issued.uploadURL, {
        method: 'PUT',
        headers: { 'Content-Type': documentContentType },
        body: file,
      });
      if (!response.ok) throw new Error(`Upload failed (${response.status})`);
      setInsurance((current) => ({
        ...current,
        documentReference: issued.objectPath,
        documentName: file.name,
        documentContentType,
        documentSizeBytes: file.size,
      }));
      toast({ title: 'Private document uploaded', description: 'You can now submit it for review.' });
    } catch (error) {
      const message = String(error);
      setInsuranceUploadError(message);
      toast({ title: 'Could not upload document', description: message, variant: 'destructive' });
    }
  };

  useEffect(() => {
    if (!data?.profile) return;
    setVehicleClass(data.profile.vehicleClass);
    setCapacity(
      data.profile.carryingCapacityTonnes === null
        ? ''
        : String(data.profile.carryingCapacityTonnes),
    );
  }, [data?.profile]);

  const exportRecords = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `nabya-worker-records-${data.driverId}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  if (isLoading) {
    return <section className="rounded-2xl border border-border bg-card p-5 text-sm text-muted-foreground">Loading your private worker records…</section>;
  }
  if (isError) {
    return <section role="alert" className="rounded-2xl border border-destructive/30 bg-destructive/5 p-5 text-sm text-destructive">Your worker compliance records could not be loaded.</section>;
  }

  const notices = data?.records.filter((record) =>
    ['information_statement', 'significant_change', 'consultation'].includes(record.recordType),
  ) ?? [];

  return (
    <section className="space-y-5 rounded-3xl border border-border bg-card p-5 md:p-7" aria-labelledby="worker-compliance-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-wider text-primary">Private worker records</p>
          <h2 id="worker-compliance-heading" className="mt-1 font-display text-2xl font-black">Delivery work records & support</h2>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            These records support operational review only. They do not determine your legal worker status or confirm insurance coverage.
          </p>
        </div>
        <button type="button" onClick={exportRecords} disabled={!data} className="inline-flex items-center justify-center gap-2 rounded-xl border border-border px-4 py-2 text-sm font-bold hover:bg-muted disabled:opacity-50">
          <Download className="h-4 w-4" /> Export my records
        </button>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-2xl bg-muted/60 p-4">
          <div className="flex items-center gap-2 font-bold"><FileCheck2 className="h-4 w-4 text-primary" /> Engagements</div>
          <p className="mt-2 text-2xl font-black">{data?.engagements.length ?? 0}</p>
          <p className="text-xs text-muted-foreground">Accepted delivery records</p>
        </div>
        <div className="rounded-2xl bg-muted/60 p-4">
          <div className="flex items-center gap-2 font-bold"><ShieldCheck className="h-4 w-4 text-primary" /> Vehicle review</div>
          <p className="mt-2 text-sm font-black">{data?.profile?.vehicleClassVerificationStatus?.replaceAll('_', ' ') ?? 'not submitted'}</p>
          <p className="text-xs text-muted-foreground">Classification only—not insurance confirmation</p>
        </div>
        <div className="rounded-2xl bg-muted/60 p-4">
          <div className="flex items-center gap-2 font-bold"><MessageSquareWarning className="h-4 w-4 text-primary" /> Open support records</div>
          <p className="mt-2 text-2xl font-black">{data?.records.filter((record) => record.status === 'open').length ?? 0}</p>
          <p className="text-xs text-muted-foreground">Feedback and compliance disputes</p>
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <form
          className="space-y-3 rounded-2xl border border-border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            updateProfile.mutate(
              {
                data: {
                  vehicleClass,
                  carryingCapacityTonnes: capacity ? Number(capacity) : null,
                },
              },
              {
                onSuccess: () => {
                  void refresh();
                  toast({ title: 'Vehicle classification submitted', description: 'It remains unverified until authorised review.' });
                },
                onError: (error) => toast({ title: 'Could not save classification', description: String(error), variant: 'destructive' }),
              },
            );
          }}
        >
          <h3 className="font-bold">Worker vehicle classification</h3>
          <label className="block text-sm font-semibold" htmlFor="compliance-vehicle-class">Vehicle class</label>
          <select id="compliance-vehicle-class" value={vehicleClass} onChange={(event) => setVehicleClass(event.target.value as WorkerComplianceProfileInput['vehicleClass'])} className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm">
            {vehicleClasses.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <label className="block text-sm font-semibold" htmlFor="compliance-capacity">Carrying capacity in tonnes, if known</label>
          <input id="compliance-capacity" type="number" min="0" max="100" step="0.01" value={capacity} onChange={(event) => setCapacity(event.target.value)} className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm" />
          <button type="submit" disabled={updateProfile.isPending} className="w-full rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50">Submit for record review</button>
        </form>

        <div className="space-y-3 rounded-2xl border border-border p-4">
          <h3 className="font-bold">Statements and consultation notices</h3>
          {notices.length === 0 ? (
            <p className="text-sm text-muted-foreground">No worker statements or consultation notices have been recorded yet.</p>
          ) : notices.map((record) => (
            <article key={record.id} className="rounded-xl bg-muted/60 p-3">
              <p className="font-semibold">{record.title}</p>
              <p className="text-xs text-muted-foreground">{record.recordType.replaceAll('_', ' ')} · {record.status}</p>
              {!record.acknowledgedAt && (
                <button type="button" className="mt-2 text-sm font-bold text-primary" disabled={acknowledgeNotice.isPending} onClick={() => acknowledgeNotice.mutate({ recordId: record.id }, { onSuccess: () => void refresh() })}>Acknowledge receipt</button>
              )}
            </article>
          ))}
        </div>
      </div>

      <div className="space-y-4 rounded-2xl border border-border p-4">
        <div>
          <h3 className="font-bold">Personal accident insurance evidence</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Evidence remains unverified until an authorised reviewer records a decision. Submission does not confirm insurance and does not restrict delivery work.
          </p>
        </div>

        {insuranceLoading ? (
          <p className="text-sm text-muted-foreground">Loading insurance records…</p>
        ) : insuranceError ? (
          <p role="alert" className="text-sm text-destructive">Insurance records could not be loaded.</p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              {insuranceData?.categoryReadiness.map((item) => (
                <div key={item.category} className="rounded-xl bg-muted/60 p-3">
                  <p className="font-semibold capitalize">{item.category}</p>
                  <p className="text-xs font-bold text-primary">{item.readiness.replaceAll('_', ' ')}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{item.reason}</p>
                  <p className="mt-1 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">No enforcement enabled</p>
                </div>
              ))}
            </div>

            <form
              className="grid gap-3 md:grid-cols-2"
              onSubmit={(event) => {
                event.preventDefault();
                submitInsurance.mutate(
                  { data: insurance },
                  {
                    onSuccess: () => {
                      setInsurance({
                        providerName: '',
                        policyReference: '',
                        coverageStartDate: '',
                        coverageExpiryDate: '',
                        documentReference: '',
                        documentName: '',
                        documentContentType: 'application/pdf',
                        documentSizeBytes: 0,
                      });
                      void refreshInsurance();
                      toast({ title: 'Insurance evidence submitted', description: 'It remains unverified until authorised review.' });
                    },
                    onError: (error) => toast({ title: 'Could not submit insurance evidence', description: String(error), variant: 'destructive' }),
                  },
                );
              }}
            >
              <label className="text-sm font-semibold">Policy/provider name
                <input required minLength={2} value={insurance.providerName} onChange={(event) => setInsurance((current) => ({ ...current, providerName: event.target.value }))} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal" />
              </label>
              <label className="text-sm font-semibold">Policy number/reference
                <input required minLength={2} value={insurance.policyReference} onChange={(event) => setInsurance((current) => ({ ...current, policyReference: event.target.value }))} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal" />
              </label>
              <label className="text-sm font-semibold">Coverage start
                <input required type="date" value={insurance.coverageStartDate} onChange={(event) => setInsurance((current) => ({ ...current, coverageStartDate: event.target.value }))} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal" />
              </label>
              <label className="text-sm font-semibold">Coverage expiry
                <input required type="date" value={insurance.coverageExpiryDate} onChange={(event) => setInsurance((current) => ({ ...current, coverageExpiryDate: event.target.value }))} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal" />
              </label>
              <label className="text-sm font-semibold">Private insurance document
                <input required type="file" accept=".pdf,image/*" disabled={requestInsuranceUpload.isPending} onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void uploadInsuranceDocument(file);
                  event.currentTarget.value = '';
                }} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal disabled:opacity-50" />
                <span className="mt-1 block text-xs font-normal text-muted-foreground">
                  {requestInsuranceUpload.isPending ? 'Uploading private document…' : insurance.documentReference ? `Uploaded: ${insurance.documentName}` : 'Upload before submitting. The document is private to your worker account.'}
                </span>
                {insuranceUploadError && <span role="alert" className="mt-1 block text-xs font-normal text-destructive">{insuranceUploadError}</span>}
              </label>
              <label className="text-sm font-semibold">Replace an earlier record
                <select value={insurance.replacesEvidenceId ?? ''} onChange={(event) => setInsurance((current) => ({ ...current, replacesEvidenceId: event.target.value || undefined }))} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-normal">
                  <option value="">No replacement</option>
                  {insuranceData?.evidence.filter((item) => item.status !== 'superseded').map((item) => (
                    <option key={item.id} value={item.id}>{item.documentName} · {item.effectiveStatus}</option>
                  ))}
                </select>
              </label>
              <button type="submit" disabled={submitInsurance.isPending || requestInsuranceUpload.isPending || !insurance.documentReference} className="rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50 md:col-span-2">
                Submit evidence for review
              </button>
            </form>

            <div className="space-y-2">
              <h4 className="text-sm font-bold">Evidence history</h4>
              {insuranceData?.evidence.length ? insuranceData.evidence.map((item) => (
                <article key={item.id} className="rounded-xl bg-muted/60 p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold">{item.providerName} · {item.documentName}</p>
                    <span className="rounded-full bg-background px-2 py-1 text-xs font-bold">{item.effectiveStatus.replaceAll('_', ' ')}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">Policy reference {item.policyReference} · {item.coverageStartDate} to {item.coverageExpiryDate}</p>
                  <p className="mt-1 text-xs text-muted-foreground">30-day reminder: {item.expiryReminder30SentAt ? 'recorded as sent' : 'not recorded'} · 7-day reminder: {item.expiryReminder7SentAt ? 'recorded as sent' : 'not recorded'}</p>
                </article>
              )) : <p className="text-sm text-muted-foreground">No insurance evidence has been submitted.</p>}
            </div>
          </>
        )}
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <form className="space-y-3 rounded-2xl border border-border p-4" onSubmit={(event) => {
          event.preventDefault();
          createFeedback.mutate({ data: { title: 'Worker feedback', message: feedback } }, {
            onSuccess: () => { setFeedback(''); void refresh(); toast({ title: 'Feedback recorded' }); },
            onError: (error) => toast({ title: 'Could not submit feedback', description: String(error), variant: 'destructive' }),
          });
        }}>
          <h3 className="font-bold">Worker feedback</h3>
          <textarea aria-label="Worker feedback" value={feedback} onChange={(event) => setFeedback(event.target.value)} minLength={3} maxLength={5000} required className="min-h-28 w-full rounded-xl border border-border bg-background p-3 text-sm" placeholder="Share feedback about delivery work or a consultation." />
          <button type="submit" disabled={createFeedback.isPending} className="w-full rounded-xl bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50">Submit feedback</button>
        </form>

        <form className="space-y-3 rounded-2xl border border-border p-4" onSubmit={(event) => {
          event.preventDefault();
          createDispute.mutate({ data: { title: 'Internal compliance dispute', message: dispute } }, {
            onSuccess: () => { setDispute(''); void refresh(); toast({ title: 'Dispute channel opened', description: 'This is separate from payment disputes.' }); },
            onError: (error) => toast({ title: 'Could not open dispute', description: String(error), variant: 'destructive' }),
          });
        }}>
          <h3 className="font-bold">Internal compliance dispute</h3>
          <textarea aria-label="Internal compliance dispute" value={dispute} onChange={(event) => setDispute(event.target.value)} minLength={3} maxLength={5000} required className="min-h-28 w-full rounded-xl border border-border bg-background p-3 text-sm" placeholder="Describe a delivery-worker records, notice, time or earnings concern." />
          <button type="submit" disabled={createDispute.isPending} className="w-full rounded-xl border border-primary px-4 py-2 text-sm font-bold text-primary disabled:opacity-50">Open compliance dispute</button>
        </form>
      </div>
    </section>
  );
}