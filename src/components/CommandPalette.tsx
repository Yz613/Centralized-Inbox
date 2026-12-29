import React, { useEffect, useMemo, useState } from 'react';
import { useInbox } from '../context/InboxContext';
import { Command, Mail, Search, Star, Archive, RotateCw, RotateCcw, Plus, Folder, FolderInput, Inbox, Clock, CornerUpLeft, Forward, Filter, Layers, Keyboard, Send, Trash2, ShieldAlert } from 'lucide-react';
import { isThreadTrashed } from '../utils/trash';
import { getSpamStatus } from '../utils/spam';

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenNewMessage: () => void;
  onOpenAccountManager: () => void;
  onOpenShortcuts?: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  isOpen,
  onClose,
  onOpenNewMessage,
  onOpenAccountManager,
  onOpenShortcuts,
}) => {
  const {
    projects,
    inboxes,
    unifiedThreads,
    setSelectedProjectId,
    selectMailbox,
    setSelectedThreadId,
    syncAllInboxes,
    toggleStar,
    toggleArchive,
    deleteThread,
    restoreThread,
    moveThreadToProject,
    selectedThreadId,
    activeThread,
    setViewFilter,
    setActiveStream,
    requestReply,
    startForward,
    snoozeThread,
  } = useInbox();

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!isOpen) {
      setQuery('');
      setActiveIndex(0);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const actions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const currentInTrash = isThreadTrashed(activeThread);
    const staticActions: {
      id: string;
      label: string;
      hint?: string;
      icon: typeof Plus;
      run: () => void;
    }[] = [
      {
        id: 'inbox-view',
        label: 'Go to Inbox',
        icon: Inbox,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('all');
          setActiveStream('primary');
          onClose();
        },
      },
      {
        id: 'unread-view',
        label: 'View unread mail',
        icon: Mail,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('unread');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'all-mail',
        label: 'View all mail',
        icon: Layers,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('all_mail');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'sent-mail',
        label: 'View sent mail',
        icon: Send,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('sent');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'trash-mail',
        label: 'View Trash',
        icon: Trash2,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('trash');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'spam-mail',
        label: 'View Spam',
        icon: ShieldAlert,
        run: () => {
          setSelectedProjectId('all');
          setViewFilter('spam');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'compose',
        label: 'Compose new message',
        hint: 'C / N',
        icon: Plus,
        run: () => {
          onOpenNewMessage();
          onClose();
        },
      },
      {
        id: 'sync',
        label: 'Sync & fix all inboxes',
        icon: RotateCw,
        run: () => {
          void syncAllInboxes({ force: true, repair: true });
          onClose();
        },
      },
      {
        id: 'connect',
        label: 'Manage accounts / Connect mailbox',
        icon: Mail,
        run: () => {
          onOpenAccountManager();
          onClose();
        },
      },
      ...(selectedThreadId
        ? [
            {
              id: 'star',
              label: activeThread?.isStarred ? 'Unstar current thread' : 'Star current thread',
              hint: 'S',
              icon: Star,
              run: () => {
                toggleStar(selectedThreadId);
                onClose();
              },
            },
            ...(currentInTrash
              ? [
                  {
                    id: 'restore',
                    label: 'Restore current thread to Inbox',
                    icon: RotateCcw,
                    run: () => {
                      restoreThread(selectedThreadId);
                      onClose();
                    },
                  },
                  {
                    id: 'delete-forever',
                    label: 'Delete current thread forever',
                    hint: '#',
                    icon: Trash2,
                    run: () => {
                      deleteThread(selectedThreadId);
                      onClose();
                    },
                  },
                ]
              : [
                  {
                    id: 'archive',
                    label: 'Archive current thread',
                    hint: 'E',
                    icon: Archive,
                    run: () => {
                      toggleArchive(selectedThreadId);
                      onClose();
                    },
                  },
                  {
                    id: 'trash',
                    label: 'Move current thread to Trash',
                    hint: '#',
                    icon: Trash2,
                    run: () => {
                      deleteThread(selectedThreadId);
                      onClose();
                    },
                  },
                ]),
            {
              id: 'reply',
              label: 'Reply to current thread',
              hint: 'R',
              icon: CornerUpLeft,
              run: () => {
                requestReply();
                onClose();
              },
            },
            {
              id: 'forward',
              label: 'Forward current thread',
              hint: 'F',
              icon: Forward,
              run: () => {
                startForward(selectedThreadId);
                onClose();
              },
            },
            {
              id: 'snooze',
              label: 'Snooze current thread 1 hour',
              icon: Clock,
              run: () => {
                snoozeThread(selectedThreadId, 60 * 60 * 1000);
                onClose();
              },
            },
          ]
        : []),
      {
        id: 'needs',
        label: 'Filter: Needs Reply',
        icon: Filter,
        run: () => {
          setViewFilter('needs_reply');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'waiting',
        label: 'Filter: Waiting',
        icon: Filter,
        run: () => {
          setViewFilter('waiting');
          setActiveStream('all');
          onClose();
        },
      },
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts help',
        hint: '?',
        icon: Keyboard,
        run: () => {
          onClose();
          if (onOpenShortcuts) onOpenShortcuts();
        },
      },
    ];

    const mailboxActions: typeof staticActions = inboxes.map((inbox) => ({
      id: `inbox-${inbox.id}`,
      label: `Open mailbox: ${inbox.email}`,
      hint: inbox.name && inbox.name !== inbox.email ? inbox.name : undefined,
      icon: Mail,
      run: () => {
        selectMailbox(inbox.id);
        setViewFilter('all');
        onClose();
      },
    }));

    const moveProjectActions: typeof staticActions = selectedThreadId
      ? projects
          .filter((p) => p.id !== activeThread?.projectId)
          .map((p) => ({
            id: `move-proj-${p.id}`,
            label: `Move conversation to project: ${p.name}`,
            icon: FolderInput,
            run: () => {
              void moveThreadToProject(selectedThreadId, p.id);
              onClose();
            },
          }))
      : [];

    const projectActions: typeof staticActions = projects.map((p) => ({
      id: `proj-${p.id}`,
      label: `Open project: ${p.name}`,
      icon: Folder,
      run: () => {
        setSelectedProjectId(p.id);
        onClose();
      },
    }));

    const eligibleThreads = unifiedThreads.filter((t) =>
      q ? true : !isThreadTrashed(t) && getSpamStatus(t) !== 'suspected'
    );
    const threadActions: typeof staticActions = eligibleThreads.slice(0, 40).map((t) => ({
      id: `th-${t.id}`,
      label: t.subject || '(No subject)',
      hint: t.participants[0]?.name,
      icon: Inbox,
      run: () => {
        setSelectedProjectId(t.projectId);
        if (isThreadTrashed(t)) setViewFilter('trash');
        else if (getSpamStatus(t) === 'suspected') setViewFilter('spam');
        setSelectedThreadId(t.id);
        onClose();
      },
    }));

    return [...moveProjectActions, ...staticActions, ...mailboxActions, ...projectActions, ...threadActions].filter((item) => {
      if (!q) return true;
      return `${item.label} ${item.hint || ''}`.toLowerCase().includes(q);
    });
  }, [
    query,
    projects,
    inboxes,
    unifiedThreads,
    selectedThreadId,
    activeThread,
    onClose,
    onOpenAccountManager,
    onOpenNewMessage,
    onOpenShortcuts,
    setSelectedProjectId,
    selectMailbox,
    setSelectedThreadId,
    syncAllInboxes,
    toggleArchive,
    toggleStar,
    deleteThread,
    restoreThread,
    moveThreadToProject,
    requestReply,
    startForward,
    snoozeThread,
    setViewFilter,
    setActiveStream,
  ]);

  const visibleActions = actions.slice(0, 18);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center bg-slate-950/40 backdrop-blur-sm p-4 pt-[12vh]" onClick={onClose}>
      <div
        className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-3.5 py-3 border-b border-slate-200">
          <Search className="w-4 h-4 text-[#202124]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((idx) => (visibleActions.length ? (idx + 1) % visibleActions.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((idx) =>
                  visibleActions.length ? (idx - 1 + visibleActions.length) % visibleActions.length : 0
                );
              } else if (e.key === 'Enter' && visibleActions[activeIndex]) {
                e.preventDefault();
                visibleActions[activeIndex].run();
              }
            }}
            placeholder="Jump to mail, project, or action…"
            className="flex-1 bg-transparent text-sm text-[#1f1f1f] font-medium placeholder:text-slate-500 focus:outline-none"
          />
          <span className="text-xs font-mono text-[#202124] font-bold flex items-center gap-0.5 border border-slate-300 rounded px-1.5 py-0.5 bg-slate-50">
            <Command className="w-3 h-3" />K
          </span>
        </div>
        <div className="max-h-80 overflow-y-auto p-1.5">
          {visibleActions.length === 0 ? (
            <p className="text-xs text-slate-600 font-medium p-3">No matches.</p>
          ) : (
            visibleActions.map((action, idx) => {
              const Icon = action.icon;
              const isHighlighted = idx === activeIndex;
              return (
                <button
                  key={action.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={action.run}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-xs font-semibold cursor-pointer transition ${
                    isHighlighted ? 'bg-blue-50 text-blue-950' : 'hover:bg-slate-100 text-[#1f1f1f]'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${isHighlighted ? 'text-blue-700' : 'text-slate-600'}`} />
                  <span className="flex-1 truncate">{action.label}</span>
                  {action.hint && <span className="text-xs text-[#3c4043] font-medium truncate max-w-[140px]">{action.hint}</span>}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
