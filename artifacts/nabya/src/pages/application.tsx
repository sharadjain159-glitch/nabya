import { WorkspaceFailure } from '@/components/workspace-feedback';
import React, { useState } from 'react';
import { useUser } from '@clerk/react';
import { Link } from 'wouter';
import { Store, CheckCircle2, Clock, AlertCircle, FileText, ArrowRight, MessageSquare, Plus, Lock } from 'lucide-react';
import { 
  useGetMyAcquisitionLead, 
  useListMyAcquisitionSupportCases, 
  useCreateMyAcquisitionSupportCase,
  getGetMyAcquisitionLeadQueryKey,
  getListMyAcquisitionSupportCasesQueryKey,
} from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';
import { format } from 'date-fns';

export default function ApplicationPage() {
  const { isSignedIn, isLoaded } = useUser();
  const { data: progress, isLoading: loadingProgress, isError: progressError, error: progressFailure, refetch: refetchProgress, isFetching: fetchingProgress } = useGetMyAcquisitionLead({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: getGetMyAcquisitionLeadQueryKey(),
    }
  });

  const { data: supportCases, isLoading: loadingCases } = useListMyAcquisitionSupportCases({
    query: {
      enabled: Boolean(isSignedIn && progress),
      queryKey: getListMyAcquisitionSupportCasesQueryKey(),
    }
  });

  const queryClient = useQueryClient();
  const { toast } = useToast();
  const createCase = useCreateMyAcquisitionSupportCase();

  const [newCaseSubject, setNewCaseSubject] = useState('');
  const [newCaseMessage, setNewCaseMessage] = useState('');
  const [showNewCase, setShowNewCase] = useState(false);

  if (!isLoaded || (isSignedIn && loadingProgress)) {
    return <div className="p-8 text-center animate-pulse">Loading application status...</div>;
  }

  if (!isSignedIn) {
    return (
      <div className="product-surface container mx-auto max-w-xl px-4 py-16 text-center">
        <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <Lock className="h-8 w-8" />
        </div>
        <h1 className="font-display text-3xl font-black">Application Portal</h1>
        <p className="mt-3 text-muted-foreground">Sign in to view your NABYA provider application progress or contact support.</p>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Link href="/sign-up" className="rounded-xl bg-primary px-6 py-3 font-bold text-primary-foreground">Create account</Link>
          <Link href="/sign-in" className="rounded-xl border border-border bg-card px-6 py-3 font-bold hover:bg-muted transition-colors">Sign in</Link>
        </div>
      </div>
    );
  }

  if (progressError && (progressFailure as { status?: number } | null)?.status !== 404) {
    return <WorkspaceFailure title="Application status could not be loaded" error={progressFailure} retry={() => void refetchProgress()} label="Retry application" busy={fetchingProgress} />;
  }
  if (!progress) {
    return (
      <div className="product-surface container mx-auto max-w-xl px-4 py-16 text-center">
        <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
          <Store className="h-8 w-8" />
        </div>
        <h1 className="font-display text-3xl font-black">No active application</h1>
        <p className="mt-3 text-muted-foreground">We couldn't find an active provider application linked to this account.</p>
        <div className="mt-8">
          <Link href="/join" className="rounded-xl bg-primary px-6 py-3 font-bold text-primary-foreground">
            Register your interest
          </Link>
        </div>
      </div>
    );
  }

  const handleCreateCase = (e: React.FormEvent) => {
    e.preventDefault();
    createCase.mutate({
      data: { subject: newCaseSubject, message: newCaseMessage }
    }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: getListMyAcquisitionSupportCasesQueryKey() });
        setShowNewCase(false);
        setNewCaseSubject('');
        setNewCaseMessage('');
        toast({ title: 'Support case created' });
      },
      onError: (err) => {
        toast({ title: 'Could not create case', description: String(err), variant: 'destructive' });
      }
    });
  };

  const getStageDisplay = (stage: string) => {
    const formatted = stage.replace(/_/g, ' ');
    return formatted.charAt(0).toUpperCase() + formatted.slice(1);
  };

  const getStageColor = (stage: string) => {
    if (stage === 'approved' || stage === 'active') return 'bg-green-100 text-green-800 border-green-200';
    if (stage === 'rejected' || stage === 'declined' || stage === 'deactivated' || stage === 'suspended') return 'bg-destructive/10 text-destructive border-destructive/20';
    if (stage === 'more_information_required') return 'bg-amber-100 text-amber-800 border-amber-200';
    return 'bg-primary/10 text-primary border-primary/20';
  };

  const getStageIcon = (stage: string) => {
    if (stage === 'approved' || stage === 'active') return <CheckCircle2 className="w-5 h-5 text-green-600" />;
    if (stage === 'rejected' || stage === 'declined' || stage === 'deactivated' || stage === 'suspended') return <AlertCircle className="w-5 h-5 text-destructive" />;
    if (stage === 'more_information_required') return <AlertCircle className="w-5 h-5 text-amber-600" />;
    return <Clock className="w-5 h-5 text-primary" />;
  };

  const showOnboardingAction =
    progress.operationalOnboardingAllowed &&
    Boolean(progress.operationalOnboardingPath);

  return (
    <div className="product-surface container mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-12">
      <h1 className="text-3xl font-display font-black tracking-tight mb-6">Application Status</h1>

      <div className="grid gap-6 md:grid-cols-3">
        <div className="md:col-span-2 space-y-6">
          {/* Main Status Card */}
          <div className="bg-card border border-border rounded-3xl p-6 shadow-sm">
            <div className="flex items-start justify-between mb-4 pb-4 border-b border-border">
              <div>
                <p className="text-sm font-bold text-muted-foreground uppercase tracking-wider mb-1">Current Stage</p>
                <div className="flex items-center gap-3">
                  {getStageIcon(progress.stage)}
                  <h2 className="text-2xl font-bold font-display capitalize">{getStageDisplay(progress.stage)}</h2>
                </div>
              </div>
              <div className={`px-3 py-1 rounded-full text-xs font-bold border ${getStageColor(progress.stage)} capitalize`}>
                {progress.category}
              </div>
            </div>

            {progress.nextStep && (
              <div className="mb-6 bg-muted/30 p-4 rounded-xl border border-border">
                <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Next Step</p>
                <p className="text-sm font-medium">{progress.nextStep}</p>
              </div>
            )}

            {progress.requestedInformation && progress.requestedInformation.length > 0 && (
              <div className="mb-6">
                <p className="text-sm font-bold mb-2 flex items-center gap-2">
                  <FileText className="w-4 h-4 text-muted-foreground" />
                  Information requested by NABYA
                </p>
                <ul className="space-y-2">
                  {progress.requestedInformation.map((info, idx) => (
                    <li key={idx} className="flex gap-2 text-sm bg-background border border-border p-3 rounded-lg">
                      <div className="w-1.5 h-1.5 rounded-full bg-accent mt-1.5 shrink-0" />
                      <span>{info}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {progress.pendingLegalConfirmation && (
              <div className="mb-6 bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-300 p-4 rounded-xl text-sm font-medium">
                <AlertCircle className="w-5 h-5 mb-2 inline-block mr-2" />
                The final platform legal documents have been received and approved by the owner. This separate flag concerns unresolved category-specific legal or regulatory requirements, not delivery of those documents. It does not grant operational approval.
              </div>
            )}

            {showOnboardingAction && (
              <div className="pt-4 border-t border-border">
                <h3 className="font-bold mb-2">Continue your onboarding</h3>
                <p className="text-sm text-muted-foreground mb-4">
                  Provide your operational details, services, and compliance evidence. Approval and activation remain separate and require admin review.
                </p>
                <Link href={progress.operationalOnboardingPath!} className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-primary text-primary-foreground font-bold rounded-xl shadow-sm hover:bg-primary/90 w-full md:w-auto transition-colors">
                  Go to operational onboarding <ArrowRight className="w-4 h-4" />
                </Link>
              </div>
            )}
            {!showOnboardingAction && progress.operationalOnboardingState === 'awaiting_review' && (
              <div className="pt-4 border-t border-border" role="status">
                <h3 className="font-bold mb-2">Waiting for NABYA review</h3>
                <p className="text-sm text-muted-foreground">
                  Your interest has been received. Operational onboarding becomes available only after NABYA reviews your interest and invites you to begin an application.
                </p>
              </div>
            )}
            {!showOnboardingAction && progress.operationalOnboardingState === 'ownership_conflict' && (
              <div className="pt-4 border-t border-border" role="status">
                <h3 className="font-bold mb-2">Account review required</h3>
                <p className="text-sm text-muted-foreground">
                  This application is not linked to the existing operational profile on this account. Contact NABYA support before continuing; no existing profile has been changed.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Support Section */}
        <div className="space-y-6">
          <div className="bg-card border border-border rounded-3xl p-6 shadow-sm">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold font-display text-lg flex items-center gap-2">
                <MessageSquare className="w-5 h-5 text-primary" />
                Support Cases
              </h3>
              {!showNewCase && (
                <button aria-label="Open a support case"
                  onClick={() => setShowNewCase(true)}
                  className="p-1.5 bg-muted hover:bg-muted/80 text-foreground rounded-full transition-colors"
                >
                  <Plus className="w-4 h-4" />
                </button>
              )}
            </div>

            {showNewCase ? (
              <form onSubmit={handleCreateCase} className="space-y-3 mb-4 p-3 bg-muted/30 rounded-xl border border-border">
                <input 
                  required 
                  minLength={2} 
                  maxLength={200}
                  value={newCaseSubject}
                  onChange={e => setNewCaseSubject(e.target.value)}
                  aria-label="Support case subject"
                  placeholder="Subject" 
                  className="w-full text-sm px-3 py-2 rounded-lg border border-border bg-background"
                />
                <textarea 
                  required 
                  minLength={5} 
                  maxLength={5000}
                  value={newCaseMessage}
                  onChange={e => setNewCaseMessage(e.target.value)}
                  aria-label="Support case message"
                  placeholder="How can we help?" 
                  rows={3}
                  className="w-full text-sm px-3 py-2 rounded-lg border border-border bg-background resize-none"
                />
                <div className="flex gap-2">
                  <button type="submit" disabled={createCase.isPending} className="flex-1 text-xs py-2 bg-primary text-primary-foreground font-bold rounded-lg disabled:opacity-50">
                    Send
                  </button>
                  <button type="button" onClick={() => setShowNewCase(false)} className="flex-1 text-xs py-2 bg-card border border-border font-bold rounded-lg hover:bg-muted">
                    Cancel
                  </button>
                </div>
              </form>
            ) : null}

            {loadingCases ? (
              <div className="animate-pulse space-y-3">
                <div className="h-16 bg-muted rounded-xl w-full"></div>
                <div className="h-16 bg-muted rounded-xl w-full"></div>
              </div>
            ) : supportCases && supportCases.length > 0 ? (
              <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                {supportCases.map(c => (
                  <div key={c.id} className="bg-background border border-border p-3 rounded-xl">
                    <div className="flex justify-between items-start mb-1">
                      <span className="font-bold text-sm truncate pr-2">{c.subject}</span>
                      <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full shrink-0 ${
                        c.status === 'open' ? 'bg-primary/10 text-primary' : 
                        c.status === 'in_progress' ? 'bg-amber-100 text-amber-800' : 
                        'bg-muted text-muted-foreground'
                      }`}>
                        {c.status.replace('_', ' ')}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground flex justify-between">
                      <span>{c.messages.length} message{c.messages.length !== 1 ? 's' : ''}</span>
                      <span>{format(new Date(c.updatedAt), 'MMM d, h:mm a')}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground text-center py-4">No support cases yet.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}