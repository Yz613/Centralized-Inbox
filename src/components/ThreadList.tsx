import React, { useEffect, useRef, useState } from 'react';
import { useInbox } from '../context/InboxContext';
import { ChannelBadge } from './ChannelBadge';
import {
  Star,
  Paperclip,
  Clock,
  Inbox as InboxIcon,
  FolderPlus,
  FolderInput,
  Archive,
  Mail,
  MailOpen,
  Trash2,
  RotateCcw,
  Square,
  CheckSquare,
  Check,
  Loader2,
} from 'lucide-react';
import { SpamBadge } from './SpamReview';
import { ProjectMoveMenu } from './ProjectMoveMenu';
import { getSpamStatus } from '../utils/spam';
import { isThreadTrashed } from '../utils/trash';
import { getSnoozeUntil, snoozeTonightIso } from '../utils/operatorPrefs';
import { formatScheduleLabel } from '../utils/scheduledMail';
import { useIsMobile } from '../utils/useIsMobile';
import { computeVirtualWindow } from '../utils/virtualWindow';

// Keep gesture state per row so scrolling and tapping other conversations stay independent.
const SwipeToDelete: React.FC<{
  children: React.ReactNode;
  disabled: boolean;
  onDelete: () => void;
}> = ({ children, disabled, onDelete }) => {
  const [offset, setOffset] = React.useState(0);
  const gesture = useRef<{ x: number; y: number; dx: number; axis: 'x' | 'y' | null } | null>(null);
  const suppressClick = useRef(false);
  const reset = () => {
    gesture.current = null;
    setOffset(0);
  };

  return (
    <div className="relative overflow-hidden" style={{ touchAction: 'pan-y pinch-zoom' }}
      onTouchStart={(e) => {
        suppressClick.current = false;
        if (disabled || e.touches.length !== 1 || (e.target as HTMLElement).closest('button, a, input')) {
          reset();
          return;
        }
        const touch = e.touches[0];
        gesture.current = { x: touch.clientX, y: touch.clientY, dx: 0, axis: null };
      }}
      onTouchMove={(e) => {
        const g = gesture.current;
        if (!g) return;
        if (disabled || e.touches.length !== 1) { reset(); return; }
        const dx = e.touches[0].clientX - g.x;
        const dy = e.touches[0].clientY - g.y;
        if (!g.axis && Math.max(Math.abs(dx), Math.abs(dy)) > 10) {
          g.axis = Math.abs(dx) > Math.abs(dy) * 1.5 ? 'x' : 'y';
        }
        if (g.axis !== 'x') return;
        suppressClick.current = true;
        g.dx = Math.min(0, dx);
        setOffset(Math.max(-160, g.dx));
      }}
      onTouchEnd={() => {
        const g = gesture.current;
        const shouldDelete = !disabled && g?.axis === 'x' && g.dx <= -96;
        reset();
        if (shouldDelete) onDelete();
      }}
      onTouchCancel={reset}
      onClickCapture={(e) => {
        if (suppressClick.current) {
          e.preventDefault();
          e.stopPropagation();
          suppressClick.current = false;
        }
      }}
    >
      <div aria-hidden="true" className={`absolute inset-0 flex items-center justify-end gap-2 pr-5 text-white ${offset <= -96 ? 'bg-red-700' : 'bg-red-500'}`}>
        <Trash2 className="w-5 h-5" />
        <span className="text-sm font-semibold">Delete</span>
      </div>
      <div className="relative motion-reduce:transition-none" style={{ transform: `translateX(${offset}px)` }}>
        {children}
      </div>
    </div>
  );
};

