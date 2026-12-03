import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HoldBookingDto } from './hold-booking.dto';
import { CheckoutBookingDto } from '../../checkout/dto/checkout.dto';

// QUI-1090 (T1): la hora es opcional en el DTO; el servicio decide si la exige.
describe('HoldBookingDto — hora opcional (QUI-1090 T1)', () => {
  const errorsOf = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(HoldBookingDto, body))).map((e) => e.property);

  it('acepta un hold sin start_time ni end_time', async () => {
    expect(await errorsOf({ product_id: 3, date: '2026-11-02' })).toEqual([]);
  });

  it('acepta la franja 00:00–23:59 del frontend anterior', async () => {
    expect(await errorsOf({ product_id: 3, date: '2026-11-02', start_time: '00:00', end_time: '23:59' })).toEqual([]);
  });

  it('con start_time exige end_time y valida el formato', async () => {
    expect(await errorsOf({ product_id: 3, date: '2026-11-02', start_time: '09:00' })).toEqual(['end_time']);
    expect(await errorsOf({ product_id: 3, date: '2026-11-02', start_time: '9', end_time: '10:00' })).toEqual(['start_time']);
  });
});

describe('Nota del cliente de una reserva online: máximo 500 caracteres', () => {
  it('el hold acepta 500 caracteres y rechaza 501', async () => {
    const errorsOf = async (notes: string) =>
      (await validate(plainToInstance(HoldBookingDto, { product_id: 3, date: '2026-11-02', notes }))).map((e) => e.property);
    expect(await errorsOf('a'.repeat(500))).toEqual([]);
    expect(await errorsOf('a'.repeat(501))).toEqual(['notes']);
  });

  it('la reserva del checkout acepta 500 caracteres y rechaza 501', async () => {
    const errorsOf = async (notes: string) =>
      (await validate(plainToInstance(CheckoutBookingDto, { product_id: 3, date: '2026-11-02', notes }))).map((e) => e.property);
    expect(await errorsOf('a'.repeat(500))).toEqual([]);
    expect(await errorsOf('a'.repeat(501))).toEqual(['notes']);
  });
});
