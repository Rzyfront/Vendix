import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { MetaWhatsappInboundService } from './meta-whatsapp-inbound.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { MessagingService } from '../../../../messaging/messaging.service';
import { S3Service } from '../../../../common/services/s3.service';
import { defaultAgentState } from '../../../store/customers/crm/agent/crm-agent-state.service';
import { silenceReason } from '../../../store/workflows/inbound/workflow-whatsapp-trigger.service';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only (export default) but CJS runtime exports the function

const TOKEN = 'EAAG-plain-token';
const PHONE_NUMBER_ID = '106540352242922';
const FROM = '+573001234567';
const TEXT_WAMID =
  'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=';
const IMAGE_WAMID =
  'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQUFERjg0NDEzNDdFODU3MUMxMAA=';
const OUTBOUND_WAMID =
  'wamid.HBgLMTY1MDM4Nzk0MzkVAgARGBI3NTVDQTE3N0Q4NzNEQjRCNjgA';

function fixture(name: string) {
  return JSON.parse(
    readFileSync(join(__dirname, '..', '__fixtures__', `${name}.json`), 'utf8'),
  );
}

const channelRow = {
  id: 5,
  store_id: 10,
  channel_type: 'whatsapp',
  provider: 'meta_cloud',
  status: 'connected',
  phone_number_id: PHONE_NUMBER_ID,
  waba_id: '102290129340398',
  access_token_encrypted: 'encrypted',
};

function setup(payloadName: string, overrides: { eventStatus?: string } = {}) {
  const prisma = {
    social_webhook_events: {
      findUnique: jest.fn().mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: overrides.eventStatus ?? 'received',
        payload: fixture(payloadName),
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    social_channels: {
      findFirst: jest.fn().mockResolvedValue(channelRow),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    stores: {
      findUnique: jest.fn().mockResolvedValue({
        id: 10,
        slug: 'tienda',
        organization_id: 7,
        organizations: { id: 7, slug: 'org' },
      }),
    },
    crm_conversations: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve({ id: 3, last_inbound_at: null, ...data }),
        ),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_ads: { upsert: jest.fn().mockResolvedValue({ id: 70 }) },
    crm_ad_chats: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    crm_messages: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 500 }),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    // QUI-1379: avisos a destinatarios externos (ninguno, salvo que el test lo diga).
    notice_recipient_deliveries: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    notice_recipients: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    store_users: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve({
          id: where.user_id + 1000,
          whatsapp_consent: 'unknown',
          sms_consent: 'unknown',
          email_consent: 'unknown',
          ai_ads_consent: 'unknown',
        }),
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    crm_consent_events: {
      findFirst: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ user_id: 42 }]),
    // QUI-1225: the flows trigger (no active flow unless a test says so).
    workflow_definitions: { findFirst: jest.fn().mockResolvedValue(null) },
    workflow_outbox: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(
    (work: (tx: unknown) => Promise<unknown>) => work(prisma),
  );
  const messaging = {
    toResolvedChannel: jest.fn().mockResolvedValue({
      id: 5,
      store_id: 10,
      channel_type: 'whatsapp',
      provider: 'meta_cloud',
      phone_number_id: PHONE_NUMBER_ID,
      waba_id: '102290129340398',
      access_token: TOKEN,
      graph_version: 'v23.0',
    }),
  } as unknown as MessagingService;
  const s3 = {
    uploadFile: jest
      .fn()
      .mockImplementation((_buf, key) => Promise.resolve(key)),
  } as unknown as S3Service;
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const eventEmitter = { emit: jest.fn() };
  const agentState = { humanReplied: jest.fn().mockResolvedValue(undefined) };
  const service = new MetaWhatsappInboundService(
    prisma as never,
    messaging,
    s3,
    new S3PathHelper(),
    events as never,
    eventEmitter as never,
    agentState as never,
  );
  return { service, prisma, messaging, s3, events, eventEmitter, agentState };
}

const defaults = { isLastAttempt: false, allowStatusRetry: true };

