import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import nodemailer from 'nodemailer';
import { verifyMailConnection, fetchImapThreads, sendSmtpEmail, parseSkipTags } from './mailService';
import { cleanFormatText } from './src/utils/cleanFormatter';

dotenv.config();

const currentFilename: string = typeof import.meta !== 'undefined' && import.meta.url ? fileURLToPath(import.meta.url) : (process.argv[1] || '');
const currentDirname: string = path.dirname(currentFilename);

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '25mb' }));
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-helium';

// Lazy-initialized Gemini client
let aiClient: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return aiClient;
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
  });
});

app.get('/api/push/public-key', (_req, res) => {
  res.json({ configured: false });
});

let localUpdatedAt = new Date().toISOString();
const touchLocalRevision = () => { localUpdatedAt = new Date().toISOString(); };

app.get('/api/mail/revision', (_req, res) => {
  res.json({ revision: `${localThreads.length}:${localUpdatedAt}` });
});

app.post('/api/push/subscribe', (_req, res) => {
  res.status(501).json({ error: 'Phone alerts run on the deployed inbox.' });
});

app.delete('/api/push/subscribe', (_req, res) => {
  res.json({ success: true });
});

// Projects & Inboxes Mock/In-Memory Handlers for Local Dev
const localProjects: any[] = [
  {
    id: 'proj-default',
    name: 'General Workspace',
    description: 'Unified workspace for operations & communication channels',
    color: '#2563EB',
    accentColor: '#DBEAFE',
    createdAt: '2026-08-10T09:00:00Z',
    inboxIds: ['inbox-primary'],
  },
  {
    id: 'proj-apex',
    name: 'Apex SaaS Platform',
    description: 'B2B analytics cloud platform - customer operations & infrastructure',
    color: '#2563EB',
    accentColor: '#DBEAFE',
    createdAt: '2026-08-10T09:00:00Z',
    inboxIds: ['inbox-apex-support', 'inbox-apex-admin', 'inbox-apex-notif', 'inbox-apex-wa'],
  },
  {
    id: 'proj-nordic',
    name: 'Nordic Living E-Commerce',
    description: 'Design decor store & international customer inquiries',
    color: '#0D9488',
    accentColor: '#CCFBF1',
    createdAt: '2026-08-15T10:30:00Z',
    inboxIds: [],
  },
  {
    id: 'proj-zenith',
    name: 'Zenith Ventures',
    description: 'Advisory, investor communications & partnership deals',
    color: '#7C3AED',
    accentColor: '#EDE9FE',
    createdAt: '2026-09-01T14:00:00Z',
    inboxIds: [],
  },
];

const localInboxes: any[] = [
  {
    id: 'inbox-primary',
    projectId: 'proj-default',
    name: 'Primary Support',
    email: 'support@example.com',
    channel: 'cloudflare',
    role: 'support',
    createdAt: '2026-08-10T09:00:00Z',
  },
];

const localThreads: any[] = [];

app.get('/api/projects', (req, res) => {
  res.json({ projects: localProjects });
});

app.post('/api/projects', (req, res) => {
  const p = req.body;
  const idx = localProjects.findIndex((item) => item.id === p.id);
  if (idx >= 0) {
    localProjects[idx] = { ...localProjects[idx], ...p };
  } else {
    localProjects.push(p);
  }
  res.json({ success: true, project: p });
});

app.put('/api/projects/:id', (req, res) => {
  const id = req.params.id;
  const idx = localProjects.findIndex((p) => p.id === id);
  if (idx >= 0) {
    localProjects[idx] = { ...localProjects[idx], ...req.body };
  }
  res.json({ success: true });
});

app.delete('/api/projects/:id', (req, res) => {
  const id = req.params.id;
  const idx = localProjects.findIndex((p) => p.id === id);
  if (idx >= 0) {
    localProjects.splice(idx, 1);
  }
  for (let i = localInboxes.length - 1; i >= 0; i--) {
    if (localInboxes[i].projectId === id) localInboxes.splice(i, 1);
  }
  for (let i = localThreads.length - 1; i >= 0; i--) {
    if (localThreads[i].projectId === id) localThreads.splice(i, 1);
  }
  touchLocalRevision();
  res.json({ success: true, deletedId: id });
});

