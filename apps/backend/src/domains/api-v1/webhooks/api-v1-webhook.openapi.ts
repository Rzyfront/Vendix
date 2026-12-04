import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { ERROR_EXAMPLES } from '../openapi/api-v1-openapi.examples';

/** Placeholders only: no real URL, secret or document. */
export const WEBHOOK_CREATE_EXAMPLE = {
  url: 'https://aliado-ejemplo.co/webhooks/vendix',
  events: ['document.issued', 'document.accepted', 'document.rejected'],
  description: 'ERP del aliado',
};

const SUBSCRIPTION_EXAMPLE = {
  id: 12,
  environment: 'live',
  test: false,
  url: 'https://aliado-ejemplo.co/webhooks/vendix',
  events: ['document.issued', 'document.accepted', 'document.rejected'],
  is_active: true,
  description: 'ERP del aliado',
  secret_hint: 'whsec_…a1b2',
  created_at: '2026-12-04T15:00:00.000Z',
  updated_at: '2026-12-04T15:00:00.000Z',
};

export const WEBHOOK_CREATED_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Suscripción creada. Guarda el secreto: no se vuelve a mostrar.',
  data: { ...SUBSCRIPTION_EXAMPLE, secret: 'whsec_<43-caracteres-base64url>' },
};

export const WEBHOOK_DELIVERIES_EXAMPLE = {
  success: true,
  data: [
    {
      id: '845',
      event_id: 'evt_<40-hex>',
      event_type: 'document.accepted',
      status: 'failed',
      attempts: 2,
      status_code: 503,
      last_error: 'HTTP 503: Service Unavailable',
      next_attempt_at: '2026-12-04T15:07:00.000Z',
      last_attempt_at: '2026-12-04T15:02:00.000Z',
      delivered_at: null,
      attempt_log: [
        { attempt: 2, at: '2026-12-04T15:02:00.000Z', status_code: 503, error: 'HTTP 503: Service Unavailable', duration_ms: 112 },
        { attempt: 1, at: '2026-12-04T15:01:00.000Z', status_code: null, error: 'connect ECONNREFUSED', duration_ms: 40 },
      ],
      created_at: '2026-12-04T15:01:00.000Z',
    },
  ],
};

/** Body Vendix POSTs to the partner (also in the guide). */
export const WEBHOOK_EVENT_BODY_EXAMPLE = {
  id: 'evt_<40-hex>',
  type: 'document.accepted',
  api_version: 'v1',
  created_at: '2026-12-04T15:04:07.000Z',
  environment: 'live',
  test: false,
  data: {
    document: {
      id: 101,
      kind: 'invoice',
      environment: 'live',
      test: false,
      number: 'FE-101',
      status: 'accepted',
      dian_status: 'accepted',
      cufe: '<cufe-de-96-caracteres-hex>',
      total: 119000,
      '…': 'mismo objeto que GET /v1/invoices/:id',
    },
  },
};

const DESCRIPTIONS: Record<number, string> = {
  401: 'Llave inválida, revocada o vencida.',
  403: '`AUTH_PERM_001`: la llave no tiene el scope (crear, editar y eliminar piden fiscal:documents:write).',
  404: '`WEBHOOK_NOT_FOUND`: suscripción de otro comercio, de otro ambiente, eliminada o inexistente.',
  409: '`WEBHOOK_LIMIT_REACHED`: ya hay 10 suscripciones activas en este comercio y ambiente.',
  422: '`API_V1_VALIDATION`: URL que no es https pública, evento desconocido u otro campo inválido (details.fields).',
  429: 'Más de 120 peticiones por minuto con esta llave.',
};

const EXAMPLES: Record<number, unknown> = {
  ...ERROR_EXAMPLES,
  404: { error_code: 'WEBHOOK_NOT_FOUND', message: 'No se encontró el webhook.' },
  409: { error_code: 'WEBHOOK_LIMIT_REACHED', message: 'Máximo 10 suscripciones activas por comercio y ambiente.' },
  422: {
    error_code: 'API_V1_VALIDATION',
    message: 'La solicitud tiene campos inválidos. Revisa details.fields.',
    details: { fields: { url: ['Webhook URL not allowed: only https is allowed. La URL debe ser https y pública.'] } },
  },
};

export const WEBHOOK_ERROR_RESPONSES = () =>
  applyDecorators(
    ...Object.keys(DESCRIPTIONS).map((status) =>
      ApiResponse({
        status: Number(status),
        description: DESCRIPTIONS[Number(status)],
        content: { 'application/json': { example: EXAMPLES[Number(status)] } },
      }),
    ),
  );
