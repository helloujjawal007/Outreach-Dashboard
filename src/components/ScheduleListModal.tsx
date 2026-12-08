import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Calendar,
  Clock,
  Sparkles,
  Zap,
  ShieldCheck,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  XCircle,
  Check,
  Eye,
  Users,
  Mail,
  MessageSquare,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { Modal } from './Modal';
import { api } from '@/services/api';
import type { Store } from '@/store';
import type {
  HumanizerPreviewResponse,
  ConnectedInbox,
} from '@/types';

interface Props {
  open: boolean;
  onClose: () => void;
  store: Store;
  defaultListId?: string;
  onScheduled?: () => void;
}

export function ScheduleListModal({ open, onClose, store, defaultListId, onScheduled }: Props) {
  const [activeTab, setActiveTab] = useState<'schedule' | 'dispatches'>('schedule');

  // Form Configuration
  const [selectedListId, setSelectedListId] = useState<string>('');
  const [channel, setChannel] = useState<'email' | 'whatsapp'>('email');
  const [sendMode, setSendMode] = useState<'now' | 'later'>('later');
  const [scheduledDateTime, setScheduledDateTime] = useState<string>('');
  const [intervalSeconds, setIntervalSeconds] = useState<number>(120);
  const [intervalPreset, setIntervalPreset] = useState<string>('120s');
  const [style, setStyle] = useState<'conversational' | 'direct' | 'curious'>('conversational');
  const [stage, setStage] = useState<'auto' | 'initial' | 'followup_1' | 'followup_2' | 'followup_3'>('auto');
  const [customInstructions, setCustomInstructions] = useState<string>('');
  const [slotCycleMinutes, setSlotCycleMinutes] = useState<number>(10);
  const [activeRunningSchedule, setActiveRunningSchedule] = useState<{
    listName: string;
    listId?: string;
    queuedCount: number;
  } | null>(null);
  const [scheduleConflictMode, setScheduleConflictMode] = useState<'queue' | 'replace'>('queue');

  // Multi-Inbox Rotation State (Email)
  const [_inboxes, setInboxes] = useState<ConnectedInbox[]>([]);
  const [_selectedInboxIds, setSelectedInboxIds] = useState<string[]>([]);
  const [, setIsLoadingInboxes] = useState(false);

  // Execution & Preview State
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<HumanizerPreviewResponse | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitFeedback, setSubmitFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Dispatches Queue Filter
  const [dispatchStatusFilter, setDispatchStatusFilter] = useState<string>('all');
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [isDeletingFailed, setIsDeletingFailed] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Initialize list, inboxes, and default date-time (1 hour from now)
  useEffect(() => {
    if (open) {
      const initialListId =
        defaultListId && defaultListId !== 'all' && defaultListId !== 'unassigned'
          ? defaultListId
          : store.lists.length > 0
          ? store.lists[0].id
          : '';
      setSelectedListId(initialListId);

      // Default schedule time to next hour rounded
      const d = new Date();
      d.setHours(d.getHours() + 1, 0, 0, 0);
      const tzOffset = d.getTimezoneOffset() * 60000;
      const localISOTime = new Date(d.getTime() - tzOffset).toISOString().slice(0, 16);
      setScheduledDateTime(localISOTime);
      setSubmitFeedback(null);

      // Sync default slot cadence from backend settings so 2/3/5/10m preference persists
      api.getSlotsStatus()
        .then((res) => {
          const curCycle = Number(res?.settings?.slot_cycle_min);
          if (Number.isFinite(curCycle) && curCycle >= 1) {
            setSlotCycleMinutes(Math.round(curCycle * 10) / 10);
          }
        })
        .catch(() => {});

      // Fetch Inboxes for Email Rotation
      setIsLoadingInboxes(true);
      api.getInboxes()
        .then((res) => {
          const list = res.inboxes || [];
          if (list.length > 0) {
            setInboxes(list);
            const active = list.filter((i) => i.status === 'active');
            const toSelect = active.length > 0 ? active.map((i) => i.id) : list.map((i) => i.id);
            setSelectedInboxIds(toSelect);
          } else {
            // Provide Cloud Consultancy default inboxes
            const fallbackInboxes: ConnectedInbox[] = [
              {
                id: 'inbox-primary',
                name: 'Primary (cloudconsultancy.ad@gmail.com)',
                email: 'cloudconsultancy.ad@gmail.com',
                sender_name: 'Cloud Consultancy',
                provider: 'smtp',
                smtp_host: 'smtp.gmail.com',
                smtp_port: 465,
                smtp_secure: true,
                smtp_user: 'cloudconsultancy.ad@gmail.com',
                daily_limit: 100,
                sent_today: 0,
                health_score: 100,
                status: 'active',
                is_default: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ];
            setInboxes(fallbackInboxes);
            setSelectedInboxIds(fallbackInboxes.map((i) => i.id));
          }
        })
        .catch(() => {
          const fallbackInboxes: ConnectedInbox[] = [
            {
              id: 'inbox-primary',
              name: 'Primary (cloudconsultancy.ad@gmail.com)',
              email: 'cloudconsultancy.ad@gmail.com',
              sender_name: 'Cloud Consultancy',
              provider: 'smtp',
              smtp_host: 'smtp.gmail.com',
              smtp_port: 465,
              smtp_secure: true,
              smtp_user: 'cloudconsultancy.ad@gmail.com',
              daily_limit: 100,
              sent_today: 0,
              health_score: 100,
              status: 'active',
              is_default: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ];
          setInboxes(fallbackInboxes);
          setSelectedInboxIds(fallbackInboxes.map((i) => i.id));
        })
        .finally(() => setIsLoadingInboxes(false));

      api.getSlotsStatus()
        .then((statusRes) => {
          const hasActive = Boolean(
            (statusRes.schedulerState === 'active' || statusRes.hasPendingLeads) &&
            (statusRes.activeList || statusRes.slots?.some((s) => s.waitingCount > 0 || (s.dueFollowupCount ?? 0) > 0))
          );
          if (hasActive) {
            setActiveRunningSchedule({
              listName: statusRes.activeList?.name || 'Current Active Leads',
              listId: statusRes.activeList?.id,
              queuedCount: statusRes.queuedSchedules?.length || 0,
            });
            setScheduleConflictMode('queue');
          } else {
            setActiveRunningSchedule(null);
          }
        })
        .catch(() => setActiveRunningSchedule(null));
    }
  }, [open, defaultListId, store.lists]);

  // Auto-refresh Scheduled Dispatches Queue when modal is open on the dispatches tab
  const fetchDispatchesStable = store.fetchDispatches;
  useEffect(() => {
    if (!open || activeTab !== 'dispatches') return;
    const interval = setInterval(() => {
      fetchDispatchesStable();
    }, 6000);
    return () => clearInterval(interval);
  }, [open, activeTab, fetchDispatchesStable]);

  // Selected target list entity
  const targetList = useMemo(() => {
    if (!selectedListId || selectedListId === 'all') return null;
    return store.lists.find((l) => l.id === selectedListId) || null;
  }, [selectedListId, store.lists]);

  // Target list members from local store
  const listMembers = useMemo(() => {
    if (!selectedListId) return [];
    if (selectedListId === 'all') return store.leads;
    return store.leads.filter((l) => l.lists?.some((m) => m.id === selectedListId));
  }, [selectedListId, store.leads]);

  // Total members count in the selected list
  const totalListMembersCount = useMemo(() => {
    if (selectedListId === 'all') return store.leads.length;
    if (listMembers.length > 0) return listMembers.length;
    return targetList?.lead_count || 0;
  }, [selectedListId, store.leads.length, listMembers.length, targetList]);

  // Leads with valid direct or enriched email
  const leadsWithEmailCount = useMemo(() => {
    return listMembers.filter((l) => {
      if (l.consentStatus === 'opted_out') return false;
      const directEmail = Boolean(l.email && l.email.trim() !== '');
      const metaEmail = Boolean(l.metadata?.email && String(l.metadata.email).trim() !== '');
      const discEmail = Array.isArray(l.metadata?.discovered_emails) && l.metadata.discovered_emails.length > 0;
      return directEmail || metaEmail || discEmail;
    }).length;
  }, [listMembers]);

  // Total leads with valid phone / WhatsApp in target list
  const leadsWithPhoneCount = useMemo(() => {
    return listMembers.filter((l) => {
      if (l.consentStatus === 'opted_out') return false;
      const directPhone = Boolean((l.phone && l.phone.trim() !== '') || (l.whatsapp && l.whatsapp.trim() !== ''));
      const metaPhone = Boolean(l.metadata?.phone && String(l.metadata.phone).trim() !== '');
      return directPhone || metaPhone;
    }).length;
  }, [listMembers]);

  // Count eligible leads matching the chosen channel strictly
  const eligibleLeadsCount = useMemo(() => {
    if (channel === 'email') return leadsWithEmailCount;
    if (channel === 'whatsapp') return leadsWithPhoneCount;
    return 0;
  }, [channel, leadsWithEmailCount, leadsWithPhoneCount]);

  // Channel change handler with safe default intervals
  const handleSelectChannel = (newChannel: 'email' | 'whatsapp') => {
    setChannel(newChannel);
    if (newChannel === 'email') {
      setIntervalSeconds(120);
      setIntervalPreset('120s');
    } else if (newChannel === 'whatsapp') {
      setIntervalSeconds(45);
      setIntervalPreset('45s');
    }
  };

  // Fetch sample humanized email preview
  const fetchPreview = useCallback(async () => {
    if (!open) return;
    setIsPreviewLoading(true);
    try {
      const res = await api.previewHumanizedEmail({
        listId: selectedListId === 'all' ? undefined : selectedListId || undefined,
        style,
        stage: stage === 'auto' ? undefined : stage,
        customInstructions: customInstructions.trim() || undefined,
      });
      setPreviewData(res);
    } catch (err) {
      console.error('Preview fetch failed:', err);
    } finally {
      setIsPreviewLoading(false);
    }
  }, [open, selectedListId, style, stage, customInstructions]);

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabSwitchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      if (tabSwitchTimerRef.current) clearTimeout(tabSwitchTimerRef.current);
    };
  }, []);

  // Regenerate preview when parameters change (debounced to avoid rapid API churn)
  useEffect(() => {
    if (!open || activeTab !== 'schedule') return;
    const timer = setTimeout(() => {
      fetchPreview();
    }, 350);
    return () => clearTimeout(timer);
  }, [open, activeTab, selectedListId, style, stage, fetchPreview]);

  // Handle Dispatch / Scheduling Submit
  const handleScheduleSubmit = async () => {
    if (!selectedListId) {
      setSubmitFeedback({ type: 'error', message: 'Please select a contact list to schedule.' });
      return;
    }

    try {
      setIsSubmitting(true);
      setSubmitFeedback(null);

      // Email channel routes strictly via 5-Agent Virtual Slot Method
      if (channel === 'email') {
        const cycleMin = Math.max(1, Number(slotCycleMinutes) || 10);
        const offsetMin = Number(Math.max(0.1, cycleMin / 5).toFixed(2));
        const globalMinGapSec = Math.max(60, Math.floor(offsetMin * 60 * 0.75));
        const isImmediate = sendMode === 'now';
        const firstSendAnchor = isImmediate
          ? new Date().toISOString()
          : (scheduledDateTime && !isNaN(new Date(scheduledDateTime).getTime())
              ? new Date(scheduledDateTime).toISOString()
              : new Date(Date.now() + cycleMin * 60 * 1000).toISOString());
        const isAllLeads = selectedListId === 'all';
        const selectedListObj = store.lists.find((l) => l.id === selectedListId);

        if (activeRunningSchedule && scheduleConflictMode === 'queue') {
          const qRes = await api.queueListSchedule({
            listId: selectedListId,
            listName: isAllLeads ? 'All Leads' : selectedListObj?.name,
            slotCycleMin: cycleMin,
            slotOffsetMin: offsetMin,
            globalMinGapSec,
            scheduledFor: isImmediate ? null : firstSendAnchor,
          });

          window.dispatchEvent(new CustomEvent('od:slots-updated'));
          setSubmitFeedback({
            type: 'success',
            message: `✓ Added "${qRes.added.listName}" to Schedule Queue (#${qRes.queuedSchedules.length}). It will start automatically once "${activeRunningSchedule.listName}" finishes.`,
          });

          await store.refreshAll();
          if (window.location.hash !== '#crm') {
            window.location.hash = '#crm';
          }
          onScheduled?.();
          if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
          closeTimerRef.current = setTimeout(() => {
            onClose();
          }, 600);
          return;
        }

        if (activeRunningSchedule && scheduleConflictMode === 'replace') {
          await api.terminateSlotSchedule({ slotId: 'all', pauseSender: false });
        }

        await api.updateSlotsSettings({
          anchor_timestamp: firstSendAnchor,
          slot_cycle_min: cycleMin,
          slot_offset_min: offsetMin,
          global_min_gap_sec: globalMinGapSec,
          active_list_id: isAllLeads ? null : selectedListId,
          is_active: true,
        });

        const distRes = await api.distributeLeadsToSlots({
          listId: isAllLeads ? undefined : selectedListId,
          rebalanceAll: false,
          replaceExisting: true,
        });

        if (isImmediate) {
          // Trigger immediate dispatch now instead of waiting for the next cycle
          await api.triggerSlotTick().catch(() => {});
        }

        window.dispatchEvent(new CustomEvent('od:slots-updated'));

        setSubmitFeedback({
          type: 'success',
          message: isImmediate
            ? `✓ Allocated ${distRes.assignedCount || eligibleLeadsCount} leads${isAllLeads ? '' : ' (exclusive list)'} to 5-Slot Sender. Dispatching first email now! Redirecting...`
            : `✓ Allocated ${distRes.assignedCount || eligibleLeadsCount} leads${isAllLeads ? '' : ' (exclusive list)'} to 5-Slot Sender Engine (${cycleMin}m cycle). Scheduled to start at ${new Date(firstSendAnchor).toLocaleTimeString()}! Redirecting...`,
        });

        await store.fetchLeads();
        await store.refreshAll();
        if (window.location.hash !== '#crm') {
          window.location.hash = '#crm';
        }
        onScheduled?.();
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
        closeTimerRef.current = setTimeout(() => {
          onClose();
        }, 400);
        return;
      }

      // WhatsApp channel dispatch
      const targetScheduleTime =
        sendMode === 'now' ? 'now' : new Date(scheduledDateTime).toISOString();

      const result = await store.scheduleListDispatch({
        listId: selectedListId,
        channel: 'whatsapp',
        scheduledFor: targetScheduleTime,
        intervalSeconds,
        style,
        stage,
        customInstructions: customInstructions.trim() || undefined,
      });

      if (result.success) {
        const intervalDesc =
          intervalSeconds >= 60
            ? `${intervalSeconds % 60 === 0 ? intervalSeconds / 60 : (intervalSeconds / 60).toFixed(1)}m`
            : `${intervalSeconds}s`;

        setSubmitFeedback({
          type: 'success',
          message: `${result.message} [Channel: WhatsApp (${intervalDesc} anti-ban pacing)]. Check the Dispatches tab to monitor live progress.`,
        });
        await store.fetchDispatches();
        if (tabSwitchTimerRef.current) clearTimeout(tabSwitchTimerRef.current);
        tabSwitchTimerRef.current = setTimeout(() => {
          setActiveTab('dispatches');
        }, 1200);
      } else {
        setSubmitFeedback({
          type: 'error',
          message: result.message || 'Failed to schedule WhatsApp list outreach.',
        });
      }
    } catch (err: any) {
      console.error('Schedule submit failed:', err);
      setSubmitFeedback({
        type: 'error',
        message: err?.message || 'Failed to schedule messages.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  // Cancel a scheduled dispatch
  const handleCancelDispatch = async (id: string) => {
    try {
      setCancellingId(id);
      await store.cancelScheduledDispatch(id);
    } catch (err) {
      console.error('Cancel dispatch failed:', err);
    } finally {
      setCancellingId(null);
    }
  };

  // Retry a failed or cancelled dispatch
  const handleRetryDispatch = async (id: string) => {
    try {
      setRetryingId(id);
      await store.retryScheduledDispatch(id);
    } catch (err) {
      console.error('Retry dispatch failed:', err);
    } finally {
      setRetryingId(null);
    }
  };

  // Bulk delete all failed dispatches
  const handleDeleteFailedDispatches = async () => {
    if (isDeletingFailed) return;
    const failedCount = store.dispatches.filter((d) => d.status === 'failed').length;
    if (!window.confirm(`Are you sure you want to delete all ${failedCount} failed scheduled outreach dispatches?`)) {
      return;
    }
    try {
      setIsDeletingFailed(true);
      await store.deleteFailedDispatches();
    } catch (err) {
      console.error('Delete failed dispatches failed:', err);
    } finally {
      setIsDeletingFailed(false);
    }
  };

  // Delete a single dispatch
  const handleDeleteDispatch = async (id: string) => {
    try {
      setDeletingId(id);
      await store.deleteScheduledDispatch(id);
    } catch (err) {
      console.error('Delete dispatch failed:', err);
    } finally {
      setDeletingId(null);
    }
  };

  // Filtered dispatches in Tab 2
  const filteredDispatches = useMemo(() => {
    if (dispatchStatusFilter === 'all') return store.dispatches;
    return store.dispatches.filter((d) => d.status === dispatchStatusFilter);
  }, [store.dispatches, dispatchStatusFilter]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Automated Multi-Channel Outreach & Scheduler"
      width="xl"
    >
      <div className="space-y-5">
        {/* Navigation Tabs */}
        <div className="flex border-b border-slate-200">
          <button
            onClick={() => setActiveTab('schedule')}
            className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'schedule'
                ? 'border-brand-600 text-brand-600 bg-brand-50/50'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Zap size={14} className={activeTab === 'schedule' ? 'text-brand-600' : 'text-slate-400'} />
            <span>Auto-Shoot & Schedule List</span>
          </button>
          <button
            onClick={() => {
              setActiveTab('dispatches');
              store.fetchDispatches();
            }}
            className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-all ${
              activeTab === 'dispatches'
                ? 'border-brand-600 text-brand-600 bg-brand-50/50'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Clock size={14} className={activeTab === 'dispatches' ? 'text-brand-600' : 'text-slate-400'} />
            <span>Scheduled Dispatches Queue</span>
            {store.dispatches.length > 0 && (
              <span className="rounded-full bg-slate-200 text-slate-800 px-1.5 py-0.5 text-[10px] font-bold">
                {store.dispatches.length}
              </span>
            )}
          </button>
        </div>

        {activeTab === 'schedule' ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left Column: Form Controls (7 cols) */}
            <div className="lg:col-span-7 space-y-4">
              {/* Feedback Alert */}
              {submitFeedback && (
                <div
                  className={`p-3 rounded-lg flex items-start gap-2.5 text-xs font-medium ${
                    submitFeedback.type === 'success'
                      ? 'bg-emerald-50 border border-emerald-200 text-emerald-800'
                      : 'bg-rose-50 border border-rose-200 text-rose-800'
                  }`}
                >
                  {submitFeedback.type === 'success' ? (
                    <CheckCircle2 size={16} className="text-emerald-600 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
                  )}
                  <span>{submitFeedback.message}</span>
                </div>
              )}

              {/* 1. Target Contact List */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  1. Target Contact List
                </label>
                <div className="space-y-1.5">
                  <select
                    value={selectedListId}
                    onChange={(e) => setSelectedListId(e.target.value)}
                    className="input w-full text-xs font-semibold py-2"
                  >
                    <option value="all">
                      🌐 All Leads in Database ({store.leads.length} total leads)
                    </option>
                    {store.lists.map((l) => (
                      <option key={l.id} value={l.id}>
                        🏷️ {l.name} ({l.lead_count} total members)
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center justify-between text-[11px] text-slate-500 bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                    <span className="flex items-center gap-1.5">
                      <Users size={12} className={eligibleLeadsCount > 0 ? 'text-brand-600' : 'text-slate-400'} />
                      <span>Eligible for {channel.toUpperCase()}:</span>
                      <strong className={eligibleLeadsCount > 0 ? 'text-slate-800' : 'text-amber-700'}>
                        {eligibleLeadsCount} of {totalListMembersCount} leads
                      </strong>
                    </span>
                    <span>{selectedListId === 'all' ? 'Entire Database' : `List: ${selectedListId.slice(0, 8)}...`}</span>
                  </div>

                  {/* Channel Switcher Card when 0 leads match current channel */}
                  {eligibleLeadsCount === 0 && (
                    <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start justify-between gap-3 animate-in fade-in">
                      <div className="flex items-start gap-2">
                        <AlertCircle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-bold">
                            No contacts with {channel.toUpperCase()} in {targetList?.name ? `"${targetList.name}"` : 'selected list'}
                          </p>
                          <p className="text-[11px] text-amber-700 mt-0.5">
                            {channel === 'email' && leadsWithPhoneCount > 0 ? (
                              <span>
                                {leadsWithPhoneCount === 1 ? 'The 1 contact in this list has' : `${leadsWithPhoneCount} contacts in this list have`} a verified phone/WhatsApp number ready.
                              </span>
                            ) : channel === 'whatsapp' && leadsWithEmailCount > 0 ? (
                              <span>
                                {leadsWithEmailCount === 1 ? 'The 1 contact in this list has' : `${leadsWithEmailCount} contacts in this list have`} a valid email address ready.
                              </span>
                            ) : (
                              <span>Please enrich or add contact details before scheduling outreach.</span>
                            )}
                          </p>
                        </div>
                      </div>

                      {channel === 'email' && leadsWithPhoneCount > 0 && (
                        <button
                          type="button"
                          onClick={() => handleSelectChannel('whatsapp')}
                          className="shrink-0 px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] flex items-center gap-1 shadow-xs transition-all"
                        >
                          <MessageSquare size={12} />
                          <span>Switch to WhatsApp ({leadsWithPhoneCount}) ↗</span>
                        </button>
                      )}

                      {channel === 'whatsapp' && leadsWithEmailCount > 0 && (
                        <button
                          type="button"
                          onClick={() => handleSelectChannel('email')}
                          className="shrink-0 px-2.5 py-1.5 rounded-md bg-brand-600 hover:bg-brand-700 text-white font-bold text-[11px] flex items-center gap-1 shadow-xs transition-all"
                        >
                          <Mail size={12} />
                          <span>Switch to Email ({leadsWithEmailCount}) ↗</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* 2. Choose Outreach Channel */}
              {/* 2. Outreach Channel (WA & Email Only) */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  2. Outreach Channel (Email &amp; WhatsApp Focused)
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handleSelectChannel('email')}
                    className={`p-2.5 rounded-lg border text-left transition-all ${
                      channel === 'email'
                        ? 'border-brand-600 bg-brand-50/80 ring-2 ring-brand-500/20 shadow-sm'
                        : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-1.5 font-bold text-xs text-brand-900">
                        <Mail size={14} className="text-brand-600" />
                        <span>Email (5-Agent Method)</span>
                      </div>
                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-brand-100 text-brand-700">
                        100% Load
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500">
                      5-Slot staggered delivery &amp; Google warm-up safe.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSelectChannel('whatsapp')}
                    className={`p-2.5 rounded-lg border text-left transition-all ${
                      channel === 'whatsapp'
                        ? 'border-emerald-600 bg-emerald-50/80 ring-2 ring-emerald-500/20 shadow-sm'
                        : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-1.5 font-bold text-xs text-emerald-900">
                        <MessageSquare size={14} className="text-emerald-600" />
                        <span>WhatsApp</span>
                      </div>
                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">
                        High Reply
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500">
                      Anti-ban 45s pacing &amp; direct mobile messaging.
                    </p>
                  </button>
                </div>
              </div>

              {/* Streamlined 5-Slot Engine Delivery Card */}
              {channel === 'email' && (
                <div className="p-3.5 rounded-xl border border-indigo-200 bg-gradient-to-r from-indigo-50/80 via-white to-indigo-50/50 space-y-2 animate-in fade-in shadow-2xs">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse"></span>
                      <span className="text-xs font-bold text-indigo-950">
                        5-Agent Virtual Slot Method Active
                      </span>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 border border-indigo-200">
                      Slots A • B • C • D • E
                    </span>
                  </div>

                  <p className="text-[11px] text-slate-600 leading-relaxed">
                    Selected leads will be automatically divided equally across all 5 virtual sending agents on a deterministic staggered schedule.
                    Sending will route via <strong>cloudconsultancy.ad@gmail.com</strong> with audit-first protection and zero send conflicts.
                    First email will be sent after <strong>{slotCycleMinutes} {slotCycleMinutes === 1 ? 'minute' : 'minutes'}</strong>.
                  </p>

                  <div className="pt-1 flex items-center justify-between text-[10px] text-slate-500 font-medium border-t border-indigo-100">
                    <span>Target: {eligibleLeadsCount} Leads to Partition</span>
                    <span className="text-emerald-700 font-bold">
                      ✓ Audit Gate Enabled • First Send in {slotCycleMinutes}m
                    </span>
                  </div>
                </div>
              )}

              {channel === 'whatsapp' && (
                <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50/50 space-y-2 animate-in fade-in">
                  <div className="flex items-center justify-between text-xs font-bold text-emerald-900">
                    <span className="flex items-center gap-1.5">
                      <Smartphone size={14} className="text-emerald-600" />
                      <span>Direct WhatsApp Outreach &amp; Anti-Ban Pacing</span>
                    </span>
                    <span className="text-[10px] bg-emerald-200/60 px-1.5 py-0.5 rounded">
                      {leadsWithPhoneCount} of {store.leads.length} leads have phone
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-800 leading-relaxed">
                    Dispatches directly to client WhatsApp numbers with dynamic <strong>45-second randomized pacing</strong> between messages to keep your WhatsApp accounts completely safe from spam blocks.
                  </p>
                  <div className="flex items-center gap-2 text-[10px] text-emerald-700 bg-white/70 p-2 rounded border border-emerald-100 font-medium">
                    <ShieldCheck size={14} className="text-emerald-600 shrink-0" />
                    <span>Auto-formats international country codes &amp; verifies mobile format before dispatch.</span>
                  </div>
                </div>
              )}

              {/* 3. Dispatch Timing Mode */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  3. Dispatch Timing
                </label>
                {channel === 'email' ? (
                  (() => {
                    const computedOffsetMin = Number(Math.max(0.1, slotCycleMinutes / 5).toFixed(2));
                    const offsetText =
                      computedOffsetMin < 1
                        ? `${Math.round(computedOffsetMin * 60)}-second`
                        : `${computedOffsetMin}-minute`;
                    return (
                      <div className="p-3 rounded-xl border border-indigo-200 bg-gradient-to-r from-indigo-50/70 via-white to-indigo-50/50 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <Clock size={16} className="text-indigo-600 shrink-0" />
                            <div>
                              <span className="text-xs font-bold text-indigo-950 block">
                                5-Slot Staggered Pacing (Starts in {slotCycleMinutes} {slotCycleMinutes === 1 ? 'min' : 'mins'})
                              </span>
                              <span className="text-[10px] text-slate-500">
                                {slotCycleMinutes}-minute cycle • {offsetText} offset between slots • Zero send conflicts
                              </span>
                            </div>
                          </div>
                          <span className="text-[11px] font-extrabold px-2.5 py-1 rounded-md bg-indigo-100 text-indigo-800 border border-indigo-200 shrink-0">
                            First Send: ~{slotCycleMinutes}m
                          </span>
                        </div>

                        {/* Quick Delay / Cycle Presets (decrease 10m down to 2m / 3m / 5m for faster testing) */}
                        <div className="grid grid-cols-5 gap-1.5 pt-2 border-t border-indigo-100/80">
                          {[
                            { min: 2, label: '2 mins', sub: 'Fast Test (24s/slot)' },
                            { min: 3, label: '3 mins', sub: 'Test (36s/slot)' },
                            { min: 5, label: '5 mins', sub: 'Medium (1m/slot)' },
                            { min: 10, label: '10 mins', sub: 'Standard (2m/slot)' },
                          ].map((p) => (
                            <button
                              key={p.min}
                              type="button"
                              onClick={() => setSlotCycleMinutes(p.min)}
                              className={`p-1.5 rounded-lg border text-center transition-all cursor-pointer ${
                                slotCycleMinutes === p.min
                                  ? 'border-indigo-600 bg-indigo-600 text-white shadow-2xs'
                                  : 'border-slate-200 bg-white hover:border-indigo-300 text-slate-700'
                              }`}
                            >
                              <div className="text-[11px] font-bold leading-tight">{p.label}</div>
                              <div
                                className={`text-[9px] leading-tight mt-0.5 ${
                                  slotCycleMinutes === p.min ? 'text-indigo-100' : 'text-slate-400'
                                }`}
                              >
                                {p.sub}
                              </div>
                            </button>
                          ))}
                          <div className="flex flex-col justify-center px-2 py-1 rounded-lg border border-slate-200 bg-white">
                            <span className="text-[9px] font-semibold text-slate-500 leading-none mb-0.5">Custom (m)</span>
                            <input
                              type="number"
                              min="1"
                              max="60"
                              step="1"
                              value={slotCycleMinutes}
                              onChange={(e) => {
                                const v = parseFloat(e.target.value);
                                if (Number.isFinite(v) && v >= 1 && v <= 60) {
                                  setSlotCycleMinutes(v);
                                }
                              }}
                              className="w-full text-[11px] font-bold text-slate-800 bg-transparent focus:outline-none"
                            />
                          </div>
                        </div>

                        {activeRunningSchedule && (
                          <div className="pt-2 border-t border-indigo-200/80 space-y-2">
                            <div className="text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                              Active schedule running: <span className="underline">{activeRunningSchedule.listName}</span> has not finished yet.
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <button
                                type="button"
                                onClick={() => setScheduleConflictMode('queue')}
                                className={`p-2 rounded-lg border text-left transition-all cursor-pointer ${
                                  scheduleConflictMode === 'queue'
                                    ? 'border-indigo-600 bg-indigo-50 text-indigo-900 ring-1 ring-indigo-500'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                                }`}
                              >
                                <div className="text-[11px] font-bold">Add to Schedule Queue</div>
                                <div className="text-[10px] text-slate-500 mt-0.5">
                                  Runs automatically after current list finishes{activeRunningSchedule.queuedCount > 0 ? ` (${activeRunningSchedule.queuedCount} already queued)` : ''}.
                                </div>
                              </button>
                              <button
                                type="button"
                                onClick={() => setScheduleConflictMode('replace')}
                                className={`p-2 rounded-lg border text-left transition-all cursor-pointer ${
                                  scheduleConflictMode === 'replace'
                                    ? 'border-rose-600 bg-rose-50 text-rose-900 ring-1 ring-rose-500'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                                }`}
                              >
                                <div className="text-[11px] font-bold">Terminate Older Schedule</div>
                                <div className="text-[10px] text-slate-500 mt-0.5">
                                  Stops the current schedule and runs this list instead.
                                </div>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => setSendMode('now')}
                        className={`p-3 rounded-lg border text-left transition-all ${
                          sendMode === 'now'
                            ? 'border-brand-600 bg-brand-50/70 text-brand-900 ring-2 ring-brand-500/20 shadow-sm'
                            : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                        }`}
                      >
                        <div className="flex items-center gap-2 font-bold text-xs">
                          <Zap size={14} className={sendMode === 'now' ? 'text-brand-600' : 'text-slate-400'} />
                          <span>Shoot Automatically Now</span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-1">
                          Starts sending via WhatsApp with 45s anti-ban pacing.
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setSendMode('later')}
                        className={`p-3 rounded-lg border text-left transition-all ${
                          sendMode === 'later'
                            ? 'border-brand-600 bg-brand-50/70 text-brand-900 ring-2 ring-brand-500/20 shadow-sm'
                            : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                        }`}
                      >
                        <div className="flex items-center gap-2 font-bold text-xs">
                          <Calendar size={14} className={sendMode === 'later' ? 'text-brand-600' : 'text-slate-400'} />
                          <span>Schedule for Specific Time</span>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-1">
                          Background scheduler automatically triggers at the chosen time.
                        </p>
                      </button>
                    </div>

                    {sendMode === 'later' && (
                      <div className="mt-2.5 p-3 rounded-lg bg-slate-50 border border-slate-200 animate-in fade-in">
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                          Choose Date &amp; Time for Automated Dispatch:
                        </label>
                        <input
                          type="datetime-local"
                          value={scheduledDateTime}
                          onChange={(e) => setScheduledDateTime(e.target.value)}
                          className="input w-full text-xs py-1.5 font-medium"
                        />
                        <p className="text-[10px] text-slate-400 mt-1">
                          Local machine time. The background scheduler will automatically pick up and fire the messages.
                        </p>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* 4. Pacing Interval: Only for WhatsApp (Email uses 5-Agent Method) */}
              {channel === 'whatsapp' && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold text-slate-700 flex items-center gap-1.5">
                      <Clock size={13} className="text-brand-600" />
                      <span>4. Send Each WhatsApp Message After</span>
                    </label>
                    <span className="text-[11px] font-bold text-brand-700 bg-brand-50 border border-brand-200/70 px-2 py-0.5 rounded-full">
                      {intervalSeconds} seconds delay
                    </span>
                  </div>

                  {/* Quick Presets */}
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                    {[
                      { id: '30s', seconds: 30, label: '30s', badge: 'Fast' },
                      { id: '45s', seconds: 45, label: '45s', badge: 'WA Safe', recommended: true },
                      { id: '60s', seconds: 60, label: '1 min', badge: 'Standard' },
                      { id: '90s', seconds: 90, label: '1.5 min', badge: 'Safe' },
                      { id: '120s', seconds: 120, label: '2 mins', badge: 'Paced' },
                      { id: '300s', seconds: 300, label: '5 mins', badge: 'Relaxed' },
                    ].map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setIntervalSeconds(preset.seconds);
                          setIntervalPreset(preset.id);
                        }}
                        className={`p-2 rounded-lg border text-center transition-all ${
                          intervalPreset === preset.id || intervalSeconds === preset.seconds
                            ? 'border-brand-600 bg-brand-50/80 ring-2 ring-brand-500/20 text-brand-900 font-bold shadow-2xs'
                            : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                        }`}
                      >
                        <div className="text-xs font-bold">{preset.label}</div>
                        <div className={`text-[9px] mt-0.5 font-semibold ${preset.recommended ? 'text-emerald-600' : 'text-slate-400'}`}>
                          {preset.badge}
                        </div>
                      </button>
                    ))}
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                    <input
                      type="range"
                      min="15"
                      max="180"
                      step="15"
                      value={Math.min(intervalSeconds, 180)}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setIntervalSeconds(val);
                        setIntervalPreset('custom');
                      }}
                      className="w-full accent-brand-600 cursor-pointer"
                    />

                    <div className="flex items-center justify-between text-[10px] text-slate-400 font-medium">
                      <span>15s (Rapid)</span>
                      <span className="text-emerald-700 font-bold">45s (WA Safe)</span>
                      <span>90s (Safe)</span>
                      <span>180s (3m)</span>
                    </div>
                  </div>
                </div>
              )}

              {/* 5. Anti-AI Humanizer Tone & Style */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-bold text-slate-700">
                    5. Anti-AI Humanizer Tone
                  </label>
                  <span className="text-[11px] text-brand-600 font-medium flex items-center gap-1">
                    <Sparkles size={11} />
                    Zero AI Clichés Guarantee
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    {
                      id: 'conversational',
                      label: 'Conversational',
                      badge: 'Recommended',
                      desc: 'Warm founder style, casual & low-pressure.',
                    },
                    {
                      id: 'direct',
                      label: 'Direct Angle',
                      badge: 'High Response',
                      desc: 'Clear value hook, 60-second consult offer.',
                    },
                    {
                      id: 'curious',
                      label: 'Consultative',
                      badge: 'Soft Inquiry',
                      desc: 'Asks about bottlenecks in their niche.',
                    },
                  ].map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setStyle(s.id as 'conversational' | 'direct' | 'curious')}
                      className={`p-2.5 rounded-lg border text-left transition-all ${
                        style === s.id
                          ? 'border-brand-500 bg-brand-50/80 ring-1 ring-brand-400 font-bold text-brand-900'
                          : 'border-slate-200 bg-white hover:border-slate-300 text-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs">{s.label}</span>
                        {style === s.id && <Check size={12} className="text-brand-600" />}
                      </div>
                      <p className="text-[10px] text-slate-500 mt-1 leading-tight font-normal">
                        {s.desc}
                      </p>
                    </button>
                  ))}
                </div>
              </div>

              {/* 6. Sequence Stage Handling */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  6. Sequence Stage Handling
                </label>
                <div className="flex flex-wrap gap-2">
                  {[
                    { id: 'auto', label: '🔄 Auto-Detect (Checks History)' },
                    { id: 'initial', label: '1️⃣ Force First Outreach' },
                    { id: 'followup_1', label: '2️⃣ Force Follow-up 1 (Day 2.5)' },
                    { id: 'followup_2', label: '3️⃣ Force Follow-up 2 (Day 5.5)' },
                    { id: 'followup_3', label: '4️⃣ Force Follow-up 3 (Day 10 Final)' },
                  ].map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setStage(st.id as 'auto' | 'initial' | 'followup_1' | 'followup_2' | 'followup_3')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
                        stage === st.id
                          ? 'bg-ink-900 text-white shadow-sm'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-slate-400 mt-1">
                  When set to <strong>Auto-Detect</strong>, each lead is individually checked: if they haven't been contacted yet, they receive the initial message; if previously contacted, they receive the appropriate follow-up.
                </p>
              </div>

              {/* 7. Custom AI Instructions */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  7. Custom AI Instructions (Optional)
                </label>
                <textarea
                  value={customInstructions}
                  onChange={(e) => setCustomInstructions(e.target.value)}
                  placeholder="e.g. Mention our free audit offer, keep under 60 words, reference local market..."
                  className="input w-full text-xs h-16 py-1.5 resize-none"
                />
              </div>

              {/* Deliverability & Compliance Safe Pacing Banner */}
              {channel === 'email' ? (
                <div className="p-3 rounded-lg bg-indigo-50/80 border border-indigo-200/80 flex items-start gap-2.5">
                  <Clock size={18} className="text-indigo-600 shrink-0 mt-0.5" />
                  <div className="text-[11px] text-indigo-950 space-y-0.5">
                    <p className="font-bold">
                      ⏱️ 5-Agent Virtual Slot Method Active
                    </p>
                    <p className="text-indigo-700">
                      Deterministic {slotCycleMinutes}-minute cycle with {Math.max(0.1, slotCycleMinutes / 5) < 1 ? `${Math.round(Math.max(0.1, slotCycleMinutes / 5) * 60)}-second` : `${Number((slotCycleMinutes / 5).toFixed(2))}-minute`} slot offsets across Slots A–E. First email dispatches in {slotCycleMinutes} {slotCycleMinutes === 1 ? 'minute' : 'minutes'}. Zero send conflicts &amp; Google warm-up compliant.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="p-3 rounded-lg bg-emerald-50/80 border border-emerald-200/80 flex items-start gap-2.5">
                  <ShieldCheck size={18} className="text-emerald-600 shrink-0 mt-0.5" />
                  <div className="text-[11px] text-emerald-900 space-y-0.5">
                    <p className="font-bold">
                      WhatsApp Anti-Ban {intervalSeconds}s Randomized Pacing Active
                    </p>
                    <p className="text-emerald-700">
                      Randomized intervals between mobile messages respect WhatsApp anti-spam policies.
                    </p>
                  </div>
                </div>
              )}

              {/* Action Submit Button */}
              <div className="pt-2">
                {channel === 'email' ? (
                  <button
                    type="button"
                    onClick={handleScheduleSubmit}
                    disabled={isSubmitting || eligibleLeadsCount === 0}
                    className="btn-primary w-full py-2.5 text-xs font-bold flex items-center justify-center gap-2 shadow-md hover:shadow-lg transition-all disabled:opacity-60 disabled:cursor-not-allowed bg-indigo-600 hover:bg-indigo-700 text-white cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw size={14} className="animate-spin" />
                        <span>Partitioning Leads &amp; Scheduling 5 Slots...</span>
                      </>
                    ) : eligibleLeadsCount === 0 ? (
                      <span>
                        No Contacts Eligible for EMAIL in {targetList?.name ? `"${targetList.name}"` : 'Selected List'}
                      </span>
                    ) : (
                      <>
                        <Clock size={14} />
                        <span>
                          Schedule {eligibleLeadsCount} Leads via 5-Slot Sender Engine (First Send in 10 mins)
                        </span>
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleScheduleSubmit}
                    disabled={isSubmitting || eligibleLeadsCount === 0}
                    className="btn-primary w-full py-2.5 text-xs font-bold flex items-center justify-center gap-2 shadow-md hover:shadow-lg transition-all disabled:opacity-60 disabled:cursor-not-allowed bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw size={14} className="animate-spin" />
                        <span>Processing &amp; Enqueuing WhatsApp Dispatches...</span>
                      </>
                    ) : eligibleLeadsCount === 0 ? (
                      <span>
                        No Contacts Eligible for WHATSAPP in {targetList?.name ? `"${targetList.name}"` : 'Selected List'}
                      </span>
                    ) : (
                      <>
                        <MessageSquare size={14} />
                        <span>
                          Schedule {eligibleLeadsCount} WhatsApp Messages ({sendMode === 'now' ? 'Immediate' : scheduledDateTime || 'Scheduled'})
                        </span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* Right Column: Live Humanizer Preview (5 cols) */}
            <div className="lg:col-span-5 flex flex-col h-full">
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                  <Eye size={13} className="text-brand-600" />
                  <span>Live Humanizer Preview</span>
                </label>
                <button
                  type="button"
                  onClick={fetchPreview}
                  disabled={isPreviewLoading}
                  className="text-[11px] font-semibold text-brand-600 hover:text-brand-700 flex items-center gap-1 hover:underline"
                  title="Generate another authentic variation"
                >
                  <RefreshCw size={11} className={isPreviewLoading ? 'animate-spin' : ''} />
                  <span>Regenerate Sample</span>
                </button>
              </div>

              <div className="flex-1 rounded-xl border border-slate-200 bg-slate-50/50 p-4 shadow-sm flex flex-col justify-between">
                {previewData ? (
                  <div className="space-y-3">
                    {/* Recipient Card */}
                    <div className="bg-white rounded-lg p-2.5 border border-slate-200 text-xs shadow-2xs space-y-1">
                      <div className="flex items-center justify-between text-slate-400 text-[10px]">
                        <span>RECIPIENT SAMPLE</span>
                        <span className="capitalize px-1.5 py-0.5 rounded bg-brand-50 text-brand-700 font-bold text-[9px]">
                          {previewData.preview.stage.replace('_', ' ')}
                        </span>
                      </div>
                      <p className="font-bold text-slate-800">
                        {previewData.sampleContact.primary_contact_name ||
                          previewData.sampleContact.business_name}
                      </p>
                      <p className="text-slate-500 text-[11px]">
                        Company: <span className="font-medium text-slate-700">{previewData.sampleContact.business_name}</span>
                      </p>
                      {previewData.sampleContact.category && (
                        <p className="text-slate-500 text-[11px]">
                          Industry: <span className="font-medium text-slate-700">{previewData.sampleContact.category}</span>
                        </p>
                      )}
                      {channel === 'email' && (
                        previewData.sampleContact.email ? (
                          <p className="text-slate-500 text-[11px]">
                            Target Email: <span className="font-medium text-slate-700">{previewData.sampleContact.email}</span>
                          </p>
                        ) : (
                          <p className="text-amber-600 text-[11px] font-semibold flex items-center gap-1 mt-0.5">
                            <AlertCircle size={11} className="shrink-0" />
                            <span>No email address on file — (Verified Phone/WhatsApp available)</span>
                          </p>
                        )
                      )}
                    </div>

                    {/* Email Subject */}
                    <div className="bg-white rounded-lg p-2.5 border border-slate-200 text-xs shadow-2xs">
                      <span className="text-[10px] font-bold text-slate-400 block mb-0.5">
                        {channel === 'whatsapp' ? 'OPENING HOOK' : 'SUBJECT LINE'}
                      </span>
                      <p className="font-semibold text-slate-900">{previewData.preview.subject}</p>
                    </div>

                    {/* Email Body */}
                    <div className="bg-white rounded-lg p-3 border border-slate-200 text-xs shadow-2xs">
                      <span className="text-[10px] font-bold text-slate-400 block mb-1">
                        MESSAGE BODY ({channel.toUpperCase()} HUMANIZED)
                      </span>
                      <div className="text-slate-700 whitespace-pre-wrap leading-relaxed font-sans text-xs">
                        {previewData.preview.body}
                      </div>
                    </div>

                    {/* Engine Badge */}
                    <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1">
                      <span className="flex items-center gap-1 text-brand-600 font-medium">
                        <Sparkles size={11} />
                        {previewData.preview.modelUsed}
                      </span>
                      <span>No robotic patterns detected</span>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center h-48 text-center text-slate-400">
                    <RefreshCw size={24} className="animate-spin text-brand-500 mb-2" />
                    <p className="text-xs">Generating humanized preview...</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* Tab 2: Scheduled Dispatches & Queue Monitor */
          <div className="space-y-4">
            {/* Filter Controls */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-slate-700">Filter Queue:</span>
                <select
                  value={dispatchStatusFilter}
                  onChange={(e) => setDispatchStatusFilter(e.target.value)}
                  className="input text-xs py-1 px-2 font-medium"
                >
                  <option value="all">All Statuses ({store.dispatches.length})</option>
                  <option value="scheduled">Scheduled ({store.dispatches.filter((d) => d.status === 'scheduled').length})</option>
                  <option value="sent">Sent ({store.dispatches.filter((d) => d.status === 'sent').length})</option>
                  <option value="failed">Failed ({store.dispatches.filter((d) => d.status === 'failed').length})</option>
                  <option value="cancelled">Cancelled ({store.dispatches.filter((d) => d.status === 'cancelled').length})</option>
                </select>
              </div>

              <div className="flex items-center gap-2">
                {store.dispatches.filter((d) => d.status === 'failed').length > 0 && (
                  <button
                    type="button"
                    onClick={handleDeleteFailedDispatches}
                    disabled={isDeletingFailed}
                    className="btn-secondary text-xs py-1 px-2.5 flex items-center gap-1.5 text-rose-700 bg-rose-50 border-rose-200 hover:bg-rose-100 font-bold transition-colors"
                    title="Purge all failed outreach messages from queue"
                  >
                    <Trash2 size={12} className="text-rose-600" />
                    <span>
                      {isDeletingFailed
                        ? 'Deleting...'
                        : `Delete All Failed (${store.dispatches.filter((d) => d.status === 'failed').length})`}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => store.fetchDispatches()}
                  className="btn-secondary text-xs py-1 px-2 flex items-center gap-1"
                >
                  <RefreshCw size={12} />
                  <span>Refresh Queue</span>
                </button>
              </div>
            </div>

            {/* Dispatches List */}
            {filteredDispatches.length === 0 ? (
              <div className="p-8 text-center bg-slate-50 border border-slate-200 rounded-xl space-y-2">
                <Clock size={28} className="mx-auto text-slate-400" />
                <h4 className="text-sm font-bold text-slate-700">No Dispatches Found</h4>
                <p className="text-xs text-slate-500 max-w-sm mx-auto">
                  There are no dispatches matching this filter. Switch to the first tab to schedule outreach for any custom list.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-slate-200 shadow-sm max-h-96 overflow-y-auto">
                <table className="w-full text-left text-xs text-slate-700">
                  <thead className="bg-slate-100 text-slate-600 font-bold border-b border-slate-200 sticky top-0">
                    <tr>
                      <th className="p-2.5">Channel & Recipient</th>
                      <th className="p-2.5">Sender / Inbox</th>
                      <th className="p-2.5">Subject & Preview</th>
                      <th className="p-2.5">Scheduled / Sent At</th>
                      <th className="p-2.5">Status</th>
                      <th className="p-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 bg-white">
                    {filteredDispatches.map((dispatch) => (
                      <tr key={dispatch.id} className="hover:bg-slate-50 transition-colors">
                        <td className="p-2.5">
                          <div className="flex items-center gap-1.5 mb-0.5">
                            {dispatch.channel === 'whatsapp' ? (
                              <span className="px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 text-[9px] font-bold">
                                💬 WhatsApp
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.2 rounded bg-brand-100 text-brand-800 text-[9px] font-bold">
                                ✉️ Email
                              </span>
                            )}
                            <p className="font-bold text-slate-900">{dispatch.recipient_name || 'Contact'}</p>
                          </div>
                          <p className="text-[11px] text-slate-500">
                            {dispatch.recipient_email || dispatch.recipient_phone || dispatch.recipient_handle}
                          </p>
                        </td>
                        <td className="p-2.5">
                          {dispatch.inbox_email ? (
                            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[10px] font-semibold block w-fit truncate max-w-[140px]">
                              📬 {dispatch.inbox_email}
                            </span>
                          ) : (
                            <span className="text-[10px] text-slate-400">System Sender</span>
                          )}
                          <span className="text-[10px] text-brand-600 font-medium capitalize block mt-0.5">
                            {dispatch.stage.replace('_', ' ')}
                          </span>
                        </td>
                        <td className="p-2.5 max-w-xs">
                          <p className="font-semibold text-slate-800 truncate">{dispatch.subject}</p>
                          <p className="text-[11px] text-slate-500 truncate">{dispatch.body}</p>
                        </td>
                        <td className="p-2.5 whitespace-nowrap text-[11px]">
                          {dispatch.status === 'sent' && dispatch.sent_at ? (
                            <span className="text-emerald-700 font-medium">
                              Sent: {new Date(dispatch.sent_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          ) : (
                            <span className="text-slate-600">
                              {new Date(dispatch.scheduled_for).toLocaleString([], {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                          )}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          {dispatch.status === 'sent' && (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold flex items-center gap-1 w-fit">
                              <CheckCircle2 size={11} /> Sent
                            </span>
                          )}
                          {dispatch.status === 'scheduled' && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold flex items-center gap-1 w-fit">
                              <Clock size={11} /> Scheduled
                            </span>
                          )}
                          {dispatch.status === 'processing' && (
                            <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold flex items-center gap-1 w-fit">
                              <RefreshCw size={11} className="animate-spin" /> Sending...
                            </span>
                          )}
                          {dispatch.status === 'failed' && (
                            <div className="space-y-0.5">
                              <span
                                className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[10px] font-bold flex items-center gap-1 w-fit cursor-help"
                                title={dispatch.error_message || 'Failed'}
                              >
                                <XCircle size={11} /> Failed
                              </span>
                              {dispatch.error_message && (
                                <p
                                  className="text-[10px] text-rose-600 max-w-[160px] truncate leading-tight font-medium"
                                  title={dispatch.error_message}
                                >
                                  {dispatch.error_message.replace(/^SMTP delivery failed:\s*/i, '')}
                                </p>
                              )}
                            </div>
                          )}
                          {dispatch.status === 'cancelled' && (
                            <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[10px] font-semibold w-fit">
                              Cancelled
                            </span>
                          )}
                        </td>
                        <td className="p-2.5 text-right whitespace-nowrap">
                          {dispatch.status === 'scheduled' && (
                            <button
                              type="button"
                              onClick={() => handleCancelDispatch(dispatch.id)}
                              disabled={cancellingId === dispatch.id}
                              className="text-[11px] text-rose-600 hover:text-rose-800 font-semibold px-2 py-1 rounded hover:bg-rose-50 transition"
                            >
                              {cancellingId === dispatch.id ? 'Cancelling...' : 'Cancel'}
                            </button>
                          )}
                          {(dispatch.status === 'failed' || dispatch.status === 'cancelled') && (
                            <button
                              type="button"
                              onClick={() => handleRetryDispatch(dispatch.id)}
                              disabled={retryingId === dispatch.id}
                              className="text-[11px] text-brand-600 hover:text-brand-800 font-semibold px-2 py-1 rounded hover:bg-brand-50 transition"
                            >
                              {retryingId === dispatch.id ? 'Requeuing...' : 'Retry'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteDispatch(dispatch.id)}
                            disabled={deletingId === dispatch.id}
                            title="Delete dispatch"
                            className="text-slate-400 hover:text-rose-600 p-1 rounded hover:bg-rose-50 transition-colors ml-1 inline-flex items-center"
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
