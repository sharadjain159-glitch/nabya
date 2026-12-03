import React, { useEffect, useState } from 'react';
import { Link } from 'wouter';
import { CheckCircle2, ArrowRight } from 'lucide-react';
import { getGetMyAcquisitionLeadQueryKey, useCreateAcquisitionInterest, type AcquisitionInterestInput, type AcquisitionInterestInputCategory } from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';

const categories: Array<{ value: AcquisitionInterestInputCategory; label: string; desc: string }> = [
  { value: 'food', label: 'Food', desc: 'Restaurants & cafes' },
  { value: 'pharmacy', label: 'Pharmacy', desc: 'OTC & health' },
  { value: 'grocery', label: 'Grocery', desc: 'Fresh & daily' },
  { value: 'parcel', label: 'Parcel', desc: 'Send anywhere' },
  { value: 'laundry', label: 'Laundry', desc: 'Wash & fold' },
  { value: 'trades', label: 'Trades', desc: 'Local pros' },
  { value: 'shopping', label: 'Shopping', desc: 'Retail therapy' },
  { value: 'rides', label: 'Rides', desc: 'City transit' },
];

export default function JoinPage() {
  const { toast } = useToast();
  const createInterest = useCreateAcquisitionInterest();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (window.location.hash !== '#website-enquiry') return;
    window.requestAnimationFrame(() => {
      document.getElementById('website-enquiry')?.scrollIntoView({ block: 'start' });
    });
  }, []);

  const [submitted, setSubmitted] = useState(false);
  const [formData, setFormData] = useState<Omit<AcquisitionInterestInput, 'category' | 'independentProviderAcknowledged'> & { category: AcquisitionInterestInputCategory | ''; independentProviderAcknowledged: boolean }>({
    businessName: '',
    contactName: '',
    email: '',
    phone: '',
    category: '',
    website: '',
    abn: '',
    suburb: '',
    city: '',
    state: '',
    description: '',
    independentProviderAcknowledged: false,
  });

  const updateForm = (field: keyof typeof formData, value: string | boolean) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.category) return;
    if (!formData.independentProviderAcknowledged) {
      toast({ title: 'Acknowledgement required', description: 'Please check the box to confirm you understand the independent provider terms.', variant: 'destructive' });
      return;
    }

    createInterest.mutate(
      { data: formData as AcquisitionInterestInput },
      {
        onSuccess: () => {
          queryClient.removeQueries({ queryKey: getGetMyAcquisitionLeadQueryKey() });
          setSubmitted(true);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        },
        onError: (err) => {
          toast({ title: 'Error', description: String(err), variant: 'destructive' });
        }
      }
    );
  };

  if (submitted) {
    return (
      <div className="product-surface container mx-auto max-w-2xl px-4 py-16 text-left">
        <div className="w-16 h-16 bg-primary/10 text-primary rounded-full flex items-center justify-center mx-auto mb-6">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h1 className="text-4xl font-display font-black tracking-tight mb-4">Thanks for your interest!</h1>
        <p className="text-xl text-muted-foreground mb-8">Your website enquiry has been recorded. This does not approve or activate a provider account. No automatic support email is sent.</p>
        <div className="bg-card border border-border rounded-2xl p-6 shadow-sm mb-8 text-left">
          <h2 className="font-bold text-lg mb-2">What's next?</h2>
          <ul className="space-y-3 text-muted-foreground text-sm">
            <li className="flex gap-2"><div className="w-5 h-5 rounded bg-muted text-foreground flex items-center justify-center text-xs font-bold shrink-0">1</div> We review your information to see if you're a good fit for NABYA.</li>
            <li className="flex gap-2"><div className="w-5 h-5 rounded bg-muted text-foreground flex items-center justify-center text-xs font-bold shrink-0">2</div> If we proceed, you'll be invited to start a full application.</li>
            <li className="flex gap-2"><div className="w-5 h-5 rounded bg-muted text-foreground flex items-center justify-center text-xs font-bold shrink-0">3</div> Once approved, you can complete onboarding and start taking orders.</li>
          </ul>
        </div>
        <div className="flex gap-4 justify-center">
          <Link href="/application" className="px-6 py-3 bg-primary text-primary-foreground font-bold rounded-xl shadow-sm hover:bg-primary/90">
            Check application status
          </Link>
          <Link href="/" className="px-6 py-3 bg-card border border-border font-bold rounded-xl hover:bg-muted">
            Return home
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-screen">
      {/* Hero */}
      <section className="bg-primary/5 py-12 md:py-20 border-b border-primary/10 relative overflow-hidden">
        <div className="product-surface container mx-auto max-w-4xl px-4 relative z-10 text-left">
          <h1 className="mb-4 font-display text-3xl font-semibold tracking-tight">Bring your services to NABYA.</h1>
          <p className="text-lg md:text-xl text-muted-foreground max-w-2xl mx-auto font-medium">
            NABYA is an Australian technology marketplace connecting customers with independent businesses, providers, couriers and drivers.
          </p>
        </div>
      </section>

      {/* Form */}
      <section className="py-8 md:py-10 px-4">
        <div className="product-surface container mx-auto max-w-3xl">
          <div className="mt-6 bg-card border border-border rounded-2xl p-5 md:p-8">
            <div className="mb-8 border-b border-border pb-6">
              <h2 className="text-2xl font-display font-black tracking-tight mb-2">Independent provider enquiry</h2>
              <p className="text-muted-foreground font-medium text-sm">
                This form records your enquiry for NABYA’s admin review. It does not automatically email NABYA Support or approve or activate a provider account.
              </p>
            </div>

            <form id="website-enquiry" onSubmit={handleSubmit} className="space-y-6">
              <div className="grid gap-6 sm:grid-cols-2">
                <label className="text-sm font-bold sm:col-span-2">
                  Business or trading name *
                  <input required minLength={2} maxLength={200} value={formData.businessName} onChange={e => updateForm('businessName', e.target.value)} placeholder="Acme Pty Ltd" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>
                
                <label className="text-sm font-bold">
                  Contact name
                  <input maxLength={160} value={formData.contactName} onChange={e => updateForm('contactName', e.target.value)} placeholder="Jane Doe" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>

                <label className="text-sm font-bold">
                  Email address *
                  <input required type="email" maxLength={320} value={formData.email} onChange={e => updateForm('email', e.target.value)} placeholder="jane@example.com" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>

                <label className="text-sm font-bold">
                  Phone number
                  <input maxLength={50} value={formData.phone} onChange={e => updateForm('phone', e.target.value)} placeholder="0400 000 000" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>

                <label className="text-sm font-bold">
                  Service Category *
                  <select required value={formData.category} onChange={e => updateForm('category', e.target.value)} className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium">
                    <option value="" disabled>Select your service category</option>
                    {categories.map(c => <option key={c.value} value={c.value}>{c.label} - {c.desc}</option>)}
                  </select>
                </label>

                <details className="sm:col-span-2 rounded-xl border border-border p-4">
                  <summary className="cursor-pointer text-sm font-bold">Additional business details (optional)</summary>
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="text-sm font-bold">
                  Website / Social Link
                  <input type="url" maxLength={500} value={formData.website} onChange={e => updateForm('website', e.target.value)} placeholder="https://..." className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>

                <label className="text-sm font-bold">
                  ABN (Optional)
                  <input maxLength={30} value={formData.abn} onChange={e => updateForm('abn', e.target.value)} placeholder="00 000 000 000" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                </label>

                <div className="sm:col-span-2 grid gap-6 sm:grid-cols-3">
                  <label className="text-sm font-bold">
                    Suburb
                    <input maxLength={100} value={formData.suburb} onChange={e => updateForm('suburb', e.target.value)} placeholder="Surry Hills" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                  </label>
                  <label className="text-sm font-bold">
                    City
                    <input maxLength={100} value={formData.city} onChange={e => updateForm('city', e.target.value)} placeholder="City or service area" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                  </label>
                  <label className="text-sm font-bold">
                    State
                    <input maxLength={100} value={formData.state} onChange={e => updateForm('state', e.target.value)} placeholder="NSW" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
                  </label>
                </div>

                <label className="text-sm font-bold sm:col-span-2">
                  Tell us a bit about your business
                  <textarea maxLength={2000} value={formData.description} onChange={e => updateForm('description', e.target.value)} rows={3} placeholder="What do you do best? Why do you want to join NABYA?" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium resize-none" />
                </label>
                  </div>
                </details>

                <label className="flex items-start gap-3 text-sm font-bold sm:col-span-2 bg-muted/30 p-4 rounded-xl border border-border">
                  <input type="checkbox" checked={formData.independentProviderAcknowledged} onChange={e => updateForm('independentProviderAcknowledged', e.target.checked)} className="mt-1 h-4 w-4 accent-primary shrink-0" />
                  <span className="leading-snug">
                    I understand that I am registering interest as an independent business or contractor. Submitting this form does not guarantee approval or activation on the NABYA platform. Any future onboarding is subject to formal NABYA review.
                  </span>
                </label>
              </div>
              <p className="text-sm text-muted-foreground">Read NABYA's <Link href="/privacy" className="underline">Privacy Policy</Link>.</p>

              <div className="pt-6 border-t border-border">
                <button type="submit" disabled={createInterest.isPending} className="w-full sm:w-auto px-8 py-4 bg-primary text-primary-foreground font-bold rounded-xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2 disabled:opacity-50">
                  {createInterest.isPending ? 'Submitting...' : 'Submit Interest'} <ArrowRight className="w-5 h-5" />
                </button>
              </div>
            </form>
          </div>
        </div>
      </section>
    </div>
  );
}
