import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HospitalitySettingsDto } from './settings-schemas.dto';

const errorsOn = async (payload: unknown) =>
  (await validate(plainToInstance(HospitalitySettingsDto, payload))).map((e) => e.property);

describe('HospitalitySettingsDto.payment_resubmit_minutes (QUI-1063c)', () => {
  it('acepta un número entero dentro de 15-1440', async () => {
    expect(await errorsOn({ payment_resubmit_minutes: 30 })).toEqual([]);
    expect(await errorsOn({ payment_resubmit_minutes: 15 })).toEqual([]);
    expect(await errorsOn({ payment_resubmit_minutes: 1440 })).toEqual([]);
  });

  it('acepta el ajuste ausente (la tienda usa la base de 120)', async () => {
    expect(await errorsOn({})).toEqual([]);
  });

  it.each([14, 1441, 30.5])('rechaza %p', async (value) => {
    expect(await errorsOn({ payment_resubmit_minutes: value })).toEqual(['payment_resubmit_minutes']);
  });
});
