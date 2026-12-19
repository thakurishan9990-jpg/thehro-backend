import { randomUUID } from 'node:crypto';

export type SendRequest = {
  to: string; // E.164
  templateName: string; // name approved with Meta via the provider
  language: string;
  bodyParams: string[]; // values for {{1}}, {{2}} ... in order
  renderedBody: string; // for providers that want text + for logs
};

export type StatusUpdate = {
  providerMessageId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  at?: Date;
  errorCode?: string;
  errorMessage?: string;
};

export type InboundMessage = { from: string; text: string; providerMessageId?: string };

export type WebhookResult = { statuses: StatusUpdate[]; inbound: InboundMessage[]; raw: unknown };

export interface WhatsAppProvider {
  readonly name: string;
  /** Business-initiated message: needs a Meta-approved template. Charged by Meta. */
  send(req: SendRequest): Promise<{ providerMessageId: string }>;
  /** Free-form reply. Meta only allows it within 24h of the guest's last message, and doesn't charge for it. */
  sendText(to: string, body: string): Promise<{ providerMessageId: string }>;
  parseWebhook(body: unknown): WebhookResult;
}

export class ProviderError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Production default until a provider is picked: nothing is sent, every attempt is logged as failed. */
export class NotConfiguredProvider implements WhatsAppProvider {
  readonly name = 'none';
  async send(): Promise<never> {
    throw new ProviderError('provider_not_configured', 'WhatsApp provider is not set up yet (WHATSAPP_PROVIDER)');
  }
  async sendText(): Promise<never> {
    throw new ProviderError('provider_not_configured', 'WhatsApp provider is not set up yet (WHATSAPP_PROVIDER)');
  }
  parseWebhook(body: unknown): WebhookResult {
    return { statuses: [], inbound: [], raw: body };
  }
}

/**
 * Development/test provider: "sends" by logging, and accepts a simple webhook format so the
 * whole flow (delivery statuses, STOP replies) can be exercised without a real account:
 *   { "statuses": [{ "id": "...", "status": "delivered" }], "inbound": [{ "from": "+91...", "text": "STOP" }] }
 */
export class ConsoleProvider implements WhatsAppProvider {
  readonly name = 'console';
  readonly sent: SendRequest[] = [];
  readonly texts: { to: string; body: string }[] = [];
  constructor(private log = true) {}

  async send(req: SendRequest) {
    this.sent.push(req);
    if (this.log) console.log(`[whatsapp:console] → ${req.to} (${req.templateName}): ${req.renderedBody}`);
    return { providerMessageId: `console-${randomUUID()}` };
  }

  async sendText(to: string, body: string) {
    this.texts.push({ to, body });
    if (this.log) console.log(`[whatsapp:console] → ${to} (text): ${body}`);
    return { providerMessageId: `console-${randomUUID()}` };
  }

  parseWebhook(body: unknown): WebhookResult {
    const b = (body ?? {}) as { statuses?: { id: string; status: StatusUpdate['status']; error?: string }[]; inbound?: InboundMessage[] };
    return {
      statuses: (b.statuses ?? []).map((s) => ({ providerMessageId: s.id, status: s.status, errorMessage: s.error })),
      inbound: b.inbound ?? [],
      raw: body,
    };
  }
}

type MetaStatus = { id: string; status: string; timestamp?: string; errors?: { code?: number; title?: string; message?: string }[] };
type MetaMessage = { from: string; id: string; type: string; text?: { body?: string }; button?: { text?: string }; interactive?: { button_reply?: { title?: string } } };

/**
 * Meta WhatsApp Cloud API, called directly (no reseller).
 * Needs WHATSAPP_API_KEY (access token) and WHATSAPP_PHONE_NUMBER_ID from the Meta developer app.
 */
export class MetaCloudProvider implements WhatsAppProvider {
  readonly name = 'meta';
  constructor(
    private token: string,
    private phoneNumberId: string,
    private graphVersion: string,
  ) {}

  private async post(payload: Record<string, unknown>) {
    const res = await fetch(`https://graph.facebook.com/${this.graphVersion}/${this.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...payload }),
      signal: AbortSignal.timeout(15_000),
    }).catch((err) => {
      throw new ProviderError('provider_unreachable', `Could not reach WhatsApp: ${err?.message ?? err}`);
    });
    const data = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { code?: number; message?: string } };
    if (!res.ok || !data.messages?.[0]?.id) {
      throw new ProviderError(`meta_${data.error?.code ?? res.status}`, data.error?.message ?? `WhatsApp answered HTTP ${res.status}`);
    }
    return { providerMessageId: data.messages[0].id };
  }

  send(req: SendRequest) {
    return this.post({
      to: req.to.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: req.templateName,
        language: { code: req.language },
        components: req.bodyParams.length ? [{ type: 'body', parameters: req.bodyParams.map((text) => ({ type: 'text', text })) }] : [],
      },
    });
  }

  sendText(to: string, body: string) {
    return this.post({ to: to.replace(/^\+/, ''), type: 'text', text: { preview_url: true, body } });
  }

  parseWebhook(body: unknown): WebhookResult {
    const statuses: StatusUpdate[] = [];
    const inbound: InboundMessage[] = [];
    const entries = ((body as { entry?: unknown[] })?.entry ?? []) as { changes?: { value?: { statuses?: MetaStatus[]; messages?: MetaMessage[] } }[] }[];
    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        for (const s of change.value?.statuses ?? []) {
          if (!['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
          statuses.push({
            providerMessageId: s.id,
            status: s.status as StatusUpdate['status'],
            at: s.timestamp ? new Date(Number(s.timestamp) * 1000) : undefined,
            errorCode: s.errors?.[0]?.code !== undefined ? `meta_${s.errors[0].code}` : undefined,
            errorMessage: s.errors?.[0]?.message ?? s.errors?.[0]?.title,
          });
        }
        for (const m of change.value?.messages ?? []) {
          const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title;
          if (text) inbound.push({ from: m.from, text, providerMessageId: m.id });
        }
      }
    }
    return { statuses, inbound, raw: body };
  }
}

export function createWhatsAppProvider(config: {
  WHATSAPP_PROVIDER: string;
  WHATSAPP_API_KEY?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_GRAPH_VERSION: string;
}): WhatsAppProvider {
  switch (config.WHATSAPP_PROVIDER) {
    case 'console':
      return new ConsoleProvider();
    case 'meta':
      if (!config.WHATSAPP_API_KEY || !config.WHATSAPP_PHONE_NUMBER_ID) {
        console.warn('[whatsapp] WHATSAPP_PROVIDER=meta but WHATSAPP_API_KEY / WHATSAPP_PHONE_NUMBER_ID are missing; nothing will be sent');
        return new NotConfiguredProvider();
      }
      return new MetaCloudProvider(config.WHATSAPP_API_KEY, config.WHATSAPP_PHONE_NUMBER_ID, config.WHATSAPP_GRAPH_VERSION);
    default:
      return new NotConfiguredProvider();
  }
}
