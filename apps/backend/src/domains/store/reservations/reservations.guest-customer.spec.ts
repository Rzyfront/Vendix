import { ConflictException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { ReservationsService } from './reservations.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../notifications/notifications.service', () => ({
  NotificationsService: class {},
}));
jest.mock('@common/utils/store-timezone.util', () => ({
  ...jest.requireActual('@common/utils/store-timezone.util'),
  resolveStoreTimezone: jest.fn().mockResolvedValue('America/Bogota'),
}));

/**
 * QUI-1095 — a storefront guest's customer is created only after the slot was
 * validated: a booking refused for its time leaves no guest customer behind.
 */
describe('Reserva de invitado: el cliente se crea después de validar el horario (QUI-1095)', () => {
  const future = '2099-03-10';
  const product = {
    id: 9,
    name: 'Corte',
    requires_booking: true,
    requires_station: false,
    booking_mode: 'provider_based',
    booking_slot_capacity: null,
    base_price: 10000,
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    usage_nature: 'sale',
    is_ingredient: false,
    is_sellable: true,
  };

  function build(slotAvailable: boolean) {
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      service_stations: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { create: jest.fn().mockResolvedValue({ id: 11 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const availability: any = {
      isSlotAvailable: jest.fn().mockResolvedValue(slotAvailable),
    };
    const service: any = new ReservationsService(
      prisma,
      availability,
      {} as any,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
    );
    jest.spyOn(service, 'mapBooking').mockImplementation(async (b: any) => b);
    return { service, prisma, availability };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('servicio con estación y todas las estaciones ocupadas (P1 de la revisión)', () => {
    const stationProduct = { ...product, requires_station: true, product_type: 'service', booking_mode: 'free_booking' };
    const dto = () => ({
      product_id: 9,
      date: future,
      start_time: '10:00',
      end_time: '11:00',
      channel: 'ecommerce',
    });

    function buildStation() {
      const built = build(true);
      built.prisma.products.findFirst.mockResolvedValue(stationProduct);
      const coordinator: any = {
        checkBooking: jest.fn().mockRejectedValue(new VendixHttpException(ErrorCodes.STATION_012)),
        allocateBooking: jest.fn(),
      };
      built.service.allocationCoordinator = coordinator;
      return { ...built, coordinator };
    }

    it('reserva directa: responde «sin estación» y no crea el cliente invitado ni la reserva', async () => {
      const { service, prisma, coordinator } = buildStation();
      jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockResolvedValue({ providerId: null, availabilityChecked: true, serviceSlotChecked: false });
      const createCustomer = jest.fn().mockResolvedValue(88);

      await expect(
        service.create(dto(), { storefrontDirect: true, createCustomer }),
      ).rejects.toMatchObject({ errorCode: 'STATION_012' });

      expect(coordinator.checkBooking).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ storeId: 3, productId: 9, date: future, startTime: '10:00', endTime: '11:00' }),
      );
      expect(createCustomer).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
      expect(coordinator.allocateBooking).not.toHaveBeenCalled();
    });

    it.each([
      ['la estación elegida', { station_id: 4 }, { id: 4 }],
      ['alguna estación del servicio', {}, { service_station_services_station_fkey: { some: { product_id: 9 } } }],
    ])('QUI-1413: si %s pide dinero para reservar, la reserva sin pago se rechaza sin escribir nada', async (_label, extra, scope) => {
      const { service, prisma, coordinator } = buildStation();
      prisma.service_stations.findFirst.mockResolvedValue({ id: 4 });
      const createCustomer = jest.fn();

      await expect(
        service.create({ ...dto(), ...extra }, { storefrontDirect: true, createCustomer }),
      ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_010' });

      expect(prisma.service_stations.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({ store_id: 3, status: 'active', OR: expect.any(Array), ...scope }),
        select: { id: true },
      });
      expect(createCustomer).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
      expect(coordinator.allocateBooking).not.toHaveBeenCalled();
    });

    it('apartado con pago: responde «sin estación» y no crea el cliente invitado ni la reserva', async () => {
      const { service, prisma, coordinator } = buildStation();
      const createCustomer = jest.fn().mockResolvedValue(88);

      await expect(service.hold(dto(), { createCustomer })).rejects.toMatchObject({
        errorCode: 'STATION_012',
      });

      expect(coordinator.checkBooking).toHaveBeenCalledTimes(1);
      expect(createCustomer).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
    });

    it('estación libre: comprueba la estación, luego crea el cliente y después escribe', async () => {
      const { service, coordinator } = buildStation();
      const order: string[] = [];
      coordinator.checkBooking.mockImplementation(async () => {
        order.push('station');
      });
      jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockResolvedValue({ providerId: null, availabilityChecked: true, serviceSlotChecked: false });
      const createCustomer = jest.fn(async () => {
        order.push('customer');
        return 88;
      });
      jest.spyOn(service, 'generateBookingNumber').mockImplementation(async () => {
        order.push('write');
        throw new Error('stop');
      });

      await expect(
        service.create(dto(), { storefrontDirect: true, createCustomer }),
      ).rejects.toThrow('stop');
      expect(order).toEqual(['station', 'customer', 'write']);
    });

    it('cliente ya conocido: no repite la comprobación (la asignación real la hace en la transacción)', async () => {
      const { service, coordinator } = buildStation();
      jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockResolvedValue({ providerId: null, availabilityChecked: true, serviceSlotChecked: false });
      jest.spyOn(service, 'generateBookingNumber').mockRejectedValue(new Error('stop'));

      await expect(
        service.create({ ...dto(), customer_id: 41 }, { storefrontDirect: true }),
      ).rejects.toThrow('stop');
      expect(coordinator.checkBooking).not.toHaveBeenCalled();
    });
  });

  describe('reserva directa (create)', () => {
    const dto = () => ({
      product_id: 9,
      date: future,
      start_time: '10:00',
      end_time: '11:00',
      channel: 'ecommerce',
    });

    it('horario ocupado: responde 409 y no crea el cliente invitado ni la reserva', async () => {
      const { service, prisma } = build(true);
      jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockRejectedValue(new ConflictException('El horario ya no está disponible'));
      const createCustomer = jest.fn().mockResolvedValue(88);
      const numbers = jest.spyOn(service, 'generateBookingNumber');

      await expect(
        service.create(dto(), { storefrontDirect: true, createCustomer }),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(createCustomer).not.toHaveBeenCalled();
      expect(numbers).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
    });

    it('horario libre: crea el cliente invitado después de validar y antes de escribir la reserva', async () => {
      const { service } = build(true);
      const order: string[] = [];
      jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockImplementation(async () => {
          order.push('slot');
          return { providerId: null, availabilityChecked: true, serviceSlotChecked: false };
        });
      const createCustomer = jest.fn(async () => {
        order.push('customer');
        return 88;
      });
      // Stops right after the customer step: the write path is covered elsewhere.
      jest.spyOn(service, 'generateBookingNumber').mockImplementation(async () => {
        order.push('write');
        throw new Error('stop');
      });
      const input: any = dto();

      await expect(
        service.create(input, { storefrontDirect: true, createCustomer }),
      ).rejects.toThrow('stop');

      expect(order).toEqual(['slot', 'customer', 'write']);
      expect(input.customer_id).toBe(88);
    });

    it('cliente ya conocido (sesión o correo existente): no crea ningún cliente', async () => {
      const { service } = build(true);
      const validate = jest
        .spyOn(service.bookingRequestValidator, 'resolveProviderAndSlot')
        .mockResolvedValue({ providerId: null, availabilityChecked: true, serviceSlotChecked: false });
      const createCustomer = jest.fn();
      jest.spyOn(service, 'generateBookingNumber').mockRejectedValue(new Error('stop'));

      await expect(
        service.create({ ...dto(), customer_id: 41 }, { storefrontDirect: true, createCustomer }),
      ).rejects.toThrow('stop');

      expect(createCustomer).not.toHaveBeenCalled();
      // The customer's own overlap check still runs with the known id.
      expect(validate.mock.calls[0][1]).toMatchObject({ customerId: 41 });
    });
  });

  describe('reserva con pago (hold)', () => {
    const dto = () => ({
      product_id: 9,
      date: future,
      start_time: '10:00',
      end_time: '11:00',
    });

    it('horario ocupado: responde 409 y no crea el cliente invitado ni la reserva', async () => {
      const { service, prisma } = build(false);
      const createCustomer = jest.fn().mockResolvedValue(88);

      await expect(service.hold(dto(), { createCustomer })).rejects.toBeInstanceOf(
        ConflictException,
      );

      expect(createCustomer).not.toHaveBeenCalled();
      expect(prisma.bookings.create).not.toHaveBeenCalled();
    });

    it('horario libre: crea el cliente invitado y el apartado queda a su nombre', async () => {
      const { service, prisma } = build(true);
      jest.spyOn(service, 'generateBookingNumber').mockResolvedValue('BK-1');
      const createCustomer = jest.fn().mockResolvedValue(88);

      await service.hold(dto(), { createCustomer });

      expect(createCustomer).toHaveBeenCalledTimes(1);
      expect(prisma.bookings.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ customer_id: 88 }) }),
      );
    });

    it('sin cliente ni forma de crearlo: no aparta nada', async () => {
      const { service, prisma } = build(true);
      await expect(service.hold(dto())).rejects.toThrow('La reserva necesita un cliente.');
      expect(prisma.bookings.create).not.toHaveBeenCalled();
    });
  });
});
