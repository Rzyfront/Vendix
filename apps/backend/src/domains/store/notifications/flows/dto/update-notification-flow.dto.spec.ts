import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AssignNotificationFlowWhatsappVariablesDto,
  BulkUpdateNotificationFlowsDto,
  WHATSAPP_VARIABLES_MAX_KEYS,
  QueryNotificationFlowsDto,
  TestNotificationFlowDto,
  UpdateNotificationFlowDto,
} from './update-notification-flow.dto';

async function properties<T extends object>(cls: new () => T, body: Record<string, unknown>) {
  const errors = await validate(plainToInstance(cls, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.map((error) => error.property);
}

describe('Notification flow DTOs (QUI-1196)', () => {
  describe('UpdateNotificationFlowDto', () => {
    it('accepts a full valid change', async () => {
      expect(
        await properties(UpdateNotificationFlowDto, {
          enabled: true,
          in_app: false,
          sound: '0b6a4d1e-5c0f-4a8e-9d55-1f2a3b4c5d6e',
          email_enabled: true,
          email_template_id: 12,
          whatsapp_enabled: false,
          whatsapp_template_id: 30,
          recipients: { role_ids: [2], user_ids: [50] },
          params: { ap_due_soon_days: 5 },
        }),
      ).toEqual([]);
    });

    it.each(['default', 'none'])('accepts the sound %s', async (sound) => {
      expect(await properties(UpdateNotificationFlowDto, { sound })).toEqual([]);
    });

    it('accepts null templates and null recipients (back to default)', async () => {
      expect(
        await properties(UpdateNotificationFlowDto, {
          email_template_id: null,
          whatsapp_template_id: null,
          recipients: null,
        }),
      ).toEqual([]);
    });

    // `null` means nothing on these fields: it must not reach the service
    // (a 500) nor the store settings (a null switch).
    it('rejects null where null means nothing', async () => {
      expect(
        await properties(UpdateNotificationFlowDto, {
          enabled: null,
          in_app: null,
          sound: null,
          email_enabled: null,
          whatsapp_enabled: null,
          params: null,
        }),
      ).toEqual(['enabled', 'in_app', 'sound', 'email_enabled', 'whatsapp_enabled', 'params']);
    });

    it('rejects wrong types, sounds and ids', async () => {
      expect(
        await properties(UpdateNotificationFlowDto, {
          enabled: 'si',
          sound: 'ding.mp3',
          email_template_id: 0,
          whatsapp_template_id: 'x',
          params: 'cinco',
        }),
      ).toEqual(['enabled', 'sound', 'email_template_id', 'whatsapp_template_id', 'params']);
    });

    it('rejects recipients that are not positive integer ids', async () => {
      const errors = await validate(
        plainToInstance(UpdateNotificationFlowDto, { recipients: { role_ids: [0], user_ids: ['a'] } }),
      );
      expect(errors.map((e) => e.property)).toEqual(['recipients']);
      expect(errors[0].children?.map((c) => c.property)).toEqual(['role_ids', 'user_ids']);
    });

    it('rejects fields it does not know (a store cannot be named)', async () => {
      expect(await properties(UpdateNotificationFlowDto, { store_id: 9, needs_attention: false })).toEqual([
        'store_id',
        'needs_attention',
      ]);
    });
  });

  describe('QueryNotificationFlowsDto', () => {
    it('requires an audience of the catalog', async () => {
      expect(await properties(QueryNotificationFlowsDto, { audience: 'admin' })).toEqual([]);
      expect(await properties(QueryNotificationFlowsDto, { audience: 'todos' })).toEqual(['audience']);
      expect(await properties(QueryNotificationFlowsDto, {})).toEqual(['audience']);
    });
  });

  describe('BulkUpdateNotificationFlowsDto', () => {
    it('accepts a module of the catalog and the group fields', async () => {
      expect(
        await properties(BulkUpdateNotificationFlowsDto, {
          audience: 'admin',
          module: 'sales',
          flow_keys: ['new_order'],
          patch: { enabled: false, in_app: true, sound: 'none', email_enabled: true },
        }),
      ).toEqual([]);
    });

    it('a group action rejects null fields', async () => {
      expect(
        await properties(BulkUpdateNotificationFlowsDto, {
          audience: 'admin',
          module: 'sales',
          flow_keys: ['new_order'],
          patch: { enabled: null, in_app: null, sound: null, email_enabled: null, whatsapp_enabled: null },
        }),
      ).toEqual(['patch']);
    });

    it('a group action only switches WhatsApp off, never on (S8.8)', async () => {
      const group = { audience: 'customer', module: 'sales', flow_keys: ['order_shipped'] };
      expect(
        await properties(BulkUpdateNotificationFlowsDto, { ...group, patch: { whatsapp_enabled: false } }),
      ).toEqual([]);
      expect(
        await properties(BulkUpdateNotificationFlowsDto, { ...group, patch: { whatsapp_enabled: true } }),
      ).toEqual(['patch']);
    });

    it('rejects an unknown module and fields a group action cannot change', async () => {
      expect(
        await properties(BulkUpdateNotificationFlowsDto, { audience: 'admin', module: 'otro', flow_keys: ['new_order'], patch: {} }),
      ).toEqual(['module']);
      expect(
        await properties(BulkUpdateNotificationFlowsDto, {
          audience: 'admin',
          module: 'sales',
          flow_keys: ['new_order'],
          patch: { whatsapp_enabled: true },
        }),
      ).toEqual(['patch']);
    });
  });

  describe('BulkUpdateNotificationFlowsDto.flow_keys', () => {
    it('accepts the visible flows of the group and rejects anything but a list of keys', async () => {
      const base = { audience: 'admin', module: 'sales', patch: { enabled: false } };
      expect(await properties(BulkUpdateNotificationFlowsDto, { ...base, flow_keys: ['new_order'] })).toEqual([]);
      expect(await properties(BulkUpdateNotificationFlowsDto, { ...base, flow_keys: 'new_order' })).toEqual(['flow_keys']);
      expect(await properties(BulkUpdateNotificationFlowsDto, { ...base, flow_keys: [1] })).toEqual(['flow_keys']);
      expect(await properties(BulkUpdateNotificationFlowsDto, { ...base, flow_keys: ['x'.repeat(101)] })).toEqual([
        'flow_keys',
      ]);
    });

    it('is required and never empty: a direct call cannot reach the flows of hidden modules', async () => {
      const base = { audience: 'admin', module: 'sales', patch: { enabled: false } };
      expect(await properties(BulkUpdateNotificationFlowsDto, base)).toEqual(['flow_keys']);
      expect(await properties(BulkUpdateNotificationFlowsDto, { ...base, flow_keys: [] })).toEqual(['flow_keys']);
    });
  });

  describe('AssignNotificationFlowWhatsappVariablesDto.variables', () => {
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`body.${i}`, 'order_number']));

    it('accepts a map of variables to tokens, Meta example included', async () => {
      expect(
        await properties(AssignNotificationFlowWhatsappVariablesDto, {
          template_id: 30,
          variables: { header: '', 'body.0': 'order_number' },
        }),
      ).toEqual([]);
      expect(
        await properties(AssignNotificationFlowWhatsappVariablesDto, {
          template_id: 30,
          variables: many(WHATSAPP_VARIABLES_MAX_KEYS),
        }),
      ).toEqual([]);
    });

    it.each([
      ['too many keys', many(WHATSAPP_VARIABLES_MAX_KEYS + 1)],
      ['a value that is not a string', { 'body.0': 5 }],
      ['a too long value', { 'body.0': 'x'.repeat(101) }],
      ['a too long key', { ['x'.repeat(101)]: 'order_number' }],
    ])('rejects %s', async (_label, variables) => {
      expect(await properties(AssignNotificationFlowWhatsappVariablesDto, { template_id: 30, variables })).toEqual([
        'variables',
      ]);
    });
  });

  describe('TestNotificationFlowDto', () => {
    it('only email or WhatsApp, with an optional template', async () => {
      expect(await properties(TestNotificationFlowDto, { channel: 'email' })).toEqual([]);
      expect(await properties(TestNotificationFlowDto, { channel: 'whatsapp', template_id: 30 })).toEqual([]);
      expect(await properties(TestNotificationFlowDto, { channel: 'email', template_id: null })).toEqual([]);
      expect(await properties(TestNotificationFlowDto, { channel: 'sms' })).toEqual(['channel']);
    });
  });
});
