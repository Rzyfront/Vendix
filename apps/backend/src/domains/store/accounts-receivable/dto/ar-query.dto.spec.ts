import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ArQueryDto, AR_SORTABLE_FIELDS } from './ar-query.dto';

/**
 * FQ1 · TQ1.5 (K-25): `sort_by` y `sort_order` de las cuentas por cobrar solo aceptan la
 * lista blanca; fuera de ella → 400 con mensaje en español. Misma
 * configuración que el ValidationPipe global de `main.ts`.
 */
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
});

const validate = (query: Record<string, unknown>) =>
  pipe.transform(query, { type: 'query', metatype: ArQueryDto });

const messagesOf = async (query: Record<string, unknown>): Promise<string[]> => {
  const error = await validate(query).catch((e) => e);
  expect(error).toBeInstanceOf(BadRequestException);
  expect(error.getStatus()).toBe(400);
  return (error.getResponse() as { message: string[] }).message;
};

describe('ArQueryDto — lista blanca de orden (FQ1 TQ1.5)', () => {
  it.each(['supplier_id; DROP', 'organization_id', 'supplier', 'notes'])(
    'sort_by=%s fuera de la lista → 400 en español',
    async (sort_by) => {
      expect(await messagesOf({ sort_by })).toEqual([
        'No se puede ordenar la lista por ese campo. Elige una de las columnas ordenables de la tabla.',
      ]);
    },
  );

  it('sort_order fuera de asc/desc → 400 en español', async () => {
    expect(await messagesOf({ sort_order: 'sideways' })).toEqual([
      'El orden debe ser ascendente (asc) o descendente (desc).',
    ]);
  });

  it.each(['document_number', 'original_amount', 'balance', 'due_date'])(
    'las columnas ordenables de la tabla siguen funcionando (sort_by=%s)',
    async (sort_by) => {
      await expect(validate({ sort_by, sort_order: 'desc' })).resolves.toMatchObject({
        sort_by,
        sort_order: 'desc',
      });
    },
  );

  it('toda la lista blanca pasa', async () => {
    for (const sort_by of AR_SORTABLE_FIELDS) {
      await expect(validate({ sort_by })).resolves.toMatchObject({ sort_by });
    }
  });

  it('el filtro «Cancelada» pasa; un estado inventado → 400 (u3-12)', async () => {
    await expect(validate({ status: 'cancelled' })).resolves.toMatchObject({ status: 'cancelled' });
    await expect(validate({ status: 'anulada' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('sin orden conserva los valores por defecto', async () => {
    await expect(validate({})).resolves.toMatchObject({
      sort_by: 'due_date',
      sort_order: 'asc',
      page: 1,
      limit: 20,
    });
  });
});
