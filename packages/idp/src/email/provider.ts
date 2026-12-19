import type { IdpConfig } from "../env.js";

export interface OutboundEmail {
  to: Array<{ email: string; name?: string }>;
  from: { email: string; name?: string };
  replyTo?: { email: string; name?: string };
  subject: string;
  html?: string;
  text: string;
  category: string;
  customArgs?: Record<string, string>;
}

export interface EmailProviderResult {
  status: number;
  providerMessageId: string | null;
}

export class EmailDeliveryFailed extends Error {
  readonly status: number;

  constructor(status: number) {
    super("Email delivery failed");
    this.name = "EmailDeliveryFailed";
    this.status = status;
  }
}

export interface EmailTransport {
  send(message: OutboundEmail): Promise<EmailProviderResult>;
}

export function createEmailTransport(config: IdpConfig): EmailTransport {
  switch (config.mailProvider) {
    case "test":
      return {
        async send() {
          return { status: 202, providerMessageId: null };
        },
      };
    case "sendgrid":
      return new SendGridEmailTransport(config);
  }
}

class SendGridEmailTransport implements EmailTransport {
  constructor(private readonly config: IdpConfig) {}

  async send(message: OutboundEmail): Promise<EmailProviderResult> {
    const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.sendgridApiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        personalizations: message.to.map((recipient) => ({ to: [recipient] })),
        from: message.from,
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        content: [
          { type: "text/plain", value: message.text },
          ...(message.html ? [{ type: "text/html", value: message.html }] : []),
        ],
        categories: ["norm-transactional", message.category],
        mail_settings: {
          bypass_list_management: { enable: true },
        },
        tracking_settings: {
          click_tracking: { enable: false, enable_text: false },
          open_tracking: { enable: false },
          subscription_tracking: { enable: false },
        },
        ...(message.customArgs ? { custom_args: message.customArgs } : {}),
      }),
    });
    if (!response.ok) throw new EmailDeliveryFailed(response.status);
    return {
      status: response.status,
      providerMessageId: response.headers.get("X-Message-Id")?.trim() || null,
    };
  }
}
