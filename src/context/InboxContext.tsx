import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Project, InboxAccount, Thread, Message, ViewFilter, InboxRole, ChannelType, InboxStream } from '../types';
import { classifyThreadStream } from '../utils/streamClassification';
import { getSpamStatus } from '../utils/spam';
import { isThreadTrashed, withTrashedTag } from '../utils/trash';
import { getLatestEligibleThread } from '../utils/latestEmail';
import { fetchLiveGmailThreads, sendGmailEmail, gmailRelayBody, listGmailSendAs, syncGmailThreadAction } from '../services/gmailApi';
import { fetchLiveMailboxThreads, resyncMailboxes, type ResyncMailboxesResponse, sendLiveMailMessage, persistMessageToD1, fetchStableStoredThreads, fetchMailRevision, parseMailRevision, saveGmailPage } from '../services/mailApi';
import { shouldPollMailboxFromTab } from '../utils/mailboxPolling';
import type { User } from 'firebase/auth';
import { serializeStartupThreads } from '../utils/startupCache';

import { handleLogout } from '../utils/logout';
import { mergeThreadLists, replaceThreadsById, threadInMailbox, collapseCrossInboxDuplicates, crossInboxMemberIds, deduplicateMessages, CrossInboxThread } from '../utils/mergeThreads';
import { Contact, extractContacts, saveContactsToStorage } from '../utils/contacts';
import {
  addFollowUps as persistFollowUps,
  SAMPLE_PROJECT_IDS,
  clearSnooze,
  formatOutboundBody,
  formatOutboundHtml,
  getFollowUps,
  getSnoozeUntil as readSnoozeUntil,
  hasActiveSnoozes,
  isThreadSnoozed,
  lastMessageOutgoing,
  notificationsOptedIn,
  pruneExpiredSnoozes,
  setNotificationsOptedIn,
  snoozeFor,
  snoozeUntil,
  toggleFollowUp as persistToggleFollowUp,
  getInboxSignatures,
  setInboxSignature,
  getDraft,
  saveDraft,
  clearDraft,
  FollowUp,
} from '../utils/operatorPrefs';
import { disablePhoneAlerts, enablePhoneAlerts, phoneAlertFailure, phoneAlertStatusHint, preparePhoneAlerts, reportPushFailure, showForegroundNotification } from '../utils/webPushClient';
import { resolveReplyInbox } from '../utils/replyMentions';
import { plainTextFromHtml } from '../utils/emailFormatting';
import { escapeHtml } from '../utils/composeMedia';
import { sanitizeEmailHtml } from '../utils/trackerBlocking';
import { splitRecipientAddresses } from '../utils/recipientAddresses';
import {
  SCHEDULED_STORAGE_KEY,
  dueScheduled,
  enqueueScheduled,
  loadScheduledMail,
  saveScheduledMail,
  type ScheduledMail,
  type ScheduledNewMessage,
  type ScheduledReply,
} from '../utils/scheduledMail';

interface InboxContextType {
  projects: Project[];
  inboxes: InboxAccount[];
  threads: Thread[];
  selectedProjectId: string | 'all';
  selectedInboxId: string | 'all';
  selectedRole: InboxRole | 'all';
  selectedThreadId: string | null;
  viewFilter: ViewFilter;
  activeStream: InboxStream;
  setActiveStream: (stream: InboxStream) => void;
  setThreadStream: (threadId: string, stream: 'primary' | 'feed' | 'paper_trail') => Promise<void>;
  streamCounts: { primary: number; feed: number; paper_trail: number };
  searchQuery: string;
  isSyncing: boolean;
  isLoadingMail: boolean;
  lastSyncTime: string;
  syncError: string | null;

  // Google Live Provider Connection
  googleUser: { email: string; displayName?: string; photoURL?: string } | null;
  isGoogleConnected: boolean;
  isGoogleConnecting: boolean;
  connectGoogleAccount: () => Promise<{ email: string } | null>;
  disconnectGoogleAccount: () => Promise<void>;

  // Zoho Webhook Endpoint
  zohoWebhookUrl: string;

  // Actions
  setSelectedProjectId: (id: string | 'all') => void;
  setSelectedInboxId: (id: string | 'all') => void;
  selectMailbox: (id: string | 'all') => void;
  setSelectedRole: (role: InboxRole | 'all') => void;
  setSelectedThreadId: (id: string | null | ((curr: string | null) => string | null)) => void;
  setViewFilter: (filter: ViewFilter) => void;
  setSearchQuery: (query: string) => void;

  markThreadRead: (threadId: string, isRead: boolean) => void;
  markThreadsRead: (threadIds: string[], isRead: boolean) => void;
  toggleStar: (threadId: string) => void;
  starThreads: (threadIds: string[], isStarred: boolean) => void;
  toggleArchive: (threadId: string) => void;
  archiveThreads: (threadIds: string[]) => void;
  deleteThread: (threadId: string) => void;
  deleteThreads: (threadIds: string[]) => void;
  emptyTrash: () => Promise<void>;
  restoreThread: (threadId: string) => void;
  restoreThreads: (threadIds: string[]) => void;
  selectionMode: boolean;
  selectedThreadIds: string[];
  setSelectionMode: (on: boolean) => void;
  toggleThreadSelection: (threadId: string) => void;
  replaceThreadSelection: (threadIds: string[]) => void;
  clearThreadSelection: () => void;
  undoToast: { label: string; actionLabel?: string; onAction?: () => void } | null;
  undoLastAction: () => void;

  sendReply: (
    threadId: string,
    reply: {
      text: string;
      html?: string;
      fromInboxId: string;
      subject?: string;
      to?: string[];
      cc?: string[];
      bcc?: string[];
      includeQuote?: boolean;
      attachments?: { name: string; size: string; type: string; contentBase64?: string }[];
      immediate?: boolean;
    }
  ) => Promise<{ success: boolean; error?: string }>;

  sendNewMessage: (params: {
    projectId: string;
    fromInboxId: string;
    toAddress: string;
    toName?: string;
    subject: string;
    body: string;
    html?: string;
    channel: ChannelType;
    cc?: string[];
    bcc?: string[];
      attachments?: { name: string; size: string; type: string; contentBase64?: string }[];
      immediate?: boolean;
    }) => Promise<{ success: boolean; threadId?: string; error?: string }>;

  scheduledMail: ScheduledMail[];
  scheduleReply: (item: ScheduledReply & { sendAt: string }) => { ok: boolean; error?: string };
  scheduleNewMessage: (item: ScheduledNewMessage & { sendAt: string }) => { ok: boolean; error?: string };
  cancelScheduled: (id: string) => void;
  sendScheduledNow: (id: string) => Promise<{ success: boolean; error?: string }>;

  addProject: (data: { name: string; description: string; color: string; category?: string }) => Project;
  updateProject: (projectId: string, updates: Partial<Project>) => Promise<void>;
  deleteProject: (projectId: string) => Promise<void>;
  editingProject: Project | null;
  setEditingProject: (project: Project | null) => void;
  editingInbox: InboxAccount | null;
  setEditingInbox: (inbox: InboxAccount | null) => void;
  updateThread: (threadId: string, updates: Partial<Thread>) => Promise<void>;
  moveThreadToProject: (threadId: string, projectId: string) => Promise<void>;
  moveThreadsToProject: (threadIds: string[], projectId: string) => Promise<void>;
  reviewThreadSpam: (threadId: string, status: 'suspected' | 'not_spam') => Promise<void>;
  triageThread: (threadId: string, forceFresh?: boolean) => Promise<{ success: boolean; error?: string }>;
  addInbox: (data: {
    name: string;
    email: string;
    channel: ChannelType;
    role: InboxRole;
    projectId: string;
    serverHost?: string;
    isLiveConnected?: boolean;
    appPassword?: string;
    imapHost?: string;
    imapPort?: number;
    smtpHost?: string;
    smtpPort?: number;
    authType?: 'app_password' | 'oauth';
    zohoRegion?: 'com' | 'eu' | 'in' | 'com.au' | 'com.cn';
    zohoAppPassword?: string;
    zohoMethod?: 'forwarding' | 'smtp' | 'oauth';
    zohoWebhookUrl?: string;
  }) => InboxAccount;
  updateInbox: (inboxId: string, updates: Partial<InboxAccount>) => void;
  removeInbox: (inboxId: string) => void;
  syncAllInboxes: (options?: { force?: boolean; repair?: boolean }) => Promise<ResyncMailboxesResponse | void>;
  repairInbox: (inboxId?: string) => Promise<ResyncMailboxesResponse>;
  simulateIncomingMessage: (targetInboxId?: string) => void;
  snoozeThread: (threadId: string, durationMs: number) => void;
  snoozeThreadUntil: (threadId: string, untilIso: string) => void;
  unsnoozeThread: (threadId: string) => void;
  getThreadSnoozeUntil: (threadId: string) => string | undefined;
  canSendFromInbox: (inbox?: InboxAccount | null) => boolean;
  gmailSendAs: string[];
  canSendAsInbox: (email?: string) => boolean;
  refreshGmailSendAs: () => Promise<void>;
  requestReply: (message?: Message, threadId?: string) => void;
  replyRequest: { threadId: string; message: Message | null; token: number } | null;
  replyFocusToken: number;
  replyTargetMessage: Message | null;
  forwardPrefill: {
    projectId: string;
    fromInboxId: string;
    toAddress: string;
    subject: string;
    body: string;
    html?: string;
  } | null;
  startForward: (threadId?: string) => void;
  clearForwardPrefill: () => void;
  composePrefill: {
    projectId?: string;
    fromInboxId?: string;
    toAddress?: string;
    toName?: string;
    subject?: string;
    body?: string;
    html?: string;
    threadId?: string;
    cc?: string[];
    bcc?: string[];
    isReply?: boolean;
  } | null;
  openComposeToContact: (params: {
    toAddress: string;
    toName?: string;
    projectId?: string;
    fromInboxId?: string;
    subject?: string;
    body?: string;
    html?: string;
    threadId?: string;
    cc?: string[];
    bcc?: string[];
    isReply?: boolean;
  }) => void;
  clearComposePrefill: () => void;
  contacts: Contact[];
  followUps: FollowUp[];
  addFollowUpItems: (texts: string[], projectId?: string) => void;
  toggleFollowUpItem: (id: string) => void;
  notificationsEnabled: boolean;
  phoneAlertsOn: boolean;
  notificationHint: string | null;
  enableNotifications: () => Promise<void>;
  retryBackgroundAlerts: () => Promise<void>;
  disableNotifications: () => Promise<void>;
  hasSampleData: boolean;
  removeSampleWorkspaces: () => void;
  importBatchThreads: (
    newThreads: Thread[],
    onBatchProgress?: (saved: number, total: number) => void
  ) => Promise<{ success: boolean; error?: string }>;
  logout: (e?: React.MouseEvent) => void;

  // Derived state
  activeProject: Project | null;
  activeThread: Thread | null;
  projectInboxes: InboxAccount[];
  filteredThreads: Thread[];
  totalUnreadCount: number;
  selectAdjacentThread: (direction: 1 | -1) => void;
  unifiedThreads: CrossInboxThread[];
}

const InboxContext = createContext<InboxContextType | undefined>(undefined);

const STORAGE_KEYS = {
  PROJECTS: 'projectinbox_projects_v2',
  INBOXES: 'projectinbox_inboxes_v2',
  THREADS: 'projectinbox_threads_v3',
};

const sampleProjectIds = new Set(SAMPLE_PROJECT_IDS);
const isSampleThread = (thread: Thread) =>
  sampleProjectIds.has(thread.projectId) || thread.id.startsWith('sim-thread-') ||
  thread.messages?.some((message) => message.id.startsWith('sim-msg-'));

const sanitizeThread = (thread: Thread): Thread => {
  const msgs = deduplicateMessages(thread.messages || []);
  return {
    ...thread,
    messages: msgs,
    messageCount: msgs.length,
  };
};

const sanitizeThreads = (loaded: Thread[]): Thread[] =>
  loaded.filter((thread) => !isSampleThread(thread)).map(sanitizeThread);

// Writers stamp updated_at before committing, so a late commit can carry a slightly older stamp.
const REVISION_OVERLAP_MS = 60_000;
// Incremental reads cannot see deletions from other devices; a periodic full read reconciles them.
const FULL_REFRESH_INTERVAL_MS = 30 * 60_000;

const changedSince = (revision: string | null): string | null => {
  if (!revision) return null;
  const ts = Date.parse(parseMailRevision(revision).updatedAt);
  return Number.isNaN(ts) ? null : new Date(ts - REVISION_OVERLAP_MS).toISOString();
};

