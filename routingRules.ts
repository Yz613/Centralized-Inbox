import type { D1Database } from '@cloudflare/workers-types';

export type RoutingRuleMatchType = 'sender' | 'domain' | 'subject_contains' | 'recipient_alias';

export interface RoutingRule {
  id: string;
  matchType: RoutingRuleMatchType;
  matchValue: string;
  targetProjectId: string;
  targetStream?: 'primary' | 'feed' | 'paper_trail' | null;
  autoArchive?: boolean;
  hitCount: number;
  createdAt: string;
}

function normalizeMatchValue(matchType: RoutingRuleMatchType, raw: string): string {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (matchType === 'domain') {
    return cleaned.replace(/^@+/, '');
  }
  return cleaned;
}

export async function listRoutingRules(db: D1Database): Promise<RoutingRule[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, match_type, match_value, target_project_id, target_stream, auto_archive, hit_count, created_at
         FROM routing_rules
         ORDER BY created_at DESC`
      )
      .all<any>();
    return (results || []).map((row: any) => ({
      id: row.id,
      matchType: row.match_type as RoutingRuleMatchType,
      matchValue: row.match_value,
      targetProjectId: row.target_project_id,
      targetStream: row.target_stream || null,
      autoArchive: Boolean(row.auto_archive),
      hitCount: Number(row.hit_count) || 0,
      createdAt: row.created_at,
    }));
  } catch {
    return [];
  }
}

export async function upsertRoutingRule(
  db: D1Database,
  input: {
    matchType: RoutingRuleMatchType;
    matchValue: string;
    targetProjectId: string;
    targetStream?: 'primary' | 'feed' | 'paper_trail' | null;
    autoArchive?: boolean;
  }
): Promise<RoutingRule> {
  const matchValue = normalizeMatchValue(input.matchType, input.matchValue);
  if (!matchValue) throw new Error('Match value is required.');
  if (!input.targetProjectId) throw new Error('Target project is required.');

  const existing = await db
    .prepare('SELECT id, hit_count, created_at FROM routing_rules WHERE match_type = ? AND match_value = ? LIMIT 1')
    .bind(input.matchType, matchValue)
    .first<any>();

  const id = existing?.id || `rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = existing?.created_at || new Date().toISOString();
  const hitCount = Number(existing?.hit_count) || 0;

  await db
    .prepare(
      `INSERT OR REPLACE INTO routing_rules
       (id, match_type, match_value, target_project_id, target_stream, auto_archive, hit_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      input.matchType,
      matchValue,
      input.targetProjectId,
      input.targetStream || null,
      input.autoArchive ? 1 : 0,
      hitCount,
      createdAt
    )
    .run();

  return {
    id,
    matchType: input.matchType,
    matchValue,
    targetProjectId: input.targetProjectId,
    targetStream: input.targetStream || null,
    autoArchive: Boolean(input.autoArchive),
    hitCount,
    createdAt,
  };
}

export async function deleteRoutingRule(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM routing_rules WHERE id = ?').bind(id).run();
}

/**
 * Deterministic <1ms pre-AI routing rule match.
 * Priority order: exact sender -> recipient alias -> sender domain -> subject keyword.
 */
export async function matchRoutingRule(
  db: D1Database,
  email: { senderAddress?: string; recipientAddress?: string; subject?: string }
): Promise<RoutingRule | null> {
  const rules = await listRoutingRules(db);
  if (rules.length === 0) return null;

  const sender = (email.senderAddress || '').trim().toLowerCase();
  const senderDomain = sender.includes('@') ? sender.split('@')[1] : '';
  const recipient = (email.recipientAddress || '').trim().toLowerCase();
  const subject = (email.subject || '').trim().toLowerCase();

  const matched =
    (sender && rules.find((r) => r.matchType === 'sender' && r.matchValue === sender)) ||
    (recipient && rules.find((r) => r.matchType === 'recipient_alias' && r.matchValue === recipient)) ||
    (senderDomain && rules.find((r) => r.matchType === 'domain' && r.matchValue === senderDomain)) ||
    (subject && rules.find((r) => r.matchType === 'subject_contains' && r.matchValue && subject.includes(r.matchValue))) ||
    null;

  if (matched) {
    // Verify target project still exists before routing to it
    const proj = await db
      .prepare('SELECT id FROM projects WHERE id = ?')
      .bind(matched.targetProjectId)
      .first<any>();
    if (!proj) return null;

    await db
      .prepare('UPDATE routing_rules SET hit_count = hit_count + 1 WHERE id = ?')
      .bind(matched.id)
      .run()
      .catch(() => {});
  }

  return matched;
}
