import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  DnsResolver,
  WebhookUrlError,
  assertWebhookUrl,
  resolveAndVet,
} from '../../webhooks/webhook-url-policy';
import {
  OutboundHttpTransport,
  OutboundTimeoutError,
  outboundHttpTransport,
} from '../../webhooks/webhook-transport';
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  buildSignatureHeader,
} from '../../webhooks/webhook-signature';
import {
  SECRET_TOKEN,
  WorkflowSecretsService,
  secretNamesIn,
} from '../../secrets/workflow-secrets.service';
import {
  HTTP_DEFAULT_TIMEOUT_SECONDS,
  HTTP_MAX_RESPONSE_BYTES,
  blockedError,
  maskSecrets,
} from './http.actions';
import { jsonStringContent } from './http-request-map';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
} from './workflow-action.types';

const DEFAULT_EVENT = 'workflow.webhook';
const MAX_BODY_CHARS = 200_000;
const USER_AGENT = 'Vendix-Webhooks/1.0';

/** Event name sent in X-Vendix-Event (a header: no spaces nor control characters). */
const EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

/**
 * QUI-1225 (F4): `vendix.webhook.send`. POSTs JSON to another system, signed
 * exactly like the store's outbound webhooks (`X-Vendix-Signature` =
 * `t=<ts>,v1=<hmac>`), with the key of the stored secret `signing_secret`.
 * Same transport and URL policy as the HTTP node; the delivery id header is
 * the outbox row, so every retry carries the same id.
 */
@Injectable()
export class WorkflowWebhookSendActions implements WorkflowActionGroup {
  /** Seams for tests: the policy and the signature stay real. */
  transport: OutboundHttpTransport = outboundHttpTransport;
  resolver?: DnsResolver;
  now: () => Date = () => new Date();

  constructor(private readonly secrets: WorkflowSecretsService) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.webhook.send': (ctx) => this.send(ctx),
  };

  private async send(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.webhook.send', ctx.map);
    const urlTemplate = must(i.text('url', 2000), 'url');
    const signingName = must(i.text('signing_secret', 60), 'signing_secret');
    const event = i.text('event', 100) ?? DEFAULT_EVENT;
    if (!EVENT_NAME.test(event)) {
      throw new WorkflowActionInputError(
        `El nombre del evento solo usa letras, números, ".", "_", ":" y "-" (recibido "${event.slice(0, 40)}").`,
      );
    }
    const bodyTemplate = i.text('body', MAX_BODY_CHARS);
    const storeId = ctx.instance.store_id;

    const names = new Set<string>([
      signingName,
      ...secretNamesIn(urlTemplate),
      ...secretNamesIn(bodyTemplate ?? ''),
    ]);
    const values = await this.secrets.resolveMany(storeId, [...names]);
    for (const name of names) {
      if (!values.has(name)) {
        throw new WorkflowActionInputError(
          `El secreto "${name}" no existe en la tienda. Créalo en Integraciones → Secretos.`,
        );
      }
    }
    const signingKey = values.get(signingName) as string;
    const secretValues = [...values.values()];
    const fill = (text: string, encode: (value: string) => string = (v) => v) =>
      text.replace(SECRET_TOKEN, (_m, name: string) => encode(values.get(name) ?? ''));

    let body: string;
    if (bodyTemplate !== undefined) {
      const text = fill(bodyTemplate, jsonStringContent);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new WorkflowActionInputError('El cuerpo debe ser un JSON válido (un objeto).');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new WorkflowActionInputError('El cuerpo debe ser un JSON válido (un objeto).');
      }
      body = JSON.stringify(parsed);
    } else {
      const { instance } = ctx;
      body = JSON.stringify({
        event,
        instance: {
          id: instance.id,
          reference: instance.reference,
          ...(instance.title ? { title: instance.title } : {}),
        },
        fields: instance.data ?? {},
        sent_at: this.now().toISOString(),
      });
    }

    let target: URL;
    try {
      // Same as the store's outbound webhooks: https only, no private addresses.
      target = assertWebhookUrl(fill(urlTemplate));
      await resolveAndVet(target.hostname, this.resolver);
    } catch (e) {
      if (e instanceof WebhookUrlError) {
        throw new WorkflowActionInputError(blockedError(e).message);
      }
      throw new Error('No se pudo resolver el destino.');
    }

    const timestamp = Math.floor(this.now().getTime() / 1000);
    // A node delivery is its outbox row (a retry keeps it). An AI tool call
    // has no outbox row: each call gets its own id, so a receiver that
    // dedupes by delivery id never drops a second, different call.
    const deliveryId =
      ctx.outboxId === undefined ? `wf-${ctx.instance.id}-${randomUUID()}` : `wf-${ctx.outboxId}`;
    let res;
    try {
      res = await this.transport({
        method: 'POST',
        url: target.toString(),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          [WEBHOOK_SIGNATURE_HEADER]: buildSignatureHeader(signingKey, timestamp, body),
          [WEBHOOK_EVENT_HEADER]: event,
          [WEBHOOK_DELIVERY_HEADER]: deliveryId,
        },
        body,
        timeoutMs: HTTP_DEFAULT_TIMEOUT_SECONDS * 1000,
        maxResponseBytes: HTTP_MAX_RESPONSE_BYTES,
      });
    } catch (e) {
      if (e instanceof WebhookUrlError) {
        throw new WorkflowActionInputError(blockedError(e).message);
      }
      if (e instanceof OutboundTimeoutError) {
        throw new Error(`El servicio no respondió en ${HTTP_DEFAULT_TIMEOUT_SECONDS} segundos.`);
      }
      const code = (e as { code?: string })?.code;
      throw new Error(
        maskSecrets(
          `No se pudo conectar con el servicio${code ? ` (${code})` : ''}.`,
          secretValues,
        ),
      );
    }

    const { status } = res;
    if (status >= 500 || status === 429 || status === 408) {
      throw new Error(`El servicio respondió con error ${status}.`);
    }
    if (status < 200 || status >= 300) {
      throw new WorkflowActionInputError(
        status >= 300 && status < 400
          ? `El servicio respondió ${status} (redirección); las redirecciones no se siguen.`
          : `El servicio rechazó la llamada con ${status}.`,
      );
    }
    return { record_id: null };
  }
}
