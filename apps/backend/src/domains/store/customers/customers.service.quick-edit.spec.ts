import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { CustomersService } from './customers.service';
import { CustomersController } from './customers.controller';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import type { UpdateCustomerDto } from './dto/update-customer.dto';
import type { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1255 — «Editar» del cliente desde el checkout del POS
 * (`PATCH /store/customers/:id/quick-edit`).
 *
 * Dos garantías de servidor que la UI no puede dar sola:
 *  - la tienda es la del contexto (JWT): un cliente de otra tienda responde
 *    404 y nada se escribe;
 *  - el registro compartido de «Consumidor final» (documento DIAN
 *    222222222222) no se edita desde la venta (409).
 * El resto de la escritura es `update()`, cubierta por sus propios specs.
 */
describe('CustomersService.quickEdit — edición rápida del POS (QUI-1255)', () => {
  let service: CustomersService;

  const prisma = {
    users: { findFirst: jest.fn(), update: jest.fn() },
  };

  const STORE_ID = 1;
  const dto = { phone: '3001112233' } as UpdateCustomerDto;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomersService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    service = module.get(CustomersService);
    jest.clearAllMocks();
  });

  it('busca el cliente solo dentro de la tienda del contexto y como cliente', async () => {
    prisma.users.findFirst.mockResolvedValue({ id: 5, document_number: '52123456' });
    const update = jest.spyOn(service, 'update').mockResolvedValue({ id: 5 } as never);

    await service.quickEdit(STORE_ID, 5, dto);

    expect(prisma.users.findFirst).toHaveBeenCalledWith({
      where: {
        id: 5,
        store_users: { some: { store_id: STORE_ID } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true, document_number: true },
    });
    expect(update).toHaveBeenCalledWith(STORE_ID, 5, dto);
  });

  it('un cliente de otra tienda responde CUST_FIND_001 (404) y no se escribe nada', async () => {
    prisma.users.findFirst.mockResolvedValue(null);
    const update = jest.spyOn(service, 'update');

    await expect(service.quickEdit(STORE_ID, 77, dto)).rejects.toMatchObject({
      errorCode: 'CUST_FIND_001',
      status: 404,
    });
    expect(update).not.toHaveBeenCalled();
    expect(prisma.users.update).not.toHaveBeenCalled();
  });

  for (const documentNumber of ['222222222222', '222.222.222.222', ' 2222-2222-2222 ']) {
    it(`el «Consumidor final» compartido (${documentNumber.trim()}) responde CUST_GENERIC_READONLY_001 (409) sin escribir`, async () => {
      prisma.users.findFirst.mockResolvedValue({ id: 9, document_number: documentNumber });
      const update = jest.spyOn(service, 'update');

      await expect(service.quickEdit(STORE_ID, 9, dto)).rejects.toMatchObject({
        errorCode: 'CUST_GENERIC_READONLY_001',
        status: 409,
      });
      expect(update).not.toHaveBeenCalled();
      expect(prisma.users.update).not.toHaveBeenCalled();
    });
  }

  // Revisión r1 (H4): la regla «no convertir a un cliente en el Consumidor
  // final» solo vivía en el frontend; un PATCH directo llegaba a update().
  for (const documentNumber of ['222222222222', '222.222.222.222', '2222-2222-2222']) {
    it(`un cliente real que pide el documento compartido (${documentNumber}) responde CUST_GENERIC_DOCUMENT_001 (400) sin escribir`, async () => {
      prisma.users.findFirst.mockResolvedValue({ id: 5, document_number: '52123456' });
      const update = jest.spyOn(service, 'update');

      await expect(
        service.quickEdit(STORE_ID, 5, {
          document_type: 'CC',
          document_number: documentNumber,
        } as UpdateCustomerDto),
      ).rejects.toMatchObject({
        errorCode: 'CUST_GENERIC_DOCUMENT_001',
        status: 400,
      });
      expect(update).not.toHaveBeenCalled();
      expect(prisma.users.update).not.toHaveBeenCalled();
    });
  }

  it('cambiar a otro documento real sí llega a update()', async () => {
    prisma.users.findFirst.mockResolvedValue({ id: 5, document_number: '52123456' });
    const body = { document_type: 'CC', document_number: '1020304050' } as UpdateCustomerDto;
    const update = jest.spyOn(service, 'update').mockResolvedValue({ id: 5 } as never);

    await service.quickEdit(STORE_ID, 5, body);

    expect(update).toHaveBeenCalledWith(STORE_ID, 5, body);
  });

  it('un cliente sin documento sí se edita (no es el registro compartido)', async () => {
    prisma.users.findFirst.mockResolvedValue({ id: 6, document_number: null });
    const update = jest.spyOn(service, 'update').mockResolvedValue({ id: 6, phone: '3001112233' } as never);

    await expect(service.quickEdit(STORE_ID, 6, dto)).resolves.toEqual({ id: 6, phone: '3001112233' });
    expect(update).toHaveBeenCalledWith(STORE_ID, 6, dto);
  });
});

describe('CustomersController.quickEdit — contrato de la ruta (QUI-1255)', () => {
  const quickEdit = jest.fn().mockResolvedValue({ id: 5 });
  const controller = new CustomersController(
    { quickEdit } as unknown as CustomersService,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

  beforeEach(() => quickEdit.mockClear());

  it('usa la tienda del JWT aunque el cuerpo traiga otra', async () => {
    const body = { phone: '3001112233', store_id: 999 } as unknown as UpdateCustomerDto;
    const req = { user: { store_id: 3 } } as unknown as AuthenticatedRequest;

    await controller.quickEdit(req, 5, body);

    expect(quickEdit).toHaveBeenCalledWith(3, 5, body);
  });

  it('sin tienda en el contexto no llega al servicio', () => {
    const req = { user: { store_id: null } } as unknown as AuthenticatedRequest;

    expect(() => controller.quickEdit(req, 5, {} as UpdateCustomerDto)).toThrow('Store context required');
    expect(quickEdit).not.toHaveBeenCalled();
  });

  it('es PATCH :id/quick-edit y exige store:customers:update', () => {
    const handler = CustomersController.prototype.quickEdit;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':id/quick-edit');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.PATCH);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:customers:update']);
  });
});
