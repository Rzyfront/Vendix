import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrintDocumentConfigDto } from './settings-schemas.dto';

const check = (payload: Record<string, unknown>) =>
  validate(plainToInstance(PrintDocumentConfigDto, payload), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

// QUI-1199 E-P15: `printable_width_mm` viajaba desde el frontend pero el DTO
// no lo declaraba y el ValidationPipe global rechazaba guardar preferencias.
describe('PrintDocumentConfigDto — printable_width_mm (E-P15)', () => {
  it('acepta el ancho imprimible de un rollo de 80 mm y de 58 mm', async () => {
    expect(await check({ format: 'thermal_80', printable_width_mm: 72 })).toHaveLength(0);
    expect(await check({ format: 'thermal_58', printable_width_mm: 48 })).toHaveLength(0);
    expect(await check({ format: 'thermal_80', printable_width_mm: 70.5 })).toHaveLength(0);
  });

  it('sigue siendo opcional: la preferencia previa sin el campo pasa igual', async () => {
    expect(await check({ format: 'letter', margin_mm: 10, copies: 1 })).toHaveLength(0);
  });

  it.each([41, 77, Number.NaN])('rechaza %p fuera del rango del cabezal', async (value) => {
    const errors = await check({ format: 'thermal_80', printable_width_mm: value });
    expect(errors.map((e) => e.property)).toEqual(['printable_width_mm']);
  });

  it('sigue rechazando campos no declarados', async () => {
    const errors = await check({ format: 'thermal_80', ancho: 72 });
    expect(errors.map((e) => e.property)).toEqual(['ancho']);
  });
});
