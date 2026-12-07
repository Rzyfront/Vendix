import { Injectable } from '@nestjs/common';

/** What the outbound worker knows about a campaign email about to be sent. */
export interface CampaignEmailRenderInput {
  message_id: number;
  campaign_id: number;
  store_id: number;
  customer_id: number | null;
  to: string;
  /** Subject saved on the message (campaign subject, placeholders already applied). */
  subject: string | null;
}

/**
 * `null`: the campaign has no email template, send the plain text as always.
 * `ok: false`: it has one but it cannot be rendered (deleted, inactive).
 */
export type CampaignEmailRenderResult =
  | null
  | { ok: false; reason: string }
  | { ok: true; subject: string; html: string; text: string };

export interface CampaignEmailRenderer {
  render(input: CampaignEmailRenderInput): Promise<CampaignEmailRenderResult>;
}

/**
 * QUI-1131 · Lets the CRM (which owns campaigns and the email templates) plug
 * its per-recipient HTML renderer into the generic outbound worker without
 * `messaging/` importing any domain module.
 */
@Injectable()
export class CampaignEmailRendererRegistry {
  private renderer: CampaignEmailRenderer | null = null;

  register(renderer: CampaignEmailRenderer): void {
    this.renderer = renderer;
  }

  get(): CampaignEmailRenderer | null {
    return this.renderer;
  }
}