app.get('/api/inboxes', (req, res) => {
  res.json({ inboxes: localInboxes });
});

app.post('/api/inboxes', (req, res) => {
  const inbox = req.body;
  const idx = localInboxes.findIndex((i) => i.id === inbox.id);
  if (idx >= 0) {
    localInboxes[idx] = { ...localInboxes[idx], ...inbox };
  } else {
    localInboxes.push(inbox);
  }
  res.json({ success: true, inbox });
});

app.put('/api/inboxes/:id', (req, res) => {
  const id = req.params.id;
  const idx = localInboxes.findIndex((i) => i.id === id);
  if (idx >= 0) {
    localInboxes[idx] = { ...localInboxes[idx], ...req.body };
  }
  res.json({ success: true });
});

app.delete('/api/inboxes/:id', (req, res) => {
  const id = req.params.id;
  const idx = localInboxes.findIndex((i) => i.id === id);
  if (idx >= 0) {
    localInboxes.splice(idx, 1);
  }
  res.json({ success: true });
});

app.get('/api/threads', (req, res) => {
  const { projectId, inboxId } = req.query;
  let result = localThreads;
  if (projectId && projectId !== 'all') {
    result = result.filter((t) => t.projectId === projectId);
  }
  if (inboxId && inboxId !== 'all') {
    result = result.filter((t) => t.inboxId === inboxId);
  }
  res.json({ threads: result });
});

app.post('/api/threads', (req, res) => {
  const t = req.body;
  const idx = localThreads.findIndex((item) => item.id === t.id);
  if (idx >= 0) {
    localThreads[idx] = { ...localThreads[idx], ...t };
  } else {
    localThreads.unshift(t);
  }
  res.json({ success: true, thread: t });
});

app.post('/api/threads/:id/read', (req, res) => {
  const t = localThreads.find((x) => x.id === req.params.id);
  if (t) { t.isRead = Boolean(req.body.isRead); touchLocalRevision(); }
  res.json({ success: true });
});

app.post('/api/threads/:id/star', (req, res) => {
  const t = localThreads.find((x) => x.id === req.params.id);
  if (t) { t.isStarred = Boolean(req.body.isStarred); touchLocalRevision(); }
  res.json({ success: true });
});

app.post('/api/threads/:id/archive', (req, res) => {
  const t = localThreads.find((x) => x.id === req.params.id);
  if (t) { t.isArchived = Boolean(req.body.isArchived); touchLocalRevision(); }
  res.json({ success: true });
});

app.post('/api/threads/:id/trash', (req, res) => {
  const t = localThreads.find((x) => x.id === req.params.id);
  if (t) {
    const isTrashed = Boolean(req.body.isTrashed);
    const keepArchived = req.body.restoreArchived === true;
    const currentTags = Array.isArray(t.tags) ? t.tags.map(String) : [];
    const cleaned = currentTags.filter((tag: string) => tag.toUpperCase() !== 'TRASH');
    t.tags = isTrashed ? [...cleaned, 'TRASH'] : cleaned;
    if (!isTrashed && !keepArchived) t.isArchived = false;
    touchLocalRevision();
  }
  res.json({ success: true, isTrashed: Boolean(req.body.isTrashed) });
});

