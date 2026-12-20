import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CustomersService } from './customers.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { UpdateCustomerDto } from './dto/update-customer.dto';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1256 — la Bandeja vincula las conversaciones de un teléfono o correo en
 * cuanto un cliente lo toma o entra a la tienda. El aviso NO es
 * `customer.updated`: ese le envía al cliente el correo «Actualizamos tus datos».
 */
describe('CustomersService — aviso customer.contact_changed (QUI-1256)', () => {
  const STORE_ID = 1;
  const customer = { id: 5, organization_id: 3, first_name: 'Ana', last_name: 'Díaz' };
  const emit = jest.fn();
  const prisma = {
    users: { findFirst: jest.fn(), update: jest.fn() },
    store_users: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  };
  let service: CustomersService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomersService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: EventEmitter2, useValue: { emit } },
      ],
    }).compile();
    service = module.get(CustomersService);
    jest.clearAllMocks();
    prisma.users.findFirst.mockResolvedValue(null);
    prisma.users.update.mockResolvedValue({ ...customer, phone: '3009998877' });
    jest.spyOn(service, 'findOne').mockResolvedValue(customer as never);
    jest.spyOn(service, 'recordCustomerConsent').mockResolvedValue(undefined as never);
  });

  const edit = (dto: Partial<UpdateCustomerDto>, tx?: unknown) =>
    service.update(
      STORE_ID,
      5,
      { first_name: 'Ana', last_name: 'Díaz', ...dto } as UpdateCustomerDto,
      tx as never,
    );

  it.each([
    ['teléfono', { phone: '300 999 8877' }],
    ['correo', { email: 'ana@correo.co' }],
    ['usuario de WhatsApp', { whatsapp_username: 'ana.d' }],
  ])('editar el %s avisa después de guardar, y nunca con customer.updated', async (_campo, dto) => {
    await edit(dto);
    expect(emit.mock.calls).toEqual([
      ['customer.contact_changed', { store_id: STORE_ID, customer_id: 5 }],
    ]);
    expect(emit.mock.invocationCallOrder[0]).toBeGreaterThan(
      prisma.users.update.mock.invocationCallOrder[0],
    );
  });

  it('un usuario de WhatsApp repetido en la tienda no guarda nada del cliente (QUI-1257)', async () => {
    prisma.store_users.findFirst.mockResolvedValueOnce({ id: 9, user: { state: 'active' } });
    await expect(edit({ whatsapp_username: 'ana.d' })).rejects.toMatchObject({
      errorCode: 'CUST_WHATSAPP_USER_001',
    });
    expect(prisma.users.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('editar otro dato no avisa', async () => {
    await edit({});
    expect(emit).not.toHaveBeenCalled();
  });

  it('dentro de la transacción del llamador no avisa: la fila aún no es visible', async () => {
    await edit({ phone: '3009998877' }, { users: prisma.users });
    expect(emit).not.toHaveBeenCalled();
  });

  it('un cliente de la organización que entra a la tienda avisa solo la primera vez', async () => {
    prisma.users.findFirst.mockResolvedValue({ id: 5 });
    prisma.store_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 1 });
    await service.linkCustomerToStore(5, STORE_ID);
    await service.linkCustomerToStore(5, STORE_ID);
    expect(emit.mock.calls).toEqual([
      ['customer.contact_changed', { store_id: STORE_ID, customer_id: 5 }],
    ]);
  });
});