function getThreadSenderDisplay(
  thread: any,
  userEmails: Set<string>,
  isSentView: boolean
): { senders: string; count: number; avatarLabel: string } {
  const msgs = thread.messages || [];

  if (isSentView) {
    const recipients: string[] = [];
    msgs.forEach((m: any) => {
      (m.to || []).forEach((t: any) => {
        const name = t.name?.trim() || t.address?.split('@')[0] || '';
        if (name && !recipients.includes(name)) recipients.push(name);
      });
    });
    const label = recipients.length > 0 ? `To: ${recipients.slice(0, 2).join(', ')}${recipients.length > 2 ? '...' : ''}` : 'To: (Draft)';
    return {
      senders: label,
      count: thread.messageCount || msgs.length || 1,
      avatarLabel: recipients[0] || 'D',
    };
  }

  if (msgs.length === 0) {
    const p = thread.participants?.[0];
    const name = p?.name?.trim() || p?.address || 'Unknown';
    return {
      senders: name,
      count: thread.messageCount || 1,
      avatarLabel: name,
    };
  }

  // Gather distinct consecutive senders
  const names: string[] = [];
  msgs.forEach((m: any) => {
    let displayName = '';
    const addr = m.from?.address?.toLowerCase() || '';
    if (m.isOutgoing || userEmails.has(addr)) {
      displayName = 'me';
    } else {
      const rawName = m.from?.name?.trim();
      if (rawName && !rawName.includes('@')) {
        displayName = rawName.split(/\s+/)[0]; // First name like Gmail
      } else if (addr) {
        displayName = addr.split('@')[0];
      } else {
        displayName = 'Unknown';
      }
    }

    if (names.length === 0 || names[names.length - 1] !== displayName) {
      names.push(displayName);
    }
  });

  if (names.length === 0) {
    const p = thread.participants?.[0];
    const name = p?.name?.trim() || p?.address || 'Unknown';
    names.push(name);
  }

  let sendersText = '';
  if (names.length <= 3) {
    sendersText = names.join(', ');
  } else {
    sendersText = `${names[0]}, .. ${names[names.length - 1]}`;
  }

  const primaryInbound = [...msgs].reverse().find((m: any) => !m.isOutgoing);
  const avatarLabel =
    primaryInbound?.from?.name ||
    primaryInbound?.from?.address ||
    thread.participants?.[0]?.name ||
    thread.participants?.[0]?.address ||
    'U';

  return {
    senders: sendersText,
    count: Math.max(thread.messageCount || 1, msgs.length),
    avatarLabel,
  };
}

const ROWS_PER_PAGE = 100;

interface ThreadListProps {
  onOpenNewProject?: () => void;
  readingPaneMode?: 'none' | 'split';
}

