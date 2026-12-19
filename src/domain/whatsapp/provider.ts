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
  send(req: SendRequest): Promise<{ providerMessageId: string }>;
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
  constructor(private log = true) {}

  async send(req: SendRequest) {
    this.sent.push(req);
    if (this.log) console.log(`[whatsapp:console] → ${req.to} (${req.templateName}): ${req.renderedBody}`);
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

export function createWhatsAppProvider(name: string): WhatsAppProvider {
  switch (name) {
    case 'console':
      return new ConsoleProvider();
    // 'interakt' / 'aisensy' adapters are added once the account is chosen and its API docs/key are available.
    default:
      return new NotConfiguredProvider();
  }
}
