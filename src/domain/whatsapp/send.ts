import { and, desc, eq, isNull, or } from 'drizzle-orm';
import type { Config } from '../../config.js';
import type { Db } from '../../db/client.js';
import { trackedLinks, whatsappConsents, whatsappMessageEvents, whatsappMessages, whatsappOptOuts, whatsappTemplates } from '../../db/schema.js';
import { randomCode } from '../../lib/codes.js';
import { ProviderError, type WebhookResult, type WhatsAppProvider } from './provider.js';

export type Template = typeof whatsappTemplates.$inferSelect;
export type Message = typeof whatsappMessages.$inferSelect;

export const OPT_OUT_WORDS = new Set(['STOP', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPT OUT', 'OPTOUT', 'बंद', 'रोकें', 'रोको']);
export const OPT_IN_WORDS = new Set(['START', 'SUBSCRIBE', 'UNSTOP']);

export function renderTemplate(body: string, vars: Record<string, string>) {
  return body.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => vars[k] ?? `{{${k}}}`);
}

/** Hotel's own approved template for a purpose, else the platform default. */
export async function resolveTemplate(db: Db, hotelId: string | null, purpose: string, opts: { approvedOnly: boolean }) {
  const rows = await db
    .select()
    .from(whatsappTemplates)
    .where(
      and(
        eq(whatsappTemplates.purpose, purpose),
        eq(whatsappTemplates.isActive, true),
        hotelId ? or(eq(whatsappTemplates.hotelId, hotelId), isNull(whatsappTemplates.hotelId)) : isNull(whatsappTemplates.hotelId),
        opts.approvedOnly ? eq(whatsappTemplates.approvalStatus, 'approved') : undefined,
      ),
    )
    .orderBy(desc(whatsappTemplates.version));
  return rows.find((t) => t.hotelId === hotelId) ?? rows.find((t) => t.hotelId === null) ?? null;
}

export async function isOptedOut(db: Db, phone: string) {
  const [row] = await db.select({ p: whatsappOptOuts.phoneE164 }).from(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone));
  return Boolean(row);
}

async function hasConsent(db: Db, phone: string, hotelId: string | null) {
  const [row] = await db
    .select({ id: whatsappConsents.id })
    .from(whatsappConsents)
    .where(and(eq(whatsappConsents.phoneE164, phone), hotelId ? or(eq(whatsappConsents.hotelId, hotelId), isNull(whatsappConsents.hotelId)) : undefined))
    .limit(1);
  return Boolean(row);
}

/** Short link that records the click and redirects into the site; attributes the visit to WhatsApp. */
export async function createTrackedLink(
  db: Db,
  config: Config,
  args: { hotelId: string; source: 'whatsapp' | 'qr_scan' | 'other'; campaign: string; targetPath: string; guestId?: string | null },
) {
  for (let i = 0; i < 5; i++) {
    const code = randomCode(7);
    const [row] = await db
      .insert(trackedLinks)
      .values({ hotelId: args.hotelId, code, source: args.source, campaign: args.campaign, targetPath: args.targetPath, guestId: args.guestId ?? null })
      .onConflictDoNothing()
      .returning();
    if (row) return { ...row, url: `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/r/${code}` };
  }
  throw new Error('could not create tracked link');
}

export type SendArgs = {
  hotelId: string;
  phone: string;
  purpose: string;
  vars: Record<string, string>;
  guestId?: string | null;
  reviewId?: string | null;
  rewardCodeId?: string | null;
  /** Test sends to staff's own number skip the guest-consent check. */
  skipConsentCheck?: boolean;
  /** Use this exact template (preview/test of a draft). */
  template?: Template;
};

/**
 * The single way a WhatsApp message leaves the system. Always writes a whatsapp_messages row,
 * so every attempt (sent, failed, or suppressed because of STOP) is visible in the log.
 */