describe('MetaWhatsappInboundService', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
    (['log', 'warn', 'error', 'debug'] as const).forEach((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('inbound text message', () => {
    it('creates the conversation linked to the single store customer with that phone', async () => {
      const { service, prisma } = setup('message-text');
      const runSpy = jest.spyOn(RequestContextService, 'runIsolated');

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({
        status: 'processed',
        messages_created: 1,
      });
      expect(runSpy.mock.calls[0][0]).toMatchObject({
        store_id: 10,
        is_super_admin: false,
      });
      expect(prisma.social_channels.findFirst).toHaveBeenCalledWith({
        where: {
          provider: 'meta_cloud',
          channel_type: 'whatsapp',
          phone_number_id: PHONE_NUMBER_ID,
          status: { in: ['connected', 'error'] },
        },
        orderBy: [
          { connected_at: { sort: 'desc', nulls: 'last' } },
          { id: 'desc' },
        ],
      });
      expect(prisma.crm_conversations.create).toHaveBeenCalledWith({
        data: {
          store_id: 10,
          social_channel_id: 5,
          channel: 'whatsapp',
          contact_address: FROM,
          contact_name: 'Sheena Nelson',
          wa_user_id: null,
          contact_username: null,
          customer_id: 42,
          status: 'open',
        },
      });

      const sentAt = new Date(1761900000 * 1000);
      expect(prisma.crm_messages.create).toHaveBeenCalledWith({
        data: {
          store_id: 10,
          conversation_id: 3,
          direction: 'inbound',
          channel: 'whatsapp',
          status: 'received',
          body: 'Hola, ¿tienen envío a Medellín?',
          media: undefined,
          provider: 'meta_cloud',
          provider_message_id: TEXT_WAMID,
          webhook_event_id: 99,
          sent_at: sentAt,
          created_at: sentAt,
        },
      });
      expect(prisma.crm_conversations.update).toHaveBeenCalledWith({
        where: { id: 3 },
        data: {
          last_message_at: sentAt,
          last_inbound_at: sentAt,
          unread_count: { increment: 1 },
          status: 'open',
          closed_at: null,
          social_channel_id: 5,
        },
      });
      expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
        where: { store_id: 10, user_id: 42 },
        data: { crm_last_contact_at: sentAt },
      });
      expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: {
          processing_status: 'processed',
          processed_at: expect.any(Date),
          error: null,
        },
      });
    });

    it('publishes the new inbound message to the inbox stream', async () => {
      const { service, events } = setup('message-text');

      await service.processEvent(99, defaults);

      expect(events.publish).toHaveBeenCalledWith({
        type: 'crm.message',
        store_id: 10,
        conversation_id: 3,
        assigned_user_id: null,
        message_id: 500,
        status: 'received',
        direction: 'inbound',
      });
    });

    it('starts the flows of the store once per stored message (QUI-1225)', async () => {
      const { service, prisma } = setup('message-text');
      prisma.workflow_definitions.findFirst.mockResolvedValue({ id: 8 });

      await service.processEvent(99, defaults);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.workflow_outbox.create).toHaveBeenCalledTimes(1);
      const row = prisma.workflow_outbox.create.mock.calls[0][0].data;
      expect(row).toMatchObject({
        store_id: 10,
        instance_id: null,
        kind: 'business_event',
        status: 'pending',
      });
      expect(row.payload).toMatchObject({
        event: 'whatsapp.message_received',
        business_id: '500',
        context: {
          message_id: 500,
          conversation_id: 3,
          customer_id: 42,
          contact_phone: FROM,
          is_first_message: true,
          is_opt_out: false,
        },
      });
      expect(typeof row.payload.context.text).toBe('string');
      expect(typeof row.payload.context.received_at).toBe('string');
    });

    it('marks a message of a chat that already had customer messages as not the first', async () => {
      const { service, prisma } = setup('message-text');
      prisma.workflow_definitions.findFirst.mockResolvedValue({ id: 8 });
      prisma.crm_conversations.findUnique.mockResolvedValue({
        id: 3,
        store_id: 10,
        customer_id: 42,
        status: 'open',
        last_inbound_at: new Date(1700000000 * 1000),
        last_message_at: new Date(1700000000 * 1000),
      });

      await service.processEvent(99, defaults);

      const row = prisma.workflow_outbox.create.mock.calls[0]?.[0]?.data;
      expect(row?.payload?.context?.is_first_message).toBe(false);
    });

    it('writes no trigger for a store without active flows', async () => {
      const { service, prisma } = setup('message-text');

      await service.processEvent(99, defaults);

      expect(prisma.workflow_definitions.findFirst).toHaveBeenCalled();
      expect(prisma.workflow_outbox.create).not.toHaveBeenCalled();
    });

    it('does not start a flow again when Meta re-delivers the message', async () => {
      const { service, prisma } = setup('message-text');
      prisma.workflow_definitions.findFirst.mockResolvedValue({ id: 8 });
      prisma.crm_messages.findUnique.mockResolvedValue({ id: 500 });

      await service.processEvent(99, defaults);

      expect(prisma.workflow_outbox.create).not.toHaveBeenCalled();
    });

    it('does not publish a re-delivered message', async () => {
      const { service, prisma, events } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue({ id: 500 });

      await service.processEvent(99, defaults);

      expect(events.publish).not.toHaveBeenCalled();
    });

    it('links by E.164 digits and by national number without guessing', async () => {
      const { service, prisma } = setup('message-text');

      await service.processEvent(99, defaults);

      const sql = prisma.$queryRaw.mock.calls[0][0];
      expect(sql.values).toEqual(expect.arrayContaining([10, '573001234567']));
      expect(sql.sql).toContain('store_users');
      expect(sql.sql).toContain("regexp_replace(u.phone, '\\D', '', 'g')");
    });

    it('leaves the conversation unlinked when several customers share the phone', async () => {
      const { service, prisma } = setup('message-text');
      prisma.$queryRaw.mockResolvedValue([{ user_id: 42 }, { user_id: 43 }]);

      await service.processEvent(99, defaults);

      expect(
        prisma.crm_conversations.create.mock.calls[0][0].data.customer_id,
      ).toBeNull();
      expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
    });

    describe('QUI-1256: an existing conversation without a customer', () => {
      const waiting = {
        id: 3,
        store_id: 10,
        customer_id: null,
        contact_name: 'Sheena Nelson',
        status: 'open',
        last_inbound_at: null,
        last_message_at: null,
      };

      it('is linked with the next message once its number is a customer', async () => {
        const { service, prisma } = setup('message-text');
        prisma.crm_conversations.findUnique.mockResolvedValue(waiting);

        await service.processEvent(99, defaults);

        expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
          where: { id: 3, store_id: 10, customer_id: null },
          data: { customer_id: 42 },
        });
        expect(prisma.store_users.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { store_id: 10, user_id: 42 } }),
        );
      });

      it('gives the customer the «BAJA» they asked for before (release review P1-1)', async () => {
        const { service, prisma } = setup('message-text');
        prisma.crm_conversations.findUnique.mockResolvedValue(waiting);
        const asked = new Date(1761800000 * 1000);
        prisma.crm_messages.findMany.mockResolvedValue([
          { body: 'BAJA', origin_key: 'whatsapp_keyword', sent_at: asked, created_at: asked },
        ]);

        await service.processEvent(99, defaults);

        expect(prisma.store_users.update).toHaveBeenCalledWith({
          where: { id: 1042 },
          data: {
            whatsapp_consent: 'opted_out',
            consent_updated_at: asked,
            consent_source: 'whatsapp_keyword',
          },
        });
      });

      it('keeps the customer a person chose while the message was arriving', async () => {
        const { service, prisma } = setup('message-text');
        prisma.crm_conversations.findUnique
          .mockResolvedValueOnce(waiting)
          .mockResolvedValueOnce({ ...waiting, customer_id: 77 });
        prisma.crm_conversations.updateMany.mockResolvedValue({ count: 0 });

        await service.processEvent(99, defaults);

        // The message counts for the chosen customer, not for the matched one.
        expect(prisma.store_users.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { store_id: 10, user_id: 77 } }),
        );
      });

      it('saves the profile name only when it changed', async () => {
        const same = setup('message-text');
        same.prisma.crm_conversations.findUnique.mockResolvedValue(waiting);
        await same.service.processEvent(99, defaults);
        expect(
          same.prisma.crm_conversations.update.mock.calls[0][0].data,
        ).not.toHaveProperty('contact_name');

        const renamed = setup('message-text');
        renamed.prisma.crm_conversations.findUnique.mockResolvedValue({
          ...waiting,
          contact_name: null,
        });
        await renamed.service.processEvent(99, defaults);
        expect(
          renamed.prisma.crm_conversations.update.mock.calls[0][0].data,
        ).toMatchObject({ contact_name: 'Sheena Nelson' });
      });
    });

    it.each([
      ['a name with control characters', { profile: { name: ' Laura\u0000\n Gómez ' } }, 'Laura Gómez'],
      ['a very long name', { profile: { name: 'ñ'.repeat(300) } }, 'ñ'.repeat(160)],
      ['no name', { profile: {} }, null],
      ['the name of another contact', { profile: { name: 'Otro' }, wa_id: '573009999999' }, null],
    ])('QUI-1256: profile with %s', async (_name, contact, expected) => {
      const { service, prisma } = setup('message-text');
      const payload = fixture('message-text') as any;
      payload.entry[0].changes[0].value.contacts = [{ wa_id: '573001234567', ...contact }];
      prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });

      await service.processEvent(99, defaults);

      expect(
        prisma.crm_conversations.create.mock.calls[0][0].data.contact_name,
      ).toBe(expected);
    });

    it('is idempotent by provider_message_id when Meta re-delivers', async () => {
      const { service, prisma } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue({ id: 500 });

      const outcome = await service.processEvent(99, defaults);

      expect(prisma.crm_messages.findUnique).toHaveBeenCalledWith({
        where: {
          provider_provider_message_id: {
            provider: 'meta_cloud',
            provider_message_id: TEXT_WAMID,
          },
        },
      });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.update).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({
        status: 'processed',
        messages_created: 0,
      });
    });

    it('treats a concurrent duplicate (P2002) as already processed', async () => {
      const { service, prisma } = setup('message-text');
      prisma.crm_messages.create.mockRejectedValue(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
      );

      await expect(service.processEvent(99, defaults)).resolves.toMatchObject({
        status: 'processed',
        messages_created: 0,
      });
      expect(prisma.crm_conversations.update).not.toHaveBeenCalled();
    });

    it('reopens an existing closed conversation and keeps the latest inbound time', async () => {
      const { service, prisma } = setup('message-text');
      const later = new Date(1761999999 * 1000);
      prisma.crm_conversations.findUnique.mockResolvedValue({
        id: 3,
        customer_id: 42,
        status: 'closed',
        last_inbound_at: later,
        last_message_at: later,
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(
        prisma.crm_conversations.update.mock.calls[0][0].data,
      ).toMatchObject({
        last_inbound_at: later,
        last_message_at: later,
        status: 'open',
        closed_at: null,
      });
    });
  });

  function mockMediaDownload() {
    fetchSpy
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: jest.fn().mockResolvedValue({
          url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1003383421387256',
          mime_type: 'image/jpeg',
          file_size: 3,
          id: '1003383421387256',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '3' }),
        arrayBuffer: jest
          .fn()
          .mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
      });
  }

  describe('QUI-1517 · edited messages', () => {
    const EDIT_AT = 1761900060;
    const textEdit = (body: string) => ({ type: 'text', text: { body }, context: { id: 'M0' } });

    function editEvent(
      prisma: ReturnType<typeof setup>['prisma'],
      content: unknown,
      { timestamp = EDIT_AT, echo = false } = {},
    ) {
      const payload = fixture(echo ? 'smb-message-echo-text' : 'message-text');
      const value = payload.entry[0].changes[0].value;
      const list = echo ? value.message_echoes : value.messages;
      const { text: _text, ...envelope } = list[0];
      list[0] = {
        ...envelope,
        id: 'wamid.EDIT-EVENT',
        timestamp: String(timestamp),
        type: 'edit',
        edit: { original_message_id: TEXT_WAMID, message: content },
      };
      prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });
    }

    const stored = (extra: Record<string, unknown> = {}) => ({
      id: 500,
      store_id: 10,
      conversation_id: 3,
      direction: 'inbound',
      status: 'received',
      body: 'quiero 2 gaseosas',
      media: null,
      created_at: new Date(1761900000 * 1000),
      edited_at: null,
      body_before_edit: null,
      ...extra,
    });

    it('updates the stored message in its place, keeps the old text and tells the inbox', async () => {
      const { service, prisma, events } = setup('message-text');
      editEvent(prisma, textEdit('quiero 3 gaseosas'));
      prisma.crm_messages.findUnique.mockResolvedValue(stored());

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({ status: 'processed', messages_created: 0 });
      expect(prisma.crm_messages.findUnique.mock.calls[0][0].where).toEqual({
        provider_provider_message_id: { provider: 'meta_cloud', provider_message_id: TEXT_WAMID },
      });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.update).not.toHaveBeenCalled();
      expect(prisma.workflow_outbox.create).not.toHaveBeenCalled();
      const editedAt = new Date(EDIT_AT * 1000);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 500, OR: [{ edited_at: null }, { edited_at: { lte: editedAt } }] },
        data: {
          body: 'quiero 3 gaseosas',
          edited_at: editedAt,
          body_before_edit: 'quiero 2 gaseosas',
        },
      });
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.message', message_id: 500, direction: 'inbound' }),
      );
    });

    it('ignores the same edit again and an older one that arrives late', async () => {
      const { service, prisma, events } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue(
        stored({ body: 'quiero 3 gaseosas', edited_at: new Date(EDIT_AT * 1000) }),
      );
      editEvent(prisma, textEdit('quiero 3 gaseosas'));
      await service.processEvent(99, defaults);
      editEvent(prisma, textEdit('quiero 5 gaseosas'), { timestamp: EDIT_AT - 30 });
      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('takes the new caption of a photo', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, { type: 'image', image: { id: '1', caption: 'dos de estas' } });
      prisma.crm_messages.findUnique.mockResolvedValue(stored({ body: 'una de estas' }));

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
        body: 'dos de estas',
        body_before_edit: 'una de estas',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('a photo edited without a caption is read as a caption removed', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, { type: 'image', image: { id: '1' } });
      prisma.crm_messages.findUnique.mockResolvedValue(stored({ body: 'una de estas' }));

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
        body: null,
        body_before_edit: 'una de estas',
      });
    });

    it.each([undefined, { type: 'text' }, { type: 'unsupported' }])(
      'says so when the new text cannot be read (%j)',
      async (content) => {
        const { service, prisma } = setup('message-text');
        editEvent(prisma, content);
        prisma.crm_messages.findUnique.mockResolvedValue(stored());

        await service.processEvent(99, defaults);

        expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
          body: 'Mensaje editado: no se pudo leer',
          body_before_edit: 'quiero 2 gaseosas',
        });
      },
    );

    it('never keeps that notice as the previous text', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, textEdit('quiero 3 gaseosas'));
      prisma.crm_messages.findUnique.mockResolvedValue(
        stored({
          body: 'Mensaje editado: no se pudo leer',
          body_before_edit: 'quiero 2 gaseosas',
          edited_at: new Date((EDIT_AT - 30) * 1000),
        }),
      );

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toEqual({
        body: 'quiero 3 gaseosas',
        edited_at: new Date(EDIT_AT * 1000),
      });
    });

    it('without the original, stores it once under the id of the original', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, textEdit('quiero 3 gaseosas'));

      const outcome = await service.processEvent(99, defaults);

      expect(outcome.messages_created).toBe(1);
      expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
        body: 'quiero 3 gaseosas',
        provider_message_id: TEXT_WAMID,
        edited_at: new Date(EDIT_AT * 1000),
      });
    });

    it('retries when the original is stored at the same time', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, textEdit('quiero 3 gaseosas'));
      prisma.crm_messages.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));

      await expect(service.processEvent(99, defaults)).rejects.toThrow('dup');
    });

    /** Row created by an edit that arrived before its original. */
    const editedFirst = (extra: Record<string, unknown> = {}) => {
      const at = new Date(EDIT_AT * 1000);
      return stored({ body: 'corregido', edited_at: at, created_at: at, ...extra });
    };

    it('the original arriving after its edit adds what it said, its date and tells the inbox', async () => {
      const { service, prisma, events } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue(editedFirst());

      await service.processEvent(99, defaults);

      const sentAt = new Date(1761900000 * 1000);
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 500 },
        data: {
          body_before_edit: 'Hola, ¿tienen envío a Medellín?',
          sent_at: sentAt,
          created_at: sentAt,
        },
      });
      // The 24h window counts from the message, not from its edit.
      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: { id: 3, last_inbound_at: new Date(EDIT_AT * 1000) },
        data: { last_inbound_at: sentAt },
      });
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.message', message_id: 500 }),
      );
    });

    it('the late original keeps the window of another message the customer sent in between', async () => {
      const { service, prisma } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue(editedFirst());
      const between = new Date((EDIT_AT - 20) * 1000);
      prisma.crm_messages.findFirst.mockResolvedValue({ created_at: between });

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.updateMany.mock.calls[0][0].data).toEqual({
        last_inbound_at: between,
      });
    });

    it('the late original brings the ad that opened the chat', async () => {
      const { service, prisma } = setup('message-ad-referral');
      prisma.crm_messages.findUnique.mockResolvedValue(editedFirst());

      await service.processEvent(99, defaults);

      expect(prisma.crm_ad_chats.createMany.mock.calls[0][0].data[0]).toMatchObject({
        ad_id: 70,
        conversation_id: 3,
        new_contact: true,
      });
    });

    it('the late original brings the photo an unreadable edit did not have', async () => {
      mockMediaDownload();
      const { service, prisma } = setup('message-image');
      prisma.crm_messages.findUnique.mockResolvedValue(
        editedFirst({
          body: 'Mensaje editado: no se pudo leer',
          // The photo of the fixture was sent at EDIT_AT.
          edited_at: new Date((EDIT_AT + 60) * 1000),
          created_at: new Date((EDIT_AT + 60) * 1000),
        }),
      );

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
        media: [expect.objectContaining({ type: 'image', s3_key: expect.any(String) })],
      });
    });

    it('a normal re-delivery of an edited message changes nothing', async () => {
      const { service, prisma, events } = setup('message-text');
      prisma.crm_messages.findUnique.mockResolvedValue(
        stored({ body: 'corregido', edited_at: new Date(EDIT_AT * 1000) }),
      );

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('never touches a message of another store', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, textEdit('quiero 3 gaseosas'));
      prisma.crm_messages.findUnique.mockResolvedValue(stored({ store_id: 11 }));

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('a message edited to «BAJA» opts the customer out', async () => {
      const { service, prisma } = setup('message-text');
      editEvent(prisma, textEdit('BAJA'));
      prisma.crm_messages.findUnique.mockResolvedValue(stored());
      prisma.crm_conversations.findUnique.mockResolvedValue({ assigned_user_id: null, customer_id: 42 });

      await service.processEvent(99, defaults);

      expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ consent: 'whatsapp', new_value: 'opted_out' })],
      });
      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
        body: 'BAJA',
        origin_key: 'whatsapp_keyword',
      });
    });

    it('an edit made by the store in the WhatsApp Business app updates its message', async () => {
      const { service, prisma } = setup('smb-message-echo-text');
      editEvent(prisma, textEdit('Son $12.000'), { echo: true });
      prisma.crm_messages.findUnique.mockResolvedValue(
        stored({ direction: 'outbound', status: 'read', body: 'Son $10.000' }),
      );

      const outcome = await service.processEvent(99, defaults);

      expect(outcome.echoes_created).toBe(0);
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({
        body: 'Son $12.000',
        body_before_edit: 'Son $10.000',
      });
      // QUI-1537: fixing an old text is not an answer.
      expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
    });

    it('QUI-1537: an edit that arrives before its message clears nothing; the message does', async () => {
      const early = setup('smb-message-echo-text');
      editEvent(early.prisma, textEdit('Son $12.000'), { echo: true });
      await early.service.processEvent(99, defaults);
      expect(early.prisma.crm_messages.create).toHaveBeenCalled();
      expect(early.prisma.crm_conversations.updateMany).not.toHaveBeenCalled();

      const { service, prisma } = setup('smb-message-echo-text');
      prisma.crm_messages.findUnique.mockResolvedValue(
        stored({
          direction: 'outbound',
          created_at: new Date(1761900160 * 1000),
          edited_at: new Date(1761900160 * 1000),
        }),
      );
      await service.processEvent(99, defaults);
      expect(prisma.crm_messages.count.mock.calls[0][0].where.created_at).toEqual({
        gte: new Date(1761900100 * 1000),
      });
      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: { id: 3, unread_count: { gt: 0 } },
        data: { unread_count: 0 },
      });
    });
  });

  describe('QUI-1216 · Meta ad referral', () => {
    const AD_WAMID =
      'wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQUQxMjM0NTY3ODkwQUJDREVGAA==';
    const sentAt = new Date(1761900000 * 1000);

    it('saves the ad, the chat and the origin on the conversation and the customer of the channel store', async () => {
      const { service, prisma } = setup('message-ad-referral');

      await service.processEvent(99, defaults);

      expect(prisma.crm_ads.upsert).toHaveBeenCalledWith({
        where: {
          store_id_source_id: { store_id: 10, source_id: '120211234567890123' },
        },
        create: {
          store_id: 10,
          source_id: '120211234567890123',
          source_type: 'ad',
          headline: 'Sandalias en promoción',
          body: 'Envío gratis a todo el país',
          source_url: 'https://fb.me/3cr4Wqqkv',
          first_seen_at: sentAt,
          last_seen_at: sentAt,
        },
        update: {
          headline: 'Sandalias en promoción',
          body: 'Envío gratis a todo el país',
          source_url: 'https://fb.me/3cr4Wqqkv',
          last_seen_at: sentAt,
        },
        select: { id: true },
      });
      expect(prisma.crm_ad_chats.createMany).toHaveBeenCalledWith({
        data: [
          {
            store_id: 10,
            ad_id: 70,
            conversation_id: 3,
            provider_message_id: AD_WAMID,
            ctwa_clid: expect.stringMatching(/^ARAkLkA8/),
            // The phone matched an existing customer: not a new contact.
            new_contact: false,
            first_chat_at: sentAt,
          },
        ],
        skipDuplicates: true,
      });
      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: {
          id: 3,
          store_id: 10,
          OR: [{ ad_referred_at: null }, { ad_referred_at: { lte: sentAt } }],
        },
        data: { ad_id: 70, ad_referred_at: sentAt },
      });
      expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
        where: { store_id: 10, user_id: 42, crm_source: null },
        data: { crm_source: 'meta_ad', crm_ad_id: 70, crm_ad_at: sentAt },
      });
      expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    });

    it('marks a new contact when the ad message opens the conversation of an unknown phone', async () => {
      const { service, prisma } = setup('message-ad-referral');
      prisma.$queryRaw.mockResolvedValue([]);

      await service.processEvent(99, defaults);

      expect(prisma.crm_ad_chats.createMany.mock.calls[0][0].data[0]).toMatchObject({
        new_contact: true,
      });
      expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
    });

    it('does nothing with ads for a message without referral', async () => {
      const { service, prisma } = setup('message-text');

      await service.processEvent(99, defaults);

      expect(prisma.crm_ads.upsert).not.toHaveBeenCalled();
      expect(prisma.crm_ad_chats.createMany).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
    });

    it('does not capture again when Meta re-delivers the same wamid', async () => {
      const { service, prisma } = setup('message-ad-referral');
      prisma.crm_messages.findUnique.mockResolvedValue({ id: 500 });

      await service.processEvent(99, defaults);

      expect(prisma.crm_ads.upsert).not.toHaveBeenCalled();
      expect(prisma.crm_ad_chats.createMany).not.toHaveBeenCalled();
    });

    it('gives the ad of the conversation to a customer linked later', async () => {
      const { service, prisma } = setup('message-text');
      const referredAt = new Date('2026-12-01T10:00:00Z');
      prisma.crm_conversations.findUnique.mockResolvedValue({
        id: 3,
        store_id: 10,
        customer_id: null,
        ad_id: 70,
        ad_referred_at: referredAt,
        created_at: referredAt,
        last_inbound_at: null,
        last_message_at: null,
      });

      await service.processEvent(99, defaults);

      expect(prisma.store_users.updateMany).toHaveBeenCalledWith({
        where: { store_id: 10, user_id: 42, crm_source: null },
        data: { crm_source: 'meta_ad', crm_ad_id: 70, crm_ad_at: referredAt },
      });
      expect(prisma.crm_ads.upsert).not.toHaveBeenCalled();
    });
  });

  describe('inbound media', () => {
    it('downloads the media with the channel token and stores the S3 key', async () => {
      const { service, prisma, s3 } = setup('message-image');
      mockMediaDownload();

      await service.processEvent(99, defaults);

      const [metaUrl, metaInit] = fetchSpy.mock.calls[0];
      expect(metaUrl).toBe('https://graph.facebook.com/v23.0/1003383421387256');
      expect(metaInit.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(fetchSpy.mock.calls[1][1].headers.Authorization).toBe(
        `Bearer ${TOKEN}`,
      );

      const expectedKey =
        'organizations/org-7/stores/tienda-10/crm/whatsapp-media/1003383421387256.jpg';
      expect(s3.uploadFile).toHaveBeenCalledWith(
        Buffer.from([1, 2, 3]),
        expectedKey,
        'image/jpeg',
      );
      expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
        body: 'Este es el modelo',
        provider_message_id: IMAGE_WAMID,
        media: [
          {
            type: 'image',
            media_id: '1003383421387256',
            mime: 'image/jpeg',
            s3_key: expectedKey,
          },
        ],
      });
    });

    describe('QUI-1524 · thumbnail and size', () => {
      const FOLDER =
        'organizations/org-7/stores/tienda-10/crm/whatsapp-media';
      const THUMB_KEY = `${FOLDER}/thumb_1003383421387256.webp`;

      function mockFile(file: Buffer, mime_type: string) {
        fetchSpy
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
              url: 'https://lookaside.example/file',
              mime_type,
              file_size: file.length,
            }),
          })
          .mockResolvedValueOnce({
            ok: true,
            arrayBuffer: async () => new Uint8Array(file).buffer,
          });
      }

      /** Same fixture, as another kind of file. */
      async function receive(type: string, mime: string, file: Buffer) {
        const context = setup('message-image');
        const event =
          await context.prisma.social_webhook_events.findUnique();
        const message = event.payload.entry[0].changes[0].value.messages[0];
        message[type] = { id: message.image.id, mime_type: mime };
        if (type !== 'image') delete message.image;
        message.type = type;
        mockFile(file, mime);
        await context.service.processEvent(99, defaults);
        const uploads = (context.s3.uploadFile as jest.Mock).mock.calls;
        return {
          uploads,
          media:
            context.prisma.crm_messages.create.mock.calls[0][0].data.media[0],
        };
      }

      /** Random pixels: the hardest picture to compress. */
      function noise(width: number, height: number) {
        return sharp({
          create: {
            width,
            height,
            channels: 3,
            background: '#808080',
            noise: { type: 'gaussian', mean: 128, sigma: 60 },
          },
        });
      }

      it('a photo gets a light WebP of 320 px next to the original', async () => {
        const photo = await noise(1600, 1200).jpeg().toBuffer();

        const { media, uploads } = await receive('image', 'image/jpeg', photo);

        expect(media).toMatchObject({
          s3_key: `${FOLDER}/1003383421387256.jpg`,
          thumb_key: THUMB_KEY,
          size_bytes: photo.length,
        });
        expect(uploads).toHaveLength(2);
        const [thumbnail, key, mime] = uploads[1];
        expect([key, mime]).toEqual([THUMB_KEY, 'image/webp']);
        expect(thumbnail.length).toBeLessThan(50 * 1024);
        expect(await sharp(thumbnail).metadata()).toMatchObject({
          format: 'webp',
          width: 320,
          height: 240,
        });
      });

      it('a phone photo saved sideways comes out upright', async () => {
        const photo = await noise(800, 400)
          .withMetadata({ orientation: 6 })
          .jpeg()
          .toBuffer();

        const { uploads } = await receive('image', 'image/jpeg', photo);

        expect(await sharp(uploads[1][0]).metadata()).toMatchObject({
          width: 160,
          height: 320,
        });
      });

      it('a sticker keeps its transparent background', async () => {
        const sticker = await sharp({
          create: {
            width: 512,
            height: 512,
            channels: 4,
            background: { r: 255, g: 0, b: 0, alpha: 0 },
          },
        })
          .webp()
          .toBuffer();

        const { media, uploads } = await receive(
          'sticker',
          'image/webp',
          sticker,
        );

        expect(media).toMatchObject({
          type: 'sticker',
          thumb_key: THUMB_KEY,
          size_bytes: sticker.length,
        });
        expect(await sharp(uploads[1][0]).metadata()).toMatchObject({
          width: 320,
          height: 320,
          hasAlpha: true,
        });
      });

      it.each([
        ['document', 'application/pdf'],
        ['audio', 'audio/ogg; codecs=opus'],
        ['video', 'video/mp4'],
      ])('a %s keeps its size, without thumbnail', async (type, mime) => {
        const { media, uploads } = await receive(
          type,
          mime,
          Buffer.from('file'),
        );

        expect(media).toMatchObject({ type, size_bytes: 4 });
        expect(media).not.toHaveProperty('thumb_key');
        expect(uploads).toHaveLength(1);
      });

      it('a photo that cannot be read is stored without thumbnail', async () => {
        const { media } = await receive(
          'image',
          'image/jpeg',
          Buffer.from('not a photo'),
        );

        expect(media).toMatchObject({
          s3_key: `${FOLDER}/1003383421387256.jpg`,
          size_bytes: 11,
        });
        expect(media).not.toHaveProperty('thumb_key');
        expect(media).not.toHaveProperty('error');
      });

      it('a thumbnail S3 refuses does not lose the message', async () => {
        const { service, prisma, s3 } = setup('message-image');
        (s3.uploadFile as jest.Mock)
          .mockImplementationOnce(async (_file, key) => key)
          .mockRejectedValueOnce(new Error('SlowDown'));
        mockFile(await noise(400, 400).jpeg().toBuffer(), 'image/jpeg');

        await service.processEvent(99, defaults);

        const [media] =
          prisma.crm_messages.create.mock.calls[0][0].data.media;
        expect(s3.uploadFile).toHaveBeenCalledTimes(2);
        expect(media.s3_key).toBe(`${FOLDER}/1003383421387256.jpg`);
        expect(media).not.toHaveProperty('thumb_key');
      });
    });

    it('retries the job when the download fails before the last attempt', async () => {
      const { service, prisma } = setup('message-image');
      fetchSpy.mockResolvedValue({ ok: false, status: 500, json: jest.fn() });

      await expect(service.processEvent(99, defaults)).rejects.toThrow(
        /media 1003383421387256/,
      );
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    });

    it('keeps the message without the file on the last attempt', async () => {
      const { service, prisma } = setup('message-image');
      fetchSpy.mockResolvedValue({ ok: false, status: 500, json: jest.fn() });

      await service.processEvent(99, { ...defaults, isLastAttempt: true });

      expect(prisma.crm_messages.create.mock.calls[0][0].data.media).toEqual([
        {
          type: 'image',
          media_id: '1003383421387256',
          mime: 'image/jpeg',
          error: 'download_failed',
        },
      ]);
    });
  });

  describe('delivery statuses', () => {
    it('advances an outbound message to read', async () => {
      const { service, prisma } = setup('status-read');
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 10,
        status: 'sent',
      });

      const outcome = await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 700, status: { in: ['queued', 'sent', 'delivered'] } },
        data: { status: 'read', read_at: new Date(1761900120 * 1000) },
      });
      expect(outcome).toMatchObject({ statuses_applied: 1 });
    });

    it('publishes the applied status with the conversation assignee', async () => {
      const { service, prisma, events } = setup('status-read');
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 10,
        conversation_id: 3,
        status: 'sent',
      });
      prisma.crm_conversations.findUnique.mockResolvedValue({
        assigned_user_id: 8,
      });

      await service.processEvent(99, defaults);

      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'crm.message',
          store_id: 10,
          conversation_id: 3,
          assigned_user_id: 8,
          message_id: 700,
          status: 'read',
        }),
      );
    });

    it('still applies the status when the stream lookup fails', async () => {
      const { service, prisma, events } = setup('status-read');
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 10,
        conversation_id: 3,
        status: 'sent',
      });
      prisma.crm_conversations.findUnique.mockRejectedValue(
        new Error('db down'),
      );

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({ statuses_applied: 1 });
      expect(events.publish).not.toHaveBeenCalled();
    });

    it.each([
      ['read', 'status-read'],
      ['failed', 'status-read'],
      ['read', 'status-failed-131047'],
      ['failed', 'status-failed-131047'],
    ])('never moves a %s message with %s', async (current, payload) => {
      const { service, prisma } = setup(payload);
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 10,
        status: current,
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('marks failed with the normalized code and the Meta code', async () => {
      const { service, prisma } = setup('status-failed-131047');
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 10,
        status: 'sent',
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.findUnique).toHaveBeenCalledWith({
        where: {
          provider_provider_message_id: {
            provider: 'meta_cloud',
            provider_message_id: OUTBOUND_WAMID,
          },
        },
      });
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 700, status: { in: ['queued', 'sent'] } },
        data: {
          status: 'failed',
          failed_at: new Date(1761900180 * 1000),
          error_code: 'WINDOW_CLOSED',
          error_message:
            '[131047] Message failed to send because more than 24 hours have passed since the customer last replied to this number.',
        },
      });
    });

    it('ignores a status whose message belongs to another store', async () => {
      const { service, prisma } = setup('status-read');
      prisma.crm_messages.findUnique.mockResolvedValue({
        id: 700,
        store_id: 11,
        status: 'sent',
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('asks for a retry while the outbound row has not stored its wamid yet', async () => {
      const { service, prisma } = setup('status-read');

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({ status: 'retry', statuses_missing: 1 });
      expect(prisma.social_webhook_events.update).not.toHaveBeenCalled();
    });

    it('settles an unknown status once retries are spent', async () => {
      const { service, prisma } = setup('status-read');

      const outcome = await service.processEvent(99, {
        ...defaults,
        allowStatusRetry: false,
      });

      expect(outcome).toMatchObject({
        status: 'processed',
        statuses_missing: 1,
      });
      expect(prisma.social_webhook_events.update).toHaveBeenCalled();
    });
  });

  describe('event lifecycle', () => {
    it('skips an event that was already processed', async () => {
      const { service, prisma } = setup('message-text', {
        eventStatus: 'processed',
      });

      await expect(service.processEvent(99, defaults)).resolves.toMatchObject({
        status: 'skipped',
      });
      expect(prisma.social_channels.findFirst).not.toHaveBeenCalled();
    });

    it('never routes to a store that disconnected the number', async () => {
      const { service, prisma } = setup('message-text');
      const disconnected = {
        ...channelRow,
        id: 4,
        store_id: 9,
        status: 'disconnected',
      };
      const current = {
        ...channelRow,
        id: 5,
        store_id: 10,
        status: 'connected',
      };
      prisma.social_channels.findFirst.mockImplementation(({ where }) =>
        Promise.resolve(
          [disconnected, current].find((row) =>
            where.status.in.includes(row.status),
          ) ?? null,
        ),
      );

      await service.processEvent(99, defaults);

      expect(
        prisma.crm_conversations.create.mock.calls[0][0].data,
      ).toMatchObject({
        store_id: 10,
        social_channel_id: 5,
      });
    });

    it('ignores an event for a phone number no store owns', async () => {
      const { service, prisma } = setup('message-text');
      prisma.social_channels.findFirst.mockResolvedValue(null);

      await expect(service.processEvent(99, defaults)).resolves.toMatchObject({
        status: 'ignored',
      });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: {
          processing_status: 'ignored',
          processed_at: expect.any(Date),
          error: 'No WhatsApp channel for phone_number_id',
        },
      });
    });

    it('markFailed stores the error on the event', async () => {
      const { service, prisma } = setup('message-text');

      await service.markFailed(99, 'boom');

      expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: { processing_status: 'failed', error: 'boom' },
      });
    });
  });

  describe('marketing opt-out keywords', () => {
    const withBody = (
      prisma: ReturnType<typeof setup>['prisma'],
      body: string,
    ) => {
      const payload = fixture('message-text');
      payload.entry[0].changes[0].value.messages[0].text.body = body;
      prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });
    };

    it('marks the flows trigger of an opt-out message so a flow can skip it (QUI-1225 r1)', async () => {
      const { service, prisma } = setup('message-text');
      prisma.workflow_definitions.findFirst.mockResolvedValue({ id: 8 });
      withBody(prisma, 'STOP');

      await service.processEvent(99, defaults);

      const row = prisma.workflow_outbox.create.mock.calls[0]?.[0]?.data;
      expect(row?.payload?.context?.is_opt_out).toBe(true);
    });

    it('"BAJA" opts the linked customer out of WhatsApp marketing in that store, with history', async () => {
      const { service, prisma } = setup('message-text');
      withBody(prisma, 'Baja');

      await service.processEvent(99, defaults);

      const at = new Date(1761900000 * 1000);
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { store_id: 10, user_id: 42 } }),
      );
      expect(prisma.store_users.update).toHaveBeenCalledWith({
        where: { id: 1042 },
        data: {
          whatsapp_consent: 'opted_out',
          consent_updated_at: at,
          consent_source: 'whatsapp_keyword',
        },
      });
      // QUI-1217 (8B): the opt-out is in the consent history, made by the customer.
      expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            store_id: 10,
            customer_id: 42,
            consent: 'whatsapp',
            previous_value: 'unknown',
            new_value: 'opted_out',
            source: 'whatsapp_keyword',
            actor_user_id: null,
            created_at: at,
          }),
        ],
      });
    });

    it('opts out every store customer with that phone when the conversation is unlinked', async () => {
      const { service, prisma } = setup('message-text');
      withBody(prisma, 'STOP');
      // Linking finds two customers (never guessed); the opt-out takes both.
      prisma.$queryRaw.mockResolvedValue([{ user_id: 42 }, { user_id: 43 }]);

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ customer_id: null }),
      });
      expect(prisma.store_users.update).toHaveBeenCalledTimes(2);
      expect(prisma.store_users.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1043 }, data: expect.objectContaining({ whatsapp_consent: 'opted_out' }) }),
      );
      expect(prisma.crm_consent_events.createMany).toHaveBeenCalledTimes(2);
    });

    it('without any customer, the opt-out is kept on the message (release review P1-1)', async () => {
      const { service, prisma } = setup('message-text');
      withBody(prisma, 'BAJA');
      prisma.$queryRaw.mockResolvedValue([]);

      await service.processEvent(99, defaults);

      expect(prisma.crm_messages.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ body: 'BAJA', origin_key: 'whatsapp_keyword' }),
      });
      expect(prisma.store_users.update).not.toHaveBeenCalled();
    });

    it('opts out the customer somebody linked while the «BAJA» was arriving', async () => {
      const { service, prisma } = setup('message-text');
      withBody(prisma, 'BAJA');
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.crm_conversations.update.mockResolvedValue({ id: 3, customer_id: 77 });

      await service.processEvent(99, defaults);

      expect(prisma.store_users.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 1077 } }),
      );
    });

    it("the template's opt-out button unsubscribes with the button as origin (QUI-1217)", async () => {
      const { service, prisma } = setup('message-text');
      const payload = fixture('message-text');
      const message = payload.entry[0].changes[0].value.messages[0];
      payload.entry[0].changes[0].value.messages[0] = {
        ...message,
        type: 'button',
        text: undefined,
        button: { text: 'Detener promociones', payload: 'Detener promociones' },
        context: { from: '573000000000', id: 'wamid.CAMPAIGN1' },
      };
      prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ consent: 'whatsapp', new_value: 'opted_out', source: 'whatsapp_button' })],
      });
      // It is only an opt-out: the campaign is not marked as answered (QUI-1482).
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it.each(['BAJA', 'Parar', 'salir', 'STOP'])('«%s» opts out and does not answer the campaign (QUI-1482)', async (text) => {
      const { service, prisma } = setup('message-text');
      withBody(prisma, text);
      await service.processEvent(99, defaults);
      expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ new_value: 'opted_out', source: 'whatsapp_keyword' })],
      });
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('another button of the template does answer the campaign it quotes', async () => {
      const { service, prisma } = setup('message-text');
      const payload = fixture('message-text');
      const message = payload.entry[0].changes[0].value.messages[0];
      payload.entry[0].changes[0].value.messages[0] = {
        ...message,
        type: 'button',
        text: undefined,
        button: { text: 'Me interesa', payload: 'Me interesa' },
        context: { from: '573000000000', id: 'wamid.CAMPAIGN1' },
      };
      prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });
      await service.processEvent(99, defaults);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ provider: 'meta_cloud', provider_message_id: 'wamid.CAMPAIGN1' }]),
          }),
        }),
      );
    });

    it('a normal message never changes consent', async () => {
      const { service, prisma } = setup('message-text');
      await service.processEvent(99, defaults);
      expect(prisma.store_users.update).not.toHaveBeenCalled();
      expect(prisma.crm_consent_events.createMany).not.toHaveBeenCalled();
      for (const call of prisma.store_users.updateMany.mock.calls) {
        expect(call[0].data).not.toHaveProperty('whatsapp_consent');
      }
    });

    it('any customer message marks the campaign messages of the last 72 h as replied (decision 9C)', async () => {
      const { service, prisma } = setup('message-text');
      await service.processEvent(99, defaults);

      const at = new Date(1761900000 * 1000);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: {
          conversation_id: 3,
          direction: 'outbound',
          campaign_id: { not: null },
          replied_at: null,
          OR: [{ sent_at: { gte: new Date(at.getTime() - 72 * 60 * 60 * 1000), lte: at } }],
        },
        data: { replied_at: at },
      });
    });
  });

  describe('field dispatch', () => {
    const ECHO_PHONE_ID = '000000000000001';
    const ECHO_WAMID = 'wamid.FAKEECHO0000000000000000000000000001';
    const ECHO_WABA = '000000000000002';

    function setupWith(payload: unknown) {
      const ctx = setup('message-text');
      ctx.prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });
      const channels = ctx.prisma as unknown as {
        social_channels: Record<string, jest.Mock>;
      };
      channels.social_channels.findMany = jest.fn().mockResolvedValue([]);
      channels.social_channels.updateMany = jest
        .fn()
        .mockResolvedValue({ count: 1 });
      return ctx;
    }

    function withValue(name: string, mutate: (value: any) => void) {
      const payload = fixture(name);
      mutate(payload.entry[0].changes[0].value);
      return payload;
    }

    describe('smb_message_echoes', () => {
      it('stores the echo as an outbound sent message without touching the 24h window', async () => {
        const { service, prisma, events } = setupWith(
          fixture('smb-message-echo-text'),
        );
        const sentAt = new Date(1761900100 * 1000);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome).toMatchObject({
          status: 'processed',
          messages_created: 0,
          echoes_created: 1,
          echoes_skipped: 0,
        });
        expect(prisma.social_channels.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ phone_number_id: ECHO_PHONE_ID }),
          }),
        );
        expect(prisma.crm_conversations.create).toHaveBeenCalledWith({
          data: {
            store_id: 10,
            social_channel_id: 5,
            channel: 'whatsapp',
            contact_address: '+15550000002',
            contact_name: null,
            wa_user_id: null,
            contact_username: null,
            customer_id: 42,
            status: 'open',
          },
        });
        expect(prisma.crm_messages.create).toHaveBeenCalledWith({
          data: {
            store_id: 10,
            conversation_id: 3,
            direction: 'outbound',
            channel: 'whatsapp',
            status: 'sent',
            body: 'Claro, el envío a Medellín llega mañana.',
            media: undefined,
            provider: 'meta_cloud',
            provider_message_id: ECHO_WAMID,
            webhook_event_id: 99,
            sent_at: sentAt,
            created_at: sentAt,
            sent_by_user_id: null,
          },
        });
        expect(prisma.crm_conversations.update).toHaveBeenCalledWith({
          where: { id: 3 },
          data: { last_message_at: sentAt },
        });
        expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
        expect(events.publish).toHaveBeenCalledWith({
          type: 'crm.message',
          store_id: 10,
          conversation_id: 3,
          assigned_user_id: null,
          message_id: 500,
          status: 'sent',
          direction: 'outbound',
        });
        expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
          where: { id: 99 },
          data: {
            processing_status: 'processed',
            processed_at: expect.any(Date),
            error: null,
          },
        });
      });

      it('counts as a person answering, so the AI keeps quiet (release review P1-2)', async () => {
        const { service, prisma, agentState } = setupWith(fixture('smb-message-echo-text'));

        await service.processEvent(99, defaults);

        expect(agentState.humanReplied).toHaveBeenCalledTimes(1);
        expect(agentState.humanReplied).toHaveBeenCalledWith(10, 3, new Date(1761900100 * 1000));
        // Saved before the message, which marks the echo as processed.
        expect(agentState.humanReplied.mock.invocationCallOrder[0]).toBeLessThan(
          prisma.crm_messages.create.mock.invocationCallOrder[0],
        );
      });

      it('the customer answering after the echo finds the AI silenced by the real rule', async () => {
        const { service, agentState } = setupWith(fixture('smb-message-echo-text'));
        await service.processEvent(99, defaults);
        const human_replied_at = agentState.humanReplied.mock.calls[0][2] as Date;
        const chat = (minutes: number) => ({
          agent: { ...defaultAgentState(3), human_replied_at },
          assigned_user_id: null,
          now: new Date(human_replied_at.getTime() + minutes * 60_000),
        });
        expect(silenceReason({}, chat(5))).toBe('human_replied');
        expect(silenceReason({}, chat(121))).toBeNull();
        expect(silenceReason({ silence: { after_human_reply: 'until_resumed' } }, chat(600))).toBe('human_replied');
      });

      describe('QUI-1537 · unread badge', () => {
        const echoAt = new Date(1761900100 * 1000);

        it('the echo leaves the chat read and sends nothing to Meta', async () => {
          const { service, prisma, messaging } = setupWith(fixture('smb-message-echo-text'));

          await service.processEvent(99, defaults);

          expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
            where: { id: 3, unread_count: { gt: 0 } },
            data: { unread_count: 0 },
          });
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(messaging.toResolvedChannel).not.toHaveBeenCalled();
        });

        it('what the customer wrote after the echo stays unread', async () => {
          const { service, prisma } = setupWith(fixture('smb-message-echo-text'));
          prisma.crm_messages.count.mockResolvedValue(1);

          await service.processEvent(99, defaults);

          expect(prisma.crm_messages.count).toHaveBeenCalledWith({
            where: { conversation_id: 3, direction: 'inbound', created_at: { gte: echoAt } },
          });
          // Only lowers: with 0 or 1 unread the row does not match.
          expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
            where: { id: 3, unread_count: { gt: 1 } },
            data: { unread_count: 1 },
          });
        });

        it('the message and the badge are saved together, so a retry does both', async () => {
          const { service, prisma, events } = setupWith(fixture('smb-message-echo-text'));
          prisma.crm_conversations.updateMany.mockRejectedValue(new Error('db down'));

          await expect(service.processEvent(99, defaults)).rejects.toThrow('db down');

          expect(prisma.$transaction).toHaveBeenCalledTimes(1);
          expect(events.publish).not.toHaveBeenCalled();
        });

        it('a customer message that arrives late, older than the echo, does not count', async () => {
          const { service, prisma } = setup('message-text');
          prisma.crm_messages.findFirst.mockResolvedValue({ id: 700 });

          await service.processEvent(99, defaults);

          expect(prisma.crm_messages.findFirst).toHaveBeenCalledWith({
            where: {
              conversation_id: 3,
              direction: 'outbound',
              webhook_event_id: { not: null },
              created_at: { gt: new Date(1761900000 * 1000) },
            },
            select: { id: true },
          });
          expect(prisma.crm_messages.create).toHaveBeenCalled();
          expect(prisma.crm_conversations.update.mock.calls[0][0].data).not.toHaveProperty(
            'unread_count',
          );
        });
      });

      it('keeps the newest last_message_at when the echo is older', async () => {
        const { service, prisma } = setupWith(fixture('smb-message-echo-text'));
        const newer = new Date(1761999999 * 1000);
        prisma.crm_conversations.findUnique.mockResolvedValue({
          id: 3,
          customer_id: 42,
          last_message_at: newer,
          last_inbound_at: newer,
          assigned_user_id: 7,
        });

        await service.processEvent(99, defaults);

        expect(prisma.crm_conversations.update).toHaveBeenCalledWith({
          where: { id: 3 },
          data: { last_message_at: newer },
        });
      });

      it('is idempotent by provider_message_id', async () => {
        const { service, prisma, events, agentState } = setupWith(
          fixture('smb-message-echo-text'),
        );
        prisma.crm_messages.findUnique.mockResolvedValue({ id: 1 });

        const outcome = await service.processEvent(99, defaults);

        expect(outcome).toMatchObject({ echoes_created: 0 });
        expect(prisma.crm_messages.findUnique).toHaveBeenCalledWith({
          where: {
            provider_provider_message_id: {
              provider: 'meta_cloud',
              provider_message_id: ECHO_WAMID,
            },
          },
        });
        expect(agentState.humanReplied).not.toHaveBeenCalled();
        expect(prisma.crm_messages.create).not.toHaveBeenCalled();
        expect(prisma.crm_conversations.update).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
      });

      it('treats a concurrent duplicate (P2002) as already processed', async () => {
        const { service, prisma, events } = setupWith(
          fixture('smb-message-echo-text'),
        );
        prisma.crm_messages.create.mockRejectedValue({ code: 'P2002' });

        const outcome = await service.processEvent(99, defaults);

        expect(outcome).toMatchObject({ echoes_created: 0 });
        expect(prisma.crm_conversations.update).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
      });

      it('skips and counts an echo that has no recipient phone', async () => {
        const payload = withValue('smb-message-echo-text', (value) => {
          delete value.message_echoes[0].to;
          value.message_echoes[0].to_user_id = 'BSUID.FAKE.1';
        });
        const { service, prisma, events } = setupWith(payload);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome).toMatchObject({
          status: 'processed',
          echoes_created: 0,
          echoes_skipped: 1,
        });
        expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
        expect(prisma.crm_messages.create).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
      });

      it('parses media echoes with the same media pipeline as inbound', async () => {
        const payload = withValue('smb-message-echo-text', (value) => {
          value.message_echoes[0] = {
            ...value.message_echoes[0],
            type: 'image',
            text: undefined,
            image: {
              id: 'MEDIA-ECHO-1',
              mime_type: 'image/jpeg',
              caption: 'Foto',
            },
          };
        });
        const { service, prisma } = setupWith(payload);
        fetchSpy
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
              url: 'https://lookaside.example/echo-media',
              mime_type: 'image/jpeg',
              file_size: 10,
            }),
          } as Response)
          .mockResolvedValueOnce({
            ok: true,
            arrayBuffer: async () => new ArrayBuffer(10),
          } as Response);

        await service.processEvent(99, defaults);

        const data = prisma.crm_messages.create.mock.calls[0][0].data;
        expect(data.direction).toBe('outbound');
        expect(data.body).toBe('Foto');
        expect(data.media).toEqual([
          expect.objectContaining({
            type: 'image',
            media_id: 'MEDIA-ECHO-1',
            s3_key: expect.stringContaining('MEDIA-ECHO-1.jpg'),
          }),
        ]);
      });

      it('ignores the event when no store owns the phone number', async () => {
        const { service, prisma } = setupWith(fixture('smb-message-echo-text'));
        prisma.social_channels.findFirst.mockResolvedValue(null);

        await expect(service.processEvent(99, defaults)).resolves.toMatchObject(
          {
            status: 'ignored',
          },
        );
        expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      });
    });

    describe('account_update', () => {
      const connectedRow = {
        id: 5,
        store_id: 10,
        status: 'connected',
        metadata: { keep: true },
      };

      it('disconnects every connected channel of the WABA with the user-initiated text', async () => {
        const { service, prisma } = setupWith(
          fixture('account-update-partner-removed'),
        );
        prisma.social_channels.findMany.mockResolvedValue([
          connectedRow,
          { ...connectedRow, id: 6, store_id: 11, metadata: null },
        ]);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome).toMatchObject({
          status: 'processed',
          channels_disconnected: 2,
        });
        expect(prisma.social_channels.findFirst).not.toHaveBeenCalled();
        expect(prisma.social_channels.findMany).toHaveBeenCalledWith({
          where: {
            provider: 'meta_cloud',
            channel_type: 'whatsapp',
            waba_id: ECHO_WABA,
            status: { not: 'disconnected' },
          },
          select: { id: true, store_id: true, metadata: true },
        });
        expect(prisma.social_channels.updateMany).toHaveBeenCalledTimes(2);
        const [first] = prisma.social_channels.updateMany.mock.calls;
        expect(first[0].where).toEqual({
          id: 5,
          provider: 'meta_cloud',
          channel_type: 'whatsapp',
          status: { not: 'disconnected' },
        });
        expect(first[0].data).toMatchObject({
          status: 'disconnected',
          access_token_encrypted: null,
          last_error: 'Desconectaste Vendix desde la app WhatsApp Business.',
          disconnected_at: expect.any(Date),
          metadata: {
            keep: true,
            disconnected_at: expect.any(String),
            disconnection: {
              event: 'PARTNER_REMOVED',
              reason: 'ACCOUNT_DISCONNECTED',
              initiated_by: 'USER',
              at: expect.any(String),
            },
          },
        });
        expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
          where: { id: 99 },
          data: {
            processing_status: 'processed',
            processed_at: expect.any(Date),
            error: null,
          },
        });
      });

      it('QUI-1196: each disconnected store sends its WhatsApp flows to «Requiere atención»', async () => {
        const { service, prisma, eventEmitter } = setupWith(
          fixture('account-update-partner-removed'),
        );
        prisma.social_channels.findMany.mockResolvedValue([
          connectedRow,
          { ...connectedRow, id: 6, store_id: 11, metadata: null },
        ]);

        await service.processEvent(99, defaults);

        expect(eventEmitter.emit.mock.calls).toEqual([
          ['notification_flows.whatsapp_degraded', { store_id: 10, reason: 'whatsapp_disconnected' }],
          ['notification_flows.whatsapp_degraded', { store_id: 11, reason: 'whatsapp_disconnected' }],
        ]);
      });

      it('uses the inactivity text for PRIMARY_INACTIVITY', async () => {
        const payload = withValue('account-update-partner-removed', (value) => {
          value.disconnection_info = {
            reason: 'PRIMARY_INACTIVITY',
            initiated_by: 'SYSTEM',
          };
        });
        const { service, prisma } = setupWith(payload);
        prisma.social_channels.findMany.mockResolvedValue([connectedRow]);

        await service.processEvent(99, defaults);

        expect(
          prisma.social_channels.updateMany.mock.calls[0][0].data.last_error,
        ).toBe(
          'Tu WhatsApp Business estuvo inactivo en el celular unos 14 días y se desconectó de Vendix. Vuelve a conectarlo.',
        );
      });

      it('disconnects on ACCOUNT_OFFBOARDED with the generic text', async () => {
        const payload = withValue('account-update-partner-removed', (value) => {
          value.event = 'ACCOUNT_OFFBOARDED';
          delete value.disconnection_info;
        });
        const { service, prisma } = setupWith(payload);
        prisma.social_channels.findMany.mockResolvedValue([connectedRow]);

        await service.processEvent(99, defaults);

        const data = prisma.social_channels.updateMany.mock.calls[0][0].data;
        expect(data.status).toBe('disconnected');
        expect(data.last_error).toBe(
          'Tu número se desconectó de Vendix. Vuelve a conectarlo.',
        );
        expect(data.metadata.disconnection).toMatchObject({
          event: 'ACCOUNT_OFFBOARDED',
        });
      });

      it('only logs ACCOUNT_RECONNECTED', async () => {
        const payload = withValue('account-update-partner-removed', (value) => {
          value.event = 'ACCOUNT_RECONNECTED';
          delete value.disconnection_info;
        });
        const { service, prisma } = setupWith(payload);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('processed');
        expect(prisma.social_channels.findMany).not.toHaveBeenCalled();
        expect(prisma.social_channels.updateMany).not.toHaveBeenCalled();
      });

      it('ignores other account_update events', async () => {
        const payload = withValue('account-update-partner-removed', (value) => {
          value.event = 'PHONE_NUMBER_NAME_UPDATE';
        });
        const { service, prisma } = setupWith(payload);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(prisma.social_channels.updateMany).not.toHaveBeenCalled();
      });

      it('ignores the event when waba_info.waba_id is missing', async () => {
        const payload = withValue('account-update-partner-removed', (value) => {
          delete value.waba_info.waba_id;
        });
        const { service, prisma } = setupWith(payload);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(prisma.social_channels.findMany).not.toHaveBeenCalled();
        expect(prisma.social_channels.updateMany).not.toHaveBeenCalled();
      });

      it('ignores the event when no connected channel owns that WABA', async () => {
        const { service, prisma } = setupWith(
          fixture('account-update-partner-removed'),
        );

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(prisma.social_channels.updateMany).not.toHaveBeenCalled();
      });
    });

    describe('fields without processing', () => {
      const wrap = (field: string, value: unknown) => ({
        object: 'whatsapp_business_account',
        entry: [{ id: ECHO_WABA, changes: [{ field, value }] }],
      });
      const phoneValue = {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: ECHO_PHONE_ID },
      };

      it('leaves history untouched for now', async () => {
        const { service, prisma, events } = setupWith(
          wrap('history', { ...phoneValue, history: [{ threads: [] }] }),
        );

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(prisma.crm_messages.create).not.toHaveBeenCalled();
        expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
      });

      it('closes smb_app_state_sync as processed without effects', async () => {
        const { service, prisma, events } = setupWith(
          wrap('smb_app_state_sync', {
            ...phoneValue,
            state_sync: [{ type: 'contact' }],
          }),
        );

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('processed');
        expect(prisma.crm_messages.create).not.toHaveBeenCalled();
        expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
        expect(events.publish).not.toHaveBeenCalled();
        expect(prisma.social_webhook_events.update).toHaveBeenCalledWith({
          where: { id: 99 },
          data: {
            processing_status: 'processed',
            processed_at: expect.any(Date),
            error: null,
          },
        });
      });

      it('ignores unknown fields as before', async () => {
        const { service, prisma } = setupWith(
          wrap('template_category_update', phoneValue),
        );

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(prisma.social_channels.findFirst).not.toHaveBeenCalled();
      });
    });

    describe('message_template_status_update', () => {
      const wrapTemplate = (value: unknown) => ({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: ECHO_WABA,
            changes: [{ field: 'message_template_status_update', value }],
          },
        ],
      });
      const rejected = {
        event: 'REJECTED',
        message_template_id: 1234567890,
        message_template_name: 'promo_verano',
        message_template_language: 'es',
        reason: 'INVALID_FORMAT',
      };

      function withTemplates(value: unknown) {
        const ctx = setupWith(wrapTemplate(value));
        const prisma = ctx.prisma as unknown as Record<string, any>;
        prisma.social_channels.findMany.mockResolvedValue([
          { id: 5, store_id: 10 },
        ]);
        prisma.crm_message_templates = {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findMany: jest.fn().mockResolvedValue([{ id: 31 }]),
        };
        // The previous status is read under a row lock, in the update's transaction.
        prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 31, status: 'APPROVED' }]);
        prisma.$transaction = jest.fn((work: (tx: unknown) => Promise<unknown>) => work(prisma));
        return { ...ctx, templates: prisma.crm_message_templates, locked: prisma.$queryRaw as jest.Mock };
      }

      it('stores REJECTED and the reason on the template matched by Meta id', async () => {
        const { service, prisma, templates } = withTemplates(rejected);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('processed');
        expect(prisma.social_channels.findMany).toHaveBeenCalledWith({
          where: {
            provider: 'meta_cloud',
            channel_type: 'whatsapp',
            waba_id: ECHO_WABA,
          },
          select: { id: true, store_id: true },
        });
        expect(templates.updateMany).toHaveBeenCalledTimes(1);
        expect(templates.updateMany).toHaveBeenCalledWith({
          where: {
            store_id: 10,
            social_channel_id: 5,
            meta_template_id: '1234567890',
          },
          data: {
            status: 'REJECTED',
            rejection_reason: 'INVALID_FORMAT',
            synced_at: expect.any(Date),
          },
        });
      });

      it('falls back to name and language and clears the reason on approval', async () => {
        const { service, templates } = withTemplates({
          ...rejected,
          event: 'APPROVED',
          reason: 'NONE',
        });
        templates.updateMany
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 1 });

        await service.processEvent(99, defaults);

        expect(templates.updateMany).toHaveBeenCalledTimes(2);
        expect(templates.updateMany.mock.calls[1][0]).toEqual({
          where: {
            store_id: 10,
            social_channel_id: 5,
            name: 'promo_verano',
            language: 'es',
            // A local draft never sent to Meta only shares the name (QUI-1132 P3-1).
            NOT: { status: 'DRAFT', submitted_at: null },
          },
          data: {
            status: 'APPROVED',
            rejection_reason: null,
            synced_at: expect.any(Date),
            meta_template_id: '1234567890',
          },
        });
      });

      it.each([
        ['REINSTATED', 'APPROVED'],
        ['FLAGGED', 'APPROVED'],
        ['PAUSED', 'PAUSED'],
      ])('maps a %s event to %s', async (event, status) => {
        const { service, templates } = withTemplates({ ...rejected, event, reason: 'NONE' });

        await service.processEvent(99, defaults);

        expect(templates.updateMany.mock.calls[0][0].data).toMatchObject({
          status,
          rejection_reason: null,
        });
      });

      it('closes the event as processed when the template is unknown', async () => {
        const { service, templates } = withTemplates(rejected);
        templates.updateMany.mockResolvedValue({ count: 0 });

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('processed');
      });

      it('QUI-1196: a template no longer approved sends its flows to «Requiere atención»', async () => {
        const { service, templates, eventEmitter, locked } = withTemplates(rejected);

        await service.processEvent(99, defaults);

        expect(templates.findMany).toHaveBeenCalledWith({
          where: { store_id: 10, social_channel_id: 5, meta_template_id: '1234567890' },
          select: { id: true },
        });
        // Two webhooks out of order never read the same old status.
        const [sql, ...ids] = locked.mock.calls[0];
        expect((sql as string[]).join('?')).toContain('FOR UPDATE');
        expect(ids).toEqual([expect.objectContaining({ values: [31] })]);
        expect(locked.mock.invocationCallOrder[0]).toBeLessThan(templates.updateMany.mock.invocationCallOrder[0]);
        expect(eventEmitter.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', {
          store_id: 10,
          reason: 'template_not_approved',
          template_ids: [31],
          was_approved: true,
        });
      });

      // QUI-1196 (D70): only a template that WAS approved degrades.
      it('QUI-1196: a template that was never approved (still in review) does not touch the flows', async () => {
        const { service, templates, eventEmitter, locked } = withTemplates({ ...rejected, event: 'PENDING', reason: 'NONE' });
        locked.mockResolvedValue([{ id: 31, status: 'PENDING' }]);

        await service.processEvent(99, defaults);

        expect(templates.updateMany).toHaveBeenCalledTimes(1);
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('QUI-1196: a template approved again brings its flows back on their own', async () => {
        const { service, eventEmitter, locked } = withTemplates({ ...rejected, event: 'APPROVED', reason: 'NONE' });
        locked.mockResolvedValue([{ id: 31, status: 'PAUSED' }]);

        await service.processEvent(99, defaults);

        expect(eventEmitter.emit).toHaveBeenCalledWith('notification_flows.whatsapp_restored', {
          store_id: 10,
          reason: 'template_not_approved',
          template_ids: [31],
        });
        expect(eventEmitter.emit).not.toHaveBeenCalledWith('notification_flows.whatsapp_degraded', expect.anything());
      });

      it('QUI-1196: an approval of an already approved template changes nothing', async () => {
        const { service, eventEmitter } = withTemplates({ ...rejected, event: 'APPROVED', reason: 'NONE' });

        await service.processEvent(99, defaults);

        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('QUI-1196: the status update stands even if the flows cannot be flagged', async () => {
        const { service, templates, eventEmitter } = withTemplates(rejected);
        templates.findMany.mockRejectedValue(new Error('db down'));

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('processed');
        expect(templates.updateMany).toHaveBeenCalledTimes(1);
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('ignores the event when no channel owns the WABA', async () => {
        const { service, prisma, templates } = withTemplates(rejected);
        prisma.social_channels.findMany.mockResolvedValue([]);

        const outcome = await service.processEvent(99, defaults);

        expect(outcome.status).toBe('ignored');
        expect(templates.updateMany).not.toHaveBeenCalled();
      });
    });

    it('still handles messages and echoes of the same event', async () => {
      const mixed = fixture('message-text');
      const echo = fixture('smb-message-echo-text');
      mixed.entry[0].changes.push(echo.entry[0].changes[0]);
      const { service, prisma } = setupWith(mixed);

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({ messages_created: 1, echoes_created: 1 });
      expect(prisma.crm_messages.create).toHaveBeenCalledTimes(2);
    });
  });

  describe('contacts with a WhatsApp user (QUI-1257)', () => {
    const USER_ID = 'CO.13491208655302741918';
    const conversation = {
      id: 3,
      store_id: 10,
      customer_id: null,
      status: 'open',
      contact_address: USER_ID,
      contact_name: 'Laura',
      wa_user_id: USER_ID,
      contact_username: 'laura.g',
      last_inbound_at: null,
      last_message_at: null,
      ad_id: null,
    };

    /** `message-text` from a person with a user name; `phone` false = hidden. */
    function fromUser({ phone = false, username = 'Laura.G' as string | null } = {}) {
      const payload = fixture('message-text');
      const value = payload.entry[0].changes[0].value;
      const contact = value.contacts[0];
      contact.profile = { name: 'Laura', ...(username ? { username } : {}) };
      contact.user_id = USER_ID;
      value.messages[0].from_user_id = USER_ID;
      if (!phone) {
        delete contact.wa_id;
        delete value.messages[0].from;
      }
      const context = setup('message-text');
      context.prisma.social_webhook_events.findUnique.mockResolvedValue({
        id: 99,
        provider: 'meta_cloud',
        processing_status: 'received',
        payload,
      });
      const users = { findMany: jest.fn().mockResolvedValue([]) };
      const findFirst = jest.fn().mockResolvedValue(null);
      Object.assign(context.prisma, { users });
      Object.assign(context.prisma.crm_conversations, { findFirst });
      return { ...context, users, findFirst, payload, value };
    }

    it('without a phone, opens the chat by the user id and links the customer of THAT store with the user name', async () => {
      const { service, prisma, users } = fromUser();
      users.findMany.mockResolvedValue([{ id: 8 }]);

      const outcome = await service.processEvent(99, defaults);

      expect(outcome).toMatchObject({ status: 'processed', messages_created: 1 });
      expect(users.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_users: { some: { store_id: 10, whatsapp_username: 'laura.g' } },
            user_roles: { some: { roles: { name: 'customer' } } },
          }),
        }),
      );
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          store_id: 10,
          contact_address: USER_ID,
          contact_name: 'Laura',
          wa_user_id: USER_ID,
          contact_username: 'laura.g',
          customer_id: 8,
        }),
      });
    });

    it('a user name nobody has leaves the chat without a customer', async () => {
      const { service, prisma } = fromUser();
      await service.processEvent(99, defaults);
      expect(prisma.crm_conversations.create.mock.calls[0][0].data.customer_id).toBeNull();
    });

    it('never replaces the customer the chat already has', async () => {
      const { service, prisma, users, findFirst } = fromUser();
      users.findMany.mockResolvedValue([{ id: 8 }]);
      findFirst.mockResolvedValue({ ...conversation, customer_id: 99 });

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
      expect(users.findMany).not.toHaveBeenCalled();
      for (const [{ data }] of [
        ...prisma.crm_conversations.update.mock.calls,
        ...prisma.crm_conversations.updateMany.mock.calls,
      ]) {
        expect(data).not.toHaveProperty('customer_id');
      }
    });

    it('goes on in the chat they had when the number was visible, searched only in this store', async () => {
      const { service, prisma, findFirst } = fromUser();
      findFirst.mockResolvedValue({ ...conversation, contact_address: FROM, customer_id: 42 });

      await service.processEvent(99, defaults);

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { store_id: 10, channel: 'whatsapp', wa_user_id: USER_ID },
        }),
      );
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
      expect(prisma.crm_messages.create.mock.calls[0][0].data.conversation_id).toBe(3);
      // The number stays: answers keep going to it.
      expect(prisma.crm_conversations.update.mock.calls[0][0].data).not.toHaveProperty(
        'contact_address',
      );
    });

    it('a phone that appears later goes to the same chat', async () => {
      const { service, prisma } = fromUser({ phone: true });
      prisma.crm_conversations.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...conversation });
      prisma.crm_conversations.update.mockResolvedValueOnce({
        ...conversation,
        contact_address: FROM,
        customer_id: 42,
      });

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.update).toHaveBeenNthCalledWith(1, {
        where: { id: 3 },
        data: { contact_address: FROM },
      });
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
    });

    it('with a phone and a user name, the customer with the phone wins', async () => {
      const { service, prisma, users } = fromUser({ phone: true });
      users.findMany.mockResolvedValue([{ id: 8 }]);

      await service.processEvent(99, defaults);

      expect(users.findMany).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ contact_address: FROM, wa_user_id: USER_ID, customer_id: 42 }),
      });
    });

    it('two customers with the phone are never resolved by the user name', async () => {
      const { service, prisma, users } = fromUser({ phone: true });
      prisma.$queryRaw.mockResolvedValue([{ user_id: 42 }, { user_id: 43 }]);
      users.findMany.mockResolvedValue([{ id: 8 }]);

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.create.mock.calls[0][0].data.customer_id).toBeNull();
    });

    it('a user name that moved to another person leaves the chat that had it, in this store', async () => {
      const { service, prisma, findFirst } = fromUser();
      findFirst.mockResolvedValue({ ...conversation, contact_username: 'antes' });

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: {
          store_id: 10,
          contact_username: 'laura.g',
          id: { not: 3 },
          NOT: { wa_user_id: USER_ID },
        },
        data: { contact_username: null },
      });
      expect(prisma.crm_conversations.update.mock.calls[0][0].data.contact_username).toBe('laura.g');
    });

    it('a new user id (the person changed their number) keeps the chat and shows no message', async () => {
      const { service, prisma, value } = fromUser();
      value.messages[0].type = 'system';
      value.messages[0].system = {
        type: 'user_changed_user_id',
        previous_user_id: USER_ID,
        user_id: 'CO.999',
      };

      await service.processEvent(99, defaults);

      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: { store_id: 10, channel: 'whatsapp', wa_user_id: USER_ID },
        data: { wa_user_id: 'CO.999' },
      });
      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: { store_id: 10, channel: 'whatsapp', contact_address: USER_ID },
        data: { contact_address: 'CO.999' },
      });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    });
  });
});
