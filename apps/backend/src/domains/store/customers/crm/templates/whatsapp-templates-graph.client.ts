import { Injectable } from '@nestjs/common';

const GRAPH_BASE = 'https://graph.facebook.com';
const GRAPH_TIMEOUT_MS = 20_000;
/** A 100 MB document over a slow link still fits. */
const GRAPH_UPLOAD_TIMEOUT_MS = 180_000;
const MAX_SYNC_PAGES = 10;
const GRAPH_HOST = 'graph.facebook.com';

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
      // The next page carries the token: only ever send it to Meta's Graph host.
      if (url && !isGraphUrl(url)) url = null;
    }
    return rows;
  }

  /**
   * Resumable Upload API: the media of a template header is reviewed by Meta
   * through an upload handle (`header_handle`), not through a URL.
   * 1) `POST /{app_id}/uploads` opens a session; 2) `POST /{session}` with the
   * bytes returns the handle `h`.
   */
  async uploadMedia(
    creds: WhatsappGraphCredentials,
    appId: string,
    file: { buffer: Buffer; mimetype: string; filename: string },
  ): Promise<string> {
    const params = new URLSearchParams({
      file_name: file.filename,
      file_length: String(file.buffer.length),
      file_type: file.mimetype,
    });
    const session = await this.request(
      creds,
      `${GRAPH_BASE}/${creds.graph_version}/${appId}/uploads?${params.toString()}`,
      { method: 'POST' },
    );
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (!sessionId.startsWith('upload:')) {
      throw new WhatsappGraphError('Meta no abrió la sesión de carga del archivo.');
    }
    const uploaded = await this.request(
      creds,
      `${GRAPH_BASE}/${creds.graph_version}/${sessionId}`,
      {
        method: 'POST',
        headers: { Authorization: `OAuth ${creds.access_token}`, file_offset: '0' },
        body: file.buffer,
      },
      GRAPH_UPLOAD_TIMEOUT_MS,
    );
    const handle = typeof uploaded?.h === 'string' ? uploaded.h : '';
    if (!handle) throw new WhatsappGraphError('Meta no devolvió el identificador del archivo.');
    return handle;
  }

  /**
   * `POST /{phone_number_id}/media`: a file to attach to a message. Only its id
   * travels in the message, so the file never needs a public URL.
   */
  async uploadMessageMedia(
    creds: WhatsappGraphCredentials,
    phone_number_id: string,
    file: { buffer: Buffer; mimetype: string; filename: string },
  ): Promise<string> {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mimetype);
    form.append('file', new Blob([new Uint8Array(file.buffer)], { type: file.mimetype }), file.filename);
    const uploaded = await this.request(
      creds,
      `${GRAPH_BASE}/${creds.graph_version}/${phone_number_id}/media`,
      { method: 'POST', body: form },
    );
    const id = uploaded?.id ? String(uploaded.id) : '';
    if (!id) throw new WhatsappGraphError('Meta no devolvió el identificador del archivo.');
    return id;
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
    init: { method: string; headers?: Record<string, string>; body?: string | Buffer | FormData },
    timeoutMs = GRAPH_TIMEOUT_MS,
  ): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        body: init.body as BodyInit | undefined,
        headers: {
          Authorization: `Bearer ${creds.access_token}`,
          ...(init.headers ?? {}),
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

function isGraphUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === GRAPH_HOST;
  } catch {
    return false;
  }
}
