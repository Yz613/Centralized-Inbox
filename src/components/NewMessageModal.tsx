import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useInbox } from '../context/InboxContext';
import { ChannelBadge } from './ChannelBadge';
import { ContactAutosuggest } from './ContactAutosuggest';
import { getAvatarColor, searchContacts, type Contact } from '../utils/contacts';
import {
  X,
  Minus,
  Maximize2,
  Minimize2,
  Sparkles,
  Paperclip,
  AlertCircle,
  Trash2,
  ArrowLeft,
  UserCheck,
  ChevronDown,
  ExternalLink,
} from 'lucide-react';
import { ChannelType } from '../types';
import { getComposeDraft, saveComposeDraft, clearComposeDraft } from '../utils/operatorPrefs';
import { RichTextEditor, type MentionAnchor, type RichTextEditorRef } from './RichTextEditor';
import { AiSuggestionDrawer } from './AiSuggestionDrawer';
import { cleanFormatText } from '../utils/cleanFormatter';
import { splitRecipientAddresses as splitAddresses } from '../utils/recipientAddresses';
import { appendAddress, hasSendableContent, pickBestFallbackInbox } from '../utils/replyMentions';
import { plainTextFromHtml } from '../utils/emailFormatting';
import { formatScheduleLabel } from '../utils/scheduledMail';
import { ScheduleSendButton } from './ScheduleSendButton';
import { escapeHtml, filesToAttachments } from '../utils/composeMedia';
import { EmojiMenu } from './EmojiMenu';
import { MentionMenu, sameMention } from './MentionMenu';

interface NewMessageModalProps {
  isOpen: boolean;
  onClose: () => void;
  isStandalonePopout?: boolean;
}

