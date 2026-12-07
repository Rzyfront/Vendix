// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateStoreDto } from './index';

/**
 * QUI-577 — `PATCH organization/stores/:id` accepted `domain`, which is not a
 * `stores` column; the service spread it into `stores.update` and Prisma
 * failed. Domains are managed from Ajustes → Dominios.
 */
const GLOBAL_PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

async function validateBody(payload: Record<string, unknown>) {
  const dto = plainToInstance(UpdateStoreDto, payload, {
    enableImplicitConversion: true,
  });
  return validate(dto, GLOBAL_PIPE_OPTIONS);
}

describe('UpdateStoreDto (organization) — domain is not a stores column (QUI-577)', () => {
  it('rejects domain with whitelistValidation', async () => {
    const errors = await validateBody({ domain: 'tienda.vendix.com' });
    const error = errors.find((e) => e.property === 'domain');
    expect(Object.keys(error?.constraints ?? {})).toEqual([
      'whitelistValidation',
    ]);
  });

  it('still accepts what the "Editar Tienda" modal sends', async () => {
    const errors = await validateBody({
      name: 'Mi tienda',
      is_active: true,
      slug: 'mi-tienda',
      logo_url: null,
      address: {
        address_line1: 'Calle 1 # 2-3',
        city: 'Bogotá',
        country_code: 'CO',
      },
    });
    expect(errors).toEqual([]);
  });

  it('still accepts the is_active toggle from the list', async () => {
    expect(await validateBody({ is_active: false })).toEqual([]);
  });
});
