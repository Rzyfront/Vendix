import { createHash } from 'crypto';
import { mapMetaErrorCode } from '../../messaging/providers/meta-cloud.provider';
import { isOptOutKeyword } from '../../messaging/utils/opt-out-keywords.util';
import { toE164 } from '../../messaging/utils/mask-address.util';
import { isWhatsappUserId } from '../../common/utils/whatsapp-username.util';
import { findLinkCode, hashLinkCode } from '../links/link-code.util';
import { AssistantInput, InboundIntent, VendixWhatsappInboundJob } from './vendix-whatsapp-inbound.types';

type Json = Record<string, unknown>;

const KEYWORDS: Record<string, InboundIntent['kind'] & ('start' | 'unlink' | 'cancel' | 'not_me')> = {
  ALTA: 'start',
  DESVINCULAR: 'unlink',
  DESCONECTAR: 'unlink',
  CANCELAR: 'cancel',
  'NO SOY YO': 'not_me',
};
/** Un mensaje más largo no trae un código ni una palabra clave. */
const MAX_TEXT = 500;
/** Una pregunta más larga se recorta. */
const MAX_QUESTION = 1000;
const STATUSES = ['sent', 'delivered', 'read', 'failed'] as const;
/** Meta: la persona bloqueó los mensajes de la empresa. */
const META_OPTED_OUT = 131050;

export function readIntent(text: string): InboundIntent {
  if (!text || text.length > MAX_TEXT) return { kind: 'other' };
  const code = findLinkCode(text);
  if (code) return { kind: 'code', code_hash: hashLinkCode(code) };
  if (isOptOutKeyword(text)) return { kind: 'stop' };
  const word = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const kind = KEYWORDS[word];
  return { kind: kind ?? 'other' };
}

/**
 * Trabajos de un envío de Meta. Solo los del número y la cuenta de Vendix: lo
 * demás se descarta aquí y nunca llega a una tienda.
 */
export function parseWebhook(
  payload: unknown,
  own: { phone_number_id: string; waba_id: string | null; assistant?: boolean },
): VendixWhatsappInboundJob[] {
  const jobs: VendixWhatsappInboundJob[] = [];
  for (const entry of list(record(payload).entry)) {
    for (const change of list(entry.changes)) {
      const value = record(change.value);
      const field = str(change.field);
      if (field === 'message_template_status_update' || field === 'template_category_update') {
        if (own.waba_id && str(entry.id) === own.waba_id) jobs.push(...templateJob(field, value));
        continue;
      }
      if (str(record(value.metadata).phone_number_id) !== own.phone_number_id) continue;
      for (const message of list(value.messages)) {
        jobs.push(...messageJob(message, own.assistant === true));
      }
      for (const status of list(value.statuses)) jobs.push(...statusJob(status));
    }
  }
  return jobs;
}

/** Identificador estable del trabajo: Meta repite entregas. BullMQ no acepta «:». */
export function inboundJobId(job: VendixWhatsappInboundJob): string {
  const key =
    job.type === 'template'
      ? JSON.stringify(job)
      : `${job.type}|${job.message_id}|${job.type === 'status' ? job.status : ''}`;
  return `vendix-whatsapp-${createHash('sha256').update(key).digest('hex')}`;
}

function messageJob(message: Json, assistant: boolean): VendixWhatsappInboundJob[] {
  const message_id = str(message.id);
  if (!message_id) return [];
  const raw_from = str(message.from);
  const raw_user = str(message.from_user_id);
  const meta_user_id = [raw_user, raw_from].find((id) => isWhatsappUserId(id)) ?? null;
  const phone = raw_from && !isWhatsappUserId(raw_from) ? toE164(raw_from) : null;
  if (!phone && !meta_user_id) return [];
  const interactive = record(message.interactive);
  const text =
    str(record(message.text).body) ??
    str(record(message.button).payload) ??
    str(record(message.button).text) ??
    str(record(interactive.button_reply).title) ??
    '';
  // Un botón o una fila de este chat se lee por su identificador, no por su
  // título: «Cancelar» un cambio no es la palabra CANCELAR.
  const tapped = str(record(interactive.button_reply).id) ?? str(record(interactive.list_reply).id);
  const intent: InboundIntent = tapped?.startsWith('wa:') ? { kind: 'other' } : readIntent(text);
  const input = assistant && intent.kind === 'other' ? readInput(message, text) : null;
  return [
    { type: 'message', message_id, from: { phone, meta_user_id }, intent, ...(input ? { input } : {}) },
  ];
}

function readInput(message: Json, text: string): AssistantInput | null {
  const interactive = record(message.interactive);
  const id = str(record(interactive.button_reply).id) ?? str(record(interactive.list_reply).id);
  if (id) return { type: 'choice', id: id.slice(0, 200) };
  const media_id = str(record(message.audio).id);
  if (media_id) return { type: 'audio', media_id };
  // El texto que acompaña la foto no se usa: la foto ya es la pregunta.
  // Una imagen adjuntada como documento también sirve; al bajarla se miran sus bytes.
  const document = record(message.document);
  const photo = str(record(message.image).id) ?? (/^(application\/pdf|image\/)/.test(str(document.mime_type) ?? '') ? str(document.id) : null);
  if (photo) return { type: 'image', media_id: photo };
  return text ? { type: 'text', text: text.slice(0, MAX_QUESTION) } : null;
}

function statusJob(status: Json): VendixWhatsappInboundJob[] {
  const message_id = str(status.id);
  const value = STATUSES.find((name) => name === status.status);
  if (!message_id || !value) return [];
  const error = list(status.errors)[0];
  return [
    {
      type: 'status',
      message_id,
      status: value,
      category: str(record(status.pricing).category)?.toUpperCase() ?? null,
      error: error ? (str(error.title) ?? str(error.message) ?? String(error.code ?? '')) : null,
      retryable: error ? mapMetaErrorCode(Number(error.code)).retryable : false,
      opted_out: Number(error?.code) === META_OPTED_OUT,
    },
  ];
}

function templateJob(field: string, value: Json): VendixWhatsappInboundJob[] {
  const name = str(value.message_template_name);
  const language = str(value.message_template_language);
  if (!name || !language) return [];
  return field === 'template_category_update'
    ? [{ type: 'template', name, language, status: null, category: str(value.new_category) }]
    : [
        {
          type: 'template',
          name,
          language,
          status: str(value.event),
          category: null,
          reason: str(value.reason),
        },
      ];
}

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