app.post('/api/threads/:id/spam-review', (req, res) => {
  const { spamStatus } = req.body || {};
  if (!['suspected', 'not_spam'].includes(spamStatus)) {
    return res.status(400).json({ error: 'Invalid spam review.' });
  }
  const t = localThreads.find((x) => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Conversation not found.' });
  const reviewedAt = new Date().toISOString();
  t.spamStatus = spamStatus;
  t.spamReviewedAt = reviewedAt;
  if (spamStatus === 'not_spam') t.isArchived = false;
  touchLocalRevision();
  return res.json({ success: true, spamStatus, spamReviewedAt: reviewedAt });
});

app.put('/api/threads/:id', (req, res) => {
  const id = req.params.id;
  const idx = localThreads.findIndex((t) => t.id === id);
  if (idx >= 0) {
    const nextProjectId =
      typeof req.body?.projectId === 'string' && req.body.projectId.trim()
        ? req.body.projectId.trim()
        : undefined;
    const prev = localThreads[idx];
    localThreads[idx] = {
      ...prev,
      ...req.body,
      ...(nextProjectId && Array.isArray(prev.messages)
        ? { messages: prev.messages.map((m: any) => ({ ...m, projectId: nextProjectId })) }
        : {}),
    };
    touchLocalRevision();
  }
  res.json({ success: true });
});

app.delete('/api/threads/:id', (req, res) => {
  const id = req.params.id;
  const idx = localThreads.findIndex((t) => t.id === id);
  if (idx >= 0) {
    localThreads.splice(idx, 1);
    touchLocalRevision();
  }
  res.json({ success: true });
});

app.post('/api/messages', (req, res) => {
  const msg = req.body;
  if (msg?.threadId) {
    const existing = localThreads.find((t) => t.id === msg.threadId);
    if (existing) {
      existing.messages = Array.isArray(existing.messages) ? existing.messages : [];
      if (!existing.messages.some((m: any) => m.id === msg.id)) {
        existing.messages.push(msg);
        existing.messageCount = existing.messages.length;
        existing.lastMessageTimestamp = msg.timestamp || new Date().toISOString();
      }
    } else {
      localThreads.unshift({
        id: msg.threadId,
        projectId: msg.projectId || 'proj-default',
        inboxId: msg.inboxId || 'inbox-primary',
        channel: msg.channel || 'cloudflare',
        inboxRole: msg.inboxRole || 'general',
        subject: msg.subject || '(No Subject)',
        snippet: (msg.bodyText || '').slice(0, 80),
        participants: [msg.from, ...(msg.to || [])].filter(Boolean),
        lastMessageTimestamp: msg.timestamp || new Date().toISOString(),
        messageCount: 1,
        isRead: true,
        isStarred: false,
        isArchived: false,
        tags: msg.isOutgoing ? ['SENT'] : ['INBOX'],
        messages: [msg],
      });
    }
    touchLocalRevision();
  }
  res.json({ success: true, id: msg?.id });
});

// AI Smart Reply Generation
app.post('/api/ai/smart-reply', async (req, res) => {
  try {
    const {
      threadSubject,
      latestMessage,
      senderName,
      inboxEmail,
      inboxRole,
      channel,
      tone,
      userInstructions,
    } = req.body;

    const ai = getGenAI();
    if (!ai) {
      // High quality fallback templates if API key is not configured yet
      const fallbackReplies: Record<string, string> = {
        support: `Hello ${senderName || 'there'},\n\nThank you for reaching out to our support team. We have received your message regarding "${threadSubject || 'your inquiry'}" and are actively looking into it.\n\nCould you please confirm if this is still occurring on your end? We'll follow up shortly with a resolution.\n\nBest regards,\nSupport Team (${inboxEmail})`,
        admin: `Hi ${senderName || 'there'},\n\nThank you for the update. I have reviewed the details for "${threadSubject || 'this item'}" and approved the requested changes.\n\nPlease let me know if any further documentation or sign-off is needed from our side.\n\nRegards,\nOperations & Admin (${inboxEmail})`,
        notifications: `Acknowledged. The alert for "${threadSubject || 'System Alert'}" has been noted and assigned for verification.\n\n-- Automated acknowledgment from ${inboxEmail}`,
        general: `Hi ${senderName || 'there'},\n\nThanks for reaching out! Regarding "${threadSubject || 'your message'}", we've received your note and will get back to you with next steps shortly.\n\nBest,\n${inboxEmail}`,
      };

      const fallbackText = fallbackReplies[inboxRole] || fallbackReplies.general;
      return res.json({
        reply: fallbackText,
        source: 'template_fallback',
        suggestions: [
          'Thanks for the update, will check immediately.',
          'Acknowledged, our team is on it.',
          'Could you provide additional logs/details?',
        ],
      });
    }

    const prompt = `You are assisting an email/message user replying to an incoming message in a project unified inbox.
Originating Inbox Account: ${inboxEmail} (${channel} - Role: ${inboxRole})
Thread Subject: ${threadSubject || 'No Subject'}
Sender: ${senderName || 'Sender'}
Incoming Message Body:
"""
${latestMessage || ''}
"""

Tone requested: ${tone || 'professional, concise, and helpful'}
Additional user guidance: ${userInstructions || 'Address the issue directly and offer clear next steps.'}

Instructions:
1. Generate an appropriate, polished draft reply written from the perspective of "${inboxEmail}".
2. Adapt tone to the inbox role:
   - If "support": empathetic, solution-oriented, clear.
   - If "admin": decisive, clear, polite.
   - If "notifications": short acknowledgement or triage note.
   - If chat (WhatsApp/Instagram): natural conversational brevity.
3. Provide 3 short one-line quick-reply options as well.
4. Output strict JSON with format:
{
  "reply": "The complete draft reply text...",
  "suggestions": ["Quick option 1", "Quick option 2", "Quick option 3"]
}`;

    const response = await ai.models.generateContent({
      model: DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const text = response.text || '{}';
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {
        reply: text,
        suggestions: ['Sounds good!', 'Please clarify.', 'Received, thank you.'],
      };
    }

    return res.json(parsed);
  } catch (error: any) {
    console.error('Error generating smart reply:', error);
    res.status(500).json({
      error: 'Failed to generate smart reply',
      details: error?.message,
    });
  }
});

// AI Clean Formatting Endpoint
app.post('/api/ai/clean-format', async (req, res) => {
  try {
    const { text, subject, context } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const ai = getGenAI();
    if (!ai) {
      const local = cleanFormatText(text);
      return res.json({
        html: local.html,
        plainText: local.plainText,
        summary: local.summary,
        source: 'local_engine',
      });
    }

    const prompt = `You are a world-class executive email editor. A user has drafted an email or response and requested a clean, professional polish.
Your task is to take what they said and format and polish it so it reads clearly, eloquently, and effortlessly.

RULES:
1. PRESERVE INTENT, FACTS, & TONE: Keep all factual information, names, dates, amounts, and questions. Do not invent new facts or alter their authentic message.
2. NATURAL, COHESIVE PARAGRAPHS:
   - Group related sentences into natural paragraphs (2-4 sentences each).
   - DO NOT break every single sentence onto its own line.
   - Separate paragraphs with <p style="margin-bottom: 12px; line-height: 1.6;">...</p>.
3. REAL HTML LISTS:
   - If they list action items, deliverables, numbered steps, or questions, convert them into clean HTML <ul style="list-style-type: disc; margin: 12px 0; padding-left: 24px; line-height: 1.6;"> or <ol style="list-style-type: decimal; margin: 12px 0; padding-left: 24px; line-height: 1.6;"> with <li style="margin-bottom: 6px;"> items.
4. TASTEFUL EMPHASIS & NO UGLY UNDERLINES:
   - NEVER use <u> underline tags in emails (they look like broken links to recipients).
   - Only bold true action item labels or section headings (e.g., <b>Next steps:</b>). Do NOT bold random words, dates, or dollar amounts in running sentences.
5. GREETING & SIGN-OFF:
   - Keep greetings (e.g. "Hi Sarah,") and sign-offs (e.g. "Best regards,") on their own clean lines.

Raw text to format:
"""
${text}
"""

Return JSON in this format:
{
  "html": "<p style=\\"margin-bottom: 12px; line-height: 1.6;\\">...</p>...",
  "plainText": "Clean plain text version",
  "summary": "Short 1-sentence note of formatting applied (e.g., 'Polished grammar, grouped into clean paragraphs, and structured action items.')"
}`;

    const response = await ai.models.generateContent({
      model: DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const responseText = response.text || '{}';
    let parsed: any;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      const local = cleanFormatText(text);
      parsed = {
        html: local.html,
        plainText: local.plainText,
        summary: local.summary,
      };
    }

    const localFallback = cleanFormatText(text);
    return res.json({
      html: parsed.html || localFallback.html,
      plainText: parsed.plainText || localFallback.plainText,
      summary: parsed.summary || localFallback.summary,
      source: 'gemini_ai',
    });
  } catch (error: any) {
    console.error('Error clean-formatting text with AI:', error);
    const local = cleanFormatText(req.body?.text || '');
    return res.json({
      html: local.html,
      plainText: local.plainText,
      summary: local.summary,
      source: 'fallback',
    });
  }
});

// AI Project Summary
app.post('/api/ai/project-summary', async (req, res) => {
  try {
    const { projectName, inboxes, threads } = req.body;

    const ai = getGenAI();
    if (!ai) {
      return res.json({
        summary: `Summary for ${projectName}: Currently monitoring ${inboxes?.length || 0} inboxes. Total active threads: ${threads?.length || 0}. Key priorities include addressing pending customer support inquiries and reviewing administrative alerts.`,
        actionItems: [
          'Review unread support tickets',
          'Acknowledge administrative payout/audit updates',
          'Follow up on active client conversation threads',
        ],
      });
    }

    const threadSnippets = (threads || [])
      .slice(0, 10)
      .map(
        (t: any, idx: number) =>
          `[${idx + 1}] Inbox: ${t.inboxEmail} (${t.channel} / ${t.inboxRole}) | Subject: ${t.subject} | Status: ${t.isRead ? 'Read' : 'UNREAD'} | Snippet: ${t.snippet}`
      )
      .join('\n');

    const prompt = `You are a productivity executive assistant in a Unified Multi-Inbox Hub.
Project Name: "${projectName}"
Connected Inboxes: ${(inboxes || []).map((i: any) => `${i.name} (${i.email} [${i.type}])`).join(', ')}

Recent Inbound & Outbound Threads:
${threadSnippets}

Instructions:
Provide a concise, executive briefing of this project's inbox status:
1. High-level summary of what is happening across these inboxes (max 3 sentences).
2. Bulleted list of 3-4 concrete Action Items that require user attention.
3. Urgent item identification (if any).

Output strict JSON:
{
  "summary": "...",
  "actionItems": ["...", "..."],
  "urgentAlert": "..." (or null if none)
}`;

    const response = await ai.models.generateContent({
      model: DEFAULT_GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const text = response.text || '{}';
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {
        summary: text,
        actionItems: ['Check recent unread emails', 'Review pending replies'],
      };
    }

    return res.json(parsed);
  } catch (error: any) {
    console.error('Error in project summary:', error);
    res.status(500).json({
      error: 'Failed to generate project summary',
      details: error?.message,
    });
  }
});

// In-memory buffer for inbound emails received via forwarders/webhooks
interface InboundWebhookEmail {
  id: string;
  projectId: string;
  inboxId?: string;
  channel: string;
  role: string;
  from: { name: string; address: string };
  to: { name: string; address: string }[];
  subject: string;
  bodyText: string;
  receivedAt: string;
}

const inboundEmailBuffer: InboundWebhookEmail[] = [];

// Zoho / Generic Email Webhook Listener (for free-tier Zoho email forwarding)
app.post('/api/inbox/zoho/webhook', (req, res) => {
  try {
    const { from, to, subject, body, text, html, sender, recipient } = req.body;
    const projectId = (req.query.projectId as string) || req.body.projectId || 'proj-apex';
    const role = (req.query.role as string) || req.body.role || 'support';
    const inboxEmail = (req.query.email as string) || req.body.inboxEmail || 'support@apexanalytics.io';

    const fromAddress = sender || (typeof from === 'object' ? from.address || from.email : from) || 'incoming@zoho.com';
    const fromName = (typeof from === 'object' ? from.name : '') || fromAddress.split('@')[0];
    const toAddress = recipient || (typeof to === 'object' ? to.address || to.email : to) || inboxEmail;

    const emailItem: InboundWebhookEmail = {
      id: `zoho-inbound-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      projectId,
      channel: 'zoho',
      role,
      from: {
        name: fromName,
        address: fromAddress,
      },
      to: [{ name: inboxEmail, address: toAddress }],
      subject: subject || '(No Subject - Zoho Inbound)',
      bodyText: text || body || (html ? html.replace(/<[^>]*>?/gm, ' ').trim() : 'New message from Zoho'),
      receivedAt: new Date().toISOString(),
    };

    inboundEmailBuffer.unshift(emailItem);
    // Keep max 100 items
    if (inboundEmailBuffer.length > 100) inboundEmailBuffer.pop();

    console.log(`[Zoho Webhook] Ingested email "${emailItem.subject}" from ${emailItem.from.address} into project ${projectId}`);
    return res.status(200).json({ success: true, messageId: emailItem.id });
  } catch (error: any) {
    console.error('Error handling Zoho webhook:', error);
    return res.status(500).json({ error: 'Failed to ingest webhook', details: error?.message });
  }
});

// Retrieve inbound emails captured via webhook
app.get('/api/inbox/zoho/inbound', (req, res) => {
  const { projectId } = req.query;
  if (projectId && projectId !== 'all') {
    const filtered = inboundEmailBuffer.filter((m) => m.projectId === projectId);
    return res.json({ messages: filtered });
  }
  return res.json({ messages: inboundEmailBuffer });
});

// Verify Zoho SMTP App Password / connection
app.post('/api/inbox/zoho/verify-smtp', async (req, res) => {
  const { email, appPassword, host, port } = req.body;
  if (!email || !appPassword) {
    return res.status(400).json({ success: false, message: 'Email and App Password are required' });
  }

  const smtpHost = host || 'smtp.zoho.com';
  const smtpPort = Number(port) || 465;

  try {
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: {
        user: email,
        pass: appPassword,
      },
      connectionTimeout: 8000,
    });

    await transporter.verify();
    return res.json({
      success: true,
      message: `Successfully authenticated with ${smtpHost}:${smtpPort} as ${email}! Outbound dispatch ready.`,
    });
  } catch (err: any) {
    console.error('Zoho SMTP verification failed:', err);
    return res.status(401).json({
      success: false,
      message: err.message || 'SMTP Authentication failed. Ensure 2FA and Zoho App Password are used.',
    });
  }
});

// Real Outbound Zoho Email Dispatch via SMTP
app.post('/api/inbox/zoho/send-smtp', async (req, res) => {
  const { email, appPassword, to, subject, body, host, port } = req.body;
  if (!email || !appPassword || !to || !body) {
    return res.status(400).json({ success: false, message: 'Missing required sending parameters' });
  }

  const smtpHost = host || 'smtp.zoho.com';
  const smtpPort = Number(port) || 465;

  try {
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: {
        user: email,
        pass: appPassword,
      },
    });

    const info = await transporter.sendMail({
      from: email,
      to,
      subject: subject || 'No Subject',
      text: body,
    });

    return res.json({
      success: true,
      messageId: info.messageId,
      envelope: info.envelope,
    });
  } catch (err: any) {
    console.error('Zoho SMTP send error:', err);
    return res.status(500).json({
      success: false,
      message: err.message || 'Failed to send email through Zoho SMTP server',
    });
  }
});

// Real Unified Mail Verification Endpoint (IMAP & SMTP in parallel)
app.post('/api/mail/verify', async (req, res) => {
  try {
    const { email, password, appPassword, imapHost, imapPort, smtpHost, smtpPort } = req.body;
    const pwd = password || appPassword;
    if (!email || !pwd) {
      return res.status(400).json({ success: false, message: 'Email and App Password are required' });
    }

    const isZoho = email.toLowerCase().includes('zoho') || (imapHost && imapHost.includes('zoho'));
    const defaultImap = isZoho ? 'imap.zoho.com' : 'imap.gmail.com';
    const defaultSmtp = isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com';

    const result = await verifyMailConnection({
      email,
      password: pwd,
      imapHost: imapHost || defaultImap,
      imapPort: Number(imapPort) || 993,
      smtpHost: smtpHost || defaultSmtp,
      smtpPort: Number(smtpPort) || 465,
    });

    return res.json(result);
  } catch (error: any) {
    console.error('Mail verify error:', error);
    return res.status(500).json({
      success: false,
      message: error?.message || 'Verification process encountered an unexpected error',
    });
  }
});

// Real IMAP Email Synchronization Endpoint
app.post('/api/mail/fetch', async (req, res) => {
  try {
    const { email, password, appPassword, imapHost, imapPort, limit, projectId, inboxId, role, channel } = req.body;
    const pwd = password || appPassword;
    if (!email || !pwd) {
      return res.status(400).json({ success: false, message: 'Email and App Password are required' });
    }

    const isZoho = channel === 'zoho' || email.toLowerCase().includes('zoho') || (imapHost && imapHost.includes('zoho'));
    const host = imapHost || (isZoho ? 'imap.zoho.com' : 'imap.gmail.com');

    const threads = await fetchImapThreads({
      config: {
        email,
        password: pwd,
        imapHost: host,
        imapPort: Number(imapPort) || 993,
        smtpHost: '',
      },
      limit: Number(limit) || 20,
      projectId,
      inboxId,
      role,
      channel: channel || (isZoho ? 'zoho' : 'gmail'),
      skipTags: parseSkipTags(process.env.WARMUP_FILTER_TAGS),
    });

    return res.json({ success: true, threads });
  } catch (error: any) {
    console.error('IMAP fetch error:', error);
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to fetch emails via IMAP',
    });
  }
});

// Real SMTP Email Sending Endpoint
app.post('/api/mail/send', async (req, res) => {
  try {
    const { email, password, appPassword, smtpHost, smtpPort, to, cc, bcc, subject, body, text, html, inReplyTo, references, attachments } = req.body;
    const pwd = password || appPassword;
    if (!email || !pwd || !to) {
      return res.status(400).json({ success: false, message: 'Missing required sending parameters (email, password, to)' });
    }

    const isZoho = email.toLowerCase().includes('zoho') || (smtpHost && smtpHost.includes('zoho'));
    const host = smtpHost || (isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com');
    const port = Number(smtpPort) || 465;

    const result = await sendSmtpEmail({
      config: {
        email,
        password: pwd,
        imapHost: '',
        smtpHost: host,
        smtpPort: port,
      },
      to,
      cc,
      bcc,
      subject: subject || 'No Subject',
      text: text || body || '',
      html,
      inReplyTo,
      references,
      attachments,
    });

    return res.json(result);
  } catch (error: any) {
    console.error('SMTP send error:', error);
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to send email via SMTP',
    });
  }
});

// Batch import emails for local dev server
app.post('/api/import/batch', (req, res) => {
  try {
    const { threads } = req.body;
    const threadList = Array.isArray(threads) ? threads : [];
    let messageCount = 0;
    for (const t of threadList) {
      if (Array.isArray(t.messages)) {
        messageCount += t.messages.length;
      }
      const idx = localThreads.findIndex((x) => x.id === t.id);
      if (idx >= 0) localThreads[idx] = { ...localThreads[idx], ...t };
      else localThreads.unshift(t);
    }
    if (threadList.length > 0) touchLocalRevision();
    return res.json({
      success: true,
      threadsImported: threadList.length,
      messagesImported: messageCount,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to import' });
  }
});

// Test/Verify Inbox connection
app.post('/api/inbox/test-connection', async (req, res) => {
  const { type, email, host, port, password, appPassword } = req.body;
  const pwd = password || appPassword;

  // If password provided, run real check
  if (pwd && email) {
    try {
      const isZoho = type === 'zoho' || email.includes('@zoho') || (host && host.includes('zoho'));
      const defaultImap = isZoho ? 'imap.zoho.com' : 'imap.gmail.com';
      const defaultSmtp = isZoho ? 'smtp.zoho.com' : 'smtp.gmail.com';

      const result = await verifyMailConnection({
        email,
        password: pwd,
        imapHost: host && host.startsWith('imap') ? host : defaultImap,
        smtpHost: host && host.startsWith('smtp') ? host : defaultSmtp,
      });

      return res.json({
        success: result.success,
        type,
        email,
        status: result.success ? 'authenticated' : 'error',
        serverLatencyMs: result.imap.latencyMs || result.smtp.latencyMs || 120,
        lastSyncTimestamp: new Date().toISOString(),
        details: result,
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  }

  // Handshake ping simulation if no credentials provided yet
  setTimeout(() => {
    res.json({
      success: true,
      type,
      email,
      status: 'authenticated',
      serverLatencyMs: 84,
      lastSyncTimestamp: new Date().toISOString(),
      folderCount: 5,
    });
  }, 300);
});

async function startServer() {
  // Vite middleware in dev, static files in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
