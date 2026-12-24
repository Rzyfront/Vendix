import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { CustomersService } from './customers.service';
import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { UpdateCustomerDto } from './dto/update-customer.dto';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1262 — un dato que no se envía conserva su valor; uno enviado vacío o
 * `null` lo borra. Se compara la ficha que queda guardada: Prisma no toca una
 * columna `undefined`.
 */
describe('CustomersService.update — edición parcial (QUI-1262)', () => {
  const saved = {
    id: 5,
    organization_id: 3,
    first_name: 'Ana',
    last_name: 'Díaz',
    legal_name: null as string | null,
    phone: '3001112233' as string | null,
    email: 'ana@correo.co' as string | null,
    document_type: 'CC',
    document_number: '1020304050',
    verification_digit: null as string | null,
    person_type: 'NATURAL',
    tax_regime: 'NO_APLICA',
    ciiu_code: '4711',
    fiscal_responsibilities: ['R-99-PN'],
    is_withholding_agent: true,
  };

  /** La ficha guardada después de un PATCH con ese cuerpo, pasando por el DTO. */
  async function after(body: object, current: object = saved) {
    const prisma = {
      users: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue(current),
      },
      store_users: { update: jest.fn() },
    };
    const service = new CustomersService(
      prisma as unknown as StorePrismaService,
      { emit: jest.fn() } as unknown as EventEmitter2,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue(current as never);
    jest
      .spyOn(service, 'recordCustomerConsent')
      .mockResolvedValue(undefined as never);
    await service.update(1, 5, plainToInstance(UpdateCustomerDto, body));
    expect(prisma.store_users.update).not.toHaveBeenCalled();
    const { updated_at, ...data } = prisma.users.update.mock.calls[0][0].data;
    expect(updated_at).toBeInstanceOf(Date);
    return {
      ...current,
      ...Object.fromEntries(
        Object.entries(data).filter(([, value]) => value !== undefined),
      ),
    };
  }

  it.each([
    ['teléfono', { phone: '3009998877' }],
    ['nombre', { first_name: 'Anabel' }],
    ['apellido', { last_name: 'Rojas' }],
    ['correo', { email: 'nuevo@correo.co' }],
    ['régimen', { tax_regime: 'COMUN' }],
    ['documento', { document_type: 'CE', document_number: '998877' }],
  ])('editar solo el %s conserva todo lo demás', async (_campo, body) => {
    expect(await after(body)).toEqual({ ...saved, ...body });
  });

  it.each([null, ''])('nombre, apellido y teléfono enviados como %p sí se borran', async (empty) => {
    expect(
      await after({ first_name: empty, last_name: empty, phone: empty }),
    ).toEqual({ ...saved, first_name: '', last_name: '', phone: null });
  });

  it('pasar de natural a jurídica limpia nombre y apellido aunque no se envíen', async () => {
    const body = {
      person_type: 'JURIDICA',
      legal_name: 'Acme S.A.S',
      document_type: 'NIT',
      document_number: '900000008',
    };
    expect(await after(body)).toMatchObject({
      ...body,
      first_name: '',
      last_name: '',
      phone: saved.phone,
      email: saved.email,
    });
  });

  it('editar solo el teléfono de una jurídica conserva su razón social', async () => {
    const acme = {
      ...saved,
      first_name: '',
      last_name: '',
      legal_name: 'Acme S.A.S',
      person_type: 'JURIDICA',
      document_type: 'NIT',
      document_number: '900000008',
      verification_digit: '3',
    };
    expect(await after({ phone: '3009998877' }, acme)).toEqual({
      ...acme,
      phone: '3009998877',
    });
  });
});