export const ThreadList: React.FC<ThreadListProps> = ({
  onOpenNewProject,
  readingPaneMode = 'none',
}) => {
  const {
    projects,
    filteredThreads,
    selectedThreadId,
    setSelectedThreadId,
    toggleStar,
    toggleArchive,
    markThreadRead,
    deleteThread,
    restoreThread,
    moveThreadToProject,
    snoozeThreadUntil,
    inboxes,
    activeProject,
    selectedProjectId,
    selectedInboxId,
    selectionMode,
    selectedThreadIds,
    toggleThreadSelection,
    replaceThreadSelection,
    viewFilter,
    activeStream,
    reviewThreadSpam,
    scheduledMail,
    cancelScheduled,
    sendScheduledNow,
    searchQuery,
    isLoadingMail,
  } = useInbox();

  const isMobile = useIsMobile();
  const lastCheckedIndex = useRef<number | null>(null);
  const [openMoveThreadId, setOpenMoveThreadId] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(720);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 720);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (scrollContainerRef.current) setViewportHeight(scrollContainerRef.current.clientHeight || 720);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [filteredThreads.length]);

  useEffect(() => {
    setScrollTop(0);
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  }, [viewFilter, activeStream, selectedProjectId, selectedInboxId, searchQuery]);

  const useVirtual = filteredThreads.length > 80;
  const estimatedRowHeight = isMobile ? 96 : readingPaneMode === 'split' ? 88 : 44;
  const virtualWindow = useVirtual
    ? computeVirtualWindow({
        totalCount: filteredThreads.length,
        itemHeight: estimatedRowHeight,
        scrollTop,
        viewportHeight,
        overscan: 10,
      })
    : { startIndex: 0, endIndex: filteredThreads.length, topPadding: 0, bottomPadding: 0 };
  const visibleSlice = filteredThreads.slice(virtualWindow.startIndex, virtualWindow.endIndex);

  // ALL HOOKS MUST BE DECLARED UNCONDITIONALLY BEFORE ANY EARLY RETURNS
  const userInboxEmails = React.useMemo(
    () => new Set(inboxes.map((i) => (i?.email || '').toLowerCase()).filter(Boolean)),
    [inboxes]
  );

  const formatGmailDate = (timestamp: string) => {
    try {
      const now = new Date();
      const date = new Date(timestamp);
      const isToday = now.toDateString() === date.toDateString();
      if (isToday) {
        return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      }
      const isThisYear = now.getFullYear() === date.getFullYear();
      if (isThisYear) {
        return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
      }
      return date.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' });
    } catch {
      return '';
    }
  };

  const projectsMap = React.useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const inboxesMap = React.useMemo(() => new Map(inboxes.map((i) => [i.id, i])), [inboxes]);
  const selectedIdSet = React.useMemo(() => new Set(selectedThreadIds), [selectedThreadIds]);
  const getInboxInfo = (inboxId: string) => inboxesMap.get(inboxId);

  const getAvatarBg = (name: string) => {
    const colors = [
      'bg-red-600',
      'bg-blue-600',
      'bg-emerald-600',
      'bg-amber-600',
      'bg-purple-600',
      'bg-indigo-600',
      'bg-pink-600',
      'bg-teal-600',
    ];
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    return colors[Math.abs(hash) % colors.length];
  };

  const handleRowClick = (
    e: React.MouseEvent,
    threadId: string,
    idx: number,
    isRead: boolean
  ) => {
    // Cmd / Ctrl click toggles selection
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      toggleThreadSelection(threadId);
      lastCheckedIndex.current = idx;
      return;
    }
    // Shift click selects range
    if (e.shiftKey && lastCheckedIndex.current !== null) {
      e.preventDefault();
      const start = Math.min(lastCheckedIndex.current, idx);
      const end = Math.max(lastCheckedIndex.current, idx);
      const rangeIds = filteredThreads.slice(start, end + 1).map((item) => item.id);
      const next = new Set(selectedThreadIds);
      rangeIds.forEach((id) => next.add(id));
      replaceThreadSelection(Array.from(next));
      lastCheckedIndex.current = idx;
      return;
    }
    // If in multi-select mode, clicking a row toggles its selection
    if (selectionMode && selectedThreadIds.length > 0) {
      toggleThreadSelection(threadId);
      lastCheckedIndex.current = idx;
      return;
    }
    setSelectedThreadId(threadId);
    lastCheckedIndex.current = idx;
    if (!isRead) {
      markThreadRead(threadId, true);
    }
  };

  const handleCheckboxClick = (e: React.MouseEvent, threadId: string, idx: number) => {
    e.stopPropagation();
    if (e.shiftKey && lastCheckedIndex.current !== null) {
      const start = Math.min(lastCheckedIndex.current, idx);
      const end = Math.max(lastCheckedIndex.current, idx);
      const rangeIds = filteredThreads.slice(start, end + 1).map((item) => item.id);
      const next = new Set(selectedThreadIds);
      rangeIds.forEach((id) => next.add(id));
      replaceThreadSelection(Array.from(next));
    } else {
      toggleThreadSelection(threadId);
    }
    lastCheckedIndex.current = idx;
  };

  if (viewFilter === 'scheduled') {
    return (
      <div className="flex-1 overflow-y-auto bg-white">
        {scheduledMail.length === 0 ? (
          <div className="flex flex-col items-center justify-center p-8 text-center">
            <Clock className="w-7 h-7 text-slate-400 mb-3" />
            <h3 className="text-sm font-bold text-[#1f1f1f]">Nothing scheduled</h3>
            <p className="text-xs text-slate-600 max-w-xs mt-1">Use the arrow on Send to pick a time. The message goes out when this inbox is open.</p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {scheduledMail.map((item) => (
              <li key={item.id} className="px-4 py-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-[#1f1f1f] truncate">{item.subject || '(No subject)'}</p>
                  <p className="text-xs text-slate-600 truncate">To: {item.toLabel}</p>
                  <p className="text-xs text-[#0b57d0] font-medium mt-0.5">
                    {formatScheduleLabel(new Date(item.sendAt))}
                  </p>
                  {item.error && <p className="text-xs text-red-700 mt-1">{item.error}</p>}
                  {item.preview && <p className="text-xs text-slate-500 mt-1 line-clamp-2">{item.preview}</p>}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    className="px-2.5 py-1 rounded-full text-xs font-semibold text-[#0b57d0] hover:bg-[#e8f0fe]"
                    onClick={() => void sendScheduledNow(item.id)}
                  >
                    Send now
                  </button>
                  <button
                    type="button"
                    className="px-2.5 py-1 rounded-full text-xs font-semibold text-slate-600 hover:bg-slate-100"
                    onClick={() => cancelScheduled(item.id)}
                  >
                    Cancel
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  if (isLoadingMail && filteredThreads.length === 0) {
    return (
      <div role="status" className="flex-1 flex items-center justify-center gap-2 p-8 text-sm text-slate-600 bg-white">
        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
        Loading your mail…
      </div>
    );
  }

  if (projects.length === 0 && filteredThreads.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3 bg-white">
        <div className="w-14 h-14 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center mb-1 shadow-xs">
          <FolderPlus className="w-7 h-7" />
        </div>
        <div>
          <h3 className="text-sm font-bold text-[#1f1f1f]">
            No Projects Created Yet
          </h3>
          <p className="text-xs text-slate-600 max-w-xs mt-1 leading-relaxed">
            Create a project workspace to connect and organize your Zoho, Gmail, and client communication channels.
          </p>
        </div>
        {onOpenNewProject && (
          <button
            type="button"
            onClick={onOpenNewProject}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shadow-xs"
          >
            <FolderPlus className="w-4 h-4" />
            <span>Create New Project</span>
          </button>
        )}
      </div>
    );
  }

  if (filteredThreads.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-white">
        <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-500 mb-3 shadow-xs">
          <InboxIcon className="w-7 h-7" />
        </div>
        <h3 className="text-sm font-bold text-[#1f1f1f] mb-1">
          {viewFilter === 'spam'
            ? 'Spam is empty'
            : viewFilter === 'trash'
            ? 'Trash is empty'
            : viewFilter === 'unread'
            ? 'No unread messages'
            : viewFilter === 'all' && activeStream === 'paper_trail'
            ? 'No reports'
            : 'Your inbox is clean'}
        </h3>
        <p className="text-xs text-slate-600 max-w-xs leading-relaxed">
          {viewFilter === 'spam'
            ? 'Messages your provider flags, or that you mark as spam, show up here.'
            : viewFilter === 'trash'
            ? 'Deleted conversations stay here so you can restore them to your inbox or delete them forever.'
            : viewFilter === 'unread'
            ? "You're all caught up! There are no unread emails in your inbox."
            : viewFilter === 'all' && activeStream === 'paper_trail'
            ? 'DMARC reports, receipts, and automated alerts stay here instead of your inbox.'
            : selectedInboxId !== 'all'
            ? `Nothing in ${inboxes.find((i) => i.id === selectedInboxId)?.email || 'this mailbox'} matches the current filter.`
            : activeProject
            ? `All inboxes for "${activeProject.name}" are caught up.`
            : 'No messages match your selected search or filter.'}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={scrollContainerRef}
      onScroll={useVirtual ? (e) => setScrollTop(e.currentTarget.scrollTop) : undefined}
      className="flex-1 overflow-y-auto divide-y divide-slate-100 bg-white"
    >
      {virtualWindow.topPadding > 0 && (
        <div style={{ height: `${virtualWindow.topPadding}px` }} aria-hidden="true" />
      )}
      {visibleSlice.map((thread, localIdx) => {
        const idx = virtualWindow.startIndex + localIdx;
        const isSelected = thread.id === selectedThreadId;
        const isChecked = selectedIdSet.has(thread.id);
        const targetInbox = getInboxInfo(thread.inboxId);
        const hasAttachments = thread.messages.some(
          (m) => m.attachments && m.attachments.length > 0
        );
        const snoozeUntil = getSnoozeUntil(thread.id);
        const isSentView = viewFilter === 'sent';
        const senderInfo = getThreadSenderDisplay(thread, userInboxEmails, isSentView);
        const participantLabel = senderInfo.senders;
        const project = projectsMap.get(thread.projectId);
        const avatarInitial = (senderInfo.avatarLabel || 'U').replace(/^To:\s*/i, '').trim().charAt(0).toUpperCase() || 'U';

        const renderMobileRow = () => (
          <div
            key={thread.id}
            onClick={(e) => handleRowClick(e, thread.id, idx, thread.isRead)}
            className={`flex items-start gap-3 px-3 py-3 cursor-pointer transition-colors active:bg-slate-100 border-b border-slate-100 ${
              isChecked
                ? 'bg-[#c2e7ff]'
                : isSelected
                ? 'bg-[#eaf1fb]'
                : !thread.isRead
                ? 'bg-white'
                : 'bg-[#f8fafd]'
            }`}
          >
            {/* Left: Tap-to-select Avatar */}
            <div className="relative shrink-0 mt-0.5">
              <button
                type="button"
                onClick={(e) => handleCheckboxClick(e, thread.id, idx)}
                className="block cursor-pointer transition active:scale-95"
                title={isChecked ? 'Deselect conversation' : 'Select conversation'}
              >
                {isChecked ? (
                  <div className="w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center font-bold shadow-xs">
                    <Check className="w-5 h-5 stroke-[2.5]" />
                  </div>
                ) : (
                  <div
                    className={`w-10 h-10 rounded-full ${getAvatarBg(participantLabel || '')} text-white flex items-center justify-center font-bold text-sm shadow-xs`}
                  >
                    {avatarInitial}
                  </div>
                )}
              </button>
              {targetInbox && (
                <span
                  className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white shadow-2xs"
                  style={{ backgroundColor: targetInbox.badgeColor || '#475569' }}
                  title={`${targetInbox.email} (${targetInbox.channel.toUpperCase()})`}
                />
              )}
            </div>

            {/* Middle & Right: Content */}
            <div className="flex-1 min-w-0">
              {/* Line 1: Sender Name & Date */}
              <div className="flex items-baseline justify-between gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  {!thread.isRead && (
                    <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0" />
                  )}
                  <span
                    className={`text-[14px] truncate ${
                      !thread.isRead
                        ? 'font-bold text-[#1f1f1f]'
                        : 'font-semibold text-slate-800'
                    }`}
                  >
                    {participantLabel}
                  </span>
                  {thread.messageCount > 1 && (
                    <span className="text-xs text-slate-500 font-semibold shrink-0">
                      ({thread.messageCount})
                    </span>
                  )}
                </div>
                <span
                  className={`text-[11px] shrink-0 whitespace-nowrap ${
                    !thread.isRead ? 'font-bold text-blue-700' : 'text-slate-500 font-medium'
                  }`}
                >
                  {formatGmailDate(thread.lastMessageTimestamp)}
                </span>
              </div>

              {/* Line 2: Subject */}
              <div
                className={`text-[13px] leading-snug truncate mt-0.5 ${
                  !thread.isRead ? 'font-bold text-[#1f1f1f]' : 'font-normal text-slate-700'
                }`}
              >
                {thread.subject || '(No Subject)'}
              </div>

              {/* Line 3: Snippet Preview + Badges + Star */}
              <div className="flex items-center justify-between gap-2 mt-0.5 min-w-0">
                <p className="text-xs text-[#5f6368] truncate flex-1 leading-normal font-normal">
                  {thread.snippet || 'No message preview'}
                </p>

                <div className="flex items-center gap-1.5 shrink-0">
                  {hasAttachments && (
                    <Paperclip className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                  {snoozeUntil && (
                    <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  )}
                  {project && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold shrink-0 border"
                      style={{
                        backgroundColor: `${project.color}15`,
                        borderColor: `${project.color}35`,
                        color: project.color,
                      }}
                      title={`Project: ${project.name}`}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: project.color }}
                      />
                      <span className="max-w-[70px] truncate">{project.name}</span>
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleStar(thread.id);
                    }}
                    className="p-1 hover:text-amber-500 transition cursor-pointer shrink-0 ml-0.5"
                    title={thread.isStarred ? 'Starred' : 'Not starred'}
                  >
                    <Star
                      className={`w-4 h-4 ${
                        thread.isStarred
                          ? 'fill-amber-400 text-amber-500'
                          : 'text-slate-300 hover:text-amber-500'
                      }`}
                    />
                  </button>
                </div>
              </div>

              {/* Mobile Trash actions */}
              {viewFilter === 'trash' && (
                <div className="flex items-center gap-1.5 mt-1.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => restoreThread(thread.id)}
                    className="px-2.5 py-0.5 rounded-full bg-blue-600 text-white text-[10px] font-bold inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restore</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteThread(thread.id)}
                    className="px-2.5 py-0.5 rounded-full bg-red-50 text-red-700 text-[10px] font-bold border border-red-200"
                  >
                    Delete forever
                  </button>
                </div>
              )}

              {/* Mobile Spam actions */}
              {viewFilter === 'trash' && (
                <div className="flex items-center gap-1.5 pt-0.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => restoreThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restore</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-red-50 hover:bg-red-100 text-red-700 text-[10px] font-bold border border-red-200 cursor-pointer"
                  >
                    Delete forever
                  </button>
                </div>
              )}
              {viewFilter === 'spam' && (
                <div className="flex items-center gap-1.5 mt-1.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => void reviewThreadSpam(thread.id, 'not_spam').catch(() => {})}
                    className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-bold"
                  >
                    Not spam
                  </button>
                  {!thread.spamReviewedAt && (
                    <button
                      type="button"
                      onClick={() => void reviewThreadSpam(thread.id, 'suspected').catch(() => {})}
                      className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-950 text-[10px] font-bold border border-amber-300"
                    >
                      Spam
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        );

        if (isMobile) {
          return (
            <SwipeToDelete
              key={thread.id}
              disabled={selectionMode || selectedThreadIds.length > 0 || viewFilter === 'trash'}
              onDelete={() => deleteThread(thread.id)}
            >
              {renderMobileRow()}
            </SwipeToDelete>
          );
        }

        // A. Compact Multi-Line Card for Split Pane Mode (Never crushed, perfectly responsive)
        if (readingPaneMode === 'split') {
          return (
            <div
              key={thread.id}
              onClick={(e) => handleRowClick(e, thread.id, idx, thread.isRead)}
              className={`flex group relative flex-col gap-1 px-3.5 py-2.5 cursor-pointer transition-colors border-b border-slate-100 ${
                  isChecked
                    ? 'bg-[#c2e7ff]'
                    : isSelected
                    ? 'bg-[#eaf1fb]'
                    : !thread.isRead
                    ? 'bg-white hover:bg-slate-100/70'
                    : 'bg-[#f8fafd] hover:bg-slate-100/90'
                }`}
              >
              {/* Row 1: Checkbox, Star, Sender Name, Badges & Date */}
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-1 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={(e) => handleCheckboxClick(e, thread.id, idx)}
                    className={`p-1 rounded-md transition cursor-pointer shrink-0 ${
                      isChecked
                        ? 'text-blue-700 bg-blue-100/70'
                        : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/80'
                    }`}
                    title={isChecked ? 'Deselect conversation' : 'Select conversation'}
                    aria-pressed={isChecked}
                  >
                    {isChecked ? (
                      <CheckSquare className="w-4 h-4 text-blue-700" />
                    ) : (
                      <Square className="w-4 h-4" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleStar(thread.id);
                    }}
                    className="p-1 hover:text-amber-500 rounded-full hover:bg-slate-200/60 transition cursor-pointer shrink-0"
                    title={thread.isStarred ? 'Starred' : 'Not starred'}
                  >
                    <Star
                      className={`w-3.5 h-3.5 ${
                        thread.isStarred
                          ? 'fill-amber-400 text-amber-500'
                          : 'text-slate-400 hover:text-amber-500'
                      }`}
                    />
                  </button>

                  {!thread.isRead && (
                    <span
                      className="w-2 h-2 rounded-full bg-blue-600 shrink-0"
                      title="Unread message"
                    />
                  )}

                  <span
                    className={`text-xs truncate ${
                      !thread.isRead
                        ? 'font-bold text-[#1f1f1f]'
                        : 'font-semibold text-slate-800'
                    }`}
                  >
                    {senderInfo.senders}
                  </span>

                  {senderInfo.count > 1 && (
                    <span className="text-[10px] font-normal text-slate-500 shrink-0 ml-0.5">
                      ({senderInfo.count})
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0 text-[11px] text-slate-500 font-medium">
                  {hasAttachments && (
                    <span title="Has attachment">
                      <Paperclip className="w-3 h-3 text-slate-400" />
                    </span>
                  )}
                  {snoozeUntil && (
                    <span title="Snoozed">
                      <Clock className="w-3 h-3 text-amber-600" />
                    </span>
                  )}
                  <span className={!thread.isRead ? 'font-bold text-[#1f1f1f]' : 'text-slate-500'}>
                    {formatGmailDate(thread.lastMessageTimestamp)}
                  </span>
                </div>
              </div>

              {/* Row 2: Subject */}
              <div
                className={`text-xs leading-snug truncate ${
                  !thread.isRead
                    ? 'font-bold text-[#1f1f1f]'
                    : 'font-semibold text-slate-800'
                }`}
              >
                {thread.subject || '(No Subject)'}
              </div>

              {/* Row 3: Snippet & Labels */}
              <div className="flex items-center justify-between gap-2 min-w-0">
                <p className="text-[11px] text-[#5f6368] truncate flex-1 leading-normal font-normal">
                  {thread.snippet || 'No message preview'}
                </p>

                <div className="flex items-center gap-1 shrink-0">
                  {project && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold tracking-tight shrink-0 border"
                      style={{
                        backgroundColor: `${project.color}15`,
                        borderColor: `${project.color}40`,
                        color: project.color,
                      }}
                      title={`Project: ${project.name}`}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0 shadow-2xs"
                        style={{ backgroundColor: project.color }}
                      />
                      <span className="max-w-[75px] truncate">{project.name}</span>
                    </span>
                  )}

                  {getSpamStatus(thread) && (
                    <div className="shrink-0 scale-90 origin-right">
                      <SpamBadge thread={thread} />
                    </div>
                  )}

                  {thread.decision?.selectedChoices && (
                    <div className="flex items-center gap-1 shrink-0 scale-90 origin-right">
                      {thread.decision.selectedChoices.urgency === 'urgent' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                          Urgent
                        </span>
                      )}
                      {thread.decision.selectedChoices.urgency === 'high' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                          High
                        </span>
                      )}
                      {thread.decision.selectedChoices.needs_reply && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                          Needs reply
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
              {viewFilter === 'trash' && (
                <div className="flex items-center gap-1.5 pt-0.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => restoreThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restore</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-red-50 hover:bg-red-100 text-red-700 text-[10px] font-bold border border-red-200 cursor-pointer"
                  >
                    Delete forever
                  </button>
                </div>
              )}
              {viewFilter === 'spam' && (
                <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => void reviewThreadSpam(thread.id, 'not_spam').catch(() => {})}
                    className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-bold"
                  >
                    Not spam
                  </button>
                  {!thread.spamReviewedAt && (
                    <button
                      type="button"
                      onClick={() => void reviewThreadSpam(thread.id, 'suspected').catch(() => {})}
                      className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-950 text-[10px] font-bold border border-amber-300"
                    >
                      Spam
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        }

        // B. Authentic Full-Width 1-Line Gmail Layout (Used when readingPaneMode === 'none')
        return (
          <div
            key={thread.id}
            onClick={(e) => handleRowClick(e, thread.id, idx, thread.isRead)}
            className={`flex group relative items-center gap-3 px-4 h-11 cursor-pointer transition-colors border-b border-slate-100 ${
                isChecked
                  ? 'bg-[#c2e7ff]'
                  : isSelected
                  ? 'bg-[#eaf1fb]'
                  : !thread.isRead
                ? 'bg-white hover:bg-slate-100/70'
                : 'bg-[#f8fafd] hover:bg-slate-100/90'
            }`}
          >
            {/* 1. Multi-select + Star */}
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={(e) => handleCheckboxClick(e, thread.id, idx)}
                className={`p-1.5 rounded-md transition cursor-pointer ${
                  isChecked
                    ? 'text-blue-700 opacity-100 bg-blue-100/60'
                    : 'text-slate-400 hover:text-slate-700 opacity-70 group-hover:opacity-100 hover:bg-slate-200/70'
                }`}
                title={isChecked ? 'Deselect conversation' : 'Select conversation'}
                aria-pressed={isChecked}
              >
                {isChecked ? (
                  <CheckSquare className="w-4 h-4 text-blue-700" />
                ) : (
                  <Square className="w-4 h-4" />
                )}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleStar(thread.id);
                }}
                className="p-1 hover:text-amber-500 rounded-full hover:bg-slate-200/60 transition cursor-pointer"
                title={thread.isStarred ? 'Starred' : 'Not starred'}
              >
                <Star
                  className={`w-4 h-4 ${
                    thread.isStarred
                      ? 'fill-amber-400 text-amber-500'
                      : 'text-slate-500 hover:text-amber-500'
                  }`}
                />
              </button>
            </div>

            {/* 2. Sender Name & Unread Dot */}
            <div className="flex items-center gap-1.5 w-40 sm:w-48 md:w-56 shrink-0 min-w-0">
              {!thread.isRead && (
                <span
                  className="w-2 h-2 rounded-full bg-blue-600 shrink-0"
                  title="Unread message"
                />
              )}
              <span
                className={`text-xs md:text-[13px] truncate ${
                  !thread.isRead
                    ? 'font-bold text-[#1f1f1f]'
                    : 'font-normal text-[#444746]'
                }`}
              >
                {senderInfo.senders}
              </span>
              {senderInfo.count > 1 && (
                <span className="text-[11px] font-normal text-slate-500 shrink-0 ml-0.5">
                  ({senderInfo.count})
                </span>
              )}
            </div>

            {/* 3. Subject + Snippet preview on continuous line (Authentic Gmail order & colors) */}
            <div className="flex-1 min-w-0 flex items-center gap-2">
              <div className="truncate text-xs md:text-[13px] leading-relaxed flex items-center gap-1.5 min-w-0">
                {/* Project Label Chip (Placed before subject, exactly like Gmail) */}
                {project && (
                  <span
                    className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold tracking-tight shrink-0 border"
                    style={{
                      backgroundColor: `${project.color}18`,
                      borderColor: `${project.color}40`,
                      color: project.color,
                    }}
                    title={`Project: ${project.name}`}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0 shadow-2xs"
                      style={{ backgroundColor: project.color }}
                    />
                    <span>{project.name}</span>
                  </span>
                )}

                <span
                  className={`${
                    !thread.isRead
                      ? 'font-bold text-[#1f1f1f]'
                      : 'font-normal text-[#1f1f1f]'
                  }`}
                >
                  {thread.subject || '(No Subject)'}
                </span>
                <span className="text-[#5f6368] font-normal">
                  {' — '}
                  {thread.snippet || 'No message preview'}
                </span>
              </div>

              {/* Origin Mailbox Badge */}
              <div className="hidden lg:block shrink-0">
                <ChannelBadge
                  channel={thread.channel}
                  role={thread.inboxRole}
                  showRole={false}
                  size="sm"
                />
              </div>

              {getSpamStatus(thread) && (
                <div className="shrink-0 hidden sm:block">
                  <SpamBadge thread={thread} />
                </div>
              )}

              {thread.decision?.selectedChoices && (
                <div className="hidden md:flex items-center gap-1 shrink-0">
                  {thread.decision.selectedChoices.urgency === 'urgent' && (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                      Urgent
                    </span>
                  )}
                  {thread.decision.selectedChoices.urgency === 'high' && (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                      High
                    </span>
                  )}
                  {thread.decision.selectedChoices.needs_reply && (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                      Needs reply
                    </span>
                  )}
                  {thread.decision.selectedChoices.category && !['other', 'customer'].includes(thread.decision.selectedChoices.category) && (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300 capitalize">
                      {thread.decision.selectedChoices.category}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* 4. Right: Attachment icon, Date & Hover Action Bar */}
            <div className="flex items-center gap-2 shrink-0">
              {hasAttachments && (
                <span title="Has attachment">
                  <Paperclip className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                </span>
              )}
              {snoozeUntil && (
                <span title="Snoozed">
                  <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                </span>
              )}

              {/* Timestamp (high contrast) */}
              <span
                className={`text-xs font-semibold ${
                  openMoveThreadId === thread.id ? 'hidden' : 'group-hover:hidden'
                } transition-all shrink-0 ${
                  !thread.isRead
                    ? 'text-[#1f1f1f] font-bold'
                    : 'text-[#202124]'
                }`}
              >
                {formatGmailDate(thread.lastMessageTimestamp)}
              </span>

              {/* Gmail Hover Quick Actions Toolbar */}
              <div
                className={`${
                  openMoveThreadId === thread.id ? 'flex' : 'hidden group-hover:flex'
                } items-center gap-0.5 animate-in fade-in duration-75`}
              >
                {viewFilter === 'trash' && (
                <div className="flex items-center gap-1.5 pt-0.5" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => restoreThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restore</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteThread(thread.id)}
                    className="px-2 py-0.5 rounded-full bg-red-50 hover:bg-red-100 text-red-700 text-[10px] font-bold border border-red-200 cursor-pointer"
                  >
                    Delete forever
                  </button>
                </div>
              )}
              {viewFilter === 'spam' && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void reviewThreadSpam(thread.id, 'not_spam').catch(() => {});
                      }}
                      className="px-2 py-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold"
                    >
                      Not spam
                    </button>
                    {!thread.spamReviewedAt && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void reviewThreadSpam(thread.id, 'suspected').catch(() => {});
                        }}
                        className="px-2 py-1 rounded-full bg-amber-100 text-amber-950 text-[10px] font-bold"
                      >
                        Spam
                      </button>
                    )}
                  </>
                )}
                {isThreadTrashed(thread) ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      restoreThread(thread.id);
                    }}
                    className="px-2 py-1 text-xs font-semibold text-blue-700 hover:text-blue-900 hover:bg-blue-50 rounded-full transition cursor-pointer flex items-center gap-1"
                    title="Restore to Inbox"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Restore</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleArchive(thread.id);
                    }}
                    className="p-1.5 text-slate-600 hover:text-[#1f1f1f] hover:bg-slate-200/80 rounded-full transition cursor-pointer"
                    title={thread.isArchived ? 'Unarchive (E)' : 'Archive (E)'}
                  >
                    <Archive className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteThread(thread.id);
                  }}
                  className="p-1.5 text-slate-600 hover:text-red-600 hover:bg-red-50 rounded-full transition cursor-pointer"
                  title={isThreadTrashed(thread) ? 'Delete forever' : 'Move to Trash'}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    markThreadRead(thread.id, !thread.isRead);
                  }}
                  className="p-1.5 text-slate-600 hover:text-[#1f1f1f] hover:bg-slate-200/80 rounded-full transition cursor-pointer"
                  title={thread.isRead ? 'Mark as unread (U)' : 'Mark as read'}
                >
                  {thread.isRead ? <Mail className="w-3.5 h-3.5" /> : <MailOpen className="w-3.5 h-3.5" />}
                </button>
                {projects.length > 0 && (
                  <ProjectMoveMenu
                    projects={projects}
                    currentProjectId={thread.projectId}
                    onSelectProject={(projectId) => void moveThreadToProject(thread.id, projectId)}
                    triggerLabel="Move to project"
                    triggerTitle="Move conversation to another project"
                    triggerClassName="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded-full transition cursor-pointer aria-[expanded=true]:bg-blue-100 aria-[expanded=true]:text-blue-700"
                    triggerContent={<FolderInput className="w-3.5 h-3.5" />}
                    stopPropagation={true}
                    onOpenChange={(open) => {
                      setOpenMoveThreadId((curr) => (open ? thread.id : curr === thread.id ? null : curr));
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    snoozeThreadUntil(thread.id, snoozeTonightIso());
                  }}
                  className="p-1.5 text-slate-600 hover:text-amber-600 hover:bg-amber-50 rounded-full transition cursor-pointer"
                  title="Snooze until tonight (H)"
                >
                  <Clock className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        );
      })}
      {virtualWindow.bottomPadding > 0 && (
        <div style={{ height: `${virtualWindow.bottomPadding}px` }} aria-hidden="true" />
      )}
    </div>
  );
};
