import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CrmEmailsFilterDto,
  CrmEmailsQueryDto,
  CustomerCrmEmailsQueryDto,
  MAX_EMAIL_PAGE,
} from './crm-emails.dto';
import { CrmConversationsQueryDto } from './crm-conversations.dto';

/** Same options as the global `ValidationPipe` (`main.ts`). */
async function check<T extends object>(
  type: new () => T,
  query: Record<string, unknown>,
) {
  const dto = plainToInstance(type, query, { enableImplicitConversion: true });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, invalid: errors.map((error) => error.property).sort() };
}

describe('CrmEmailsQueryDto (QUI-1198 P7)', () => {
  it('acepta todos los filtros como llegan en la URL y convierte los números', async () => {
    const { dto, invalid } = await check(CrmEmailsQueryDto, {
      origin: 'campaign',
      status: 'failed_or_bounced',
      date_from: '2026-12-01',
      date_to: '2026-12-31',
      q: '  factura  ',
      customer_id: '4',
      page: '2',
      limit: '100',
    });
    expect(invalid).toEqual([]);
    expect(dto).toMatchObject({
      customer_id: 4,
      page: 2,
      limit: 100,
      q: 'factura',
    });
  });

  it('sin filtros es válido', async () => {
    expect((await check(CrmEmailsQueryDto, {})).invalid).toEqual([]);
  });

  it.each([
    ['origin', { origin: 'sms' }],
    ['status', { status: 'opened' }],
    ['date_from', { date_from: '01/12/2026' }],
    ['date_to', { date_to: '2026-13-01' }],
    ['q', { q: 'x'.repeat(121) }],
    ['customer_id', { customer_id: '0' }],
    ['page', { page: '0' }],
    ['limit', { limit: '101' }],
  ])('rechaza %s inválido', async (property, query) => {
    expect((await check(CrmEmailsQueryDto, query)).invalid).toEqual([property]);
  });

  it('acepta cada origen y cada estado del filtro', async () => {
    for (const origin of [
      'notification',
      'direct',
      'campaign',
      'flow',
      'resend',
    ]) {
      expect((await check(CrmEmailsQueryDto, { origin })).invalid).toEqual([]);
    }
    for (const status of [
      'queued',
      'sent',
      'delivered',
      'read',
      'bounced',
      'failed',
      'failed_or_bounced',
    ]) {
      expect((await check(CrmEmailsQueryDto, { status })).invalid).toEqual([]);
    }
  });

  it('r5 H16 · la página tiene tope: nada de OFFSET de millones de filas', async () => {
    expect((await check(CrmEmailsQueryDto, { page: String(MAX_EMAIL_PAGE) })).invalid).toEqual([]);
    expect((await check(CrmEmailsQueryDto, { page: String(MAX_EMAIL_PAGE + 1) })).invalid).toEqual(['page']);
    expect((await check(CustomerCrmEmailsQueryDto, { page: '999999' })).invalid).toEqual(['page']);
  });

  it('conteos y exportación no aceptan paginación', async () => {
    expect((await check(CrmEmailsFilterDto, { page: '1' })).invalid).toEqual([
      'page',
    ]);
  });

  it('la ficha del cliente solo acepta página y límite (el cliente viene en la ruta)', async () => {
    expect(
      (await check(CustomerCrmEmailsQueryDto, { page: '1', limit: '10' }))
        .invalid,
    ).toEqual([]);
    expect(
      (await check(CustomerCrmEmailsQueryDto, { customer_id: '9' })).invalid,
    ).toEqual(['customer_id']);
  });
});

describe('CrmConversationsQueryDto · filtros de correo (QUI-1198 P7)', () => {
  it('acepta origen, estado del mensaje y fechas junto a los filtros de siempre', async () => {
    const { invalid } = await check(CrmConversationsQueryDto, {
      status: 'open',
      channel: 'email',
      assigned: 'me',
      q: 'ana',
      origin: 'notification',
      message_status: 'failed_or_bounced',
      date_from: '2026-12-01',
      date_to: '2026-12-02',
      page: '1',
      limit: '20',
    });
    expect(invalid).toEqual([]);
  });

  it.each([
    ['origin', { origin: 'whatsapp' }],
    ['message_status', { message_status: 'received' }],
    ['date_from', { date_from: '2026-1-1' }],
  ])('rechaza %s inválido', async (property, query) => {
    expect((await check(CrmConversationsQueryDto, query)).invalid).toEqual([
      property,
    ]);
  });

  it('los filtros existentes siguen igual: límite 50 y estados de conversación', async () => {
    expect(
      (await check(CrmConversationsQueryDto, { limit: '51' })).invalid,
    ).toEqual(['limit']);
    expect(
      (await check(CrmConversationsQueryDto, { status: 'snoozed' })).invalid,
    ).toEqual([]);
    expect(
      (await check(CrmConversationsQueryDto, { status: 'failed' })).invalid,
    ).toEqual(['status']);
  });
});
