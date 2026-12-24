import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CustomerCrmOutreachService } from './customer-crm-outreach.service';

const STORE = 10;
const OWNER = 1;
const SELLER = 2;
const CUSTOMER = 4;

function as(user: 'owner' | 'seller') {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: user === 'owner' ? OWNER : SELLER,
    is_super_admin: false,
    is_owner: false,
    permissions:
      user === 'owner'
        ? ['store:crm_inbox:manage', 'store:crm_inbox:assign']
        : ['store:crm_inbox:manage'],
  } as never);
}

function setup(
  options: {
    customer?: { phone: string | null; email: string | null } | null;
    conversation?: { id: number; customer_id: number | null } | null;
    username?: string;
    inbound?: string[];
    visible?: boolean;
    sent?: boolean;
  } = {},
) {
  const customer =
    options.customer === undefined
      ? { phone: '300 123 4567', email: 'laura@correo.co' }
      : options.customer;
  const asked = new Date('2026-12-01T10:00:00Z');
  const prisma: Record<string, any> = {
    $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
    crm_messages: {
      findMany: jest.fn(async () =>
        (options.inbound ?? []).map((body) => ({
          body,
          origin_key: null,
          sent_at: asked,
          created_at: asked,
        })),
      ),
    },
    crm_consent_events: {
      findFirst: jest.fn(async () => null),
      createMany: jest.fn(async () => ({ count: 1 })),
    },
    store_users: {
      findFirst: jest.fn(async () =>
        customer
          ? {
              id: 400,
              user: customer,
              whatsapp_username: options.username ?? null,
              whatsapp_consent: 'unknown',
              consent_updated_at: null,
            }
          : null,
      ),
      update: jest.fn(async () => ({})),
    },
    crm_conversations: {
      findFirst: jest.fn(async () => options.conversation ?? null),
      count: jest.fn(async () => (options.visible === false ? 0 : 1)),
      create: jest.fn(async () => ({ id: 77 })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const config = { get: jest.fn(() => '57') };
  const emailSender = {
    send: jest.fn(async () =>
      options.sent === false
        ? { sent: false, channel: 'email', reason: 'template_inactive' }
        : { sent: true, channel: 'email' },
    ),
  };
  const service = new CustomerCrmOutreachService(
    prisma as never,
    config as never,
    emailSender as never,
  );
  return { service, prisma, emailSender };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(VendixHttpException);
  expect((error as VendixHttpException).errorCode).toBe(code);
}

describe('CustomerCrmOutreachService (QUI-1219)', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('openWhatsapp', () => {
    it('creates the customer chat, closed until the first message and assigned to whoever opens it', async () => {
      as('seller');
      const { service, prisma } = setup();
      await expect(service.openWhatsapp(CUSTOMER)).resolves.toEqual({ id: 77, created: true });

      // Same E.164 key as inbound and template sends.
      expect(prisma.crm_conversations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { channel: 'whatsapp', contact_address: '+573001234567' },
        }),
      );
      expect(prisma.crm_conversations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            store_id: STORE,
            channel: 'whatsapp',
            contact_address: '+573001234567',
            customer_id: CUSTOMER,
            status: 'closed',
            assigned_user_id: SELLER,
          }),
        }),
      );
    });

    it('reuses the existing chat and links it to the customer when it had none', async () => {
      as('owner');
      const { service, prisma } = setup({ conversation: { id: 7, customer_id: null } });
      await expect(service.openWhatsapp(CUSTOMER)).resolves.toEqual({ id: 7, created: false });
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
        where: { id: 7, store_id: STORE, customer_id: null },
        data: { customer_id: CUSTOMER },
      });
      expect(prisma.store_users.update).not.toHaveBeenCalled();
    });

    it('linking a chat that asked for «BAJA» opts the customer out (release review P1-1)', async () => {
      as('owner');
      const { service, prisma } = setup({
        conversation: { id: 7, customer_id: null },
        inbound: ['Hola', 'BAJA'],
      });
      await service.openWhatsapp(CUSTOMER);
      expect(prisma.store_users.update).toHaveBeenCalledWith({
        where: { id: 400 },
        data: expect.objectContaining({ whatsapp_consent: 'opted_out' }),
      });
    });

    it('a seller cannot use a chat that is not assigned to them (inbox rule)', async () => {
      as('seller');
      const { service, prisma } = setup({
        conversation: { id: 7, customer_id: CUSTOMER },
        visible: false,
      });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_004');
      expect(prisma.crm_conversations.count).toHaveBeenCalledWith({
        where: { id: 7, assigned_user_id: SELLER },
      });
      expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
    });

    it('never hands over the chat of another customer that shares the phone (r2 H6)', async () => {
      as('owner');
      const { service, prisma } = setup({ conversation: { id: 7, customer_id: 99 } });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_006');
      expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
    });

    it('a chat linked to another customer in the meantime is refused too (r2 H6)', async () => {
      as('owner');
      const { service, prisma } = setup({ conversation: { id: 7, customer_id: null } });
      prisma.crm_conversations.updateMany.mockResolvedValueOnce({ count: 0 });
      prisma.crm_conversations.findFirst
        .mockResolvedValueOnce({ id: 7, customer_id: null })
        .mockResolvedValueOnce({ id: 7, customer_id: 99 });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_006');
    });

    it('two opens at once: the loser lands on the chat the winner created', async () => {
      as('owner');
      const { service, prisma } = setup();
      prisma.crm_conversations.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      prisma.crm_conversations.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 9, customer_id: CUSTOMER } as never);
      await expect(service.openWhatsapp(CUSTOMER)).resolves.toEqual({ id: 9, created: false });
    });

    it('without a valid phone there is nothing to open', async () => {
      as('owner');
      const { service, prisma } = setup({ customer: { phone: null, email: null } });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_002');
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
    });

    it('a customer of another store answers 404', async () => {
      as('owner');
      const { service } = setup({ customer: null });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_CUSTOMER_001');
    });
  });

  describe('openWhatsapp without a phone (QUI-1257)', () => {
    const noPhone = { phone: null, email: null };

    it('reuses the chat the customer already has', async () => {
      as('owner');
      const { service, prisma } = setup({
        customer: noPhone,
        username: 'laura.g',
        conversation: { id: 7, customer_id: CUSTOMER },
      });
      await expect(service.openWhatsapp(CUSTOMER)).resolves.toEqual({ id: 7, created: false });
      expect(prisma.crm_conversations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { channel: 'whatsapp', customer_id: CUSTOMER } }),
      );
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
    });

    it('only with the user name and no chat, it explains why and creates nothing', async () => {
      as('owner');
      const { service, prisma } = setup({ customer: noPhone, username: 'laura.g' });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_007');
      expect(prisma.crm_conversations.create).not.toHaveBeenCalled();
    });

    it('with a phone and a user name, the phone is used as always', async () => {
      as('owner');
      const { service, prisma } = setup({ username: 'laura.g' });
      await expect(service.openWhatsapp(CUSTOMER)).resolves.toEqual({ id: 77, created: true });
      expect(prisma.crm_conversations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ contact_address: '+573001234567' }),
        }),
      );
    });

    it('a seller does not open a chat assigned to somebody else', async () => {
      as('seller');
      const { service } = setup({
        customer: noPhone,
        username: 'laura.g',
        conversation: { id: 7, customer_id: CUSTOMER },
        visible: false,
      });
      await rejectsWith(service.openWhatsapp(CUSTOMER), 'CRM_PROFILE_004');
    });
  });

  describe('sendTemplateEmail', () => {
    it('sends the library template to the customer email as a direct email of the staff member', async () => {
      as('seller');
      const { service, emailSender } = setup();
      await expect(service.sendTemplateEmail(CUSTOMER, 3)).resolves.toEqual({
        sent_to: 'laura@correo.co',
      });
      expect(emailSender.send).toHaveBeenCalledWith({
        storeId: STORE,
        channel: 'email',
        templateId: 3,
        recipient: { customer_id: CUSTOMER, email: 'laura@correo.co' },
        context: { customer_id: CUSTOMER },
        source: 'crm_profile',
        outbound_log: {
          origin: 'direct',
          origin_key: 'crm_profile_email',
          customer_id: CUSTOMER,
          sent_by_user_id: SELLER,
        },
      });
    });

    it('without a valid email nothing is sent', async () => {
      as('owner');
      const { service, emailSender } = setup({ customer: { phone: null, email: 'sin-correo' } });
      await rejectsWith(service.sendTemplateEmail(CUSTOMER, 3), 'CRM_PROFILE_003');
      expect(emailSender.send).not.toHaveBeenCalled();
    });

    it('a template of another store, inactive or rejected by the provider is an error, not a success', async () => {
      as('owner');
      const { service } = setup({ sent: false });
      await rejectsWith(service.sendTemplateEmail(CUSTOMER, 3), 'CRM_PROFILE_005');
    });
  });
});
