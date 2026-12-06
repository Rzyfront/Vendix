import { Injectable } from '@nestjs/common';

const GRAPH_BASE = 'https://graph.facebook.com';
const GRAPH_TIMEOUT_MS = 20_000;
const MAX_SYNC_PAGES = 10;

export interface WhatsappGraphCredentials {
  waba_id: string;
  access_token: string;
  graph_version: string;
}

/** Row of `GET /{waba_id}/message_templates`. */
export interface MetaTemplateRow {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  rejected_reason?: string | null;
  components?: unknown;
}

export interface MetaTemplateSubmitResult {
  id: string | null;
  status: string | null;
  category: string | null;
}

/** Meta answered with an error, or could not be reached (`network`). */
export class WhatsappGraphError extends Error {
  constructor(
    message: string,
    readonly network = false,
  ) {
    super(message);
  }
}

/**
 * Thin Graph API client for message templates (native fetch, Bearer token).
 * Kept apart from the service so tests mock the network in one place.
 */
@Injectable()
export class WhatsappTemplatesGraphClient {
  /** `POST /{waba_id}/message_templates`: first submission. */
  create(
    creds: WhatsappGraphCredentials,
    body: {
      name: string;
      language: string;
      category: string;
      components: unknown;
    },
  ): Promise<MetaTemplateSubmitResult> {
    return this.submit(
      creds,
      `${GRAPH_BASE}/${creds.graph_version}/${creds.waba_id}/message_templates`,
      body,
    );
  }

  /** `POST /{meta_template_id}`: edit of a rejected/paused template. */
  edit(
    creds: WhatsappGraphCredentials,
    metaTemplateId: string,
    body: { category: string; components: unknown },
  ): Promise<MetaTemplateSubmitResult> {
    return this.submit(
      creds,
      `${GRAPH_BASE}/${creds.graph_version}/${metaTemplateId}`,
      body,
    );
  }

  /** Every template of the WABA, following `paging.next` (10 pages max). */
  async list(creds: WhatsappGraphCredentials): Promise<MetaTemplateRow[]> {
    const fields = 'id,name,language,category,status,rejected_reason,components';
    let url: string | null =
      `${GRAPH_BASE}/${creds.graph_version}/${creds.waba_id}/message_templates?fields=${fields}&limit=100`;
    const rows: MetaTemplateRow[] = [];
    for (let page = 0; url && page < MAX_SYNC_PAGES; page++) {
      const json = await this.request(creds, url, { method: 'GET' });
      const data = Array.isArray(json?.data) ? json.data : [];
      rows.push(...(data as MetaTemplateRow[]));
      url = typeof json?.paging?.next === 'string' ? json.paging.next : null;
    }
    return rows;
  }

  private async submit(
    creds: WhatsappGraphCredentials,
    url: string,
    body: unknown,
  ): Promise<MetaTemplateSubmitResult> {
    const json = await this.request(creds, url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      id: json?.id ? String(json.id) : null,
      status: typeof json?.status === 'string' ? json.status : null,
      category: typeof json?.category === 'string' ? json.category : null,
    };
  }

  private async request(
    creds: WhatsappGraphCredentials,
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
  ): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${creds.access_token}`,
        },
        signal: controller.signal,
      });
    } catch {
      throw new WhatsappGraphError('Meta no respondió.', true);
    } finally {
      clearTimeout(timer);
    }
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) {
      const error = json?.error ?? {};
      throw new WhatsappGraphError(
        String(
          error.error_user_msg ||
            error.error_user_title ||
            error.message ||
            `Error ${response.status}`,
        ),
      );
    }
    return json;
  }
}