export async function sendTemplateMessage(deps: { db: Db; provider: WhatsAppProvider }, args: SendArgs): Promise<Message> {
  const { db, provider } = deps;
  const base = {
    hotelId: args.hotelId,
    guestId: args.guestId ?? null,
    phoneE164: args.phone,
    direction: 'outbound' as const,
    reviewId: args.reviewId ?? null,
    rewardCodeId: args.rewardCodeId ?? null,
  };
  const fail = async (status: 'failed' | 'suppressed_opt_out', code: string, message: string, extra: Partial<typeof whatsappMessages.$inferInsert> = {}) => {
    const [m] = await db
      .insert(whatsappMessages)
      .values({ ...base, ...extra, status, errorCode: code, errorMessage: message, failedAt: status === 'failed' ? new Date() : null })
      .returning();
    return m!;
  };

  // 1. Opt-out always wins, even for test sends.
  if (await isOptedOut(db, args.phone)) return fail('suppressed_opt_out', 'opted_out', 'Number replied STOP / was opted out; not sent');
  // 2. Business-initiated messages need recorded consent.
  if (!args.skipConsentCheck && !(await hasConsent(db, args.phone, args.hotelId))) return fail('failed', 'no_consent', 'No WhatsApp opt-in recorded for this number');
  // 3. Template (must be approved with Meta, except explicit test of a given template).
  const template = args.template ?? (await resolveTemplate(db, args.hotelId, args.purpose, { approvedOnly: true }));
  if (!template) return fail('failed', 'no_template', `No approved "${args.purpose}" template`);
  if (!template.providerTemplateName) return fail('failed', 'no_template', 'Template has no provider template name yet', { templateId: template.id });

  const renderedBody = renderTemplate(template.body, args.vars);
  const missing = template.variables.filter((v) => !args.vars[v]);
  if (missing.length) return fail('failed', 'missing_variables', `Missing values for: ${missing.join(', ')}`, { templateId: template.id, renderedBody });

  const [msg] = await db
    .insert(whatsappMessages)
    .values({ ...base, templateId: template.id, templateVersion: template.version, renderedBody, status: 'queued' })
    .returning();
  try {
    const { providerMessageId } = await provider.send({
      to: args.phone,
      templateName: template.providerTemplateName,
      language: template.language,
      bodyParams: template.variables.map((v) => args.vars[v]!),
      renderedBody,
    });
    const [u] = await db.update(whatsappMessages).set({ status: 'sent', providerMessageId, sentAt: new Date() }).where(eq(whatsappMessages.id, msg!.id)).returning();
    return u!;
  } catch (err) {
    const code = err instanceof ProviderError ? err.code : 'provider_error';
    const [u] = await db
      .update(whatsappMessages)
      .set({ status: 'failed', errorCode: code, errorMessage: String((err as Error).message ?? err).slice(0, 1000), failedAt: new Date() })
      .where(eq(whatsappMessages.id, msg!.id))
      .returning();
    return u!;
  }
}

/** Apply a provider webhook: delivery statuses, plus STOP/START replies. */
export async function applyWebhook(db: Db, result: WebhookResult) {
  const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 } as Record<string, number>;
  for (const s of result.statuses) {
    const [m] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.providerMessageId, s.providerMessageId));
    await db.insert(whatsappMessageEvents).values({
      messageId: m?.id ?? null,
      providerMessageId: s.providerMessageId,
      event: s.status,
      payload: s as never,
    });
    if (!m) continue;
    const at = s.at ?? new Date();
    if (s.status === 'failed') {
      await db.update(whatsappMessages).set({ status: 'failed', failedAt: at, errorCode: s.errorCode ?? 'delivery_failed', errorMessage: s.errorMessage ?? null }).where(eq(whatsappMessages.id, m.id));
    } else if ((RANK[s.status] ?? 0) >= (RANK[m.status] ?? -1)) {
      // statuses can arrive out of order; never move backwards (read → delivered)
      await db
        .update(whatsappMessages)
        .set({
          status: s.status,
          ...(s.status === 'sent' ? { sentAt: m.sentAt ?? at } : {}),
          ...(s.status === 'delivered' ? { deliveredAt: at } : {}),
          ...(s.status === 'read' ? { readAt: at, deliveredAt: m.deliveredAt ?? at } : {}),
        })
        .where(eq(whatsappMessages.id, m.id));
    }
  }
  for (const inb of result.inbound) {
    const phone = inb.from.startsWith('+') ? inb.from : `+${inb.from}`;
    const [row] = await db
      .insert(whatsappMessages)
      .values({ phoneE164: phone, direction: 'inbound', status: 'received', renderedBody: inb.text.slice(0, 4000), providerMessageId: inb.providerMessageId ?? null })
      .onConflictDoNothing()
      .returning();
    const word = inb.text.trim().toUpperCase().replace(/[.!]+$/, '');
    if (OPT_OUT_WORDS.has(word)) {
      await db.insert(whatsappOptOuts).values({ phoneE164: phone, source: 'reply_stop', inboundMessageId: row?.id ?? null }).onConflictDoNothing();
    } else if (OPT_IN_WORDS.has(word)) {
      // The guest themselves asked to receive messages again: that's fresh consent.
      await db.delete(whatsappOptOuts).where(eq(whatsappOptOuts.phoneE164, phone));
      await db.insert(whatsappConsents).values({ phoneE164: phone, source: 'reply_start', consentText: inb.text.slice(0, 200) });
    }
  }
}