export const NewMessageModal: React.FC<NewMessageModalProps> = ({ isOpen, onClose, isStandalonePopout = false }) => {
  const {
    projects,
    inboxes,
    selectedProjectId,
    selectedInboxId,
    gmailSendAs,
    sendNewMessage,
    scheduleNewMessage,
    scheduleReply,
    sendReply,
    isGoogleConnected,
    canSendFromInbox,
    connectGoogleAccount,
    canSendAsInbox,
    forwardPrefill,
    clearForwardPrefill,
    composePrefill,
    clearComposePrefill,
    contacts,
  } = useInbox();

  const [projectId, setProjectId] = useState<string>(
    selectedProjectId === 'all' ? projects[0]?.id || '' : selectedProjectId
  );
  const [fromInboxId, setFromInboxId] = useState<string>('');
  const [toAddress, setToAddress] = useState('');
  const [toName, setToName] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [replyThreadId, setReplyThreadId] = useState<string | null>(null);
  const richEditorRef = useRef<RichTextEditorRef>(null);

  // AI formatting suggestion drawer states
  const [showAiSuggestion, setShowAiSuggestion] = useState(false);
  const [aiSuggestionHtml, setAiSuggestionHtml] = useState('');
  const [aiSuggestionRaw, setAiSuggestionRaw] = useState('');
  const [aiSuggestionSummary, setAiSuggestionSummary] = useState('');
  const [isFormattingAi, setIsFormattingAi] = useState(false);
  const [showFormattingToolbar, setShowFormattingToolbar] = useState(true);

  const [ccInput, setCcInput] = useState('');
  const [bccInput, setBccInput] = useState('');
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [showNameField, setShowNameField] = useState(false);
  const [attachments, setAttachments] = useState<
    { name: string; size: string; type: string; contentBase64?: string }[]
  >([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mention, setMention] = useState<MentionAnchor | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [isDraftingAi, setIsDraftingAi] = useState(false);
  const [isSendingLive, setIsSendingLive] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const hydratedOpenRef = useRef(false);

  // Gmail Window State: Minimized (docked bar), Normal (floating pop-out), or Maximized
  const [isMinimized, setIsMinimized] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  // Available inboxes strictly for the selected project
  const availableInboxes = useMemo(
    () => inboxes.filter((i) => i.projectId === projectId),
    [inboxes, projectId]
  );

  useEffect(() => {
    if (availableInboxes.length > 0) {
      // Keep explicit synthetic/popped-out reply inbox if user is replying from it
      if (replyThreadId && fromInboxId && (fromInboxId.startsWith('sent-to-') || inboxes.some((i) => i.id === fromInboxId))) {
        return;
      }
      if (!fromInboxId || !availableInboxes.some((i) => i.id === fromInboxId)) {
        const activeSidebarInbox =
          selectedInboxId !== 'all' ? availableInboxes.find((i) => i.id === selectedInboxId) : undefined;
        const best = activeSidebarInbox || pickBestFallbackInbox(availableInboxes, gmailSendAs) || availableInboxes[0];
        setFromInboxId(best.id);
      }
    } else if (fromInboxId && !replyThreadId) {
      setFromInboxId('');
    }
  }, [projectId, availableInboxes, fromInboxId, replyThreadId, inboxes, selectedInboxId, gmailSendAs]);

  useEffect(() => {
    if (selectedProjectId !== 'all') {
      setProjectId(selectedProjectId);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (!isOpen) {
      hydratedOpenRef.current = false;
      setIsMinimized(false);
      setReplyThreadId(null);
      return;
    }
    // When newly opened, ensure it's not minimized
    setIsMinimized(false);

    if (forwardPrefill) {
      setReplyThreadId(null);
      setProjectId(forwardPrefill.projectId);
      setFromInboxId(forwardPrefill.fromInboxId);
      setToAddress(forwardPrefill.toAddress);
      setSubject(forwardPrefill.subject);
      setBody(forwardPrefill.body);
      const prefillHtml = forwardPrefill.html || (forwardPrefill.body ? forwardPrefill.body.replace(/\n/g, '<br>') : '');
      setBodyHtml(prefillHtml);
      richEditorRef.current?.replaceContent(prefillHtml);
      hydratedOpenRef.current = true;
      clearForwardPrefill();
      return;
    }
    if (composePrefill) {
      const targetProj = composePrefill.projectId || (selectedProjectId !== 'all' ? selectedProjectId : projects[0]?.id || '');
      if (targetProj) setProjectId(targetProj);
      if (composePrefill.fromInboxId) setFromInboxId(composePrefill.fromInboxId);
      setToAddress(composePrefill.toAddress || '');
      setToName(composePrefill.toName || '');
      setSubject(composePrefill.subject || '');
      setBody(composePrefill.body || '');
      setReplyThreadId(composePrefill.threadId || null);
      if (composePrefill.cc && composePrefill.cc.length > 0) {
        setCcInput(composePrefill.cc.join(', '));
        setShowCcBcc(true);
      } else {
        setCcInput('');
      }
      if (composePrefill.bcc && composePrefill.bcc.length > 0) {
        setBccInput(composePrefill.bcc.join(', '));
        setShowCcBcc(true);
      } else {
        setBccInput('');
      }
      const prefillHtml = composePrefill.html || (composePrefill.body ? composePrefill.body.replace(/\n/g, '<br>') : '');
      setBodyHtml(prefillHtml);
      richEditorRef.current?.replaceContent(prefillHtml);
      hydratedOpenRef.current = true;
      clearComposePrefill();
      return;
    }
    if (hydratedOpenRef.current) return;
    hydratedOpenRef.current = true;
    setReplyThreadId(null);
    const activeProjectForDraft = selectedProjectId !== 'all' ? selectedProjectId : projectId;
    const draft = getComposeDraft(activeProjectForDraft);
    const projectInboxesForDraft = inboxes.filter((i) => i.projectId === activeProjectForDraft);
    if (draft && (!draft.projectId || draft.projectId === activeProjectForDraft)) {
      if (draft.fromInboxId && projectInboxesForDraft.some((i) => i.id === draft.fromInboxId)) {
        setFromInboxId(draft.fromInboxId);
      }
      setToAddress(draft.toAddress || '');
      setToName(draft.toName || '');
      setSubject(draft.subject || '');
      setBody(draft.text || '');
      const draftHtml = draft.html || (draft.text ? draft.text.replace(/\n/g, '<br>') : '');
      setBodyHtml(draftHtml);
      richEditorRef.current?.replaceContent(draftHtml);
      if (draft.cc) {
        setCcInput(draft.cc);
        setShowCcBcc(true);
      } else {
        setCcInput('');
      }
      if (draft.bcc) {
        setBccInput(draft.bcc);
        setShowCcBcc(true);
      } else {
        setBccInput('');
      }
    } else {
      setToAddress('');
      setToName('');
      setSubject('');
      setCcInput('');
      setBccInput('');
      setShowCcBcc(false);
      setBody('');
      setBodyHtml('');
      richEditorRef.current?.replaceContent('');
    }
  }, [isOpen, forwardPrefill, clearForwardPrefill, composePrefill, clearComposePrefill, selectedProjectId, projectId, projects, inboxes]);

  const recentSenders = useMemo(() => {
    return contacts
      .filter((c) => c.isSender && (!projectId || c.projectIds.includes(projectId)))
      .slice(0, 5);
  }, [contacts, projectId]);

  // Persist compose drafts strictly per-project, and clear when emptied
  const hadComposeDraftRef = useRef(false);
  useEffect(() => {
    if (!isOpen || replyThreadId) return;
    const hasContent = Boolean(body.trim() || plainTextFromHtml(bodyHtml).trim() || subject.trim() || toAddress.trim());
    if (!hasContent) {
      if (hadComposeDraftRef.current) {
        clearComposeDraft(projectId);
        hadComposeDraftRef.current = false;
      }
      return;
    }
    hadComposeDraftRef.current = true;
    saveComposeDraft(
      {
        text: body,
        html: bodyHtml,
        subject,
        cc: ccInput,
        bcc: bccInput,
        fromInboxId,
        projectId,
        toAddress,
        toName,
      },
      projectId
    );
  }, [isOpen, replyThreadId, body, bodyHtml, subject, ccInput, bccInput, fromInboxId, projectId, toAddress, toName]);

  const mentionSuggestions = useMemo(() => {
    if (!mention) return [];
    const sender = inboxes.find((inbox) => inbox.id === fromInboxId);
    const exclude = sender?.email ? [sender.email] : [];
    const scoped = searchContacts(contacts, mention.query, {
      currentProjectId: projectId,
      limit: 6,
      excludeAddresses: exclude,
      projectOnly: !mention.query.trim(),
    });
    if (scoped.length > 0 || mention.query.trim()) return scoped;
    return searchContacts(contacts, mention.query, {
      currentProjectId: projectId,
      limit: 6,
      excludeAddresses: exclude,
    });
  }, [mention, contacts, projectId, fromInboxId, inboxes]);

  const chooseMention = (contact: Contact) => {
    const label = contact.name && !contact.name.includes('@') ? contact.name : contact.address;
    richEditorRef.current?.replaceActiveMention(label, contact.address);
    setMention(null);
    setToAddress((current) => appendAddress(current, contact.address));
    if (!toName.trim()) setToName(label);
    window.setTimeout(() => richEditorRef.current?.focus(), 0);
  };

  if (!isOpen) return null;

  const currentInbox =
    inboxes.find((i) => i.id === fromInboxId) ||
    (fromInboxId.startsWith('sent-to-')
      ? {
          id: fromInboxId,
          name: fromInboxId.replace(/^sent-to-/, '').split('@')[0],
          email: fromInboxId.replace(/^sent-to-/, ''),
          channel: 'cloudflare' as const,
          role: 'general',
          projectId,
          badgeColor: '#3B82F6',
          unreadCount: 0,
          status: 'connected' as const,
          canServerSend: true,
          sendProvider: 'cloudflare' as const,
          receivingMode: 'routing' as const,
          lastSyncedAt: new Date().toISOString(),
        }
      : undefined);
  const isLiveProvider = canSendFromInbox(currentInbox);

  const handleDiscardDraft = () => {
    clearComposeDraft(projectId);
    setToAddress('');
    setToName('');
    setSubject('');
    setBody('');
    setBodyHtml('');
    setReplyThreadId(null);
    richEditorRef.current?.replaceContent('');
    setShowAiSuggestion(false);
    setCcInput('');
    setBccInput('');
    setAttachments([]);
    setSendError(null);
    onClose();
  };

  const handleApplyAiSuggestion = (formattedHtml: string) => {
    setBodyHtml(formattedHtml);
    setBody(plainTextFromHtml(formattedHtml));
    richEditorRef.current?.replaceContent(formattedHtml);
    setShowAiSuggestion(false);
  };

  const handlePasteBlob = async (pastedText: string) => {
    if (!pastedText || !pastedText.trim()) return;
    const instant = cleanFormatText(pastedText);
    setAiSuggestionRaw(pastedText);
    setAiSuggestionHtml(instant.html);
    setAiSuggestionSummary(instant.summary);
    setShowAiSuggestion(true);
    setIsFormattingAi(true);

    try {
      const res = await fetch('/api/ai/clean-format', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: pastedText,
          subject,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.html) {
          setAiSuggestionHtml(data.html);
          if (data.summary) setAiSuggestionSummary(data.summary);
        }
      }
    } catch (err) {
      console.warn('AI clean-format refinement error:', err);
    } finally {
      setIsFormattingAi(false);
    }
  };

  const executeSend = async () => {
    setIsSendingLive(true);
    setSendError(null);
    try {
      let res: any;
      if (replyThreadId) {
        res = await sendReply(replyThreadId, {
          text: body.trim(),
          html: bodyHtml.trim() || undefined,
          fromInboxId,
          subject: subject.trim(),
          to: splitAddresses(toAddress),
          cc: splitAddresses(ccInput),
          bcc: splitAddresses(bccInput),
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      } else {
        res = await sendNewMessage({
          projectId,
          fromInboxId,
          toAddress: toAddress.trim(),
          toName: toName.trim() || undefined,
          subject: subject.trim(),
          body: body.trim(),
          html: bodyHtml.trim() || undefined,
          channel: (currentInbox?.channel as ChannelType) || 'gmail',
          cc: splitAddresses(ccInput),
          bcc: splitAddresses(bccInput),
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      }

      if (res && res.success === false) {
        setSendError(res.error || 'Failed to send outbound message');
        return;
      }

      clearComposeDraft(projectId);
      onClose();
      // reset form
      setToAddress('');
      setToName('');
      setSubject('');
      setBody('');
      setBodyHtml('');
      setReplyThreadId(null);
      richEditorRef.current?.replaceContent('');
      setShowAiSuggestion(false);
      setCcInput('');
      setBccInput('');
      setAttachments([]);
    } catch (err: any) {
      setSendError(err?.message || 'Error occurred while sending message');
    } finally {
      setIsSendingLive(false);
    }
  };

  const handleSend = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!toAddress.trim() || !subject.trim() || !hasSendableContent(body, bodyHtml, attachments.length) || !fromInboxId) return;

    if (isLiveProvider) {
      void executeSend();
    } else {
      setSendError('Sign in with Gmail to send from this inbox — it is free and does not need paid SMTP.');
    }
  };

  const handleSchedule = (when: Date) => {
    if (!toAddress.trim() || !subject.trim() || !hasSendableContent(body, bodyHtml, attachments.length) || !fromInboxId) return;
    if (!isLiveProvider) {
      setSendError('Sign in with Gmail to send from this inbox — it is free and does not need paid SMTP.');
      return;
    }
    const saved = replyThreadId
      ? scheduleReply({
          threadId: replyThreadId,
          sendAt: when.toISOString(),
          text: body.trim() || plainTextFromHtml(bodyHtml),
          html: bodyHtml.trim() || undefined,
          fromInboxId,
          subject: subject.trim(),
          to: splitAddresses(toAddress),
          cc: splitAddresses(ccInput),
          bcc: splitAddresses(bccInput),
          attachments: attachments.length > 0 ? attachments : undefined,
        })
      : scheduleNewMessage({
          sendAt: when.toISOString(),
          projectId,
          fromInboxId,
          toAddress: toAddress.trim(),
          toName: toName.trim() || undefined,
          subject: subject.trim(),
          body: body.trim() || plainTextFromHtml(bodyHtml),
          html: bodyHtml.trim() || undefined,
          channel: (currentInbox?.channel as ChannelType) || 'gmail',
          cc: splitAddresses(ccInput),
          bcc: splitAddresses(bccInput),
          attachments: attachments.length > 0 ? attachments : undefined,
        });
    if (!saved.ok) {
      setSendError(saved.error || 'Could not schedule this message.');
      return;
    }
    clearComposeDraft(projectId);
    setBody('');
    setBodyHtml('');
    richEditorRef.current?.replaceContent('');
    setAttachments([]);
    setStatusNotice(`Scheduled for ${formatScheduleLabel(when)}. Leave this inbox open, or reopen it before then.`);
  };

  const handleAiDraftSubjectAndBody = async () => {
    setIsDraftingAi(true);
    setSendError(null);
    try {
      const res = await fetch('/api/ai/smart-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadSubject: subject || 'Project status update',
          latestMessage: `Drafting outbound message to ${toName || toAddress || 'client'}. Context: ${body || 'Project milestone progress check-in'}`,
          senderName: toName || 'Client',
          inboxEmail: currentInbox?.email,
          inboxRole: currentInbox?.role,
          channel: currentInbox?.channel,
          tone: 'professional',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSendError(data.error || 'AI draft generation failed.');
        return;
      }
      if (data.reply) {
        const generatedText = String(data.reply);
        const generatedHtml = generatedText
          .split(/\n\n+/)
          .map((p: string) => `<p style="margin-bottom: 12px; line-height: 1.6;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
          .join('');
        setBody(generatedText);
        setBodyHtml(generatedHtml);
        richEditorRef.current?.replaceContent(generatedHtml);
      }
    } catch (err: any) {
      console.error(err);
      setSendError(err?.message || 'AI draft generation failed.');
    } finally {
      setIsDraftingAi(false);
    }
  };

  // 1. Minimized View (docked pill at bottom right, identical to Gmail)
  if (isMinimized) {
    return (
      <div className="fixed bottom-0 right-4 sm:right-8 z-50 animate-in slide-in-from-bottom-2 duration-150 pointer-events-auto">
        <div
          onClick={() => setIsMinimized(false)}
          className="h-10 w-64 sm:w-72 bg-[#202124] dark:bg-[#1e1e1e] text-white rounded-t-xl px-4 flex items-center justify-between cursor-pointer shadow-xl border-t border-x border-slate-700 hover:bg-[#2c2d30] transition select-none"
        >
          <div className="flex items-center gap-2 truncate text-xs font-semibold">
            <span className="truncate">{subject.trim() || 'New Message'}</span>
            {toAddress && (
              <span className="text-slate-400 text-[11px] truncate">({toName || toAddress})</span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0 ml-2" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setIsMinimized(false)}
              className="p-1 hover:bg-white/20 rounded transition text-slate-300 hover:text-white"
              title="Expand"
            >
              <ChevronDown className="w-3.5 h-3.5 rotate-180" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 hover:bg-white/20 rounded transition text-slate-300 hover:text-white"
              title="Close & Save Draft"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Common Header title
  const headerTitle = subject.trim() ? subject : 'New Message';

  return (
    <>
      {/* 
        NO full-screen blocking overlay on desktop!
        Background remains completely visible and interactive, exact same as Gmail.
        On mobile, renders as full-screen slide-up view.
      */}
      <div
        className={
          isStandalonePopout
            ? 'w-full h-full flex flex-col overflow-hidden bg-white'
            : isMaximized
            ? 'fixed inset-2 sm:inset-6 md:inset-10 lg:inset-x-28 lg:inset-y-12 z-50 flex flex-col pointer-events-auto shadow-2xl animate-in zoom-in-95 duration-150'
            : 'fixed bottom-0 right-0 sm:right-6 lg:right-10 z-50 w-full sm:w-[560px] md:w-[600px] max-w-full sm:max-w-[calc(100vw-32px)] h-full sm:h-[540px] max-h-full sm:max-h-[calc(100vh-60px)] flex flex-col pointer-events-auto shadow-2xl animate-in slide-in-from-bottom-4 duration-150'
        }
      >
        <div className={`bg-white dark:bg-slate-900 ${isStandalonePopout ? 'rounded-none border-0' : 'sm:rounded-t-2xl shadow-2xl border border-slate-300 dark:border-slate-800'} w-full h-full flex flex-col overflow-hidden`}>
          {/* Gmail Header */}
          <div className="px-3.5 py-2.5 bg-[#f2f6fc] dark:bg-[#1e232d] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between select-none">
            {/* Mobile Back Button (on small screens) */}
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={onClose}
                className="sm:hidden p-1 -ml-1 text-slate-600 dark:text-slate-300 hover:bg-slate-200 rounded-full"
                title="Back"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <h3 className="text-xs md:text-sm font-semibold text-[#1f1f1f] dark:text-slate-100 truncate">
                {headerTitle}
              </h3>
            </div>

            {/* Desktop Window Controls */}
            <div className="flex items-center gap-1 text-slate-600 dark:text-slate-300">
              {!isStandalonePopout && (
                <>
                  <button
                    type="button"
                    onClick={() => setIsMinimized(true)}
                    className="hidden sm:inline-flex p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition cursor-pointer"
                    title="Minimize"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      window.open(
                        `/?action=compose&popout=true${replyThreadId ? `&thread=${encodeURIComponent(replyThreadId)}` : ''}`,
                        '_blank',
                        'width=640,height=620,menubar=no,status=no,toolbar=no'
                      );
                    }}
                    className="hidden sm:inline-flex p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition cursor-pointer"
                    title="In new window"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsMaximized((prev) => !prev)}
                    className="hidden sm:inline-flex p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 rounded transition cursor-pointer"
                    title={isMaximized ? 'Exit full screen' : 'Full screen'}
                  >
                    {isMaximized ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-black dark:hover:text-white rounded transition cursor-pointer"
                title={isStandalonePopout ? 'Close window' : 'Save & Close'}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Form Content */}
          <form
            onSubmit={handleSend}
            className="flex-1 flex flex-col min-h-0 overflow-y-auto bg-white dark:bg-slate-900 text-xs"
          >
            {/* Account & Project Row (subtle Gmail From dropdown) */}
            <div className="px-3.5 py-1.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-slate-50/70 dark:bg-slate-800/30 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-slate-500 font-semibold text-[11px]">From:</span>
                <select
                  value={fromInboxId}
                  onChange={(e) => setFromInboxId(e.target.value)}
                  className="bg-transparent border-0 text-[11px] font-bold text-[#1f1f1f] dark:text-slate-200 focus:outline-none cursor-pointer py-0.5"
                >
                  {availableInboxes.map((inbox) => (
                    <option key={inbox.id} value={inbox.id}>
                      {inbox.email} ({inbox.channel.toUpperCase()} · {inbox.role})
                    </option>
                  ))}
                  {fromInboxId && !availableInboxes.some((i) => i.id === fromInboxId) && currentInbox && (
                    <option value={currentInbox.id}>
                      {currentInbox.email} ({currentInbox.channel.toUpperCase()})
                    </option>
                  )}
                </select>
                {currentInbox && (
                  <ChannelBadge
                    channel={currentInbox.channel}
                    role={currentInbox.role}
                    showRole={false}
                    size="sm"
                  />
                )}
              </div>

              {projects.length > 1 && (
                <div className="flex items-center gap-1.5 text-[11px]">
                  <span className="text-slate-400">Project:</span>
                  <select
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                    className="bg-transparent border-0 text-[11px] font-semibold text-slate-700 dark:text-slate-300 focus:outline-none cursor-pointer py-0.5"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {!isLiveProvider && (
              <div className="m-2 p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-[11px] flex items-center justify-between gap-2">
                <span>Sign in with Gmail to send. Free with no paid SMTP.</span>
                <button
                  type="button"
                  onClick={() => connectGoogleAccount().catch(() => {})}
                  className="shrink-0 px-2 py-0.5 rounded bg-blue-600 text-white font-semibold text-[11px]"
                >
                  Sign in
                </button>
              </div>
            )}

            {/* Quick-select recent senders (if To is empty) */}
            {recentSenders.length > 0 && !toAddress && (
              <div className="px-3.5 py-1.5 border-b border-slate-100 dark:border-slate-800 flex items-center gap-1.5 overflow-x-auto text-[11px]">
                <UserCheck className="w-3 h-3 text-blue-600 shrink-0" />
                <span className="text-slate-500 shrink-0 font-medium">Recent:</span>
                {recentSenders.map((sender) => {
                  const colors = getAvatarColor(sender.address);
                  return (
                    <button
                      key={sender.address}
                      type="button"
                      onClick={() => {
                        setToAddress(sender.address);
                        if (sender.name) setToName(sender.name);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 hover:bg-blue-50 text-[11px] text-[#1f1f1f] font-semibold shrink-0 cursor-pointer border border-slate-200"
                    >
                      <span className={`w-3.5 h-3.5 rounded-full text-[8px] flex items-center justify-center font-bold ${colors.bg} ${colors.text}`}>
                        {sender.avatar || sender.name.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="truncate max-w-[110px]">{sender.name || sender.address}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Recipients (To) Row */}
            <div className="px-3.5 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
              <span className="text-slate-500 font-medium text-xs w-7 shrink-0">To</span>
              <div className="flex-1 min-w-0">
                <ContactAutosuggest
                  contacts={contacts}
                  currentProjectId={projectId}
                  placeholder={toName ? `${toName} <${toAddress}>` : 'Recipients (comma separated)'}
                  required
                  value={toAddress}
                  onChange={setToAddress}
                  onSelectContact={(contact) => {
                    if (!toName.trim() && contact.name) setToName(contact.name);
                  }}
                  mode="multiple"
                  className="w-full text-xs text-[#1f1f1f] dark:text-slate-100 placeholder:text-slate-400 bg-transparent border-0 p-0 focus:outline-none focus:ring-0"
                />
              </div>
              <div className="flex items-center gap-1.5 shrink-0 text-slate-500 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setShowCcBcc((v) => !v)}
                  className="hover:text-black dark:hover:text-white px-1 cursor-pointer"
                >
                  {showCcBcc ? 'Hide' : 'Cc/Bcc'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowNameField((v) => !v)}
                  className="hover:text-black dark:hover:text-white px-1 cursor-pointer"
                  title="Edit display name"
                >
                  {showNameField ? '−Name' : '+Name'}
                </button>
              </div>
            </div>

            {/* Optional Name field */}
            {showNameField && (
              <div className="px-3.5 py-1.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2 bg-slate-50/50">
                <span className="text-slate-500 font-medium text-[11px] w-12 shrink-0">Name:</span>
                <input
                  type="text"
                  placeholder="Recipient Name (e.g. John Doe)"
                  value={toName}
                  onChange={(e) => setToName(e.target.value)}
                  className="flex-1 text-xs text-[#1f1f1f] dark:text-slate-100 bg-transparent border-0 p-0 focus:outline-none"
                />
              </div>
            )}

            {/* CC / BCC rows */}
            {showCcBcc && (
              <>
                <div className="px-3.5 py-1.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                  <span className="text-slate-500 font-medium text-xs w-7 shrink-0">Cc</span>
                  <div className="flex-1 min-w-0">
                    <ContactAutosuggest
                      contacts={contacts}
                      currentProjectId={projectId}
                      value={ccInput}
                      onChange={setCcInput}
                      placeholder="Cc recipients (comma separated)"
                      mode="multiple"
                      className="w-full text-xs text-[#1f1f1f] dark:text-slate-100 placeholder:text-slate-400 bg-transparent border-0 p-0 focus:outline-none"
                    />
                  </div>
                </div>
                <div className="px-3.5 py-1.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                  <span className="text-slate-500 font-medium text-xs w-7 shrink-0">Bcc</span>
                  <div className="flex-1 min-w-0">
                    <ContactAutosuggest
                      contacts={contacts}
                      currentProjectId={projectId}
                      value={bccInput}
                      onChange={setBccInput}
                      placeholder="Bcc recipients (comma separated)"
                      mode="multiple"
                      className="w-full text-xs text-[#1f1f1f] dark:text-slate-100 placeholder:text-slate-400 bg-transparent border-0 p-0 focus:outline-none"
                    />
                  </div>
                </div>
              </>
            )}

            {/* Subject Line */}
            <div className="px-3.5 py-2 border-b border-slate-200 dark:border-slate-800">
              <input
                type="text"
                required
                placeholder="Subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                className="w-full text-xs md:text-sm text-[#1f1f1f] dark:text-slate-100 placeholder:text-slate-400 font-medium bg-transparent border-0 p-0 focus:outline-none"
              />
            </div>

            {/* AI Suggestion Pop-in Drawer on Paste */}
            {showAiSuggestion && (
              <div className="mx-3.5 mt-2.5 animate-in slide-in-from-right-4 duration-300">
                <AiSuggestionDrawer
                  isOpen={showAiSuggestion}
                  onClose={() => setShowAiSuggestion(false)}
                  onApply={handleApplyAiSuggestion}
                  formattedHtml={aiSuggestionHtml}
                  originalText={aiSuggestionRaw}
                  summary={aiSuggestionSummary}
                  isLoading={isFormattingAi}
                  onReformat={() => handlePasteBlob(aiSuggestionRaw)}
                />
              </div>
            )}

            {/* Rich Text Editor Body */}
            <div className="flex-1 min-h-[160px] p-2 sm:p-3 flex flex-col overflow-y-auto">
              {mention && (
                <MentionMenu
                  query={mention.query}
                  contacts={mentionSuggestions}
                  activeIndex={mentionIndex}
                  top={mention.top}
                  left={mention.left}
                  onChoose={chooseMention}
                />
              )}
              <RichTextEditor
                ref={richEditorRef}
                value={bodyHtml}
                onChange={(html, text) => {
                  setBodyHtml(html);
                  setBody(text);
                }}
                onMentionChange={(next) => {
                  setMention((current) => {
                    if (sameMention(current, next)) return current;
                    if (current?.query !== next?.query) setMentionIndex(0);
                    return next;
                  });
                }}
                onAttachFiles={(files) => {
                  void filesToAttachments(files).then(({ attachments: next, errors }) => {
                    if (errors[0]) setSendError(errors[0]);
                    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
                  });
                }}
                onFileError={(message) => setSendError(message)}
                onPasteBlob={handlePasteBlob}
                onCleanWithAi={() => handlePasteBlob(body)}
                isAiProcessing={isFormattingAi}
                placeholder="Write your email… Type @ to add someone"
                minHeight="140px"
                maxHeight="100%"
                toolbarPosition="bottom"
                showToolbarDefault={showFormattingToolbar}
                onKeyDown={(e) => {
                  if (mention && mentionSuggestions.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setMentionIndex((index) => (index + 1) % mentionSuggestions.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setMentionIndex((index) => (index - 1 + mentionSuggestions.length) % mentionSuggestions.length);
                      return;
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      e.preventDefault();
                      chooseMention(mentionSuggestions[Math.min(mentionIndex, mentionSuggestions.length - 1)]);
                      return;
                    }
                  }
                  if (mention && e.key === 'Escape') {
                    e.preventDefault();
                    setMention(null);
                    return;
                  }
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    handleSend();
                    return;
                  }
                  if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'b')) {
                    e.preventDefault();
                    setShowCcBcc(true);
                    return;
                  }
                }}
              />
            </div>

            {/* Attachments preview */}
            {attachments.length > 0 && (
              <div className="px-3.5 py-2 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 flex flex-wrap gap-1.5">
                {attachments.map((att, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-[#1f1f1f] dark:text-slate-200 font-medium shadow-2xs"
                  >
                    <Paperclip className="w-3 h-3 text-blue-600" />
                    <span className="truncate max-w-[130px]">{att.name}</span>
                    <span className="text-[10px] text-slate-500">({att.size})</span>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-slate-400 hover:text-red-600 ml-1 p-0.5"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Error banner */}
            {statusNotice && (
              <div className="mx-3 mb-2 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-950">
                {statusNotice}
              </div>
            )}

            {sendError && (
              <div className="m-3 p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{sendError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setSendError(null)}
                  className="text-red-400 hover:text-red-600 p-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Gmail Signature Bottom Action Bar */}
            <div className="px-3.5 py-2.5 border-t border-slate-200 dark:border-slate-800 bg-[#f8fafc] dark:bg-[#181d26] flex items-center justify-between select-none">
              <div className="flex items-center gap-2">
                {/* Gmail Primary Blue Send Pill */}
                <ScheduleSendButton
                  disabled={!toAddress.trim() || !subject.trim() || !hasSendableContent(body, bodyHtml, attachments.length) || !fromInboxId}
                  sending={isSendingLive}
                  label="Send"
                  onSend={() => handleSend()}
                  onSchedule={handleSchedule}
                />

                {/* Attachment Input */}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={async (e) => {
                    const files = Array.from(e.target.files || []);
                    e.target.value = '';
                    const { attachments: next, errors } = await filesToAttachments(files);
                    if (errors[0]) setSendError(errors[0]);
                    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
                  }}
                />

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="p-2 text-slate-600 dark:text-slate-300 hover:text-black dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800 rounded-full transition cursor-pointer"
                  title="Attach files"
                >
                  <Paperclip className="w-4 h-4" />
                </button>

                {/* AI Assist */}
                <button
                  type="button"
                  onClick={handleAiDraftSubjectAndBody}
                  disabled={isDraftingAi}
                  className="p-2 text-indigo-700 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded-full transition cursor-pointer flex items-center gap-1"
                  title="AI Draft Assistant"
                >
                  <Sparkles className={`w-4 h-4 ${isDraftingAi ? 'animate-spin' : ''}`} />
                </button>

                {/* Formatting Options Toggle */}
                <button
                  type="button"
                  onClick={() => setShowFormattingToolbar((prev) => !prev)}
                  title="Formatting options (Bold, Italics, Underline, Lists)"
                  className={`p-2 rounded-full transition cursor-pointer flex items-center justify-center ${
                    showFormattingToolbar
                      ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 font-bold'
                      : 'text-slate-600 dark:text-slate-300 hover:text-black dark:hover:text-white hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="font-serif font-bold underline text-xs leading-none px-1">A</span>
                </button>

                {/* Emoji Quick Insert */}
                <EmojiMenu
                  className="text-slate-600"
                  onPick={(emoji) => richEditorRef.current?.insertHtmlAtCursor(emoji)}
                />
              </div>

              {/* Discard Draft Trash Button on Right */}
              <button
                type="button"
                onClick={handleDiscardDraft}
                className="p-2 text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-full transition cursor-pointer"
                title="Discard draft"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  );
};

