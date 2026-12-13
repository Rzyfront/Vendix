import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { CrmQuickRepliesService } from './crm-quick-replies.service';
import { CrmQuickRepliesController } from './crm-quick-replies.controller';
import { normalizeShortcut, renderQuickReply } from './crm-quick-replies.render';

const STORE = 10;

const GREETING = {
  id: 1,
  store_id: STORE,
  title: 'Saludo',
  shortcut: 'hola',
  body: 'Hola {{cliente}}, gracias por escribir a {{tienda}}. Tu último pedido es {{ultimo_pedido}}.',
  category: 'Ventas',
  is_active: true,
};

function setup(options: {
  customer?: { id: number; first_name: string | null; last_name: string | null } | null;
  storeName?: string | null;
  lastOrder?: string | null;
} = {}) {
  const customer =
    options.customer === undefined
      ? { id: 7, first_name: 'Ana', last_name: 'Pérez' }
      : options.customer;
  const prisma = {
    crm_quick_replies: {
      findMany: jest.fn(async () => [{ ...GREETING }]),
      // The scoped client adds the store to `where`: another store's id is not found.
      findFirst: jest.fn(async ({ where }: any) => (where.id === 1 ? { ...GREETING } : null)),
      create: jest.fn(async ({ data }: any) => ({ id: 2, ...data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
    stores: {
      findFirst: jest.fn(async () =>
        options.storeName === null ? null : { name: options.storeName ?? 'Tienda Sol' },
      ),
    },
    orders: {
      findFirst: jest.fn(async () =>
        options.lastOrder === null ? null : { order_number: options.lastOrder ?? 'ORD-0042' },
      ),
    },
  };
  const conversations = {
    findOne: jest.fn(async (id: number) => {
      if (id !== 5) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
      return { id: 5, customer };
    }),
  };
  return {
    service: new CrmQuickRepliesService(prisma as any, conversations as any),
    prisma,
    conversations,
  };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VendixHttpException);
  return (error as VendixHttpException).errorCode;
}

beforeEach(() => {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: 1,
    is_super_admin: false,
    is_owner: true,
  });
});
afterEach(() => jest.restoreAllMocks());

describe('CrmQuickRepliesService · CRUD', () => {
  it('lists every reply for the admin and only the active ones for the composer', async () => {
    const { service, prisma } = setup();
    await service.list();
    expect(prisma.crm_quick_replies.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: {} }),
    );
    expect(await service.list(true)).toEqual([GREETING]);
    expect(prisma.crm_quick_replies.findMany).toHaveBeenLastCalledWith({
      where: { is_active: true },
      orderBy: [{ category: 'asc' }, { title: 'asc' }, { id: 'asc' }],
    });
  });

  it('creates in the store of the request with a clean shortcut', async () => {
    const { service, prisma } = setup();
    const created = await service.create({
      title: '  Envío ',
      shortcut: '/Envio',
      body: 'El envío tarda 2 días.',
      category: '  ',
    });
    expect(prisma.crm_quick_replies.create).toHaveBeenCalledWith({
      data: {
        store_id: STORE,
        title: 'Envío',
        shortcut: 'envio',
        body: 'El envío tarda 2 días.',
        category: null,
        is_active: true,
      },
    });
    expect(created).toEqual(expect.objectContaining({ id: 2, store_id: STORE }));
  });

  it('answers 409 when the shortcut already exists in the store', async () => {
    const { service, prisma } = setup();
    prisma.crm_quick_replies.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    expect(await codeOf(service.create({ title: 'x', shortcut: 'hola', body: 'x' }))).toBe(
      'CRM_QUICK_REPLY_002',
    );
  });

  it('updates only the sent fields through the scoped updateMany', async () => {
    const { service, prisma } = setup();
    await service.update(1, { is_active: false, shortcut: 'Saludo' });
    expect(prisma.crm_quick_replies.updateMany).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { shortcut: 'saludo', is_active: false },
    });
  });

  it('a reply of another store answers 404 and writes nothing', async () => {
    const { service, prisma } = setup();
    expect(await codeOf(service.update(99, { title: 'x' }))).toBe('CRM_QUICK_REPLY_001');
    expect(await codeOf(service.remove(99))).toBe('CRM_QUICK_REPLY_001');
    expect(await codeOf(service.render(99, 5))).toBe('CRM_QUICK_REPLY_001');
    expect(prisma.crm_quick_replies.updateMany).not.toHaveBeenCalled();
    expect(prisma.crm_quick_replies.deleteMany).not.toHaveBeenCalled();
  });

  it('removes through the scoped deleteMany', async () => {
    const { service, prisma } = setup();
    expect(await service.remove(1)).toEqual({ id: 1 });
    expect(prisma.crm_quick_replies.deleteMany).toHaveBeenCalledWith({ where: { id: 1 } });
  });
});

