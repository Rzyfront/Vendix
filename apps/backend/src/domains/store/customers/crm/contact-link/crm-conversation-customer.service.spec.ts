import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { CrmContactLinkService } from './crm-contact-link.service';
import { CrmConversationCustomerController } from './crm-conversation-customer.controller';
import { CrmConversationCustomerService } from './crm-conversation-customer.service';
import { PersonInput, Row, STORE_A, STORE_B, testDb } from '../../../../../testing/crm-contact-link.test-db';

const PHONE = '+573001234567';
const CASHIER = 7;
const LAURA: PersonInput = { id: 4, stores: [STORE_A], phone: '3001234567' };
const FORM = { first_name: 'Laura', last_name: 'Gómez', phone: PHONE };

function build(people: PersonInput[], conversations: Row[]) {
  const db = testDb(people, conversations);
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const links = new CrmContactLinkService(db.prisma as never, events as never);
  // Like the real one: store of the request, 404 for anything else.
  const conversationsService = {
    findOne: jest.fn(async (id: number) => {
      const store = RequestContextService.getContext()?.store_id;
      const row = db.rows.find((item) => item.id === id && item.store_id === store);
      if (!row) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
      const customer = db.users.find((user) => user.id === row.customer_id);
      return { ...row, customer: customer ? { id: customer.id } : null };
    }),
  };
  const customers = {
    create: jest.fn(async (storeId: number, dto: Row) => {
      const user = {
        id: 500 + db.users.length,
        ...dto,
        state: 'active',
        store_users: [{ store_id: storeId }],
        user_roles: [{ roles: { name: 'customer' } }],
      };
      db.users.push(user);
      return user;
    }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const keys = new Set<string>();
  const redis = {
    set: jest.fn(async (key: string) => (keys.has(key) ? null : (keys.add(key), 'OK'))),
    del: jest.fn(async (key: string) => Number(keys.delete(key))),
  };
  const service = new CrmConversationCustomerService(
    conversationsService as never,
    links,
    customers as never,
    audit as never,
    redis as never,
  );
  return { ...db, service, customers, audit, redis, events };
}

const whatsapp = (id: number, store_id = STORE_A, extra: Row = {}): Row => ({
  id,
  store_id,
  channel: 'whatsapp',
  contact_address: PHONE,
  ...extra,
});

const as = <T>(
  work: () => Promise<T>,
  context: { store_id?: number; permissions?: string[] } = {},
): Promise<T> =>
  RequestContextService.asyncLocalStorage.run(
    {
      store_id: STORE_A,
      user_id: CASHIER,
      is_owner: false,
      is_super_admin: false,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage', 'store:customers:create'],
      ...context,
    },
    work,
  );

async function failure(work: Promise<unknown>): Promise<{ code: string; details?: any }> {
  try {
    await work;
  } catch (error) {
    const exception = error as VendixHttpException;
    return {
      code: exception.errorCode,
      details: (exception.getResponse() as { details?: unknown }).details,
    };
  }
  throw new Error('expected a failure');
}

describe('CrmConversationCustomerService (QUI-1256)', () => {
  describe('create', () => {
    it('creates the customer with the number of the chat and links the conversation', async () => {
      const t = build([], [whatsapp(1)]);

      const view = await as(() =>
        t.service.create(1, { first_name: 'Laura', last_name: 'Gómez', phone: '' }),
      );

      expect(t.customers.create).toHaveBeenCalledWith(STORE_A, {
        first_name: 'Laura',
        last_name: 'Gómez',
        phone: PHONE,
      });
      expect(view.customer).toEqual({ id: 500 });
      expect(t.customerOf(1)).toBe(500);
      expect(t.events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.conversation', conversation_id: 1 }),
      );
      expect(t.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: CASHIER,
          storeId: STORE_A,
          resourceId: 1,
          newValues: { customer_id: 500 },
          metadata: { reason: 'crm_inbox_customer_create' },
        }),
      );
    });

    it('a chat without a phone creates the customer only with the WhatsApp user (QUI-1257)', async () => {
      const t = build([], [
        whatsapp(1, STORE_A, { contact_address: 'CO.1349', contact_username: 'laura.g' }),
      ]);
      const view = await as(() =>
        t.service.create(1, { first_name: 'Laura', last_name: 'Gómez' }),
      );
      expect(t.customers.create).toHaveBeenCalledWith(STORE_A, {
        first_name: 'Laura',
        last_name: 'Gómez',
        whatsapp_username: 'laura.g',
      });
      expect(view.customer).toEqual({ id: 500 });
    });

    it('a WhatsApp user that already has a customer offers to link instead of duplicating (QUI-1257)', async () => {
      const t = build([{ id: 8, stores: [STORE_A], whatsapp_username: 'laura.g' }], [whatsapp(1)]);
      const { code, details } = await failure(
        as(() =>
          t.service.create(1, {
            first_name: 'Laura',
            last_name: 'Gómez',
            whatsapp_username: 'laura.g',
          }),
        ),
      );
      expect(code).toBe('CRM_INBOX_007');
      expect(details.matches).toEqual([
        expect.objectContaining({ id: 8, whatsapp_username: 'laura.g' }),
      ]);
      expect(t.customers.create).not.toHaveBeenCalled();
    });

    it('an email conversation keeps its address as the email of the customer', async () => {
      const t = build([], [
        { id: 1, store_id: STORE_A, channel: 'email', contact_address: 'laura@correo.co' },
      ]);
      await as(() => t.service.create(1, { ...FORM }));
      expect(t.customers.create).toHaveBeenCalledWith(STORE_A, {
        ...FORM,
        email: 'laura@correo.co',
      });
    });

    it('does not duplicate: a customer of the store with that number is returned to link', async () => {
      const t = build([LAURA], [whatsapp(1)]);
      const error = await failure(as(() => t.service.create(1, { ...FORM })));
      expect(error.code).toBe('CRM_INBOX_007');
      expect(error.details.matches.map((match: Row) => match.id)).toEqual([4]);
      expect(t.customers.create).not.toHaveBeenCalled();
      expect(t.customerOf(1)).toBeNull();
    });

    it('also when the repeated number is the one typed in the form, however it is written', async () => {
      const t = build([{ ...LAURA, phone: '+57 311 555 0000' }], [whatsapp(1)]);
      const error = await failure(
        as(() => t.service.create(1, { ...FORM, phone: '311 555 0000' })),
      );
      expect(error.code).toBe('CRM_INBOX_007');
      expect(t.customers.create).not.toHaveBeenCalled();
    });

    it('the same number in another store does not stop it nor leaks that customer', async () => {
      const t = build([{ ...LAURA, stores: [STORE_B] }], [whatsapp(1)]);
      const view = await as(() => t.service.create(1, { ...FORM }));
      expect(view.customer?.id).not.toBe(4);
      expect(t.customers.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['this store: offers to link it', STORE_A, 'CRM_INBOX_007', [8]],
      ['another store: says so without any data', STORE_B, 'CRM_INBOX_008', undefined],
    ])('a document already used in %s', async (_name, store, code, ids) => {
      const t = build([{ id: 8, stores: [store], phone: '3110000000' }], [whatsapp(1)]);
      t.customers.create.mockRejectedValue(
        new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, 'Ya existe', {
          kind: 'document',
          existing_customer_id: 8,
          existing_customer: { id: 8, first_name: 'Secreto' },
        }),
      );
      const error = await failure(as(() => t.service.create(1, { ...FORM })));
      expect(error.code).toBe(code);
      expect(error.details?.matches?.map((match: Row) => match.id)).toEqual(ids);
      expect(JSON.stringify(error)).not.toContain('Secreto');
    });

    it('a double click creates only one customer', async () => {
      const t = build([], [whatsapp(1)]);
      const results = await Promise.allSettled([
        as(() => t.service.create(1, { ...FORM })),
        as(() => t.service.create(1, { ...FORM })),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(t.customers.create).toHaveBeenCalledTimes(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect((rejected as PromiseRejectedResult).reason.errorCode).toBe('CRM_INBOX_009');
    });

    it('a failed creation frees the lock, so it can be tried again', async () => {
      const t = build([], [whatsapp(1)]);
      t.customers.create.mockRejectedValueOnce(new Error('db down'));
      await expect(as(() => t.service.create(1, { ...FORM }))).rejects.toThrow('db down');
      await expect(as(() => t.service.create(1, { ...FORM }))).resolves.toBeDefined();
    });

    it('still works without Redis', async () => {
      const t = build([], [whatsapp(1)]);
      t.redis.set.mockRejectedValue(new Error('redis down'));
      await expect(as(() => t.service.create(1, { ...FORM }))).resolves.toBeDefined();
    });

    it('is refused for a conversation that already has a customer', async () => {
      const t = build([LAURA], [whatsapp(1, STORE_A, { customer_id: 4 })]);
      const error = await failure(as(() => t.service.create(1, { ...FORM })));
      expect(error.code).toBe('CRM_INBOX_006');
      expect(t.customers.create).not.toHaveBeenCalled();
    });

    it('a conversation of another store does not exist', async () => {
      const t = build([], [whatsapp(1, STORE_B)]);
      const error = await failure(as(() => t.service.create(1, { ...FORM })));
      expect(error.code).toBe('CRM_INBOX_001');
      expect(t.customers.create).not.toHaveBeenCalled();
    });

    it('asks for the permission to manage the inbox besides the one to create customers', async () => {
      const t = build([], [whatsapp(1)]);
      const error = await failure(
        as(() => t.service.create(1, { ...FORM }), {
          permissions: ['store:customers:create', 'store:crm_inbox:read'],
        }),
      );
      expect(error.code).toBe('SYS_FORBIDDEN_001');
      expect(t.customers.create).not.toHaveBeenCalled();
    });
  });

  describe('link', () => {
    it('links the chosen customer, even one of several with the same number', async () => {
      const t = build([LAURA, { ...LAURA, id: 5 }], [whatsapp(1)]);
      const view = await as(() => t.service.link(1, 5));
      expect(view.customer).toEqual({ id: 5 });
      expect(t.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { reason: 'crm_inbox_customer_link' } }),
      );
    });

    it.each([
      ['a customer of another store', { stores: [STORE_B] }],
      ['an archived customer', { state: 'archived' }],
      ['a staff user', { role: 'employee' }],
    ])('refuses %s', async (_name, change) => {
      const t = build([{ ...LAURA, ...change }], [whatsapp(1)]);
      const error = await failure(as(() => t.service.link(1, 4)));
      expect(error.code).toBe('CUST_FIND_001');
      expect(t.customerOf(1)).toBeNull();
    });

    it('repeating the same customer changes nothing; another one is refused', async () => {
      const t = build([LAURA, { ...LAURA, id: 5 }], [whatsapp(1, STORE_A, { customer_id: 4 })]);
      await expect(as(() => t.service.link(1, 4))).resolves.toMatchObject({ customer: { id: 4 } });
      const error = await failure(as(() => t.service.link(1, 5)));
      expect(error.code).toBe('CRM_INBOX_006');
      expect(t.customerOf(1)).toBe(4);
      expect(t.audit.log).not.toHaveBeenCalled();
    });
  });

  describe('detect', () => {
    it('links the only match and returns the conversation with its customer', async () => {
      const t = build([LAURA], [whatsapp(1)]);
      await expect(as(() => t.service.detect(1))).resolves.toMatchObject({
        conversation: { customer: { id: 4 } },
        matches: [],
      });
    });

    it('returns the candidates when several match, and leaves a linked one alone', async () => {
      const t = build([LAURA, { ...LAURA, id: 5 }], [
        whatsapp(1),
        whatsapp(2, STORE_A, { customer_id: 5 }),
      ]);
      const several = await as(() => t.service.detect(1));
      expect(several.conversation.customer).toBeNull();
      expect(several.matches.map((match) => match.id)).toEqual([4, 5]);
      await expect(as(() => t.service.detect(2))).resolves.toMatchObject({
        conversation: { customer: { id: 5 } },
        matches: [],
      });
    });
  });
});

describe('CrmConversationCustomerController · permisos', () => {
  it.each([
    ['detect', 'store:crm_inbox:read'],
    ['link', 'store:crm_inbox:manage'],
    ['create', 'store:customers:create'],
  ] as const)('%s exige %s', (handler, permission) => {
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, CrmConversationCustomerController.prototype[handler]),
    ).toEqual([permission]);
  });
});
