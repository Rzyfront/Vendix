import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HoldBookingDto } from './hold-booking.dto';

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