describe('CrmQuickRepliesService · render', () => {
  it('replaces customer, store and last order of the conversation', async () => {
    const { service, prisma } = setup();
    expect(await service.render(1, 5)).toEqual({
      id: 1,
      body: 'Hola Ana Pérez, gracias por escribir a Tienda Sol. Tu último pedido es ORD-0042.',
    });
    expect(prisma.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customer_id: 7, state: { notIn: ['cancelled', 'refunded', 'draft'] } },
      }),
    );
  });

  it('leaves a variable without data empty without breaking the message', async () => {
    const { service, prisma } = setup({ customer: null });
    expect(await service.render(1, 5)).toEqual({
      id: 1,
      body: 'Hola, gracias por escribir a Tienda Sol. Tu último pedido es.',
    });
    expect(prisma.orders.findFirst).not.toHaveBeenCalled();
  });

  it('a conversation the user cannot see answers the inbox 404', async () => {
    const { service } = setup();
    expect(await codeOf(service.render(1, 6))).toBe('CRM_INBOX_001');
  });
});

describe('renderQuickReply', () => {
  it('keeps unknown placeholders and line breaks', () => {
    expect(
      renderQuickReply('Hola {{ CLIENTE }}\n{{otra}} y {{tienda}}', {
        cliente: 'Ana',
        tienda: '',
      }),
    ).toBe('Hola Ana\n{{otra}} y');
  });

  it('cleans only around an empty variable and keeps the rest of the text as written', () => {
    expect(
      renderQuickReply('Hola {{cliente}}, tu pedido {{ultimo_pedido}} sale hoy.\n  Precio : 5  (IVA incluido)\n{{cliente}} gracias', {
        cliente: null,
        ultimo_pedido: '',
      }),
    ).toBe('Hola, tu pedido sale hoy.\n  Precio : 5  (IVA incluido)\ngracias');
  });

  it('two empty variables in a row leave a single space', () => {
    expect(renderQuickReply('A {{cliente}} {{tienda}} B', {})).toBe('A B');
  });

  it('a variable with data does not touch the spacing around it', () => {
    expect(renderQuickReply('Hola  {{cliente}} !', { cliente: 'Ana' })).toBe('Hola  Ana !');
  });

  it('normalizes shortcuts', () => {
    expect(normalizeShortcut(' /Envio_Rapido ')).toBe('envio_rapido');
  });
});

describe('CrmQuickRepliesController · permisos', () => {
  const permissionsOf = (handler: string) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      (CrmQuickRepliesController.prototype as unknown as Record<string, object>)[handler],
    );

  it.each([
    ['list', 'store:crm_inbox:read'],
    ['render', 'store:crm_inbox:read'],
    ['create', 'store:crm_inbox:manage'],
    ['update', 'store:crm_inbox:manage'],
    ['remove', 'store:crm_inbox:manage'],
  ])('%s → %s', (handler, permission) => {
    expect(permissionsOf(handler)).toEqual([permission]);
  });
});