export const InboxProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [projects, setProjects] = useState<Project[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.PROJECTS);
      const parsed = stored ? JSON.parse(stored) : null;
      return Array.isArray(parsed) ? (parsed as Project[]).filter((project) => !sampleProjectIds.has(project.id)) : [];
    } catch {
      return [];
    }
  });

  const [inboxes, setInboxes] = useState<InboxAccount[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.INBOXES);
      const parsed = stored ? JSON.parse(stored) : null;
      return Array.isArray(parsed) ? (parsed as InboxAccount[]).filter((inbox) => !sampleProjectIds.has(inbox.projectId)) : [];
    } catch {
      return [];
    }
  });

  const [threads, setThreads] = useState<Thread[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.THREADS);
      const parsed = stored ? JSON.parse(stored) : null;
      return Array.isArray(parsed) ? sanitizeThreads(parsed as Thread[]) : [];
    } catch {
      return [];
    }
  });

  const [selectedProjectId, setSelectedProjectId] = useState<string | 'all'>('all');
  const [selectedInboxId, setSelectedInboxId] = useState<string | 'all'>('all');
  const [selectedRole, setSelectedRole] = useState<InboxRole | 'all'>('all');
  const [selectedThreadId, setSelectedThreadIdState] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const urlThread = new URLSearchParams(window.location.search).get('thread');
    return urlThread || null;
  });

  const userDismissedRef = useRef(false);
  const userInteractedRef = useRef(false);
  const hasAutoNavigatedRef = useRef(Boolean(selectedThreadId));

  const setSelectedThreadId = useCallback((idOrUpdater: string | null | ((curr: string | null) => string | null)) => {
    userInteractedRef.current = true;
    setSelectedThreadIdState((curr) => {
      const next = typeof idOrUpdater === 'function' ? idOrUpdater(curr) : idOrUpdater;
      if (next !== curr) {
        setReplyRequest(null);
      }
      if (next === null) {
        userDismissedRef.current = true;
      } else {
        userDismissedRef.current = false;
      }
      return next;
    });
  }, []);
  const [selectionMode, setSelectionModeState] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<string[]>([]);
  const [viewFilter, setViewFilter] = useState<ViewFilter>('all');
  const [activeStream, setActiveStream] = useState<InboxStream>('primary');

  const threadsRef = useRef(threads);
  threadsRef.current = threads;

  // Single memoized collapsed cross-inbox representation of all threads
  const unifiedThreads = useMemo(() => {
    return collapseCrossInboxDuplicates(threads);
  }, [threads]);

  // Fast O(1) map of threadId -> memberIds for cross-inbox actions without re-running collapse
  const threadMemberIdsMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const t of unifiedThreads) {
      if (t.memberIds && t.memberIds.length > 0) {
        for (const id of t.memberIds) {
          map.set(id, t.memberIds);
        }
      } else {
        map.set(t.id, [t.id]);
      }
    }
    return map;
  }, [unifiedThreads]);

  const threadMemberIdsMapRef = useRef(threadMemberIdsMap);
  threadMemberIdsMapRef.current = threadMemberIdsMap;

  // Scoped & collapsed thread list for current project / mailbox / role filter
  const collapsedScopedThreads = useMemo(() => {
    if (selectedProjectId === 'all' && selectedInboxId === 'all' && selectedRole === 'all') {
      return unifiedThreads;
    }
    const scoped = threads.filter((t) => {
      if (selectedProjectId !== 'all' && t.projectId !== selectedProjectId) return false;
      if (selectedInboxId !== 'all' && !threadInMailbox(t, selectedInboxId)) return false;
      if (selectedRole !== 'all' && t.inboxRole !== selectedRole) return false;
      return true;
    });
    if (selectedInboxId === 'all') {
      return collapseCrossInboxDuplicates(scoped);
    }
    return scoped.map((t) => {
      const msgs = deduplicateMessages(t.messages || []);
      return { ...t, messages: msgs, messageCount: msgs.length };
    });
  }, [unifiedThreads, threads, selectedProjectId, selectedInboxId, selectedRole]);

  const [nowTick, setNowTick] = useState(() => Date.now());

  const streamCounts = useMemo(() => {
    let primary = 0;
    let feed = 0;
    let paper_trail = 0;
    for (const t of collapsedScopedThreads) {
      if (isThreadTrashed(t)) continue;
      if (t.isArchived) continue;
      if (getSpamStatus(t) === 'suspected') continue;
      if (isThreadSnoozed(t.id, nowTick)) continue;
      const s = classifyThreadStream(t);
      if (s === 'feed') feed++;
      else if (s === 'paper_trail') paper_trail++;
      else primary++;
    }
    return { primary, feed, paper_trail };
  }, [collapsedScopedThreads, nowTick]);
  const [searchQuery, setSearchQueryState] = useState('');
  const setSearchQuery = useCallback((query: string) => {
    setSearchQueryState(query);
    if (query.trim()) {
      setSelectedThreadIdState(null);
    }
  }, []);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState('Not checked yet');
  const [syncError, setSyncError] = useState<string | null>(null);
  const syncRunningRef = useRef(false);
  const refreshRunningRef = useRef(false);
  const mailRevisionRef = useRef<string | null>(null);
  const lastFullReadRef = useRef(0);
  const mailGenerationRef = useRef(0);
  const [isLoaded, setIsLoaded] = useState(false);
  const [scheduledMail, setScheduledMail] = useState<ScheduledMail[]>(() => loadScheduledMail());
  const scheduledFlushRef = useRef(false);
  const [undoToast, setUndoToast] = useState<{ label: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const [gmailSendAs, setGmailSendAs] = useState<string[]>([]);
  const [replyRequest, setReplyRequest] = useState<{ threadId: string; message: Message | null; token: number } | null>(null);
  const replyRequestSeqRef = useRef(0);
  const replyFocusToken = replyRequest?.token ?? 0;
  const replyTargetMessage = replyRequest?.message ?? null;
  const [forwardPrefill, setForwardPrefill] = useState<{
    projectId: string;
    fromInboxId: string;
    toAddress: string;
    subject: string;
    body: string;
    html?: string;
  } | null>(null);
  const [composePrefill, setComposePrefill] = useState<{
    projectId?: string;
    fromInboxId?: string;
    toAddress?: string;
    toName?: string;
    subject?: string;
    body?: string;
    html?: string;
    threadId?: string;
    cc?: string[];
    bcc?: string[];
    isReply?: boolean;
  } | null>(null);

  // Recompute contacts when message inventory, senders, or project assignments change (not on read/star/archive flags)
  const messageVersion = useMemo(() => {
    let msgCount = 0;
    let latestTs = '';
    const projectCounts = new Map<string, number>();
    for (const t of threads) {
      msgCount += t.messages?.length || 0;
      if (t.lastMessageTimestamp > latestTs) {
        latestTs = t.lastMessageTimestamp;
      }
      const pKey = t.projectId || '';
      projectCounts.set(pKey, (projectCounts.get(pKey) || 0) + 1);
    }
    const projectSig = Array.from(projectCounts.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    return `${threads.length}:${msgCount}:${latestTs}:${projectSig}`;
  }, [threads]);

  const contacts = useMemo(() => {
    return extractContacts(threads, inboxes);
  }, [messageVersion, inboxes]);

  useEffect(() => {
    const timer = setTimeout(() => {
      saveContactsToStorage(contacts);
    }, 2000);
    return () => clearTimeout(timer);
  }, [contacts]);
  const [followUps, setFollowUps] = useState<FollowUp[]>(() => getFollowUps());
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => notificationsOptedIn());
  const [phoneAlertsOn, setPhoneAlertsOn] = useState(false);
  const [notificationHint, setNotificationHint] = useState<string | null>(null);
  const alertThreadRef = useRef<string | null>(
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('thread'),
  );
  const undoTimerRef = useRef<number | null>(null);
  const undoFnRef = useRef<(() => void) | null>(null);
  const undoCommitRef = useRef<(() => void) | null>(null);
  const seenThreadIdsRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      const pruned = pruneExpiredSnoozes(now);
      if (pruned || hasActiveSnoozes(now)) {
        setNowTick(now);
      }
    }, 30000);
    return () => window.clearInterval(id);
  }, []);

  // Google Auth state
  const [googleUser, setGoogleUser] = useState<{
    email: string;
    displayName?: string;
    photoURL?: string;
  } | null>(null);
  const [isGoogleConnected, setIsGoogleConnected] = useState(false);
  const [isGoogleConnecting, setIsGoogleConnecting] = useState(false);

  // Editing modals state
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editingInbox, setEditingInbox] = useState<InboxAccount | null>(null);

  // Zoho Webhook URL
  const zohoWebhookUrl = useMemo(() => {
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/api/inbox/zoho/webhook`;
    }
    return '/api/inbox/zoho/webhook';
  }, []);

  // Listen to Firebase Auth state
  useEffect(() => {
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    // Stored mail can render before the optional Google authentication SDK loads.
    void import('../services/googleAuth').then(({ initAuth }) => {
      if (stopped) return;
      unsubscribe = initAuth(
        (user: User, token: string) => {
          if (user.email && token) {
            setGoogleUser({
              email: user.email,
              displayName: user.displayName || undefined,
              photoURL: user.photoURL || undefined,
            });
            setIsGoogleConnected(true);
          }
        },
        () => {
          setGoogleUser(null);
          setIsGoogleConnected(false);
        }
      );
    }).catch((error) => {
      if (!stopped) console.warn('Google sign-in initialization failed:', error);
    });
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  }, []);

  // Initial load from Cloudflare D1 Database
  useEffect(() => {
    let isMounted = true;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadFromD1() {
      const generation = mailGenerationRef.current;
      refreshRunningRef.current = true;
      try {
        const jsonOf = async (path: string) => {
          const res = await fetch(path, { signal });
          if (!res.ok) throw new Error('Could not load account settings. Displaying cached mail.');
          const ct = res.headers.get('content-type') || '';
          if (!ct.includes('application/json')) throw new Error('Account settings are unavailable.');
          return res.json();
        };
        // Each resource publishes independently: mailbox history must not hold up the sidebar or first page.
        const loads = await Promise.allSettled([
          jsonOf('/api/projects').then((data) => {
            if (isMounted && Array.isArray(data.projects)) {
              setProjects(data.projects.filter((project: Project) => !sampleProjectIds.has(project.id)));
            }
          }),
          jsonOf('/api/inboxes').then((data) => {
            if (isMounted && Array.isArray(data.inboxes)) {
              const signatures = getInboxSignatures();
              setInboxes(data.inboxes.filter((inbox: InboxAccount) => !sampleProjectIds.has(inbox.projectId)).map((inbox: InboxAccount) => ({
                ...inbox,
                signature: inbox.signature || signatures[inbox.id] || undefined,
              })));
            }
          }),
          fetchStableStoredThreads(undefined, {
            signal,
            onPage: (page) => {
              if (isMounted && generation === mailGenerationRef.current && page.length) {
                // Merge complete pages while reading; keep cached history until reconciliation succeeds.
                setThreads(previous => replaceThreadsById(previous, sanitizeThreads(page)));
              }
            },
          }).then((snapshot) => {
            if (isMounted && generation === mailGenerationRef.current) {
              // Hydrate server-synced snoozes onto local snooze map so desktop & phone stay in sync
              for (const t of snapshot.threads) {
                if (t.snoozedUntil && Date.parse(t.snoozedUntil) > Date.now()) {
                  snoozeUntil(t.id, t.snoozedUntil);
                }
              }
              // Only a verified, complete snapshot can remove conversations deleted on another device.
              setThreads(sanitizeThreads(snapshot.threads));
              mailRevisionRef.current = snapshot.revision;
              lastFullReadRef.current = Date.now();
            }
          }),
          jsonOf('/api/scheduled').then((data) => {
            if (isMounted && Array.isArray(data.items) && data.items.length > 0) {
              const merged = [...loadScheduledMail()];
              const seenIds = new Set(merged.map((m) => m.id));
              for (const item of data.items) {
                if (item?.id && !seenIds.has(item.id)) {
                  merged.push(item);
                  seenIds.add(item.id);
                }
              }
              saveScheduledMail(merged);
              setScheduledMail(merged);
            }
          }).catch(() => {}),
        ]);
        for (const result of loads) {
          if (isMounted && result.status === 'rejected') setSyncError(result.reason?.message || 'Could not load mail. Displaying cached mail.');
        }
      } catch (err) {
        if (isMounted) setSyncError('Could not load account settings. Displaying cached mail.');
      } finally {
        if (isMounted) {
          refreshRunningRef.current = false;
          setIsLoaded(true);
        }
      }
    }

    loadFromD1();
    return () => {
      isMounted = false;
      controller.abort();
    };
  }, []);

  const refreshStoredMail = useCallback(async (knownRevision?: string) => {
    if (refreshRunningRef.current || undoTimerRef.current) return;
    const generation = mailGenerationRef.current;
    refreshRunningRef.current = true;
    try {
      const [latestRevision, response] = await Promise.all([
        knownRevision !== undefined ? Promise.resolve(knownRevision) : fetchMailRevision(),
        fetch('/api/inboxes'),
      ]);
      if (!response.ok) throw new Error('Could not check account health.');
      const data = await response.json();
      if (!Array.isArray(data.inboxes)) throw new Error('Account health is unavailable.');

      let nextThreads: Thread[] | null = null;
      let nextRevision = latestRevision;
      let fullRead = false;
      if (latestRevision !== mailRevisionRef.current) {
        const since = Date.now() - lastFullReadRef.current < FULL_REFRESH_INTERVAL_MS
          ? changedSince(mailRevisionRef.current)
          : null;
        if (since) {
          const delta = await fetchStableStoredThreads(since);
          if (generation !== mailGenerationRef.current || undoTimerRef.current) return;
          const merged = replaceThreadsById(threadsRef.current, sanitizeThreads(delta.threads));
          if (merged.length === parseMailRevision(delta.revision).count) {
            nextThreads = merged;
            nextRevision = delta.revision;
          }
        }
        if (!nextThreads) {
          const snapshot = await fetchStableStoredThreads();
          nextThreads = sanitizeThreads(snapshot.threads);
          nextRevision = snapshot.revision;
          fullRead = true;
        }
      }

      if (generation !== mailGenerationRef.current || undoTimerRef.current) return;
      if (nextThreads) setThreads(nextThreads);
      setInboxes(prev => {
        const next = data.inboxes.filter((account: InboxAccount) => !sampleProjectIds.has(account.projectId)).map((account: InboxAccount) => ({
          ...prev.find(old => old.id === account.id), ...account,
        }));
        return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
      });
      mailRevisionRef.current = nextRevision;
      if (fullRead) lastFullReadRef.current = Date.now();
      setSyncError(null);
      setLastSyncTime(new Date().toLocaleTimeString([], { hour:'2-digit',minute:'2-digit' }));
    } catch (error:any) { setSyncError(error.message); }
    finally { refreshRunningRef.current = false; }
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    let stopped = false;
    const watchForMailChanges = async () => {
      if (stopped || document.visibilityState === 'hidden') return;
      try {
        const revision = await fetchMailRevision();
        if (mailRevisionRef.current === null || revision !== mailRevisionRef.current) {
          await refreshStoredMail(revision);
        }
      } catch {
        // The next check retries.
      }
    };
    const id = window.setInterval(() => { void watchForMailChanges(); }, 10000);
    const onFocus = () => { void watchForMailChanges(); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [isLoaded, refreshStoredMail]);

  // Persist to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.PROJECTS, JSON.stringify(projects));
    } catch (e) {
      console.error('Storage error', e);
    }
  }, [projects]);

  useEffect(() => {
    try {
      // Never persist plaintext app passwords into browser localStorage
      const safeInboxes = inboxes.map(({ appPassword, zohoAppPassword, ...rest }) => ({
        ...rest,
        hasAppPassword: Boolean(rest.hasAppPassword || appPassword || zohoAppPassword),
      }));
      localStorage.setItem(STORAGE_KEYS.INBOXES, JSON.stringify(safeInboxes));
    } catch (e) {
      console.error('Storage error', e);
    }
  }, [inboxes]);

  // Debounce saving threads to localStorage so micro-actions (read, star, archive) don't block the main thread
  const threadsToSaveRef = useRef<Thread[]>(threads);
  threadsToSaveRef.current = threads;
  const threadsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (threadsSaveTimerRef.current) {
      clearTimeout(threadsSaveTimerRef.current);
    }
    threadsSaveTimerRef.current = setTimeout(() => {
      try {
        localStorage.removeItem('projectinbox_threads_v2');
        localStorage.setItem(STORAGE_KEYS.THREADS, serializeStartupThreads(threadsToSaveRef.current));
      } catch (e) {
        console.error('Storage error', e);
      }
      threadsSaveTimerRef.current = null;
    }, 1500);

    return () => {
      if (threadsSaveTimerRef.current) {
        clearTimeout(threadsSaveTimerRef.current);
      }
    };
  }, [threads]);

  // Flush pending threads cache to localStorage on unload or hide
  useEffect(() => {
    const flushSave = () => {
      if (threadsSaveTimerRef.current) {
        clearTimeout(threadsSaveTimerRef.current);
        threadsSaveTimerRef.current = null;
        try {
          localStorage.removeItem('projectinbox_threads_v2');
          localStorage.setItem(STORAGE_KEYS.THREADS, serializeStartupThreads(threadsToSaveRef.current));
        } catch {}
      }
    };
    window.addEventListener('beforeunload', flushSave);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushSave();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flushSave);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    if (!notificationsEnabled || typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      seenThreadIdsRef.current = null;
      return;
    }
    if (!seenThreadIdsRef.current) {
      seenThreadIdsRef.current = new Set(threads.flatMap((t) => t.messages.map((m) => m.id)));
      return;
    }
    const seen = seenThreadIdsRef.current;
    threads.forEach((t) => {
      const suppress =
        isThreadTrashed(t) ||
        t.isArchived ||
        getSpamStatus(t) === 'suspected' ||
        isThreadSnoozed(t.id, Date.now()) ||
        classifyThreadStream(t) === 'feed';
      if (
        !suppress &&
        t.messages.some(
          (m) =>
            !m.isOutgoing &&
            !seen.has(m.id) &&
            Date.now() - (Date.parse(m.timestamp) || 0) < 2 * 60 * 60 * 1000
        ) &&
        !lastMessageOutgoing(t.messages)
      ) {
        void showForegroundNotification(
          t.subject || 'New mail',
          t.snippet || t.participants[0]?.name || 'New conversation',
          t.id
        ).catch(() => {});
      }
      t.messages.forEach((m) => seen.add(m.id));
    });
  }, [threads, notificationsEnabled, isLoaded]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) {
        window.clearTimeout(undoTimerRef.current);
        undoCommitRef.current?.();
      }
    };
  }, []);

  // When project changes, reset inbox filter to 'all' to show unified view across all inboxes
  const handleSelectProject = useCallback((projId: string | 'all') => {
    setSelectedProjectId(projId);
    setSelectedInboxId('all');
    setSelectedRole('all');
    setReplyRequest(null);
    const isDesktopSplit =
      typeof window !== 'undefined' &&
      window.innerWidth >= 1024 &&
      (localStorage.getItem('inbox_reading_pane_mode_v2') ?? 'none') !== 'none';
    if (!isDesktopSplit) {
      setSelectedThreadId(null);
    }
  }, [setSelectedThreadId]);

  const inboxesRef = useRef(inboxes);
  inboxesRef.current = inboxes;

  // When a specific mailbox is selected, filter to that inbox
  const selectMailbox = useCallback((id: string | 'all') => {
    setSelectedInboxId(id);
    const isDesktopSplit =
      typeof window !== 'undefined' &&
      window.innerWidth >= 1024 &&
      (localStorage.getItem('inbox_reading_pane_mode_v2') ?? 'none') !== 'none';
    if (!isDesktopSplit) {
      setSelectedThreadId(null);
    }
    if (id !== 'all') {
      const targetInbox = inboxesRef.current.find((i) => i.id === id);
      if (targetInbox?.projectId) {
        setSelectedProjectId(targetInbox.projectId);
      } else {
        setSelectedProjectId('all');
      }
      setSelectedRole('all');
    }
  }, [setSelectedThreadId]);

  const activeProject = useMemo(() => {
    if (selectedProjectId === 'all') return null;
    return projects.find((p) => p.id === selectedProjectId) || null;
  }, [projects, selectedProjectId]);

  const projectInboxes = useMemo(() => {
    if (selectedProjectId === 'all') return inboxes;
    return inboxes.filter((i) => i.projectId === selectedProjectId);
  }, [inboxes, selectedProjectId]);

  const activeThread = useMemo(() => {
    if (!selectedThreadId) return null;
    let found: Thread | CrossInboxThread | null = collapsedScopedThreads.find(
      (t) => t.id === selectedThreadId || Boolean((t as CrossInboxThread).memberIds?.includes(selectedThreadId))
    ) || null;
    if (!found) {
      found = threads.find((t) => t.id === selectedThreadId) || null;
    }
    if (!found) return null;
    const messages = deduplicateMessages(found.messages || []);
    return {
      ...found,
      messages,
      messageCount: messages.length,
    };
  }, [collapsedScopedThreads, threads, selectedThreadId]);

  // Filtered and Chronologically Ordered Threads
  const filteredThreads = useMemo(() => {
    const searching = Boolean(searchQuery.trim());
    if (!searching && viewFilter === 'scheduled') {
      return [];
    }
    const rawQ = searching ? searchQuery.toLowerCase().trim() : '';
    const wantsSpam = searching && (rawQ.includes('in:spam') || rawQ.includes('is:spam') || viewFilter === 'spam');
    const wantsTrash = searching && (rawQ.includes('in:trash') || rawQ.includes('is:trash') || viewFilter === 'trash');

    const cleanQ = searching
      ? rawQ
          .replace(/has:attachment/g, '')
          .replace(/is:unread/g, '')
          .replace(/is:read/g, '')
          .replace(/is:starred/g, '')
          .replace(/has:star/g, '')
          .replace(/is:snoozed/g, '')
          .replace(/in:sent/g, '')
          .replace(/in:inbox/g, '')
          .replace(/in:archive/g, '')
          .replace(/in:spam/g, '')
          .replace(/is:spam/g, '')
          .replace(/in:trash/g, '')
          .replace(/is:trash/g, '')
          .trim()
      : '';
    const terms = cleanQ ? cleanQ.split(/\s+/).filter(Boolean) : [];

    const result = collapsedScopedThreads.filter((t) => {
      const inTrash = isThreadTrashed(t);
      if (viewFilter === 'trash') {
        if (!inTrash) return false;
      } else if (inTrash && (!searching || !wantsTrash)) {
        return false;
      }

      const inSpam = getSpamStatus(t) === 'suspected';
      if (viewFilter === 'spam') {
        if (!inSpam) return false;
      } else if (inSpam && viewFilter !== 'trash' && (!searching || !wantsSpam)) {
        return false;
      }

      const snoozed = isThreadSnoozed(t.id, nowTick);
      const hasOutgoing = t.messages.some((m) => m.isOutgoing) || t.tags.includes('SENT');

      if (!searching) {
        if (viewFilter === 'trash') {
          // already filtered to trashed threads above
        } else if (viewFilter === 'all_mail') {
          // no archive or snooze exclusion
        } else if (viewFilter === 'sent') {
          if (!hasOutgoing) return false;
        } else if (viewFilter === 'snoozed') {
          if (!snoozed) return false;
        } else if (viewFilter !== 'spam') {
          if (snoozed) return false;
          if (viewFilter === 'unread' && t.isRead) return false;
          if (viewFilter === 'starred' && !t.isStarred) return false;
          if (viewFilter === 'archived' && !t.isArchived) return false;
          if (viewFilter !== 'archived' && t.isArchived) return false;
          if (viewFilter === 'needs_reply' && (t.messages.length === 0 || lastMessageOutgoing(t.messages))) return false;
          if (viewFilter === 'waiting' && (t.messages.length === 0 || !lastMessageOutgoing(t.messages))) return false;
        }

        if (viewFilter !== 'spam' && viewFilter !== 'trash' && viewFilter !== 'unread' && activeStream !== 'all') {
          const stream = classifyThreadStream(t);
          if (stream !== activeStream) return false;
        }
      } else {
        if (rawQ.includes('has:attachment') && !t.messages.some((m) => m.attachments && m.attachments.length > 0)) {
          return false;
        }
        if (rawQ.includes('is:unread') && t.isRead) {
          return false;
        }
        if (rawQ.includes('is:read') && !t.isRead) {
          return false;
        }
        if ((rawQ.includes('is:starred') || rawQ.includes('has:star')) && !t.isStarred) {
          return false;
        }
        if (rawQ.includes('is:snoozed') && !snoozed) {
          return false;
        }
        if (rawQ.includes('in:sent') && !hasOutgoing) {
          return false;
        }
        if (rawQ.includes('in:inbox') && (t.isArchived || inSpam || inTrash)) {
          return false;
        }
        if (rawQ.includes('in:archive') && !t.isArchived) {
          return false;
        }

        if (terms.length > 0) {
          for (const term of terms) {
            const isFrom = term.startsWith('from:') ? term.slice(5) : null;
            const isTo = term.startsWith('to:') ? term.slice(3) : null;
            const isSubject = term.startsWith('subject:') ? term.slice(8) : null;

            if (isFrom) {
              const matchFrom = (t.participants || []).some(
                (p) => (p?.name || '').toLowerCase().includes(isFrom) || (p?.address || '').toLowerCase().includes(isFrom)
              ) || (t.messages || []).some(
                (m) => (m.from?.address || '').toLowerCase().includes(isFrom) || (m.from?.name || '').toLowerCase().includes(isFrom)
              );
              if (!matchFrom) return false;
              continue;
            }

            if (isTo) {
              const matchTo = (t.messages || []).some((m) =>
                (m.to || []).some(
                  (to) => (to?.name || '').toLowerCase().includes(isTo) || (to?.address || '').toLowerCase().includes(isTo)
                )
              );
              if (!matchTo) return false;
              continue;
            }

            if (isSubject) {
              if (!(t.subject || '').toLowerCase().includes(isSubject)) return false;
              continue;
            }

            const matchSubject = (t.subject || '').toLowerCase().includes(term);
            const matchSnippet = (t.snippet || '').toLowerCase().includes(term);
            const matchParticipant = (t.participants || []).some(
              (p) => (p?.name || '').toLowerCase().includes(term) || (p?.address || '').toLowerCase().includes(term)
            );
            const matchTags = (t.tags || []).some((tag) => tag.toLowerCase().includes(term));
            const matchBody = (t.messages || []).some(
              (m) =>
                (m.bodyText || '').toLowerCase().includes(term) ||
                (m.bodyHtml || '').toLowerCase().includes(term) ||
                (m.from?.address || '').toLowerCase().includes(term) ||
                (m.from?.name || '').toLowerCase().includes(term) ||
                (m.attachments || []).some((a) => (a.name || '').toLowerCase().includes(term))
            );
            if (!matchSubject && !matchSnippet && !matchParticipant && !matchTags && !matchBody) return false;
          }
        }
      }

      return true;
    });

    // Fast O(N) deduplication using Set
    const seen = new Set<string>();
    const unique = result.filter((thread) => {
      if (seen.has(thread.id)) return false;
      seen.add(thread.id);
      return true;
    });

    return unique.sort((a, b) => {
      if (viewFilter === 'needs_reply') {
        const urgentA = a.decision?.selectedChoices?.urgency === 'urgent' ? 1 : 0;
        const urgentB = b.decision?.selectedChoices?.urgency === 'urgent' ? 1 : 0;
        if (urgentA !== urgentB) return urgentB - urgentA;
      }

      return Date.parse(b.lastMessageTimestamp) - Date.parse(a.lastMessageTimestamp);
    });
  }, [collapsedScopedThreads, viewFilter, activeStream, searchQuery, nowTick]);

  useEffect(() => {
    const visible = new Set(filteredThreads.map((t) => t.id));
    setSelectedThreadIds((prev) => {
      const next = prev.filter((id) => visible.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [filteredThreads]);

  const setSelectionMode = useCallback((on: boolean) => {
    setSelectionModeState(on);
    if (!on) setSelectedThreadIds([]);
  }, []);

  const toggleThreadSelection = useCallback((threadId: string) => {
    setSelectedThreadIds((prev) => {
      const next = prev.includes(threadId) ? prev.filter((id) => id !== threadId) : [...prev, threadId];
      setSelectionModeState(next.length > 0);
      return next;
    });
  }, []);

  const replaceThreadSelection = useCallback((threadIds: string[]) => {
    const unique = Array.from(new Set(threadIds));
    setSelectionModeState(unique.length > 0);
    setSelectedThreadIds(unique);
  }, []);

  const clearThreadSelection = useCallback(() => {
    setSelectionModeState(false);
    setSelectedThreadIds([]);
  }, []);

  // Handle alert URL thread navigation if passed via query parameter
  useEffect(() => {
    if (alertThreadRef.current && !userInteractedRef.current) {
      const match = filteredThreads.find((t) => t.id === alertThreadRef.current);
      if (match) {
        setSelectedThreadIdState(match.id);
      }
    }
  }, [filteredThreads]);

  // If a selected thread is no longer in the filtered list, reset back to list or advance to next
  // Wait until stored mail has loaded so an alert link is not cleared first.
  useEffect(() => {
    if (!isLoaded || selectedThreadId === null) return;
    if (selectedInboxId === 'all') {
      const primary = unifiedThreads.find(
        (t) => (selectedProjectId === 'all' || t.projectId === selectedProjectId) &&
               t.memberIds && t.memberIds.includes(selectedThreadId)
      );
      if (primary && primary.id !== selectedThreadId) {
        setSelectedThreadIdState(primary.id);
        return;
      }
    }
    if (alertThreadRef.current === selectedThreadId && !threads.some((t) => t.id === selectedThreadId)) return;
    const exists = filteredThreads.some(
      (t) =>
        t.id === selectedThreadId ||
        ((t as CrossInboxThread).memberIds && (t as CrossInboxThread).memberIds.includes(selectedThreadId))
    );
    if (!exists) {
      if (alertThreadRef.current === selectedThreadId) {
        const thread = threads.find((t) => t.id === selectedThreadId);
        if (thread && getSpamStatus(thread) === 'suspected' && viewFilter !== 'spam') {
          setViewFilter('spam');
          return;
        }
        if (thread && activeStream !== 'all' && classifyThreadStream(thread) !== activeStream) {
          setActiveStream('all');
          return;
        }
      }

      // Check if current thread still exists in threads for this project/mailbox and is not archived or snoozed
      const currentThread = threads.find((t) => t.id === selectedThreadId);
      if (currentThread) {
        const matchesProject = selectedProjectId === 'all' || currentThread.projectId === selectedProjectId;
        const matchesInbox = selectedInboxId === 'all' || threadInMailbox(currentThread, selectedInboxId);
        const isArchived = currentThread.isArchived;
        const isSnoozed = isThreadSnoozed(currentThread.id, nowTick);
        const isSpam = getSpamStatus(currentThread) === 'suspected';
        const isTrashed = isThreadTrashed(currentThread);

        const shouldDismiss =
          !matchesProject ||
          !matchesInbox ||
          (viewFilter === 'trash' && !isTrashed) ||
          (viewFilter !== 'trash' && isTrashed) ||
          (viewFilter !== 'archived' && viewFilter !== 'all_mail' && viewFilter !== 'trash' && isArchived) ||
          (viewFilter !== 'snoozed' && viewFilter !== 'all_mail' && viewFilter !== 'trash' && isSnoozed) ||
          (viewFilter !== 'spam' && viewFilter !== 'trash' && isSpam);

        if (!shouldDismiss) {
          // The thread is still valid in the current workspace/inbox (e.g. marked as read while viewing 'unread' filter).
          // Keep it selected so the user can read it.
          return;
        }
      }

      const isDesktopSplit =
        typeof window !== 'undefined' &&
        window.innerWidth >= 1024 &&
        (localStorage.getItem('inbox_reading_pane_mode_v2') ?? 'none') !== 'none';

      if (isDesktopSplit && filteredThreads.length > 0) {
        setSelectedThreadIdState(filteredThreads[0].id);
      } else {
        setSelectedThreadIdState(null);
      }
      alertThreadRef.current = null;
    } else if (alertThreadRef.current === selectedThreadId) {
      alertThreadRef.current = null;
    }
  }, [isLoaded, filteredThreads, threads, selectedThreadId, selectedInboxId, selectedProjectId, viewFilter, activeStream, nowTick]);

  const totalUnreadCount = useMemo(() => {
    return unifiedThreads.filter(
      (t) =>
        !t.isRead &&
        !t.isArchived &&
        !isThreadTrashed(t) &&
        getSpamStatus(t) !== 'suspected' &&
        !isThreadSnoozed(t.id, nowTick)
    ).length;
  }, [unifiedThreads, nowTick]);

  const inboxesWithUnread = useMemo(() => {
    const signatures = getInboxSignatures();
    const unreadByInbox = new Map<string, number>();
    for (const t of threads) {
      if (t.isRead || t.isArchived || isThreadTrashed(t) || getSpamStatus(t) === 'suspected' || isThreadSnoozed(t.id, nowTick)) {
        continue;
      }
      const seenForThread = new Set<string>();
      if (t.inboxId) {
        seenForThread.add(t.inboxId);
      }
      for (const m of t.messages || []) {
        if (m.inboxId) seenForThread.add(m.inboxId);
      }
      for (const id of seenForThread) {
        unreadByInbox.set(id, (unreadByInbox.get(id) || 0) + 1);
      }
    }
    return inboxes.map((inbox) => ({
      ...inbox,
      signature: inbox.signature || signatures[inbox.id] || undefined,
      unreadCount: unreadByInbox.get(inbox.id) || 0,
    }));
  }, [inboxes, threads, nowTick]);

  const visibleProjectInboxes = useMemo(() => {
    if (selectedProjectId === 'all') return inboxesWithUnread;
    return inboxesWithUnread.filter((i) => i.projectId === selectedProjectId);
  }, [inboxesWithUnread, selectedProjectId]);

  const hasSampleData = useMemo(
    () => projects.some((p) => SAMPLE_PROJECT_IDS.includes(p.id)),
    [projects]
  );

  const armUndo = useCallback(
    (
      label: string,
      undo: () => void,
      commit: () => void,
      secondary?: { actionLabel: string; onAction: () => void }
    ) => {
      if (undoTimerRef.current) {
        window.clearTimeout(undoTimerRef.current);
        undoCommitRef.current?.();
      }
      undoFnRef.current = () => {
        if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
        undoCommitRef.current = null;
        undoFnRef.current = null;
        undo();
        setUndoToast(null);
      };
      undoCommitRef.current = () => {
        commit();
        undoTimerRef.current = null;
        undoCommitRef.current = null;
        undoFnRef.current = null;
        setUndoToast(null);
      };
      setUndoToast({
        label,
        actionLabel: secondary?.actionLabel,
        onAction: secondary
          ? () => {
              secondary.onAction();
              setUndoToast(null);
            }
          : undefined,
      });
      undoTimerRef.current = window.setTimeout(() => {
        undoCommitRef.current?.();
      }, secondary ? 7000 : 5000);
    },
    []
  );

  const undoLastAction = useCallback(() => {
    undoFnRef.current?.();
  }, []);

  const selectAdjacentThread = useCallback(
    (direction: 1 | -1) => {
      if (filteredThreads.length === 0) return;
      const idx = filteredThreads.findIndex((t) => t.id === selectedThreadId);
      const nextIdx =
        idx < 0
          ? 0
          : Math.max(0, Math.min(filteredThreads.length - 1, idx + direction));
      const next = filteredThreads[nextIdx];
      if (next) setSelectedThreadId(next.id);
    },
    [filteredThreads, selectedThreadId]
  );

  // Thread Actions with D1 Edge Sync
  const markThreadRead = useCallback((threadId: string, isRead: boolean) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isRead } : t)));
    for (const id of idSet) {
      fetch(`/api/threads/${id}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isRead }),
      }).catch(() => {});
    }
  }, [selectedInboxId]);

  const markThreadsRead = useCallback((threadIds: string[], isRead: boolean) => {
    const ids = selectedInboxId === 'all'
      ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
      : threadIds;
    const idSet = new Set(ids);
    if (idSet.size === 0) return;
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isRead } : t)));
    for (const id of idSet) {
      fetch(`/api/threads/${id}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isRead }),
      }).catch(() => {});
    }
  }, [selectedInboxId]);

  const toggleStar = useCallback((threadId: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    const nextStarred = !threadsRef.current.some((t) => idSet.has(t.id) && t.isStarred);
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isStarred: nextStarred } : t)));
    for (const id of idSet) {
      fetch(`/api/threads/${id}/star`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isStarred: nextStarred }),
      }).catch(() => {});
    }
  }, [selectedInboxId]);

  const starThreads = useCallback((threadIds: string[], isStarred: boolean) => {
    const ids = selectedInboxId === 'all'
      ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
      : threadIds;
    const idSet = new Set(ids);
    if (idSet.size === 0) return;
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isStarred } : t)));
    for (const id of idSet) {
      fetch(`/api/threads/${id}/star`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isStarred }),
      }).catch(() => {});
    }
  }, [selectedInboxId]);

  const toggleArchive = useCallback((threadId: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;
    const nextArchived = !snapshots.every((t) => t.isArchived);
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isArchived: nextArchived } : t)));
    armUndo(
      nextArchived ? 'Conversation archived' : 'Conversation moved back to inbox',
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) => prev.map((t) => {
          const snap = snapshots.find((s) => s.id === t.id);
          return snap ? { ...t, isArchived: snap.isArchived } : t;
        }));
      },
      () => {
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/archive`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isArchived: nextArchived }),
          }).catch(() => {});
        }
      }
    );
  }, [armUndo, selectedInboxId]);

  const archiveThreads = useCallback((threadIds: string[]) => {
    const ids = selectedInboxId === 'all'
      ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
      : threadIds;
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;
    const nextArchived = !snapshots.every((t) => t.isArchived);
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.map((t) => (idSet.has(t.id) ? { ...t, isArchived: nextArchived } : t)));
    setSelectedThreadIds((prev) => prev.filter((id) => !idSet.has(id)));
    armUndo(
      `${threadIds.length} conversation${threadIds.length === 1 ? '' : 's'} ${nextArchived ? 'archived' : 'moved back'}`,
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            const snap = snapshots.find((s) => s.id === t.id);
            return snap ? { ...t, isArchived: snap.isArchived } : t;
          })
        );
      },
      () => {
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/archive`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isArchived: nextArchived }),
          }).catch(() => {});
        }
      }
    );
  }, [armUndo, selectedInboxId]);

  const deleteThread = useCallback((threadId: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;

    const alreadyTrashed = snapshots.every((t) => isThreadTrashed(t));
    if (alreadyTrashed) {
      // Defer permanent DELETE until the 5s Undo window expires so Undo is 100% lossless
      mailGenerationRef.current += 1;
      setThreads((prev) => prev.filter((t) => !idSet.has(t.id)));
      setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
      armUndo(
        'Conversation permanently deleted',
        () => {
          mailGenerationRef.current += 1;
          setThreads((prev) => mergeThreadLists(prev, snapshots));
          setSelectedThreadId(threadId);
        },
        () => {
          for (const snap of snapshots) {
            fetch(`/api/threads/${snap.id}`, { method: 'DELETE' }).catch(() => {});
          }
        }
      );
      return;
    }

    mailGenerationRef.current += 1;
    setThreads((prev) =>
      prev.map((t) => (idSet.has(t.id) ? { ...t, tags: withTrashedTag(t.tags, true) } : t))
    );
    setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
    for (const snap of snapshots) {
      fetch(`/api/threads/${snap.id}/trash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTrashed: true }),
      }).catch(() => {});
    }
    armUndo(
      'Moved to Trash',
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            const snap = snapshots.find((s) => s.id === t.id);
            return snap ? { ...t, tags: snap.tags, isArchived: snap.isArchived } : t;
          })
        );
        setSelectedThreadId(threadId);
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/trash`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isTrashed: false, restoreArchived: snap.isArchived }),
          }).catch(() => {});
        }
      },
      () => {}
    );
  }, [armUndo, selectedInboxId, setSelectedThreadId]);

  const deleteThreads = useCallback((threadIds: string[]) => {
    const ids = selectedInboxId === 'all'
      ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
      : threadIds;
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;

    const alreadyTrashed = snapshots.every((t) => isThreadTrashed(t));
    if (alreadyTrashed) {
      // Defer permanent DELETE until the 5s Undo window expires so Undo is 100% lossless
      mailGenerationRef.current += 1;
      setThreads((prev) => prev.filter((t) => !idSet.has(t.id)));
      setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
      setSelectedThreadIds((prev) => prev.filter((id) => !idSet.has(id)));
      armUndo(
        `${threadIds.length} conversation${threadIds.length === 1 ? '' : 's'} permanently deleted`,
        () => {
          mailGenerationRef.current += 1;
          setThreads((prev) => mergeThreadLists(prev, snapshots));
        },
        () => {
          for (const snap of snapshots) {
            fetch(`/api/threads/${snap.id}`, { method: 'DELETE' }).catch(() => {});
          }
        }
      );
      return;
    }

    mailGenerationRef.current += 1;
    setThreads((prev) =>
      prev.map((t) => (idSet.has(t.id) ? { ...t, tags: withTrashedTag(t.tags, true) } : t))
    );
    setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
    setSelectedThreadIds((prev) => prev.filter((id) => !idSet.has(id)));
    for (const snap of snapshots) {
      fetch(`/api/threads/${snap.id}/trash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTrashed: true }),
      }).catch(() => {});
    }
    armUndo(
      `${threadIds.length} conversation${threadIds.length === 1 ? '' : 's'} moved to Trash`,
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            const snap = snapshots.find((s) => s.id === t.id);
            return snap ? { ...t, tags: snap.tags, isArchived: snap.isArchived } : t;
          })
        );
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/trash`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isTrashed: false, restoreArchived: snap.isArchived }),
          }).catch(() => {});
        }
      },
      () => {}
    );
  }, [armUndo, selectedInboxId, setSelectedThreadId]);

  const emptyTrash = useCallback(async () => {
    const trashedIds = new Set(
      threadsRef.current
        .filter((t) => {
          if (!isThreadTrashed(t)) return false;
          if (selectedProjectId !== 'all' && t.projectId !== selectedProjectId) return false;
          if (selectedInboxId !== 'all' && !threadInMailbox(t, selectedInboxId)) return false;
          return true;
        })
        .map((t) => t.id)
    );
    if (trashedIds.size === 0) return;
    mailGenerationRef.current += 1;
    setThreads((prev) => prev.filter((t) => !trashedIds.has(t.id)));
    setSelectedThreadId((curr) => (curr && trashedIds.has(curr) ? null : curr));
    setSelectedThreadIds((prev) => prev.filter((id) => !trashedIds.has(id)));
    const q = new URLSearchParams();
    if (selectedProjectId !== 'all') q.set('projectId', selectedProjectId);
    if (selectedInboxId !== 'all') q.set('inboxId', selectedInboxId);
    await fetch(`/api/trash${q.toString() ? `?${q}` : ''}`, { method: 'DELETE' }).catch(() => {});
  }, [selectedProjectId, selectedInboxId, setSelectedThreadId]);

  const restoreThread = useCallback((threadId: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;

    mailGenerationRef.current += 1;
    setThreads((prev) =>
      prev.map((t) =>
        idSet.has(t.id)
          ? { ...t, tags: withTrashedTag(t.tags, false), isArchived: false }
          : t
      )
    );
    setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
    for (const snap of snapshots) {
      fetch(`/api/threads/${snap.id}/trash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTrashed: false }),
      }).catch(() => {});
    }
    armUndo(
      'Restored to Inbox',
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            const snap = snapshots.find((s) => s.id === t.id);
            return snap ? { ...t, tags: snap.tags, isArchived: snap.isArchived } : t;
          })
        );
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/trash`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isTrashed: true }),
          }).catch(() => {});
        }
      },
      () => {}
    );
  }, [armUndo, selectedInboxId, setSelectedThreadId]);

  const restoreThreads = useCallback((threadIds: string[]) => {
    const ids = selectedInboxId === 'all'
      ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
      : threadIds;
    const idSet = new Set(ids);
    const snapshots = threadsRef.current.filter((t) => idSet.has(t.id));
    if (snapshots.length === 0) return;

    mailGenerationRef.current += 1;
    setThreads((prev) =>
      prev.map((t) =>
        idSet.has(t.id)
          ? { ...t, tags: withTrashedTag(t.tags, false), isArchived: false }
          : t
      )
    );
    setSelectedThreadId((curr) => (curr && idSet.has(curr) ? null : curr));
    setSelectedThreadIds((prev) => prev.filter((id) => !idSet.has(id)));
    for (const snap of snapshots) {
      fetch(`/api/threads/${snap.id}/trash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTrashed: false }),
      }).catch(() => {});
    }
    armUndo(
      `${threadIds.length} conversation${threadIds.length === 1 ? '' : 's'} restored to Inbox`,
      () => {
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => {
            const snap = snapshots.find((s) => s.id === t.id);
            return snap ? { ...t, tags: snap.tags, isArchived: snap.isArchived } : t;
          })
        );
        for (const snap of snapshots) {
          fetch(`/api/threads/${snap.id}/trash`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isTrashed: true }),
          }).catch(() => {});
        }
      },
      () => {}
    );
  }, [armUndo, selectedInboxId, setSelectedThreadId]);

  // Connect Google Account via Firebase Auth
  const connectGoogleAccount = useCallback(async () => {
    setIsGoogleConnecting(true);
    try {
      const { googleSignIn } = await import('../services/googleAuth');
      const res = await googleSignIn();
      if (!res?.user?.email) return null;

      const userEmail = res.user.email;
      const gUser = {
        email: userEmail,
        displayName: res.user.displayName || undefined,
        photoURL: res.user.photoURL || undefined,
      };

      setGoogleUser(gUser);
      setIsGoogleConnected(true);
      listGmailSendAs()
        .then((aliases) => setGmailSendAs(aliases.filter((a) => a.verified).map((a) => a.email)))
        .catch(() => {});

      // Check if a Gmail inbox already exists for this email
      let targetInbox = inboxes.find(
        (i) => i.channel === 'gmail' && (i.email || '').toLowerCase() === (userEmail || '').toLowerCase()
      );

      let targetProject = activeProject || projects[0];
      if (!targetProject) {
        const defaultProj: Project = {
          id: `proj-${Date.now()}`,
          name: 'My Workspace',
          description: 'Default workspace created automatically on Gmail sign-in',
          color: '#3B82F6',
          accentColor: '#E2E8F0',
          inboxIds: [],
          createdAt: new Date().toISOString(),
        };
        setProjects((prev) => [...prev, defaultProj]);
        setSelectedProjectId(defaultProj.id);
        await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(defaultProj),
        }).catch(() => {});
        targetProject = defaultProj;
      }

      if (!targetInbox && targetProject) {
        const newInbox: InboxAccount = {
          id: `inbox-gmail-${Date.now()}`,
          name: res.user.displayName || 'Google Workspace',
          email: userEmail,
          channel: 'gmail',
          role: 'general',
          projectId: targetProject.id,
          badgeColor: '#EF4444',
          unreadCount: 0,
          status: 'connected',
          lastSyncedAt: new Date().toISOString(),
          isLiveConnected: true,
          authType: 'oauth',
        };

        setInboxes((prev) => [newInbox, ...prev]);
        setProjects((prev) =>
          prev.map((p) =>
            p.id === targetProject.id ? { ...p, inboxIds: [...p.inboxIds, newInbox.id] } : p
          )
        );
        const saved = await fetch('/api/inboxes', { method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(newInbox) });
        if (!saved.ok) throw new Error('Could not save the Gmail account.');
        targetInbox = newInbox;
      } else if (targetInbox) {
        setInboxes((prev) =>
          prev.map((i) =>
            i.id === targetInbox?.id
              ? { ...i, status: 'connected', isLiveConnected: true, lastSyncedAt: new Date().toISOString() }
              : i
          )
        );
      }

      // Automatically sync live messages
      if (targetInbox && targetProject) {
        try {
          const liveThreads = await fetchLiveGmailThreads({
            projectId: targetInbox.projectId,
            inboxId: targetInbox.id,
            userEmail,
            inboxRole: targetInbox.role,
            onPage: async page => { await saveGmailPage(page); mailGenerationRef.current += 1; setThreads(prev => mergeThreadLists(prev,page)); },
          });

          if (liveThreads.length > 0) {
            setThreads((prev) => mergeThreadLists(prev, liveThreads));
            setSelectedThreadId(liveThreads[0].id);
          }
        } catch (syncErr:any) {
          setSyncError(syncErr.message);
        }
      }

      return { email: userEmail };
    } catch (err) {
      console.error('Failed to sign in with Google:', err);
      throw err;
    } finally {
      setIsGoogleConnecting(false);
    }
  }, [inboxes, projects, activeProject]);

  const disconnectGoogleAccount = useCallback(async () => {
    const { logoutGoogle } = await import('../services/googleAuth');
    await logoutGoogle();
    setGoogleUser(null);
    setIsGoogleConnected(false);
  }, []);

  const syncAllInboxes = useCallback(async (options?: { force?: boolean; repair?: boolean }): Promise<ResyncMailboxesResponse | void> => {
    if (syncRunningRef.current) return;
    syncRunningRef.current = true;
    setIsSyncing(true);
    const force = Boolean(options?.force);
    const repair = options?.repair !== false;
    if (force) setSyncError(null);
    const failures: string[] = [];
    let resyncSummary: ResyncMailboxesResponse | undefined;
    try {
      if (force) {
        // Run server-side resync & auto-repair across all routing, Cloudflare, Zoho, Resend, and IMAP accounts
        try {
          resyncSummary = await resyncMailboxes({ repair });
          if (resyncSummary.failures?.length) {
            failures.push(...resyncSummary.failures);
          }
        } catch (error: any) {
          failures.push(error?.message || 'Server resync failed');
        }
      }

      const queue = [...inboxes];
      const concurrency = Math.min(3, Math.max(1, queue.length));
      const runWorker = async () => {
        while (queue.length > 0) {
          const inbox = queue.shift();
          if (!inbox) return;
          if (inbox.hasAppPassword || inbox.appPassword || inbox.zohoAppPassword) {
            // When force=true, /api/mail/resync already synced mailbox-mode IMAP accounts server-side
            if (force) continue;
            // Routing inboxes get mail through Email Routing; the background job handles their mailbox history.
            if (!shouldPollMailboxFromTab(inbox)) continue;
            try {
              await fetchLiveMailboxThreads({ email: inbox.email, inboxId: inbox.id });
            } catch (error: any) {
              failures.push(`${inbox.email}: ${error.message}`);
            }
          } else if (inbox.channel === 'gmail') {
            if (!isGoogleConnected || (googleUser?.email || '').toLowerCase() !== (inbox.email || '').toLowerCase()) {
              failures.push(`Reconnect ${inbox.email}. Google Sign-In only syncs while this page is open; use an App Password for background checks.`);
              continue;
            }
            try {
              await fetchLiveGmailThreads({
                projectId: inbox.projectId,
                inboxId: inbox.id,
                userEmail: inbox.email,
                inboxRole: inbox.role,
                onPage: async (page) => {
                  await saveGmailPage(page);
                  mailGenerationRef.current += 1;
                  setThreads((prev) => mergeThreadLists(prev, page));
                },
              });
            } catch (error: any) {
              failures.push(`${inbox.email}: ${error.message}`);
            }
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
      await refreshStoredMail();
      if (failures.length) {
        setSyncError(failures.join(' • '));
      } else {
        setSyncError(null);
      }
      return resyncSummary;
    } finally {
      syncRunningRef.current = false;
      setIsSyncing(false);
    }
  }, [inboxes, isGoogleConnected, googleUser, refreshStoredMail]);

  const repairInbox = useCallback(async (inboxId?: string): Promise<ResyncMailboxesResponse> => {
    const res = await resyncMailboxes({ inboxId, repair: true });
    await refreshStoredMail();
    if (res.success) {
      setSyncError(null);
    } else if (res.failures?.length) {
      setSyncError(res.failures.join(' • '));
    }
    return res;
  }, [refreshStoredMail]);
  const syncCallbackRef = useRef(syncAllInboxes);
  syncCallbackRef.current = syncAllInboxes;
  useEffect(() => {
    if (!isLoaded) return;
    void syncCallbackRef.current();
    const timer = window.setInterval(() => { void syncCallbackRef.current(); }, 60000);
    return () => window.clearInterval(timer);
  }, [isLoaded]);

  // Send reply from a specific inbox (SMTP if already stored, otherwise free Gmail relay)
  const sendReply = useCallback(
    async (
      threadId: string,
      reply: {
        text: string;
        html?: string;
        fromInboxId: string;
        subject?: string;
        to?: string[];
        cc?: string[];
        bcc?: string[];
        includeQuote?: boolean;
        attachments?: { name: string; size: string; type: string; contentBase64?: string }[];
        immediate?: boolean;
      }
    ): Promise<{ success: boolean; error?: string }> => {
      const currentThread = threads.find((t) => t.id === threadId);
      let targetInbox = inboxes.find(
        (i) => i.id === reply.fromInboxId || (i.email && reply.fromInboxId && i.email.toLowerCase() === reply.fromInboxId.toLowerCase())
      );
      if (!targetInbox && reply.fromInboxId.startsWith('sent-to-')) {
        const customEmail = reply.fromInboxId.replace(/^sent-to-/, '');
        const carrierInbox =
          inboxes.find((i) => i.id === currentThread?.inboxId) ||
          inboxes.find((i) => i.projectId === currentThread?.projectId) ||
          inboxes[0];
        if (carrierInbox) {
          targetInbox = {
            ...carrierInbox,
            id: reply.fromInboxId,
            email: customEmail,
            name: customEmail.split('@')[0],
            channel: 'cloudflare',
            appPassword: undefined,
            zohoAppPassword: undefined,
            hasAppPassword: false,
            canServerSend: true,
            sendProvider: 'cloudflare',
            receivingMode: 'routing',
          };
        }
      }
      const timestamp = new Date().toISOString();

      const ownAddress = (targetInbox?.email || '').toLowerCase();
      const requested = (reply.to || [])
        .map((address: string) => address.trim())
        .filter((address: string) => address && address.toLowerCase() !== ownAddress);
      const fallback =
        currentThread?.participants.find((p) => p.address && p.address.toLowerCase() !== ownAddress)?.address ||
        currentThread?.participants[0]?.address;
      const recipients = requested.length
        ? requested
        : fallback && fallback.toLowerCase() !== ownAddress
          ? [fallback]
          : [];

      if (recipients.length === 0) {
        return { success: false, error: 'Add at least one recipient.' };
      }

      const pwd = targetInbox?.appPassword || targetInbox?.zohoAppPassword;
      const canGmail = isGoogleConnected && Boolean(googleUser?.email);
      const isSynthetic = Boolean(targetInbox?.id.startsWith('sent-to-'));
      const hasStoredCreds = !isSynthetic && Boolean(pwd || targetInbox?.hasAppPassword);
      const sendsFromDomain =
        !hasStoredCreds &&
        Boolean(
          targetInbox?.canServerSend ||
            targetInbox?.channel === 'cloudflare' ||
            targetInbox?.receivingMode === 'routing' ||
            isSynthetic
        );
      if (!hasStoredCreds && !canGmail && !sendsFromDomain) {
        return {
          success: false,
          error: 'Sign in with Gmail to send from this inbox. Cloudflare receive is free; Gmail Sign-In is the free send path.',
        };
      }

      const latestMessage = [...(currentThread?.messages || [])].reverse().find((message) => !message.isOutgoing)
        || currentThread?.messages[currentThread.messages.length - 1];
      const quote =
        reply.includeQuote === false || !latestMessage
          ? null
          : {
              name: latestMessage.from?.name || latestMessage.from?.address || 'them',
              date: new Date(latestMessage.timestamp).toLocaleString(),
              body: latestMessage.bodyText || '',
            };
      const outboundText = reply.html?.trim() ? plainTextFromHtml(reply.html) : reply.text;
      const signedBody = formatOutboundBody({
        text: outboundText,
        signature: targetInbox?.signature,
        quote,
      });
      const signedHtml = reply.html
        ? formatOutboundHtml({
            html: reply.html,
            signature: targetInbox?.signature,
            quote: quote ? { ...quote, bodyHtml: latestMessage?.bodyHtml } : null,
          })
        : undefined;
      const canSendAs = Boolean(
        targetInbox?.email && gmailSendAs.includes(targetInbox.email.toLowerCase())
      );
      const sentViaGmail = !sendsFromDomain && !hasStoredCreds && canGmail;
      const fromEmail = sentViaGmail
        ? canSendAs
          ? targetInbox!.email
          : googleUser!.email
        : targetInbox?.email;
      const bodyToSend =
        sentViaGmail && !canSendAs && targetInbox?.email
          ? gmailRelayBody(signedBody, targetInbox.email, targetInbox.name)
          : signedBody;
      const subjectToSend = reply.subject || `Re: ${currentThread?.subject || ''}`;
      const realAttachments = (reply.attachments || []).filter((a) => Boolean(a.contentBase64));
      const pendingId = `msg-pending-${Date.now()}`;

      const outgoingMsg: Message = {
        id: pendingId,
        threadId,
        inboxId: targetInbox?.id || currentThread?.inboxId || 'inbox-default',
        projectId: currentThread?.projectId || (selectedProjectId === 'all' ? 'proj-default' : selectedProjectId),
        channel: targetInbox?.channel || currentThread?.channel || 'cloudflare',
        inboxRole: targetInbox?.role || currentThread?.inboxRole || 'general',
        from: {
          name: targetInbox?.name || 'You',
          address: fromEmail || 'me',
        },
        to: recipients.map((address: string) => ({ name: address, address })),
        cc: reply.cc,
        bcc: reply.bcc,
        subject: subjectToSend,
        bodyText: bodyToSend,
        bodyHtml: signedHtml,
        timestamp,
        isOutgoing: true,
        attachments: reply.attachments,
      };

      mailGenerationRef.current += 1;
      setThreads((prev) =>
        prev.map((t) =>
          t.id === threadId
            ? {
                ...t,
                messages: [...t.messages, outgoingMsg],
                snippet: `You: ${reply.text.slice(0, 80)}...`,
                lastMessageTimestamp: timestamp,
                messageCount: t.messageCount + 1,
                isRead: true,
              }
            : t
        )
      );

      const dispatch = async () => {
            if (hasStoredCreds || sendsFromDomain) {
              const isZoho = targetInbox?.channel === 'zoho' || (targetInbox?.email || '').toLowerCase().includes('zoho');
              const zohoHost = targetInbox?.zohoRegion ? `smtp.zoho.${targetInbox.zohoRegion}` : 'smtp.zoho.com';
              const sent = await sendLiveMailMessage({
                email: targetInbox!.email,
                appPassword: sendsFromDomain ? undefined : pwd,
                smtpHost: sendsFromDomain ? undefined : targetInbox?.smtpHost || (isZoho ? zohoHost : 'smtp.gmail.com'),
                smtpPort: sendsFromDomain ? undefined : targetInbox?.smtpPort || 465,
                to: recipients,
                cc: reply.cc,
                bcc: reply.bcc,
                subject: subjectToSend,
                body: bodyToSend,
                html: signedHtml,
                inReplyTo: latestMessage?.messageId || undefined,
                references:
                  latestMessage?.references ||
                  (latestMessage?.messageId ? [latestMessage.messageId] : undefined),
                threadId,
                inboxId: targetInbox?.id,
                projectId: currentThread?.projectId || (selectedProjectId === 'all' ? undefined : selectedProjectId),
                senderName: targetInbox?.name,
                attachments: realAttachments,
              });
              if (sent.rejected?.length) {
                setSyncError(`Sent, but the provider refused: ${sent.rejected.join(', ')}`);
              }
              // Server /api/mail/send already persisted the message in D1; reconcile the optimistic pending ID cleanly
              if (sent.messageId) {
                mailGenerationRef.current += 1;
                setThreads((prev) =>
                  prev.map((t) =>
                    t.id === threadId
                      ? {
                          ...t,
                          messages: t.messages.map((m) =>
                            m.id === pendingId ? { ...m, id: sent.messageId!, messageId: sent.messageId } : m
                          ),
                        }
                      : t
                  )
                );
              }
            } else {
              const sent = await sendGmailEmail({
                toAddress: recipients.join(', '),
                subject: subjectToSend,
                bodyText: bodyToSend,
                html: signedHtml,
                fromEmail,
                replyTo: canSendAs ? undefined : targetInbox?.email,
                threadId: threadId.startsWith('gmail-thread-') ? threadId : undefined,
                inReplyTo: latestMessage?.messageId || undefined,
                references:
                  latestMessage?.references ||
                  (latestMessage?.messageId ? [latestMessage.messageId] : undefined),
                cc: reply.cc,
                bcc: reply.bcc,
                attachments: realAttachments,
              });
              const persistedMsg: Message = sent?.id
                ? { ...outgoingMsg, id: `gmail-${sent.id}`, messageId: sent.id }
                : outgoingMsg;
              if (sent?.id) {
                mailGenerationRef.current += 1;
                setThreads((prev) =>
                  prev.map((t) =>
                    t.id === threadId
                      ? {
                          ...t,
                          messages: t.messages.map((m) => (m.id === pendingId ? persistedMsg : m)),
                        }
                      : t
                  )
                );
              }
              await persistMessageToD1(persistedMsg);
            }
      };
      const undoOptimistic = () => {
        setThreads((prev) =>
          prev.map((t) =>
            t.id === threadId
              ? {
                  ...t,
                  messages: t.messages.filter((m) => m.id !== pendingId),
                  messageCount: Math.max(1, t.messageCount - 1),
                }
              : t
          )
        );
      };
      if (reply.immediate) {
        try {
          await dispatch();
          return { success: true };
        } catch (err: any) {
          undoOptimistic();
          return { success: false, error: err?.message || 'Failed to send email' };
        }
      }
      armUndo('Sending…', undoOptimistic, () => {
        dispatch().catch((err) => {
          console.error('Delayed send failed:', err);
          undoOptimistic();
          setSyncError(err?.message || 'Failed to send email');
        });
      });

      return { success: true };
    },
    [inboxes, threads, isGoogleConnected, googleUser, selectedProjectId, gmailSendAs, armUndo]
  );

  // Send a completely new message from any project inbox
  const sendNewMessage = useCallback(
    async (params: {
      projectId: string;
      fromInboxId: string;
      toAddress: string;
      toName?: string;
      subject: string;
      body: string;
      html?: string;
      channel: ChannelType;
      cc?: string[];
      bcc?: string[];
      attachments?: { name: string; size: string; type: string; contentBase64?: string }[];
      immediate?: boolean;
    }): Promise<{ success: boolean; threadId?: string; error?: string }> => {
      const targetInbox = inboxes.find((i) => i.id === params.fromInboxId);
      const timestamp = new Date().toISOString();
      const threadId = `thread-${Date.now()}`;
      const pwd = targetInbox?.appPassword || targetInbox?.zohoAppPassword;
      const canGmail = isGoogleConnected && Boolean(googleUser?.email);
      const hasStoredCreds = Boolean(pwd || targetInbox?.hasAppPassword);
      const sendsFromDomain =
        !hasStoredCreds &&
        Boolean(
          targetInbox?.canServerSend ||
            targetInbox?.channel === 'cloudflare' ||
            targetInbox?.receivingMode === 'routing'
        );
      if (!hasStoredCreds && !canGmail && !sendsFromDomain) {
        return {
          success: false,
          error: 'Sign in with Gmail to send from this inbox. Cloudflare receive is free; Gmail Sign-In is the free send path.',
        };
      }

      const realAttachments = (params.attachments || []).filter((a) => Boolean(a.contentBase64));
      const outboundText = params.html?.trim() ? plainTextFromHtml(params.html) : params.body;
      const signedBody = formatOutboundBody({
        text: outboundText,
        signature: targetInbox?.signature,
      });
      const signedHtml = params.html
        ? formatOutboundHtml({
            html: params.html,
            signature: targetInbox?.signature,
          })
        : undefined;
      const canSendAs = Boolean(
        targetInbox?.email && gmailSendAs.includes(targetInbox.email.toLowerCase())
      );
      const sentViaGmail = !sendsFromDomain && !hasStoredCreds && canGmail;
      const fromEmail = sentViaGmail
        ? canSendAs
          ? targetInbox!.email
          : googleUser!.email
        : targetInbox?.email;
      const bodyToSend =
        sentViaGmail && !canSendAs && targetInbox?.email
          ? gmailRelayBody(signedBody, targetInbox.email, targetInbox.name)
          : signedBody;

      const parsedToAddresses = splitRecipientAddresses(params.toAddress);
      const toEntries = parsedToAddresses.length > 0
        ? parsedToAddresses.map((addr, idx) => ({
            name: idx === 0 && parsedToAddresses.length === 1 && params.toName ? params.toName : addr,
            address: addr,
          }))
        : [{ name: params.toName || params.toAddress, address: params.toAddress }];
      const pendingNewMsgId = `msg-pending-${Date.now()}`;

      const newMsg: Message = {
        id: pendingNewMsgId,
        threadId,
        inboxId: params.fromInboxId,
        projectId: params.projectId,
        channel: params.channel,
        inboxRole: targetInbox?.role || 'general',
        from: {
          name: targetInbox?.name || 'You',
          address: fromEmail || 'me',
        },
        to: toEntries,
        cc: params.cc,
        bcc: params.bcc,
        subject: params.subject,
        bodyText: bodyToSend,
        bodyHtml: signedHtml,
        timestamp,
        isOutgoing: true,
        attachments: params.attachments,
      };

      const newThread: Thread = {
        id: threadId,
        projectId: params.projectId,
        inboxId: params.fromInboxId,
        channel: params.channel,
        inboxRole: targetInbox?.role || 'general',
        subject: params.subject,
        snippet: `You: ${params.body.slice(0, 80)}...`,
        participants: [
          { name: targetInbox?.name || 'You', address: targetInbox?.email || 'me' },
          ...toEntries,
        ],
        lastMessageTimestamp: timestamp,
        messageCount: 1,
        isRead: true,
        isStarred: false,
        isArchived: false,
        tags: [params.channel.toUpperCase()],
        messages: [newMsg],
      };

      mailGenerationRef.current += 1;
      setThreads((prev) => [newThread, ...prev]);
      if (!params.immediate) {
        setSelectedProjectId(params.projectId);
        setSelectedThreadId(threadId);
      }

      const dispatch = async () => {
            if (hasStoredCreds || sendsFromDomain) {
              const isZoho = targetInbox?.channel === 'zoho' || (targetInbox?.email || '').toLowerCase().includes('zoho');
              const zohoHost = targetInbox?.zohoRegion ? `smtp.zoho.${targetInbox.zohoRegion}` : 'smtp.zoho.com';
              const sent = await sendLiveMailMessage({
                email: targetInbox!.email,
                appPassword: sendsFromDomain ? undefined : pwd,
                smtpHost: sendsFromDomain ? undefined : targetInbox?.smtpHost || (isZoho ? zohoHost : 'smtp.gmail.com'),
                smtpPort: sendsFromDomain ? undefined : targetInbox?.smtpPort || 465,
                to: parsedToAddresses.length > 0 ? parsedToAddresses : params.toAddress,
                cc: params.cc,
                bcc: params.bcc,
                subject: params.subject,
                body: bodyToSend,
                html: signedHtml,
                threadId,
                inboxId: params.fromInboxId,
                projectId: params.projectId,
                senderName: targetInbox?.name,
                attachments: realAttachments,
              });
              if (sent.rejected?.length) {
                setSyncError(`Sent, but the provider refused: ${sent.rejected.join(', ')}`);
              }
              if (sent.messageId) {
                mailGenerationRef.current += 1;
                setThreads((prev) =>
                  prev.map((t) =>
                    t.id === threadId
                      ? {
                          ...t,
                          messages: t.messages.map((m) =>
                            m.id === pendingNewMsgId ? { ...m, id: sent.messageId!, messageId: sent.messageId } : m
                          ),
                        }
                      : t
                  )
                );
              }
            } else {
              const sent = await sendGmailEmail({
                toAddress: parsedToAddresses.length > 0 ? parsedToAddresses.join(', ') : params.toAddress,
                subject: params.subject,
                bodyText: bodyToSend,
                html: signedHtml,
                fromEmail,
                replyTo: canSendAs ? undefined : targetInbox?.email,
                cc: params.cc,
                bcc: params.bcc,
                attachments: realAttachments,
              });
              const realThreadId = sent?.threadId ? `gmail-thread-${sent.threadId}` : threadId;
              const realMsgId = sent?.id ? `gmail-${sent.id}` : pendingNewMsgId;
              const finalMsg: Message = { ...newMsg, id: realMsgId, threadId: realThreadId, messageId: sent?.id || newMsg.messageId };
              const finalThread: Thread = { ...newThread, id: realThreadId, messages: [finalMsg] };
              if (realThreadId !== threadId || realMsgId !== pendingNewMsgId) {
                mailGenerationRef.current += 1;
                setThreads((prev) => prev.map((t) => (t.id === threadId ? finalThread : t)));
                if (!params.immediate) {
                  setSelectedThreadId((curr) => (curr === threadId ? realThreadId : curr));
                }
              }
              await fetch('/api/import/batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ threads: [finalThread], notify: false }),
              }).catch(() => persistMessageToD1(finalMsg));
            }
      };
      if (params.immediate) {
        try {
          await dispatch();
          return { success: true, threadId };
        } catch (err: any) {
          setThreads((prev) => prev.filter((t) => t.id !== threadId));
          return { success: false, error: err?.message || 'Failed to send email' };
        }
      }
      armUndo(
        'Sending…',
        () => {
          setThreads((prev) => prev.filter((t) => t.id !== threadId));
        },
        () => {
          dispatch().catch((err) => {
            console.error('Delayed send failed:', err);
            setThreads((prev) => prev.filter((t) => t.id !== threadId));
            setSyncError(err?.message || 'Failed to send email');
          });
        }
      );

      return { success: true, threadId };
    },
    [inboxes, isGoogleConnected, googleUser, gmailSendAs, armUndo]
  );

  // Add a new Project with D1 persistence
  const addProject = useCallback(
    (data: { name: string; description: string; color: string; category?: string }): Project => {
      const newProj: Project = {
        id: `proj-${Date.now()}`,
        name: data.name,
        description: data.description,
        color: data.color,
        accentColor: '#E2E8F0',
        category: data.category,
        inboxIds: [],
        createdAt: new Date().toISOString(),
      };
      setProjects((prev) => {
        const next = [...prev, newProj];
        try {
          localStorage.setItem(STORAGE_KEYS.PROJECTS, JSON.stringify(next));
        } catch {}
        return next;
      });
      setSelectedProjectId(newProj.id);
      fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newProj),
      }).catch((err) => console.warn('D1 project save error:', err));
      return newProj;
    },
    []
  );

  // Update an existing project (custom name, description, color) with D1 persistence
  const updateProject = useCallback(
    async (projectId: string, updates: Partial<Project>) => {
      setProjects((prev) => prev.map((p) => (p.id === projectId ? { ...p, ...updates } : p)));
      fetch(`/api/projects/${projectId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      }).catch((err) => console.warn('D1 project update error:', err));
    },
    []
  );

  // Delete an existing project and cascade its inboxes and threads
  const deleteProject = useCallback(
    async (projectId: string) => {
      const removedInboxIds = new Set(
        inboxesRef.current.filter((i) => i.projectId === projectId).map((i) => i.id)
      );
      mailGenerationRef.current += 1;
      setProjects((prev) => prev.filter((p) => p.id !== projectId));
      setInboxes((prev) => prev.filter((i) => i.projectId !== projectId));
      setThreads((prev) => prev.filter((t) => t.projectId !== projectId));
      setSelectedProjectId((curr) => (curr === projectId ? 'all' : curr));
      setSelectedInboxId((curr) => (removedInboxIds.has(curr) ? 'all' : curr));
      setSelectedThreadId(null);

      fetch(`/api/projects/${projectId}`, {
        method: 'DELETE',
      }).catch((err) => console.warn('D1 project delete error:', err));
    },
    [setSelectedThreadId]
  );

  const removeSampleWorkspaces = useCallback(() => {
    projects
      .filter((p) => SAMPLE_PROJECT_IDS.includes(p.id))
      .forEach((p) => {
        void deleteProject(p.id);
      });
  }, [projects, deleteProject]);

  // Add a new Inbox to a project with D1 persistence
  const addInbox = useCallback(
    (data: {
      name: string;
      email: string;
      channel: ChannelType;
      role: InboxRole;
      projectId: string;
      serverHost?: string;
      isLiveConnected?: boolean;
      appPassword?: string;
      imapHost?: string;
      imapPort?: number;
      smtpHost?: string;
      smtpPort?: number;
      authType?: 'app_password' | 'oauth';
      zohoRegion?: 'com' | 'eu' | 'in' | 'com.au' | 'com.cn';
      zohoAppPassword?: string;
      zohoMethod?: 'forwarding' | 'smtp' | 'oauth';
      zohoWebhookUrl?: string;
    }): InboxAccount => {
      const badgeColors: Record<ChannelType, string> = {
        gmail: '#EF4444',
        zoho: '#F59E0B',
        cloudflare: '#F97316',
        whatsapp: '#10B981',
        instagram: '#EC4899',
        facebook: '#3B82F6',
        custom_imap: '#6B7280',
      };

      const hasPassword = Boolean(data.appPassword || data.zohoAppPassword);

      const newInbox: InboxAccount = {
        id: `inbox-${Date.now()}`,
        name: data.name,
        email: data.email,
        channel: data.channel,
        role: data.role,
        projectId: data.projectId,
        badgeColor: badgeColors[data.channel] || '#4B5563',
        unreadCount: 0,
        status: 'connected',
        lastSyncedAt: new Date().toISOString(),
        serverHost: data.serverHost,
        isLiveConnected: data.isLiveConnected ?? (hasPassword || isGoogleConnected || data.channel === 'gmail' || data.channel === 'cloudflare'),
        appPassword: data.appPassword || data.zohoAppPassword,
        hasAppPassword: hasPassword,
        imapHost: data.imapHost,
        imapPort: data.imapPort,
        smtpHost: data.smtpHost,
        smtpPort: data.smtpPort,
        authType: data.authType || (hasPassword ? 'app_password' : 'oauth'),
        zohoRegion: data.zohoRegion,
        zohoAppPassword: data.zohoAppPassword || data.appPassword,
        zohoMethod: data.zohoMethod,
        zohoWebhookUrl: data.zohoWebhookUrl,
      };

      setInboxes((prev) => [...prev, newInbox]);

      // Link inbox to project
      setProjects((prev) =>
        prev.map((p) => {
          if (p.id === data.projectId) {
            return {
              ...p,
              inboxIds: [...p.inboxIds, newInbox.id],
            };
          }
          return p;
        })
      );

      fetch('/api/inboxes', {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(newInbox),
      }).then(async response => {
        if (!response.ok) throw new Error(`Could not save ${newInbox.email}.`);
        if (hasPassword) await fetchLiveMailboxThreads({ email:newInbox.email,inboxId:newInbox.id });
        await refreshStoredMail();
      }).catch((error:any) => setSyncError(error.message));

      return newInbox;
    },
    [isGoogleConnected, refreshStoredMail]
  );

  const updateInbox = useCallback((inboxId: string, updates: Partial<InboxAccount>) => {
    if ('signature' in updates) {
      setInboxSignature(inboxId, updates.signature || '');
    }
    const existing = inboxesRef.current.find((i) => i.id === inboxId);
    const updated = existing ? { ...existing, ...updates } : null;
    setInboxes((prev) => prev.map((i) => (i.id === inboxId ? { ...i, ...updates } : i)));

    fetch(`/api/inboxes/${inboxId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    }).catch(() => {
      if (updated) {
        fetch('/api/inboxes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        }).catch(() => {});
      }
    });

    // If projectId changed, sync project.inboxIds
    if (updates.projectId) {
      setProjects((prev) =>
        prev.map((p) => {
          if (p.id === updates.projectId && !p.inboxIds.includes(inboxId)) {
            return { ...p, inboxIds: [...p.inboxIds, inboxId] };
          }
          if (p.id !== updates.projectId && p.inboxIds.includes(inboxId)) {
            return { ...p, inboxIds: p.inboxIds.filter((id) => id !== inboxId) };
          }
          return p;
        })
      );
    }
  }, []);

  const removeInbox = useCallback((inboxId: string) => {
    setInboxes((prev) => prev.filter((i) => i.id !== inboxId));
    setSelectedInboxId((curr) => (curr === inboxId ? 'all' : curr));
    setProjects((prev) =>
      prev.map((p) => ({
        ...p,
        inboxIds: p.inboxIds.filter((id) => id !== inboxId),
      }))
    );
    fetch(`/api/inboxes/${inboxId}`, { method: 'DELETE' }).catch(() => {});
  }, []);

  // Update thread (custom subject/title, tags, projectId)
  const updateThread = useCallback(async (threadId: string, updates: Partial<Thread>) => {
    mailGenerationRef.current += 1;
    setThreads((prev) =>
      prev.map((t) => {
        if (t.id === threadId) {
          const nextMessages =
            updates.projectId && Array.isArray(t.messages)
              ? t.messages.map((m) => ({ ...m, projectId: updates.projectId! }))
              : t.messages;
          return { ...t, ...updates, messages: nextMessages };
        }
        return t;
      })
    );
    fetch(`/api/threads/${threadId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    }).catch((err) => console.warn('D1 thread update error:', err));
  }, []);

  const moveThreadsToProject = useCallback(
    async (threadIds: string[], targetProjectId: string) => {
      if (!targetProjectId) return;
      const targetProject = projects.find((p) => p.id === targetProjectId);
      const ids =
        selectedInboxId === 'all'
          ? threadIds.flatMap((id) => threadMemberIdsMapRef.current.get(id) || [id])
          : threadIds;
      const idSet = new Set(ids);
      const snapshots = threadsRef.current.filter((t) => idSet.has(t.id) && t.projectId !== targetProjectId);
      if (snapshots.length === 0) return;

      const movingIds = new Set(snapshots.map((s) => s.id));
      mailGenerationRef.current += 1;

      setThreads((prev) =>
        prev.map((t) =>
          movingIds.has(t.id)
            ? {
                ...t,
                projectId: targetProjectId,
                messages: (t.messages || []).map((m) => ({ ...m, projectId: targetProjectId })),
              }
            : t
        )
      );
      setSelectedThreadIds((prev) => prev.filter((id) => !movingIds.has(id)));

      // Clear stale sender inbox from any saved draft on moved threads so replies default to the new project's inbox
      for (const id of movingIds) {
        const existingDraft = getDraft(id);
        if (existingDraft) {
          if (existingDraft.text?.trim() || existingDraft.html?.trim() || existingDraft.cc?.trim() || existingDraft.bcc?.trim()) {
            saveDraft(id, { ...existingDraft, projectId: targetProjectId, fromInboxId: undefined });
          } else {
            clearDraft(id);
          }
        }
      }

      const persistMove = (pairs: { id: string; projectId: string }[]) => {
        for (const pair of pairs) {
          fetch(`/api/threads/${encodeURIComponent(pair.id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: pair.projectId }),
          }).catch((err) => console.warn('D1 thread move error:', err));
        }
      };

      persistMove(snapshots.map((s) => ({ id: s.id, projectId: targetProjectId })));

      const projectLabel = targetProject?.name || 'project';
      const count = new Set(threadIds).size;
      const primaryInbound = snapshots[0]?.messages?.find((m) => !m.isOutgoing) || snapshots[0]?.messages?.[0];
      const senderAddr = (primaryInbound?.from?.address || snapshots[0]?.participants?.[0]?.address || '').trim().toLowerCase();
      const secondaryAction =
        count === 1 && senderAddr && senderAddr.includes('@')
          ? {
              actionLabel: `Always route ${senderAddr.split('@')[0]} here`,
              onAction: () => {
                fetch('/api/routing-rules', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    matchType: 'sender',
                    matchValue: senderAddr,
                    targetProjectId,
                    applyRetroactively: true,
                  }),
                })
                  .then((r) => r.json().catch(() => ({})))
                  .then((data: any) => {
                    if (Array.isArray(data?.movedThreadIds) && data.movedThreadIds.length > 0) {
                      const movedSet = new Set<string>(data.movedThreadIds);
                      mailGenerationRef.current += 1;
                      setThreads((prev) =>
                        prev.map((t) =>
                          movedSet.has(t.id)
                            ? {
                                ...t,
                                projectId: targetProjectId,
                                messages: (t.messages || []).map((m) => ({ ...m, projectId: targetProjectId })),
                              }
                            : t
                        )
                      );
                    }
                  })
                  .catch(() => {});
              },
            }
          : undefined;
      armUndo(
        count === 1
          ? `Moved conversation to ${projectLabel}`
          : `Moved ${count} conversations to ${projectLabel}`,
        () => {
          mailGenerationRef.current += 1;
          setThreads((prev) =>
            prev.map((t) => {
              const snap = snapshots.find((s) => s.id === t.id);
              if (!snap) return t;
              return {
                ...t,
                projectId: snap.projectId,
                messages: (t.messages || []).map((m) => ({ ...m, projectId: snap.projectId })),
              };
            })
          );
          persistMove(snapshots.map((s) => ({ id: s.id, projectId: s.projectId })));
        },
        () => {},
        secondaryAction
      );
    },
    [projects, selectedInboxId, armUndo]
  );

  const moveThreadToProject = useCallback(
    async (threadId: string, targetProjectId: string) => {
      await moveThreadsToProject([threadId], targetProjectId);
    },
    [moveThreadsToProject]
  );

  const reviewThreadSpam = useCallback(async (threadId: string, spamStatus: 'suspected' | 'not_spam') => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    const idSet = new Set(ids);
    const primaryResp = await fetch(`/api/threads/${encodeURIComponent(threadId)}/spam-review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spamStatus }),
    });
    const data = await primaryResp.json().catch(() => ({}));
    if (!primaryResp.ok || !data.success) throw new Error(data.error || 'Could not save your review. Sign in again or retry.');
    // Sync any cross-inbox sibling copies as well
    for (const id of idSet) {
      if (id === threadId) continue;
      fetch(`/api/threads/${encodeURIComponent(id)}/spam-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spamStatus }),
      }).catch(() => {});
    }
    mailGenerationRef.current += 1;
    setThreads((previous) =>
      previous.map((thread) =>
        idSet.has(thread.id)
          ? {
              ...thread,
              spamStatus: data.spamStatus,
              spamReviewedAt: data.spamReviewedAt,
              isArchived: spamStatus === 'not_spam' ? false : thread.isArchived,
            }
          : thread
      )
    );
    if (spamStatus === 'not_spam') {
      for (const id of idSet) clearSnooze(id);
      setNowTick(Date.now());
    }
  }, [selectedInboxId]);

  const triageThread = useCallback(
    async (threadId: string, forceFresh = false): Promise<{ success: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/clef/triage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ threadId, forceFresh }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.decision) {
          return { success: false, error: data.error || 'AI triage is unavailable right now.' };
        }
        const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
        const idSet = new Set(ids);
        mailGenerationRef.current += 1;
        setThreads((prev) =>
          prev.map((t) => (idSet.has(t.id) ? { ...t, decision: data.decision } : t))
        );
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message || 'AI triage failed.' };
      }
    },
    [selectedInboxId]
  );

  const setThreadStream = useCallback(
    async (threadId: string, stream: 'primary' | 'feed' | 'paper_trail') => {
      const targetThread = threads.find((t) => t.id === threadId);
      if (!targetThread) return;
      const filteredTags = (targetThread.tags || []).filter(
        (tag) => !['STREAM_PRIMARY', 'STREAM_FEED', 'STREAM_PAPER_TRAIL'].includes(tag)
      );
      const newTag =
        stream === 'primary'
          ? 'STREAM_PRIMARY'
          : stream === 'feed'
          ? 'STREAM_FEED'
          : 'STREAM_PAPER_TRAIL';
      const updatedTags = [...filteredTags, newTag];
      await updateThread(threadId, { tags: updatedTags });
    },
    [threads, updateThread]
  );

  const canSendFromInbox = useCallback(
    (inbox?: InboxAccount | null) => {
      if (!inbox) return isGoogleConnected;
      if (inbox.canServerSend) return true;
      if (inbox.channel === 'cloudflare' || inbox.receivingMode === 'routing') return true;
      return Boolean(inbox.appPassword || inbox.zohoAppPassword || inbox.hasAppPassword) || isGoogleConnected;
    },
    [isGoogleConnected]
  );

  const snoozeThread = useCallback((threadId: string, durationMs: number) => {
    const untilIso = new Date(Date.now() + durationMs).toISOString();
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    for (const id of ids) {
      snoozeFor(id, durationMs);
      fetch(`/api/threads/${encodeURIComponent(id)}/snooze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snoozedUntil: untilIso }),
      }).catch(() => {});
    }
    setNowTick(Date.now());
    setSelectedThreadId((curr) => (curr && ids.includes(curr) ? null : curr));
  }, [selectedInboxId, setSelectedThreadId]);

  const snoozeThreadUntil = useCallback((threadId: string, untilIso: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    for (const id of ids) {
      snoozeUntil(id, untilIso);
      fetch(`/api/threads/${encodeURIComponent(id)}/snooze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snoozedUntil: untilIso }),
      }).catch(() => {});
    }
    setNowTick(Date.now());
    setSelectedThreadId((curr) => (curr && ids.includes(curr) ? null : curr));
  }, [selectedInboxId, setSelectedThreadId]);

  const unsnoozeThread = useCallback((threadId: string) => {
    const ids = selectedInboxId === 'all' ? (threadMemberIdsMapRef.current.get(threadId) || [threadId]) : [threadId];
    for (const id of ids) {
      clearSnooze(id);
      fetch(`/api/threads/${encodeURIComponent(id)}/snooze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snoozedUntil: null }),
      }).catch(() => {});
    }
    setNowTick(Date.now());
  }, [selectedInboxId]);

  const getThreadSnoozeUntil = useCallback((threadId: string) => readSnoozeUntil(threadId), [nowTick]);

  const refreshGmailSendAs = useCallback(async () => {
    if (!isGoogleConnected) {
      setGmailSendAs([]);
      return;
    }
    try {
      const aliases = await listGmailSendAs();
      setGmailSendAs(aliases.filter((a) => a.verified).map((a) => a.email));
    } catch {
      // send-as listing is optional; relay still works
    }
  }, [isGoogleConnected]);

  useEffect(() => {
    if (isGoogleConnected) {
      refreshGmailSendAs();
    } else {
      setGmailSendAs([]);
    }
  }, [isGoogleConnected, refreshGmailSendAs]);

  const canSendAsInbox = useCallback(
    (email?: string) => Boolean(email && gmailSendAs.includes(email.toLowerCase())),
    [gmailSendAs]
  );

  const requestReply = useCallback(
    (message?: Message, threadId?: string) => {
      const targetThreadId = threadId || message?.threadId || selectedThreadId;
      if (!targetThreadId) return;
      replyRequestSeqRef.current += 1;
      setReplyRequest({
        threadId: targetThreadId,
        message: message || null,
        token: replyRequestSeqRef.current,
      });
    },
    [selectedThreadId]
  );

  const startForward = useCallback(
    (threadId?: string) => {
      const thread = threads.find((t) => t.id === (threadId || selectedThreadId));
      if (!thread) return;
      const last = thread.messages[thread.messages.length - 1];
      const threadProjectInboxes = inboxes.filter((i) => i.projectId === thread.projectId);
      const targetInbox = resolveReplyInbox(thread, last, inboxes, threadProjectInboxes, gmailSendAs);
      const forwardBody = last
        ? `\n\n---------- Forwarded message ----------\nFrom: ${last.from.name} <${last.from.address}>\nDate: ${new Date(last.timestamp).toLocaleString()}\nSubject: ${thread.subject}\n\n${last.bodyText || ''}`
        : '';
      const forwardHtml = last
        ? `<br><br><div style="border-left: 2px solid #cbd5e1; padding-left: 12px; color: #475569; margin-top: 16px;"><p style="font-weight: 600; margin-bottom: 4px;">---------- Forwarded message ----------</p><p style="margin: 0 0 4px 0;"><b>From:</b> ${escapeHtml(last.from?.name || '')} &lt;${escapeHtml(last.from?.address || '')}&gt;</p><p style="margin: 0 0 4px 0;"><b>Date:</b> ${escapeHtml(new Date(last.timestamp).toLocaleString())}</p><p style="margin: 0 0 12px 0;"><b>Subject:</b> ${escapeHtml(thread.subject || '')}</p>${last.bodyHtml ? sanitizeEmailHtml(last.bodyHtml).cleanHtml : last.bodyText ? `<p>${escapeHtml(last.bodyText).replace(/\n/g, '<br>')}</p>` : ''}</div>`
        : '';
      setForwardPrefill({
        projectId: thread.projectId,
        fromInboxId: targetInbox?.id || thread.inboxId,
        toAddress: '',
        subject: thread.subject.startsWith('Fwd:') ? thread.subject : `Fwd: ${thread.subject}`,
        body: forwardBody,
        html: forwardHtml,
      });
    },
    [threads, selectedThreadId, inboxes, gmailSendAs]
  );

  const clearForwardPrefill = useCallback(() => setForwardPrefill(null), []);

  const openComposeToContact = useCallback(
    (params: {
      toAddress: string;
      toName?: string;
      projectId?: string;
      fromInboxId?: string;
      subject?: string;
      body?: string;
      html?: string;
      threadId?: string;
      cc?: string[];
      bcc?: string[];
      isReply?: boolean;
    }) => {
      setComposePrefill(params);
    },
    []
  );

  const clearComposePrefill = useCallback(() => setComposePrefill(null), []);

  const addFollowUpItems = useCallback((texts: string[], projectId?: string) => {
    setFollowUps(persistFollowUps(projectId || selectedProjectId, texts));
  }, [selectedProjectId]);

  const toggleFollowUpItem = useCallback((id: string) => {
    setFollowUps(persistToggleFollowUp(id));
  }, []);

  const retryBackgroundAlerts = useCallback(async () => {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      setNotificationHint('Allow notifications for this site in your browser, then retry background alerts.');
      return;
    }
    setNotificationHint(null);
    try {
      const status = await enablePhoneAlerts();
      setPhoneAlertsOn(status === 'ready');
      setNotificationHint(phoneAlertStatusHint(status));
    } catch (error) {
      setPhoneAlertsOn(false);
      const message = error instanceof Error ? error.message : 'Could not enable background alerts.';
      setNotificationHint(phoneAlertFailure(message));
      reportPushFailure(message);
    }
  }, []);

  const enableNotifications = useCallback(async () => {
    if (typeof Notification === 'undefined') {
      setNotificationHint(phoneAlertStatusHint('unsupported'));
      return;
    }
    let perm: NotificationPermission;
    try {
      perm = await Notification.requestPermission();
    } catch (error) {
      setNotificationHint(phoneAlertFailure(error instanceof Error ? error.message : 'This browser could not request notification permission.'));
      return;
    }
    if (perm !== 'granted') {
      setNotificationsOptedIn(false);
      setNotificationsEnabled(false);
      setPhoneAlertsOn(false);
      setNotificationHint('Notifications are blocked for this site. Allow them in your browser settings, then tap the bell again.');
      return;
    }
    setNotificationsOptedIn(true);
    setNotificationsEnabled(true);
    setNotificationHint(null);
    void showForegroundNotification('Notifications on', 'New mail will alert while this inbox is open.', 'inbox-alerts-on').catch(() => {});
    await retryBackgroundAlerts();
  }, [retryBackgroundAlerts]);

  useEffect(() => {
    void preparePhoneAlerts().catch((error) => {
      reportPushFailure(error instanceof Error ? error.message : 'Could not prepare phone alerts.');
    });
  }, []);

  const disableNotifications = useCallback(async () => {
    setNotificationsOptedIn(false);
    setNotificationsEnabled(false);
    setPhoneAlertsOn(false);
    setNotificationHint(null);
    try {
      await disablePhoneAlerts();
    } catch {
      // The local opt-out still stops alerts from this browser.
    }
  }, []);

  useEffect(() => {
    const checkPermission = () => {
      if (!notificationsOptedIn()) return;
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        if (!notificationsEnabled) {
          setNotificationsEnabled(true);
          setNotificationHint(null);
        }
      } else {
        setNotificationsEnabled(false);
        setPhoneAlertsOn(false);
        setNotificationHint(typeof Notification === 'undefined'
          ? phoneAlertStatusHint('unsupported')
          : Notification.permission === 'denied'
            ? 'Notifications are blocked for this site. Allow them in your browser settings, then tap the bell again.'
            : 'Tap the bell to allow mail alerts on this device.');
      }
    };
    checkPermission();
    window.addEventListener('focus', checkPermission);
    return () => window.removeEventListener('focus', checkPermission);
  }, [notificationsEnabled]);

  useEffect(() => {
    if (!notificationsEnabled || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    void enablePhoneAlerts()
      .then((status) => {
        setPhoneAlertsOn(status === 'ready');
        setNotificationHint(phoneAlertStatusHint(status));
      })
      .catch((error) => {
        setPhoneAlertsOn(false);
        setNotificationHint(phoneAlertFailure(error instanceof Error ? error.message : 'Could not enable background alerts.'));
      });
  }, [notificationsEnabled]);

  const openAlertThread = useCallback((threadId: string) => {
    alertThreadRef.current = threadId;
    setSelectedProjectId('all');
    setSelectedInboxId('all');
    setSelectedRole('all');
    setSearchQuery('');
    const thread = threadsRef.current.find((item) => item.id === threadId);
    if (thread && isThreadTrashed(thread)) {
      setViewFilter('trash');
      setActiveStream('all');
    } else if (thread && getSpamStatus(thread) === 'suspected') {
      setViewFilter('spam');
      setActiveStream('all');
    } else {
      setActiveStream('all');
      setViewFilter('all');
    }
    setSelectedThreadId(threadId);
  }, [setSearchQuery, setSelectedThreadId]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const threadId = params.get('thread');
    if (threadId) {
      openAlertThread(threadId);
      // Remove ?thread= from URL (unless popped out) so re-renders or refreshes don't lock the user back onto it
      if (params.get('popout') !== 'true') {
        params.delete('thread');
        const nextQuery = params.toString();
        const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', nextUrl);
      }
    }
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'open-thread' && typeof event.data.threadId === 'string') {
        openAlertThread(event.data.threadId);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, [openAlertThread]);

  // Simulate an incoming email or chat
  const simulateIncomingMessage = useCallback(
    (targetInboxId?: string) => {
      const inbox =
        (targetInboxId ? inboxes.find((i) => i.id === targetInboxId) : null) ||
        projectInboxes[0] ||
        inboxes[0];

      if (!inbox) return;

      const timestamp = new Date().toISOString();
      const randomSeed = Math.floor(Math.random() * 1000);

      const simulationPool = [
        {
          senderName: 'David K. (Enterprise Systems)',
          senderAddress: 'david.k@enterprise-cloud.net',
          subject: `Invoice & Service Level Confirmation #${randomSeed}`,
          body: `Hi there,\n\nWe received the updated SLA terms for our enterprise account. Could you please send over the countersigned statement of work so we can process payment before the end of the quarter?\n\nDelivered to your ${inbox.role} desk (${inbox.email}).\n\nThanks,\nDavid`,
          tag: 'Contract',
        },
        {
          senderName: 'Clara Chen (Product QA)',
          senderAddress: 'clara.c@techlead.io',
          subject: `Feedback on staging integration branch [${inbox.channel.toUpperCase()}]`,
          body: `Hello,\n\nI just finished testing the webhook listener for ${inbox.name}. Everything returned HTTP 200 with sub-50ms latency. Great job on the patch!\n\nBest,\nClara`,
          tag: 'Deployment',
        },
        {
          senderName: 'Alex Morgan',
          senderAddress: 'alex.m@clientconnect.org',
          subject: `Quick sync question regarding project timeline`,
          body: `Hey,\n\nAre you available for a 10-minute briefing tomorrow afternoon regarding next milestone deliverables? Let me know what time works best.\n\nWarm regards,\nAlex`,
          tag: 'Meeting',
        },
      ];

      const chosen = simulationPool[Math.floor(Math.random() * simulationPool.length)];
      const newThreadId = `sim-thread-${Date.now()}`;

      const newMsg: Message = {
        id: `sim-msg-${Date.now()}`,
        threadId: newThreadId,
        inboxId: inbox.id,
        projectId: inbox.projectId,
        channel: inbox.channel,
        inboxRole: inbox.role,
        from: {
          name: chosen.senderName,
          address: chosen.senderAddress,
          avatar: chosen.senderName.slice(0, 2).toUpperCase(),
        },
        to: [{ name: inbox.name, address: inbox.email }],
        subject: chosen.subject,
        bodyText: chosen.body,
        timestamp,
        isOutgoing: false,
      };

      const newThread: Thread = {
        id: newThreadId,
        projectId: inbox.projectId,
        inboxId: inbox.id,
        channel: inbox.channel,
        inboxRole: inbox.role,
        subject: chosen.subject,
        snippet: chosen.body.replace(/\n/g, ' ').slice(0, 95) + '...',
        participants: [
          {
            name: chosen.senderName,
            address: chosen.senderAddress,
            avatar: chosen.senderName.slice(0, 2).toUpperCase(),
          },
          { name: inbox.name, address: inbox.email },
        ],
        lastMessageTimestamp: timestamp,
        messageCount: 1,
        isRead: false,
        isStarred: false,
        isArchived: false,
        tags: [chosen.tag, inbox.channel.toUpperCase()],
        messages: [newMsg],
      };

      setThreads((prev) => [newThread, ...prev]);
      setSelectedProjectId(inbox.projectId);
      setSelectedThreadId(newThreadId);
    },
    [inboxes, projectInboxes]
  );

  // Ingest batch imported threads and messages with immediate state update and D1 persistence
  const importBatchThreads = useCallback(
    async (
      newThreads: Thread[],
      onBatchProgress?: (saved: number, total: number) => void
    ): Promise<{ success: boolean; error?: string }> => {
      if (!newThreads || newThreads.length === 0) {
        return { success: true };
      }

      // Show each batch only after the server confirms it was saved. A refresh
      // must never make an unsaved import appear to have vanished.
      const BATCH_SIZE = 20;
      let saved = 0;
      const total = newThreads.length;

      try {
        for (let i = 0; i < total; i += BATCH_SIZE) {
          const chunk = newThreads.slice(i, i + BATCH_SIZE);
          const response = await fetch('/api/import/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ threads: chunk }),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || !result.success) throw new Error(result.error || 'Could not save imported mail.');
          mailGenerationRef.current += 1;
          setThreads((prev) => mergeThreadLists(prev, chunk));

          saved += chunk.length;
          if (onBatchProgress) {
            onBatchProgress(Math.min(saved, total), total);
          }
        }
        return { success: true };
      } catch (err: any) {
        console.warn('Batch import persistence error:', err);
        return { success: false, error: err?.message || 'Failed to save batch to database' };
      }
    },
    []
  );

  const rememberScheduled = useCallback((items: ScheduledMail[]) => {
    setScheduledMail(items);
  }, []);

  const scheduleReply = useCallback((item: ScheduledReply & { sendAt: string }) => {
    const preview = (item.text || 'Scheduled reply').replace(/\s+/g, ' ').trim().slice(0, 90);
    const entry: ScheduledMail = {
      id: `sched-${Date.now()}`,
      sendAt: item.sendAt,
      kind: 'reply',
      subject: item.subject || 'Reply',
      preview,
      toLabel: (item.to || []).join(', ') || 'Reply',
      reply: item,
    };
    const saved = enqueueScheduled(entry);
    if (!saved.ok) return saved;
    rememberScheduled(saved.items);
    // Also persist to D1 so Cloudflare Cron delivers it even if the browser is closed
    fetch('/api/scheduled', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    }).catch(() => {});
    return { ok: true };
  }, [rememberScheduled]);

  const scheduleNewMessage = useCallback((item: ScheduledNewMessage & { sendAt: string }) => {
    const preview = (item.body || 'Scheduled message').replace(/\s+/g, ' ').trim().slice(0, 90);
    const entry: ScheduledMail = {
      id: `sched-${Date.now()}`,
      sendAt: item.sendAt,
      kind: 'new',
      subject: item.subject || '(No subject)',
      preview,
      toLabel: item.toName || item.toAddress,
      message: item,
    };
    const saved = enqueueScheduled(entry);
    if (!saved.ok) return saved;
    rememberScheduled(saved.items);
    fetch('/api/scheduled', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    }).catch(() => {});
    return { ok: true };
  }, [rememberScheduled]);

  const cancelScheduled = useCallback((id: string) => {
    const next = loadScheduledMail().filter((item) => item.id !== id);
    saveScheduledMail(next);
    setScheduledMail(next);
    fetch(`/api/scheduled/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }, []);

  const deliverScheduled = useCallback(async (item: ScheduledMail) => {
    if (item.kind === 'reply' && item.reply) {
      const { threadId, ...payload } = item.reply;
      return sendReply(threadId, { ...payload, immediate: true });
    }
    if (item.message) {
      return sendNewMessage({ ...item.message, channel: item.message.channel as ChannelType, immediate: true });
    }
    return { success: false, error: 'Scheduled message is missing.' };
  }, [sendReply, sendNewMessage]);

  const sendScheduledNow = useCallback(async (id: string) => {
    const item = loadScheduledMail().find((entry) => entry.id === id);
    if (!item) return { success: false, error: 'That scheduled message is no longer here.' };
    const result = await deliverScheduled(item);
    if (result.success) {
      cancelScheduled(id);
      return { success: true };
    }
    const next = loadScheduledMail().map((entry) => (
      entry.id === id ? { ...entry, error: result.error || 'Could not send', attemptAt: new Date().toISOString() } : entry
    ));
    saveScheduledMail(next);
    setScheduledMail(next);
    return { success: false, error: result.error || 'Could not send' };
  }, [deliverScheduled, cancelScheduled]);

  useEffect(() => {
    let cancelled = false;
    const runFlush = async () => {
      if (scheduledFlushRef.current) return;
      const due = dueScheduled(loadScheduledMail());
      if (!due.length) return;
      scheduledFlushRef.current = true;
      try {
        for (const item of due) {
          if (cancelled) return;
          // Re-check storage right before sending in case another tab already sent or cancelled it
          const current = loadScheduledMail().find((entry) => entry.id === item.id);
          if (!current) continue;
          const nextAttempts = (current.attempts ?? 0) + 1;
          const attempted = loadScheduledMail().map((entry) =>
            entry.id === item.id
              ? { ...entry, attemptAt: new Date().toISOString(), attempts: nextAttempts }
              : entry
          );
          saveScheduledMail(attempted);
          setScheduledMail(attempted);
          const result = await deliverScheduled(current);
          if (cancelled) return;
          if (result.success) {
            const next = loadScheduledMail().filter((entry) => entry.id !== item.id);
            saveScheduledMail(next);
            setScheduledMail(next);
          } else {
            const next = loadScheduledMail().map((entry) =>
              entry.id === item.id ? { ...entry, error: result.error || 'Could not send' } : entry
            );
            saveScheduledMail(next);
            setScheduledMail(next);
            setSyncError(
              nextAttempts >= 5
                ? `Scheduled email "${current.subject}" failed after 5 attempts: ${result.error || 'Could not send'}`
                : result.error || 'A scheduled email could not be sent. It will try again.'
            );
          }
        }
      } finally {
        scheduledFlushRef.current = false;
      }
    };
    const flush = () => {
      const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : null;
      if (locks && typeof locks.request === 'function') {
        void locks.request('projectinbox_scheduled_flush', { ifAvailable: true }, async (lock: unknown) => {
          if (!lock) return;
          await runFlush();
        });
      } else {
        void runFlush();
      }
    };
    flush();
    const timer = window.setInterval(flush, 20000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') flush();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SCHEDULED_STORAGE_KEY) {
        setScheduledMail(loadScheduledMail());
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('storage', onStorage);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('storage', onStorage);
    };
  }, [deliverScheduled]);

  const contextValue = useMemo<InboxContextType>(
    () => ({
      projects,
      inboxes: inboxesWithUnread,
      threads,
      selectedProjectId,
      selectedInboxId,
      selectedRole,
      selectedThreadId,
      viewFilter,
      searchQuery,
      isSyncing,
      isLoadingMail: !isLoaded,
      lastSyncTime,
      syncError,
      googleUser,
      isGoogleConnected,
      isGoogleConnecting,
      connectGoogleAccount,
      disconnectGoogleAccount,
      zohoWebhookUrl,
      setSelectedProjectId: handleSelectProject,
      setSelectedInboxId,
      selectMailbox,
      setSelectedRole,
      setSelectedThreadId,
      setViewFilter,
      activeStream,
      setActiveStream,
      setThreadStream,
      streamCounts,
      setSearchQuery,
      markThreadRead,
      markThreadsRead,
      toggleStar,
      starThreads,
      toggleArchive,
      archiveThreads,
      deleteThread,
      deleteThreads,
      emptyTrash,
      restoreThread,
      restoreThreads,
      selectionMode,
      selectedThreadIds,
      setSelectionMode,
      toggleThreadSelection,
      replaceThreadSelection,
      clearThreadSelection,
      sendReply,
      sendNewMessage,
      scheduledMail,
      scheduleReply,
      scheduleNewMessage,
      cancelScheduled,
      sendScheduledNow,
      addProject,
      updateProject,
      deleteProject,
      editingProject,
      setEditingProject,
      editingInbox,
      setEditingInbox,
      updateThread,
      moveThreadToProject,
      moveThreadsToProject,
      reviewThreadSpam,
      triageThread,
      addInbox,
      updateInbox,
      removeInbox,
      syncAllInboxes,
      repairInbox,
      simulateIncomingMessage,
      snoozeThread,
      snoozeThreadUntil,
      unsnoozeThread,
      getThreadSnoozeUntil,
      canSendFromInbox,
      gmailSendAs,
      canSendAsInbox,
      refreshGmailSendAs,
      requestReply,
      replyRequest,
      replyFocusToken,
      replyTargetMessage,
      forwardPrefill,
      startForward,
      clearForwardPrefill,
      composePrefill,
      openComposeToContact,
      clearComposePrefill,
      contacts,
      followUps,
      addFollowUpItems,
      toggleFollowUpItem,
      notificationsEnabled,
      phoneAlertsOn,
      notificationHint,
      enableNotifications,
      retryBackgroundAlerts,
      disableNotifications,
      hasSampleData,
      removeSampleWorkspaces,
      importBatchThreads,
      logout: handleLogout,
      activeProject,
      activeThread,
      projectInboxes: visibleProjectInboxes,
      filteredThreads,
      totalUnreadCount,
      selectAdjacentThread,
      unifiedThreads,
      undoToast,
      undoLastAction,
    }),
    [
      projects,
      inboxesWithUnread,
      threads,
      selectedProjectId,
      selectedInboxId,
      selectedRole,
      selectedThreadId,
      viewFilter,
      searchQuery,
      isSyncing,
      isLoaded,
      lastSyncTime,
      syncError,
      googleUser,
      isGoogleConnected,
      isGoogleConnecting,
      connectGoogleAccount,
      disconnectGoogleAccount,
      zohoWebhookUrl,
      handleSelectProject,
      selectMailbox,
      setSelectedThreadId,
      activeStream,
      setThreadStream,
      streamCounts,
      setSearchQuery,
      markThreadRead,
      markThreadsRead,
      toggleStar,
      starThreads,
      toggleArchive,
      archiveThreads,
      deleteThread,
      deleteThreads,
      emptyTrash,
      restoreThread,
      restoreThreads,
      selectionMode,
      selectedThreadIds,
      setSelectionMode,
      toggleThreadSelection,
      replaceThreadSelection,
      clearThreadSelection,
      sendReply,
      sendNewMessage,
      scheduledMail,
      scheduleReply,
      scheduleNewMessage,
      cancelScheduled,
      sendScheduledNow,
      addProject,
      updateProject,
      deleteProject,
      editingProject,
      editingInbox,
      updateThread,
      moveThreadToProject,
      moveThreadsToProject,
      reviewThreadSpam,
      triageThread,
      addInbox,
      updateInbox,
      removeInbox,
      syncAllInboxes,
      repairInbox,
      simulateIncomingMessage,
      snoozeThread,
      snoozeThreadUntil,
      unsnoozeThread,
      getThreadSnoozeUntil,
      canSendFromInbox,
      gmailSendAs,
      canSendAsInbox,
      refreshGmailSendAs,
      requestReply,
      replyRequest,
      replyFocusToken,
      replyTargetMessage,
      forwardPrefill,
      startForward,
      clearForwardPrefill,
      composePrefill,
      openComposeToContact,
      clearComposePrefill,
      contacts,
      followUps,
      addFollowUpItems,
      toggleFollowUpItem,
      notificationsEnabled,
      phoneAlertsOn,
      notificationHint,
      enableNotifications,
      retryBackgroundAlerts,
      disableNotifications,
      hasSampleData,
      removeSampleWorkspaces,
      importBatchThreads,
      activeProject,
      activeThread,
      visibleProjectInboxes,
      filteredThreads,
      totalUnreadCount,
      selectAdjacentThread,
      unifiedThreads,
      undoToast,
      undoLastAction,
    ]
  );

  return (
    <InboxContext.Provider value={contextValue}>
      {children}
    </InboxContext.Provider>
  );
};

export const useInbox = () => {
  const context = useContext(InboxContext);
  if (!context) {
    throw new Error('useInbox must be used within an InboxProvider');
  }
  return context;
};
