import React, { useRef, useState, useEffect, useMemo } from 'react';
import { Thread, InboxAccount } from '../types';
import { useInbox } from '../context/InboxContext';
import {
  Sparkles,
  Paperclip,
  X,
  ChevronDown,
  RefreshCw,
  FileText,
  CheckCircle2,
  AlertCircle,
  BookmarkPlus,
  CornerUpLeft,
  ReplyAll,
  Forward,
  Trash2,
  ExternalLink,
} from 'lucide-react';
import { ChannelBadge } from './ChannelBadge';
import { ContactAutosuggest } from './ContactAutosuggest';
import { parseAddress, searchContacts, type Contact } from '../utils/contacts';
import { splitRecipientAddresses as splitAddresses } from '../utils/recipientAddresses';
import {
  addMentionRecipient,
  defaultReplyRecipients,
  hasSendableContent,
  mergeMentionContacts,
  quotedReplyMessage,
  replyAllRecipients,
  resolveReplyInbox,
  singleReplyRecipients,
  uniqueRecipients,
  type RecipientChip,
} from '../utils/replyMentions';
import { escapeHtml, filesToAttachments } from '../utils/composeMedia';
import { plainTextFromHtml } from '../utils/emailFormatting';
import { formatScheduleLabel } from '../utils/scheduledMail';
import { ScheduleSendButton } from './ScheduleSendButton';
import { EmojiMenu } from './EmojiMenu';
import { MentionMenu, sameMention } from './MentionMenu';
import type { MentionAnchor } from './RichTextEditor';
import {
  deleteReplyTemplate,
  repliesForProject,
  saveReplyTemplate,
  SavedReply,
  getDraft,
  saveDraft,
  clearDraft,
} from '../utils/operatorPrefs';
import { RichTextEditor, type RichTextEditorRef } from './RichTextEditor';
import { AiSuggestionDrawer } from './AiSuggestionDrawer';
import { cleanFormatText } from '../utils/cleanFormatter';

interface ReplyComposerProps {
  thread: Thread;
  onSent?: () => void;
}

