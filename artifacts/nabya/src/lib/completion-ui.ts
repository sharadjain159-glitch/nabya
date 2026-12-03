export type OwnCompletion = {
  id: string;
  resourceType: 'order' | 'ride';
  resourceId: string;
  serviceType: string;
  state: 'awaiting_confirmation' | 'needs_review' | 'disputed' | string;
  dueAt: string;
  disputeReason: string | null;
};

export type CompletionBanner = {
  title: string;
  detail: string;
  canConfirm: boolean;
  canReport: boolean;
};

export function completionKey(resourceType: 'order' | 'ride', resourceId: string): string {
  return `${resourceType}:${resourceId}`;
}

export function indexCompletions(list: OwnCompletion[]): Map<string, OwnCompletion> {
  return new Map(list.map((item) => [completionKey(item.resourceType, item.resourceId), item]));
}

/** What to tell the customer about a finished job, and which actions remain open to them. */
export function completionBanner(completion: OwnCompletion): CompletionBanner {
  if (completion.state === 'disputed') {
    return {
      title: 'Problem reported',
      detail: 'The payout is on hold while NABYA reviews your report. We will contact you through your support case.',
      canConfirm: false,
      canReport: false,
    };
  }
  if (completion.state === 'needs_review') {
    return {
      title: 'Please confirm this job',
      detail: 'The confirmation window has passed, so NABYA is reviewing this job. You can still confirm it or report a problem.',
      canConfirm: true,
      canReport: true,
    };
  }
  return {
    title: 'Please confirm you received this',
    detail: `Confirm it went well, or report a problem. After ${new Date(completion.dueAt).toLocaleString()} NABYA will review it.`,
    canConfirm: true,
    canReport: true,
  };
}
