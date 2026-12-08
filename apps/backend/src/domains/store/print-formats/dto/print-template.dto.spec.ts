import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreatePrintTemplateDto,
  PRINT_TEMPLATE_DESCRIPTION_MAX,
  PRINT_TEMPLATE_NAME_MAX,
  UpdatePrintTemplateDto,
} from './print-template.dto';

async function errorsOf<T extends object>(cls: new () => T, body: Record<string, unknown>) {
  const dto = plainToInstance(cls, body);
  return validate(dto, { whitelist: true, forbidNonWhitelisted: true });
}

const validCreate = {
  format_type: 'pos_sale_ticket',
  name: 'Ticket minimalista',
  definition: { v: 2, paper: { format: 'thermal_80' } },
};

// QUI-1199 E-P12: un nombre más largo que la columna (VarChar 120) terminaba
// en P2000 y 500. Ahora el DTO lo rechaza con un 400 legible en español.
describe('CreatePrintTemplateDto / UpdatePrintTemplateDto — longitudes (E-P12)', () => {
  it('acepta nombre y descripción en el tope exacto', async () => {
    const errors = await errorsOf(CreatePrintTemplateDto, {
      ...validCreate,
      name: 'a'.repeat(PRINT_TEMPLATE_NAME_MAX),
      description: 'd'.repeat(PRINT_TEMPLATE_DESCRIPTION_MAX),
    });
    expect(errors).toHaveLength(0);
  });

  it('rechaza un nombre de 121 caracteres al crear con mensaje en español', async () => {
    const errors = await errorsOf(CreatePrintTemplateDto, {
      ...validCreate,
      name: 'a'.repeat(PRINT_TEMPLATE_NAME_MAX + 1),
    });
    expect(errors.map((e) => e.property)).toEqual(['name']);
    expect(Object.values(errors[0].constraints ?? {})).toEqual([
      'El nombre de la plantilla admite máximo 120 caracteres.',
    ]);
  });

  it('rechaza una descripción de 256 caracteres al crear', async () => {
    const errors = await errorsOf(CreatePrintTemplateDto, {
      ...validCreate,
      description: 'd'.repeat(PRINT_TEMPLATE_DESCRIPTION_MAX + 1),
    });
    expect(errors.map((e) => e.property)).toEqual(['description']);
  });

  it('aplica los mismos topes al editar y no acepta renombrar a vacío', async () => {
    const tooLong = await errorsOf(UpdatePrintTemplateDto, {
      name: 'a'.repeat(PRINT_TEMPLATE_NAME_MAX + 1),
      description: 'd'.repeat(PRINT_TEMPLATE_DESCRIPTION_MAX + 1),
    });
    expect(tooLong.map((e) => e.property).sort()).toEqual(['description', 'name']);

    const empty = await errorsOf(UpdatePrintTemplateDto, { name: '' });
    expect(empty.map((e) => e.property)).toEqual(['name']);

    const untouched = await errorsOf(UpdatePrintTemplateDto, { is_shared: true });
    expect(untouched).toHaveLength(0);
  });
});