export const ReplyComposer: React.FC<ReplyComposerProps> = ({ thread, onSent }) => {
  const {
    projects,
    inboxes,
    sendReply,
    scheduleReply,
    isGoogleConnected,
    canSendFromInbox,
    connectGoogleAccount,
    canSendAsInbox,
    replyRequest,
    contacts,
    openComposeToContact,
    startForward,
    gmailSendAs,
  } = useInbox();

  // Strictly scope project inboxes to THIS thread's project (never the sidebar's selectedProjectId)
  const threadProjectInboxes = useMemo(
    () => inboxes.filter((i) => i.projectId === thread.projectId),
    [inboxes, thread.projectId]
  );

  const allOwnEmails = useMemo(
    () => inboxes.map((i) => i.email).filter((e): e is string => Boolean(e)),
    [inboxes]
  );

  const projectsById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  );

  // Find the exact inbox that originally received this message or matching recipient email within this project
  const defaultInbox = useMemo(
    () => resolveReplyInbox(thread, undefined, inboxes, threadProjectInboxes, gmailSendAs),
    [thread, inboxes, threadProjectInboxes, gmailSendAs]
  );

  const [selectedInboxId, setSelectedInboxId] = useState<string>(defaultInbox?.id || '');
  const [replyText, setReplyText] = useState(() => getDraft(thread.id)?.text || '');
  const [replyHtml, setReplyHtml] = useState(() => getDraft(thread.id)?.html || getDraft(thread.id)?.text || '');
  const [subjectText, setSubjectText] = useState(() => {
    const s = thread.subject || '';
    return s.startsWith('Re:') ? s : (s ? `Re: ${s}` : 'Re: (No Subject)');
  });
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [ccInput, setCcInput] = useState('');
  const [bccInput, setBccInput] = useState('');
  const [attachments, setAttachments] = useState<
    { name: string; size: string; type: string; contentBase64?: string }[]
  >([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const richEditorRef = useRef<RichTextEditorRef>(null);

  // AI formatting suggestion drawer states
  const [showAiSuggestion, setShowAiSuggestion] = useState(false);
  const [aiSuggestionHtml, setAiSuggestionHtml] = useState('');
  const [aiSuggestionRaw, setAiSuggestionRaw] = useState('');
  const [aiSuggestionSummary, setAiSuggestionSummary] = useState('');
  const [isFormattingAi, setIsFormattingAi] = useState(false);
  const [showFormattingToolbar, setShowFormattingToolbar] = useState(true);
  const [savedReplies, setSavedReplies] = useState<SavedReply[]>(() => repliesForProject(thread.projectId));
  const [isGeneratingAi, setIsGeneratingAi] = useState(false);
  const [aiSuggestions, setAiSuggestions] = useState<string[]>([]);
  const [aiTone, setAiTone] = useState<'support' | 'professional' | 'concise' | 'friendly'>('support');
  const [customAiPrompt, setCustomAiPrompt] = useState('');
  const [showAiModal, setShowAiModal] = useState(false);
  const [showSuccessToast, setShowSuccessToast] = useState(false);
  const [statusNotice, setStatusNotice] = useState('Queued — 5 seconds to undo.');
  const [isSendingLive, setIsSendingLive] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [isCollapsed, setIsCollapsed] = useState(true);
  const [includeQuote, setIncludeQuote] = useState(true);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [toRecipients, setToRecipients] = useState<RecipientChip[]>([]);
  const [toInput, setToInput] = useState('');
  const [quoteOpen, setQuoteOpen] = useState(true);
  const [mention, setMention] = useState<MentionAnchor | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const initializedThreadIdRef = useRef<string | null>(null);
  const lastProjectIdRef = useRef<string>(thread.projectId);
  const handledReplyTokenRef = useRef<number>(0);
  const userPickedInboxRef = useRef<boolean>(false);

  // Initialize reply composer state on mount or when switching threads
  useEffect(() => {
    if (initializedThreadIdRef.current === thread.id) return;
    initializedThreadIdRef.current = thread.id;
    lastProjectIdRef.current = thread.projectId;
    userPickedInboxRef.current = false;

    const targetMsg =
      [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
      thread.messages?.[thread.messages.length - 1];
    const target = resolveReplyInbox(thread, targetMsg, inboxes, threadProjectInboxes, gmailSendAs);
    const ownEmailsForTarget = target?.email ? [...allOwnEmails, target.email] : allOwnEmails;
    if (target) {
      setSelectedInboxId(target.id);
    }
    const s = thread.subject || '';
    setSubjectText(s.startsWith('Re:') ? s : (s ? `Re: ${s}` : 'Re: (No Subject)'));

    const draft = getDraft(thread.id);
    const draftHasAuthoredContent = Boolean(
      draft &&
        (draft.text?.trim() ||
          plainTextFromHtml(draft.html || '').trim() ||
          draft.cc?.trim() ||
          draft.bcc?.trim())
    );
    const draftMatchesProject = !draft?.projectId || draft.projectId === thread.projectId;

    setCcInput(draftHasAuthoredContent ? draft?.cc || '' : '');
    setBccInput(draftHasAuthoredContent ? draft?.bcc || '' : '');
    setShowCcBcc(Boolean(draftHasAuthoredContent && (draft?.cc?.trim() || draft?.bcc?.trim())));

    if (draft && draftHasAuthoredContent) {
      const loadedHtml = draft.html || (draft.text ? draft.text.replace(/\n/g, '<br>') : '');
      setReplyHtml(loadedHtml);
      setReplyText(draft.text || plainTextFromHtml(loadedHtml));
      richEditorRef.current?.replaceContent(loadedHtml);
      if (draft.subject) setSubjectText(draft.subject);
      if (draft.fromInboxId) {
        const draftInbox = inboxes.find((i) => i.id === draft.fromInboxId);
        // Only restore a draft's sender inbox if it belongs to this thread's project (or this project has no inboxes)
        if (
          draftInbox &&
          (threadProjectInboxes.length === 0 || draftInbox.projectId === thread.projectId)
        ) {
          setSelectedInboxId(draft.fromInboxId);
          userPickedInboxRef.current = true;
        }
      }
      if (draft.toList && draft.projectId && draftMatchesProject) {
        const parsedDraftRecipients = splitAddresses(draft.toList)
          .map((raw) => {
            const parsed = parseAddress(raw);
            return { name: parsed.name || parsed.address, address: parsed.address };
          })
          .filter((p) => p.address && p.address.includes('@'));
        if (parsedDraftRecipients.length > 0) {
          setToRecipients(parsedDraftRecipients);
        } else {
          setToRecipients(defaultReplyRecipients(thread, ownEmailsForTarget, targetMsg));
        }
      } else {
        setToRecipients(defaultReplyRecipients(thread, ownEmailsForTarget, targetMsg));
      }
    } else {
      setReplyText('');
      setReplyHtml('');
      richEditorRef.current?.replaceContent('');
      setToRecipients(defaultReplyRecipients(thread, ownEmailsForTarget, targetMsg));
    }
    setToInput('');
    setMention(null);
    setQuoteOpen(true);
  }, [thread.id]);

  // If this thread is moved to another project while open, immediately switch the sender inbox to the new project's inbox
  useEffect(() => {
    if (lastProjectIdRef.current === thread.projectId) return;
    lastProjectIdRef.current = thread.projectId;
    userPickedInboxRef.current = false;
    const targetMsg =
      [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
      thread.messages?.[thread.messages.length - 1];
    const nextTarget = resolveReplyInbox(thread, targetMsg, inboxes, threadProjectInboxes, gmailSendAs);
    if (nextTarget) {
      setSelectedInboxId(nextTarget.id);
    }
  }, [thread.projectId, thread, inboxes, threadProjectInboxes, gmailSendAs]);

  // Keep selectedInboxId synced to the best resolved default whenever inboxes finish loading or new thread messages arrive,
  // unless the user explicitly overrode the sender dropdown for this conversation.
  useEffect(() => {
    if (!defaultInbox?.id) return;
    if (!selectedInboxId || (!userPickedInboxRef.current && selectedInboxId !== defaultInbox.id)) {
      setSelectedInboxId(defaultInbox.id);
    }
  }, [selectedInboxId, defaultInbox?.id]);

  // Only persist a draft when the user actually authored content; clear it once emptied
  const hadDraftContentRef = useRef(Boolean(replyText.trim() || plainTextFromHtml(replyHtml).trim()));
  useEffect(() => {
    const hasAuthoredContent = Boolean(
      replyText.trim() ||
        plainTextFromHtml(replyHtml).trim() ||
        ccInput.trim() ||
        bccInput.trim()
    );
    if (!hasAuthoredContent) {
      if (hadDraftContentRef.current) {
        clearDraft(thread.id);
        hadDraftContentRef.current = false;
      }
      return;
    }
    hadDraftContentRef.current = true;
    const toList = toRecipients.map((person) => person.address).join(', ');
    saveDraft(thread.id, {
      text: replyText,
      html: replyHtml,
      subject: subjectText,
      cc: ccInput,
      bcc: bccInput,
      fromInboxId: selectedInboxId,
      projectId: thread.projectId,
      toList,
    });
  }, [replyText, replyHtml, subjectText, ccInput, bccInput, selectedInboxId, thread.id, thread.projectId, toRecipients]);

  // Only honor reply requests explicitly addressed to THIS thread
  useEffect(() => {
    if (!replyRequest || replyRequest.threadId !== thread.id) return;
    if (replyRequest.token === handledReplyTokenRef.current) return;
    handledReplyTokenRef.current = replyRequest.token;

    setIsCollapsed(false);
    const requestedMsg =
      replyRequest.message && (!replyRequest.message.threadId || replyRequest.message.threadId === thread.id)
        ? replyRequest.message
        : undefined;
    const targetMsg =
      requestedMsg ||
      [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
      thread.messages?.[thread.messages.length - 1];
    const target = resolveReplyInbox(thread, targetMsg, inboxes, threadProjectInboxes, gmailSendAs);
    if (target) {
      userPickedInboxRef.current = false;
      setSelectedInboxId(target.id);
    }
    const ownEmailsForTarget = target?.email ? [...allOwnEmails, target.email] : allOwnEmails;
    const recipients = defaultReplyRecipients(thread, ownEmailsForTarget, targetMsg);
    if (recipients.length > 0) {
      setToRecipients(recipients);
    }
    window.setTimeout(() => richEditorRef.current?.focus(), 40);
  }, [replyRequest, thread, inboxes, threadProjectInboxes, gmailSendAs, allOwnEmails]);

  const activeSenderInbox: InboxAccount | undefined = useMemo(() => {
    const found = inboxes.find((i) => i.id === selectedInboxId);
    if (found) return found;
    if (selectedInboxId.startsWith('sent-to-')) {
      const email = selectedInboxId.replace(/^sent-to-/, '');
      const carrier = defaultInbox || threadProjectInboxes[0] || inboxes[0];
      return {
        id: selectedInboxId,
        name: email.split('@')[0],
        email,
        channel: 'cloudflare',
        role: carrier?.role || 'general',
        projectId: thread.projectId || carrier?.projectId || 'default',
        badgeColor: carrier?.badgeColor || '#3B82F6',
        unreadCount: 0,
        status: 'connected',
        hasAppPassword: false,
        canServerSend: carrier?.canServerSend ?? true,
        sendProvider: 'cloudflare',
        receivingMode: 'routing',
        lastSyncedAt: new Date().toISOString(),
      };
    }
    return defaultInbox;
  }, [inboxes, selectedInboxId, defaultInbox, threadProjectInboxes, thread.projectId]);
  const isChatChannel = false;

  const excludeOwnEmails = useMemo(
    () => (activeSenderInbox?.email ? [...allOwnEmails, activeSenderInbox.email] : allOwnEmails),
    [allOwnEmails, activeSenderInbox?.email]
  );

  const recipientParticipant = toRecipients[0] || thread.participants.find(
    (p) => p.address !== activeSenderInbox?.email
  ) || thread.participants[0];
  const everyoneOnReply = replyAllRecipients(thread, excludeOwnEmails);
  const quotedMessage = quotedReplyMessage(thread);
  const mentionPool = useMemo(
    () => mergeMentionContacts(contacts, replyAllRecipients(thread, excludeOwnEmails), thread.projectId),
    [contacts, thread, excludeOwnEmails]
  );
  const mentionSuggestions = useMemo(() => {
    if (!mention) return [];
    const scoped = searchContacts(mentionPool, mention.query, {
      currentProjectId: thread.projectId,
      limit: 6,
      excludeAddresses: excludeOwnEmails,
      projectOnly: !mention.query.trim(),
    });
    if (scoped.length > 0 || mention.query.trim()) return scoped;
    return searchContacts(mentionPool, mention.query, {
      currentProjectId: thread.projectId,
      limit: 6,
      excludeAddresses: excludeOwnEmails,
    });
  }, [mention, mentionPool, thread.projectId, excludeOwnEmails]);

  const isLiveProvider = canSendFromInbox(activeSenderInbox);

  const refreshSavedReplies = () => setSavedReplies(repliesForProject(thread.projectId));

  useEffect(() => {
    refreshSavedReplies();
  }, [thread.projectId]);

  const addToRecipient = (person: RecipientChip) => {
    setToRecipients((current) => uniqueRecipients([...current, person], activeSenderInbox?.email));
    setToInput('');
  };

  const commitToInput = () => {
    const parsed = parseAddress(toInput);
    if (!parsed.address.includes('@')) return false;
    addToRecipient({ name: parsed.name || parsed.address, address: parsed.address });
    return true;
  };

  const chooseMention = (contact: Contact) => {
    const label = contact.name && !contact.name.includes('@') ? contact.name : contact.address;
    richEditorRef.current?.replaceActiveMention(label, contact.address);
    setMention(null);
    setToRecipients((current) => (
      addMentionRecipient(current, ccInput, { name: label, address: contact.address }, activeSenderInbox?.email).to
    ));
    window.setTimeout(() => richEditorRef.current?.focus(), 0);
  };

  const handleApplyAiSuggestion = (formattedHtml: string) => {
    setReplyHtml(formattedHtml);
    setReplyText(plainTextFromHtml(formattedHtml));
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
          subject: subjectText,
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
    const pending = parseAddress(toInput);
    const recipients = uniqueRecipients(
      [
        ...toRecipients,
        ...(pending.address.includes('@')
          ? [{ name: pending.name || pending.address, address: pending.address }]
          : []),
      ],
      activeSenderInbox?.email
    );
    if (recipients.length === 0) {
      setIsSendingLive(false);
      setSendError('Add at least one person in To.');
      return;
    }
    try {
      const res = await sendReply(thread.id, {
        text: replyText.trim(),
        html: replyHtml.trim() || undefined,
        fromInboxId: selectedInboxId,
        subject: subjectText,
        to: recipients.map((person) => person.address),
        cc: splitAddresses(ccInput),
        bcc: splitAddresses(bccInput),
        includeQuote,
        attachments: attachments.length > 0 ? attachments : undefined,
      });

      if (res && res.success === false) {
        setSendError(res.error || 'Failed to dispatch email');
        return;
      }

      clearDraft(thread.id);
      setReplyText('');
      setReplyHtml('');
      richEditorRef.current?.replaceContent('');
      setShowAiSuggestion(false);
      setAttachments([]);
      setStatusNotice('Queued — 5 seconds to undo.');
      setShowSuccessToast(true);
      setIsCollapsed(true);
      setTimeout(() => setShowSuccessToast(false), 3500);
      if (onSent) onSent();
    } catch (err: any) {
      setSendError(err?.message || 'Error occurred while sending');
    } finally {
      setIsSendingLive(false);
    }
  };

  const canSendReply = hasSendableContent(replyText, replyHtml, attachments.length);

  const handleSend = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!canSendReply) return;

    if (!isLiveProvider) {
      setSendError('Sign in with Gmail to send from this inbox — it is free and does not need paid SMTP.');
      return;
    }

    void executeSend();
  };

  const handleSchedule = (when: Date) => {
    if (!canSendReply) return;
    if (!isLiveProvider) {
      setSendError('Sign in with Gmail to send from this inbox — it is free and does not need paid SMTP.');
      return;
    }
    const pending = parseAddress(toInput);
    const recipients = uniqueRecipients(
      [
        ...toRecipients,
        ...(pending.address.includes('@')
          ? [{ name: pending.name || pending.address, address: pending.address }]
          : []),
      ],
      activeSenderInbox?.email
    );
    if (recipients.length === 0) {
      setSendError('Add at least one person in To.');
      return;
    }
    const saved = scheduleReply({
      threadId: thread.id,
      sendAt: when.toISOString(),
      text: replyText.trim() || plainTextFromHtml(replyHtml),
      html: replyHtml.trim() || undefined,
      fromInboxId: selectedInboxId,
      subject: subjectText,
      to: recipients.map((person) => person.address),
      cc: splitAddresses(ccInput),
      bcc: splitAddresses(bccInput),
      includeQuote,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
    if (!saved.ok) {
      setSendError(saved.error || 'Could not schedule this reply.');
      return;
    }
    clearDraft(thread.id);
    setReplyText('');
    setReplyHtml('');
    richEditorRef.current?.replaceContent('');
    setAttachments([]);
    setStatusNotice(`Scheduled for ${formatScheduleLabel(when)}. Leave this inbox open, or reopen it before then.`);
    setShowSuccessToast(true);
    setIsCollapsed(true);
    window.setTimeout(() => setShowSuccessToast(false), 6000);
  };

  const attachFiles = async (files: File[]) => {
    const { attachments: next, errors } = await filesToAttachments(files);
    if (errors[0]) setSendError(errors[0]);
    if (next.length > 0) setAttachments((prev) => [...prev, ...next]);
  };

  const handlePickFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await attachFiles(files);
  };

  // AI Smart Reply generator
  const handleGenerateSmartReply = async (tone = aiTone) => {
    setIsGeneratingAi(true);
    setSendError(null);
    try {
      const latestMsg =
        [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
        thread.messages[thread.messages.length - 1];
      const res = await fetch('/api/ai/smart-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: thread.id,
          userRequested: true,
          threadSubject: thread.subject,
          latestMessage: latestMsg ? latestMsg.bodyText : thread.snippet,
          senderName: latestMsg?.from?.name || recipientParticipant?.name || 'Customer',
          inboxEmail: activeSenderInbox?.email,
          inboxRole: activeSenderInbox?.role,
          channel: activeSenderInbox?.channel,
          tone,
          userInstructions: customAiPrompt || undefined,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSendError(data.error || 'Could not generate AI reply.');
        return;
      }
      if (data.reply) {
        const plain = String(data.reply);
        const html = plain
          .split(/\n\n+/)
          .map((p: string) => `<p style="margin-bottom: 12px; line-height: 1.6;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
          .join('');
        setReplyText(plain);
        setReplyHtml(html);
        richEditorRef.current?.replaceContent(html);
      }
      if (data.suggestions && Array.isArray(data.suggestions)) {
        setAiSuggestions(data.suggestions);
      }
    } catch (err: any) {
      console.error('AI Smart Reply Error:', err);
      setSendError(err?.message || 'AI draft generation failed.');
    } finally {
      setIsGeneratingAi(false);
      setShowAiModal(false);
    }
  };

  const handleSaveCurrentReply = () => {
    if (!replyText.trim()) return;
    saveReplyTemplate({
      projectId: thread.projectId,
      title: replyText.trim().slice(0, 42),
      body: replyText.trim(),
    });
    refreshSavedReplies();
  };

  // If collapsed: render authentic Gmail action pills (Reply all / Reply / Forward)
  if (isCollapsed) {
    const targetMsg =
      [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
      thread.messages?.[thread.messages.length - 1];
    const target = resolveReplyInbox(thread, targetMsg, inboxes, threadProjectInboxes, gmailSendAs);
    const ownEmailsForTarget = target?.email ? [...allOwnEmails, target.email] : excludeOwnEmails;
    const defaultRecipients = defaultReplyRecipients(thread, ownEmailsForTarget, targetMsg);
    const isMultiple = defaultRecipients.length > 1;

    return (
      <div id="reply-composer-anchor" className="ml-0 sm:ml-[52px] pt-5 pb-8 select-none">
        {showSuccessToast && (
          <div className="mb-3 p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{statusNotice}</span>
          </div>
        )}
        <div className="flex items-center gap-2.5 sm:gap-3 flex-wrap">
          {/* Default respond button: Reply all when >1 person, Reply when single person */}
          <button
            type="button"
            onClick={() => {
              if (target) {
                setSelectedInboxId(target.id);
              }
              setToRecipients(defaultRecipients);
              setIsCollapsed(false);
              window.setTimeout(() => richEditorRef.current?.focus(), 50);
            }}
            className="inline-flex items-center gap-2 px-6 py-2 rounded-full border border-[#dadce0] bg-white hover:bg-[#f1f3f4] text-[#444746] hover:text-[#202124] text-sm font-medium transition cursor-pointer shadow-none group"
            title={isMultiple ? 'Reply to all recipients in this thread' : 'Reply'}
          >
            {isMultiple ? (
              <ReplyAll className="w-4 h-4 text-[#444746]" />
            ) : (
              <CornerUpLeft className="w-4 h-4 text-[#444746]" />
            )}
            <span>{isMultiple ? 'Reply all' : 'Reply'}</span>
          </button>

          {/* When multiple people exist, provide an optional shortcut to reply to sender only */}
          {isMultiple && (
            <button
              type="button"
              onClick={() => {
                if (target) {
                  setSelectedInboxId(target.id);
                }
                setToRecipients(singleReplyRecipients(thread, ownEmailsForTarget, targetMsg));
                setIsCollapsed(false);
                window.setTimeout(() => richEditorRef.current?.focus(), 50);
              }}
              className="inline-flex items-center gap-2 px-6 py-2 rounded-full border border-[#dadce0] bg-white hover:bg-[#f1f3f4] text-[#444746] hover:text-[#202124] text-sm font-medium transition cursor-pointer shadow-none group"
              title="Reply only to the sender"
            >
              <CornerUpLeft className="w-4 h-4 text-[#444746]" />
              <span>Reply to sender</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              startForward(thread.id);
            }}
            className="inline-flex items-center gap-2 px-6 py-2 rounded-full border border-[#dadce0] bg-white hover:bg-[#f1f3f4] text-[#444746] hover:text-[#202124] text-sm font-medium transition cursor-pointer shadow-none group"
          >
            <Forward className="w-4 h-4 text-[#444746]" />
            <span>Forward</span>
          </button>

          {target?.email && (
            <span
              className="text-xs text-[#5f6368] font-medium px-2.5 py-1 rounded-full bg-slate-100/90 border border-slate-200/80"
              title={`Replies will be sent from ${target.email}`}
            >
              from <span className="text-[#202124] font-semibold">{target.email}</span>
            </span>
          )}

          {replyText.trim() && (
            <button
              type="button"
              onClick={() => setIsCollapsed(false)}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-semibold border border-amber-200 cursor-pointer"
            >
              <span>Draft in progress · Resume</span>
              <ChevronDown className="w-3 h-3 rotate-180" />
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div id="reply-composer-anchor" className="ml-0 sm:ml-[52px] rounded-2xl border border-slate-300 bg-white shadow-md p-3 sm:p-5 my-4">
      <div className="w-full space-y-2.5 sm:space-y-3">
        {/* Toast confirmation */}
      {showSuccessToast && (
        <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs flex items-center gap-2 shadow-2xs font-medium">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          <span>{statusNotice}</span>
        </div>
      )}

      {/* Originating Account Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[#1f1f1f] font-bold">Replying from:</span>
          <div className="relative inline-block">
            <select
              value={selectedInboxId}
              onChange={(e) => {
                userPickedInboxRef.current = true;
                setSelectedInboxId(e.target.value);
              }}
              className="appearance-none bg-slate-100 border border-slate-300 rounded-full py-1.5 pl-3 pr-8 text-xs font-bold text-[#1f1f1f] focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
            >
              {/* Strictly prioritize inboxes belonging to THIS thread's project */}
              {threadProjectInboxes.length > 0 && (
                <optgroup label={`${projectsById.get(thread.projectId)?.name || 'This Project'} Inboxes`}>
                  {threadProjectInboxes.map((inbox) => (
                    <option key={inbox.id} value={inbox.id}>
                      {inbox.email} ({inbox.name} - {inbox.channel.toUpperCase()})
                    </option>
                  ))}
                </optgroup>
              )}
              {inboxes.filter((i) => i.projectId !== thread.projectId).length > 0 && (
                <optgroup label="Other Project Inboxes">
                  {inboxes
                    .filter((i) => i.projectId !== thread.projectId)
                    .map((inbox) => {
                      const otherProjectName = projectsById.get(inbox.projectId)?.name;
                      return (
                        <option key={inbox.id} value={inbox.id}>
                          {inbox.email} ({inbox.name}{otherProjectName ? ` · ${otherProjectName}` : ''})
                        </option>
                      );
                    })}
                </optgroup>
              )}
              {!inboxes.some((i) => i.id === selectedInboxId) && activeSenderInbox && (
                <optgroup label="Original Recipient Address">
                  <option value={activeSenderInbox.id}>
                    {activeSenderInbox.email} (Sent to this address)
                  </option>
                </optgroup>
              )}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-slate-600 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>

          {activeSenderInbox && (
            <ChannelBadge
              channel={activeSenderInbox.channel}
              role={activeSenderInbox.role}
              showRole={true}
              size="sm"
            />
          )}
          {activeSenderInbox && threadProjectInboxes.length > 0 && activeSenderInbox.projectId !== thread.projectId && (
            defaultInbox?.id === activeSenderInbox.id ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-900 text-[11px] font-semibold">
                <span>Matched recipient address</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-semibold">
                <AlertCircle className="w-3 h-3 shrink-0" />
                <span>Different project inbox</span>
              </span>
            )
          )}
          {activeSenderInbox && (
            <span className="text-xs text-[#3c4043] font-semibold">
              {activeSenderInbox.sendProvider === 'resend'
                ? 'Sending directly via Resend'
                : activeSenderInbox.sendProvider === 'smtp' || activeSenderInbox.hasAppPassword || activeSenderInbox.appPassword || activeSenderInbox.zohoAppPassword
                ? 'Sending directly via SMTP'
                : activeSenderInbox.sendProvider === 'cloudflare' || activeSenderInbox.canServerSend || activeSenderInbox.channel === 'cloudflare' || canSendAsInbox(activeSenderInbox.email)
                ? 'Sending directly as this address'
                : isGoogleConnected
                ? 'Gmail relay · Reply-To this inbox'
                : ''}
            </span>
          )}
        </div>

        {/* AI Reply Trigger, Templates Drawer & Controls */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {savedReplies.length > 0 && (
            <button
              type="button"
              onClick={() => setTemplatesOpen(!templatesOpen)}
              className={`inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full transition cursor-pointer ${
                templatesOpen
                  ? 'bg-emerald-100 text-emerald-950 border border-emerald-400 font-bold'
                  : 'text-[#202124] hover:text-black hover:bg-slate-100 font-medium'
              }`}
              title={templatesOpen ? 'Hide templates' : 'Show saved reply templates'}
            >
              <BookmarkPlus className="w-3.5 h-3.5 text-emerald-700" />
              <span>Templates ({savedReplies.length})</span>
              <ChevronDown className={`w-3 h-3 transition-transform duration-150 ${templatesOpen ? 'rotate-180' : ''}`} />
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowAiModal(!showAiModal)}
            disabled={isGeneratingAi}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-gradient-to-r from-blue-50 to-indigo-50 text-indigo-900 border border-indigo-300 hover:from-blue-100 hover:to-indigo-100 transition shadow-2xs cursor-pointer"
          >
            <Sparkles className={`w-3.5 h-3.5 text-indigo-700 ${isGeneratingAi ? 'animate-spin' : ''}`} />
            <span>{isGeneratingAi ? 'Drafting...' : 'AI Draft'}</span>
          </button>

          {thread.decision?.selectedChoices?.safe_to_generate_draft &&
            thread.decision?.selectedChoices?.needs_reply && (
              <span className="hidden sm:inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-700 bg-indigo-50/80 px-2.5 py-0.5 rounded-full border border-indigo-200">
                ⚡ Clef suggests reply
              </span>
            )}

          {!isChatChannel && (
            <button
              type="button"
              onClick={() => setShowCcBcc(!showCcBcc)}
              className={`text-xs px-2.5 py-1 rounded-full transition cursor-pointer font-bold ${
                showCcBcc
                  ? 'bg-slate-300 text-[#1f1f1f]'
                  : 'text-[#3c4043] hover:text-black hover:bg-slate-100'
              }`}
            >
              {showCcBcc ? 'Hide CC' : 'CC/BCC'}
            </button>
          )}

          {/* Pop out to bottom-right floating window */}
          <button
            type="button"
            onClick={(e) => {
              if (e.shiftKey) {
                // Shift+click pops out to standalone browser window
                window.open(
                  `/?action=compose&thread=${encodeURIComponent(thread.id)}&popout=true`,
                  '_blank',
                  'width=640,height=620,menubar=no,status=no,toolbar=no'
                );
                setIsCollapsed(true);
                return;
              }
              openComposeToContact({
                toAddress: toRecipients.map((r) => r.address).join(', '),
                toName: toRecipients[0]?.name,
                projectId: thread.projectId,
                fromInboxId: selectedInboxId,
                subject: subjectText,
                body: replyText,
                html: replyHtml,
                threadId: thread.id,
                cc: ccInput ? splitAddresses(ccInput) : undefined,
                bcc: bccInput ? splitAddresses(bccInput) : undefined,
                isReply: true,
              });
              setIsCollapsed(true);
            }}
            className="inline-flex items-center gap-1.5 text-[#1f1f1f] hover:text-black font-semibold text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 transition cursor-pointer shadow-2xs"
            title="Pop out reply to bottom-right floating window (Shift+click for separate window)"
          >
            <ExternalLink className="w-3.5 h-3.5 text-slate-700" />
            <span className="hidden sm:inline">Pop out</span>
          </button>

          <button
            type="button"
            onClick={() => setIsCollapsed(true)}
            className="inline-flex items-center gap-1.5 text-[#1f1f1f] hover:text-black font-bold text-xs px-3 py-1.5 rounded-lg border border-slate-300 bg-slate-100 hover:bg-slate-200 transition cursor-pointer shadow-2xs"
            title="Drop down / collapse composer"
          >
            <ChevronDown className="w-3.5 h-3.5 text-slate-700" />
            <span>Collapse</span>
          </button>
        </div>
      </div>

      {!isLiveProvider && (
        <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-2 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200">
          <span>Sign in with Gmail to send from this address for free. Replies still come back to {activeSenderInbox?.email}.</span>
          <button
            type="button"
            onClick={() => connectGoogleAccount().catch(() => {})}
            className="shrink-0 px-2.5 py-1 rounded-lg bg-blue-600 text-white font-semibold"
          >
            Sign in
          </button>
        </div>
      )}

      {/* Templates Collapsible Drawer */}
      {templatesOpen && savedReplies.length > 0 && (
        <div className="p-3 bg-emerald-50/50 dark:bg-emerald-950/30 rounded-xl border border-emerald-200/70 dark:border-emerald-800/60 text-xs animate-in fade-in duration-100 space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-emerald-900 dark:text-emerald-200 flex items-center gap-1.5">
              <BookmarkPlus className="w-3.5 h-3.5 text-emerald-600" />
              Saved Templates for this Project
            </span>
            <button
              type="button"
              onClick={() => setTemplatesOpen(false)}
              className="text-slate-400 hover:text-slate-600 p-0.5"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {savedReplies.map((reply) => (
              <button
                key={reply.id}
                type="button"
                onClick={() => {
                  const b = reply.body;
                  const isHtml = b.includes('<p') || b.includes('<ul') || b.includes('<ol');
                  const html = isHtml ? b : b.split('\n\n').map(p => `<p style="margin-bottom: 12px; line-height: 1.6;">${p.replace(/\n/g, '<br>')}</p>`).join('');
                  const plain = isHtml ? b.replace(/<[^>]+>/g, '').trim() : b;
                  setReplyText(plain);
                  setReplyHtml(html);
                  richEditorRef.current?.replaceContent(html);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  deleteReplyTemplate(reply.id);
                  refreshSavedReplies();
                }}
                title="Click to insert · right-click to delete"
                className="text-[11px] bg-white dark:bg-slate-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 px-2.5 py-1 rounded-full border border-emerald-200 dark:border-emerald-700 transition shadow-2xs"
              >
                {reply.title}
              </button>
            ))}
            <button
              type="button"
              onClick={handleSaveCurrentReply}
              disabled={!replyText.trim()}
              className={`text-[11px] px-2.5 py-1 rounded-full border border-dashed transition flex items-center gap-1 ${
                replyText.trim()
                  ? 'border-emerald-400 text-emerald-700 hover:bg-emerald-100 dark:hover:bg-emerald-950/50 cursor-pointer'
                  : 'border-slate-300 text-slate-400 cursor-not-allowed'
              }`}
              title="Save current reply text as a new reusable template"
            >
              <span>+ Save current text as template</span>
            </button>
          </div>
        </div>
      )}

      {/* AI Assistant Options Tray */}
      {showAiModal && (
        <div className="p-3 bg-indigo-50/70 dark:bg-indigo-950/30 rounded-lg border border-indigo-200 dark:border-indigo-800/60 text-xs animate-in fade-in duration-150">
          <div className="flex items-center justify-between mb-2">
            <span className="font-semibold text-indigo-900 dark:text-indigo-200 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
              Generate Smart Reply with Gemini AI
            </span>
            <button
              onClick={() => setShowAiModal(false)}
              className="text-[#202124] hover:text-black p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 mb-2">
            <span className="text-[#1f1f1f] font-bold">Tone preset:</span>
            {(['support', 'professional', 'concise', 'friendly'] as const).map((tone) => (
              <button
                key={tone}
                type="button"
                onClick={() => {
                  setAiTone(tone);
                  handleGenerateSmartReply(tone);
                }}
                className={`px-2.5 py-1 rounded-lg text-xs capitalize font-bold transition cursor-pointer ${
                  aiTone === tone
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-white border border-slate-300 text-[#1f1f1f] hover:bg-slate-100'
                }`}
              >
                {tone === 'support' ? '🎧 Support Solution' : tone === 'professional' ? '👔 Formal / Admin' : tone === 'concise' ? '⚡ Quick Acknowledge' : '👋 Friendly'}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Optional: specific instructions (e.g. mention refund approved, request logs)..."
              value={customAiPrompt}
              onChange={(e) => setCustomAiPrompt(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleGenerateSmartReply()}
              className="flex-1 bg-white border border-indigo-300 rounded-lg px-3 py-1.5 text-xs text-[#1f1f1f] placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <button
              type="button"
              onClick={() => handleGenerateSmartReply()}
              disabled={isGeneratingAi}
              className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold text-xs flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              {isGeneratingAi ? <RefreshCw className="w-3 h-3 animate-spin" /> : 'Generate'}
            </button>
          </div>
        </div>
      )}

      {aiSuggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[#202124] font-bold">Quick insert:</span>
          {aiSuggestions.map((suggestion, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => {
                const nextText = replyText ? `${replyText}\n\n${suggestion}` : suggestion;
                const safeSuggestion = escapeHtml(suggestion);
                const nextHtml = replyHtml
                  ? `${replyHtml}<p style="margin-bottom: 12px; line-height: 1.6;">${safeSuggestion}</p>`
                  : `<p style="margin-bottom: 12px; line-height: 1.6;">${safeSuggestion}</p>`;
                setReplyText(nextText);
                setReplyHtml(nextHtml);
                richEditorRef.current?.replaceContent(nextHtml);
              }}
              className="text-xs bg-slate-100 hover:bg-slate-200 text-[#1f1f1f] font-medium px-2.5 py-1 rounded-full border border-slate-300 transition cursor-pointer"
            >
              + {suggestion}
            </button>
          ))}
        </div>
      )}

      <div className="space-y-2 text-xs">
        <div className="flex items-start gap-2">
          <span className="w-10 pt-2 text-[#1f1f1f] font-bold">To</span>
          <div className="flex-1 flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-2 py-1.5 focus-within:ring-2 focus-within:ring-blue-500/20 focus-within:border-blue-500">
            {toRecipients.map((person) => (
              <span
                key={person.address}
                className="inline-flex items-center gap-1 rounded-full bg-[#e8f0fe] border border-blue-200 px-2 py-0.5 font-semibold text-[#1f1f1f]"
              >
                <span className="max-w-[180px] truncate">{person.name && person.name !== person.address ? person.name : person.address}</span>
                <button
                  type="button"
                  onClick={() => setToRecipients((current) => current.filter((item) => item.address !== person.address))}
                  className="text-slate-500 hover:text-red-600"
                  title={`Remove ${person.address}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
            <div className="flex-1 min-w-[140px]">
              <ContactAutosuggest
                contacts={contacts}
                currentProjectId={thread.projectId}
                value={toInput}
                onChange={setToInput}
                onSelectContact={(contact) => addToRecipient({ name: contact.name, address: contact.address })}
                placeholder={toRecipients.length ? 'Add someone' : 'Name or email'}
                mode="single"
                excludeAddresses={[...toRecipients.map((person) => person.address), ...excludeOwnEmails].filter(Boolean)}
                className="w-full border-0 bg-transparent px-1 py-1 text-xs text-[#1f1f1f] placeholder:text-slate-500 focus:outline-none focus:ring-0"
                onInputKeyDown={(event) => {
                  if ((event.key === 'Enter' || event.key === ',' || event.key === 'Tab') && toInput.trim()) {
                    if (commitToInput()) event.preventDefault();
                  } else if (event.key === 'Backspace' && !toInput && toRecipients.length) {
                    setToRecipients((current) => current.slice(0, -1));
                  }
                }}
              />
            </div>
          </div>
          <div className="flex items-center gap-2 pt-2 font-bold text-[#3c4043] shrink-0">
            <button type="button" onClick={() => setShowCcBcc(true)} className="hover:text-black">Cc</button>
            <button type="button" onClick={() => setShowCcBcc(true)} className="hover:text-black">Bcc</button>
            {everyoneOnReply.length > toRecipients.length && (
              <button
                type="button"
                onClick={() => setToRecipients(everyoneOnReply)}
                className="text-blue-700 hover:text-blue-900"
              >
                Reply all
              </button>
            )}
            {toRecipients.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  const requestedMsg =
                    replyRequest &&
                    replyRequest.threadId === thread.id &&
                    replyRequest.message &&
                    (!replyRequest.message.threadId || replyRequest.message.threadId === thread.id)
                      ? replyRequest.message
                      : undefined;
                  const targetMsg =
                    requestedMsg ||
                    [...(thread.messages || [])].reverse().find((m) => !m.isOutgoing) ||
                    thread.messages?.[thread.messages.length - 1];
                  setToRecipients(singleReplyRecipients(thread, excludeOwnEmails, targetMsg));
                }}
                className="text-slate-500 hover:text-black font-semibold"
                title="Only reply to the sender and remove other recipients"
              >
                Reply to sender only
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Optional CC/BCC inputs */}
      {showCcBcc && !isChatChannel && (
        <div className="space-y-2 mb-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="w-10 text-[#1f1f1f] font-bold">CC:</span>
            <div className="flex-1">
              <ContactAutosuggest
                contacts={contacts}
                currentProjectId={thread.projectId}
                value={ccInput}
                onChange={setCcInput}
                placeholder="e.g. manager@apexanalytics.io, Sarah..."
                mode="multiple"
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-10 text-[#1f1f1f] font-bold">BCC:</span>
            <div className="flex-1">
              <ContactAutosuggest
                contacts={contacts}
                currentProjectId={thread.projectId}
                value={bccInput}
                onChange={setBccInput}
                placeholder="e.g. audit-archive@apexanalytics.io..."
                mode="multiple"
              />
            </div>
          </div>
        </div>
      )}

      {/* AI Suggestion Pop-in Drawer on Paste */}
      {showAiSuggestion && (
        <div className="mb-2.5 animate-in slide-in-from-right-4 duration-300">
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

      {/* Reply Message Input Area */}
      <div className="relative border border-slate-300 rounded-2xl overflow-visible focus-within:ring-2 focus-within:ring-blue-500/20 focus-within:border-blue-500 shadow-2xs bg-white">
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
          value={replyHtml}
          onChange={(html, text) => {
            setReplyHtml(html);
            setReplyText(text);
          }}
          onMentionChange={(next) => {
            setMention((current) => {
              if (sameMention(current, next)) return current;
              if (current?.query !== next?.query) setMentionIndex(0);
              return next;
            });
          }}
          onAttachFiles={(files) => { void attachFiles(files); }}
          onFileError={(message) => setSendError(message)}
          onPasteBlob={handlePasteBlob}
          onCleanWithAi={() => handlePasteBlob(replyText)}
          isAiProcessing={isFormattingAi}
          placeholder={
            isChatChannel
              ? `Type WhatsApp/Direct message from ${activeSenderInbox?.name}... (Press Shift+Enter for newline)`
              : `Reply to ${recipientParticipant?.name || 'recipient'}… Type @ to add someone`
          }
          minHeight={isChatChannel ? '72px' : '110px'}
          maxHeight="260px"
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
        {includeQuote && quotedMessage && (
          <div className="border-t border-slate-200 bg-slate-50 px-4 py-2.5">
            <button
              type="button"
              onClick={() => setQuoteOpen((open) => !open)}
              className="text-[11px] font-bold text-slate-600 hover:text-black"
            >
              {quoteOpen ? 'Hide original' : 'Show original'}
            </button>
            {quoteOpen && (
              <div className="mt-2 max-h-40 overflow-y-auto border-l-2 border-slate-300 pl-3 text-xs text-slate-700 whitespace-pre-wrap">
                <p className="font-semibold text-slate-800">
                  {quotedMessage.from?.name || quotedMessage.from?.address || 'Original message'}
                  {' · '}
                  {new Date(quotedMessage.timestamp).toLocaleString()}
                </p>
                {(quotedMessage.to?.length || quotedMessage.cc?.length) ? (
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    To: {(quotedMessage.to || []).map((person) => person.name || person.address).join(', ') || '—'}
                    {quotedMessage.cc?.length ? ` · Cc: ${quotedMessage.cc.join(', ')}` : ''}
                  </p>
                ) : null}
                <p className="mt-1">{quotedMessage.bodyText || thread.snippet || '(No message body)'}</p>
              </div>
            )}
          </div>
        )}

        {/* Attached files preview */}
        {attachments.length > 0 && (
          <div className="p-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap gap-2">
            {attachments.map((att, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-slate-300 text-xs text-[#1f1f1f] font-semibold shadow-2xs"
              >
                <FileText className="w-3.5 h-3.5 text-blue-600" />
                <span className="font-bold truncate max-w-[140px]">{att.name}</span>
                <span className="text-[11px] text-[#3c4043]">({att.size})</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-slate-600 hover:text-red-600 ml-1 rounded-full p-0.5 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Footer toolbar */}
        <div className="flex items-center justify-between px-4 py-2.5 bg-slate-50 border-t border-slate-200 text-xs flex-wrap gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <ScheduleSendButton
              disabled={!canSendReply}
              sending={isSendingLive}
              label={isChatChannel ? 'Send Message' : 'Send'}
              onSend={() => handleSend()}
              onSchedule={handleSchedule}
            />

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handlePickFiles}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Attach files"
              className="p-1.5 hover:bg-slate-200 rounded-full transition cursor-pointer text-[#202124] hover:text-black"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setShowFormattingToolbar((prev) => !prev)}
              title="Formatting options (Bold, Italics, Underline, Lists)"
              className={`p-1.5 rounded-full transition cursor-pointer flex items-center justify-center ${
                showFormattingToolbar
                  ? 'bg-blue-100 text-blue-700 font-bold'
                  : 'hover:bg-slate-200 text-[#202124] hover:text-black'
              }`}
            >
              <span className="font-serif font-bold underline text-xs leading-none px-1">A</span>
            </button>
            <button
              type="button"
              onClick={handleSaveCurrentReply}
              title="Save as reply template"
              className="p-1.5 hover:bg-slate-200 rounded-full transition cursor-pointer text-[#202124] hover:text-black"
            >
              <BookmarkPlus className="w-4 h-4" />
            </button>
            <EmojiMenu onPick={(emoji) => richEditorRef.current?.insertHtmlAtCursor(emoji)} />
            {activeSenderInbox?.signature && !isChatChannel && (
              <span className="text-xs text-[#3c4043] ml-2 hidden sm:inline truncate max-w-[200px] font-medium">
                Sig: {activeSenderInbox.signature.split('\n')[0]}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label className="hidden sm:flex items-center gap-1 text-xs text-[#202124] font-semibold cursor-pointer">
              <input
                type="checkbox"
                checked={includeQuote}
                onChange={(e) => setIncludeQuote(e.target.checked)}
              />
              Quote original
            </label>
            <button
              type="button"
              onClick={() => {
                clearDraft(thread.id);
                setReplyText('');
                setReplyHtml('');
                richEditorRef.current?.replaceContent('');
                setShowAiSuggestion(false);
                setAttachments([]);
                setIsCollapsed(true);
              }}
              className="p-1.5 text-slate-500 hover:text-red-600 hover:bg-red-50 rounded-full transition cursor-pointer"
              title="Discard draft"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Error alert if dispatch fails */}
      {sendError && (
        <div className="mt-2.5 p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs flex items-center justify-between dark:bg-red-950/40 dark:border-red-800 dark:text-red-300">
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
      </div>
    </div>
  );
};
