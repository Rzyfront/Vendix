// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ResponseService } from '@common/responses/response.service';
import { StoresController } from '../stores.controller';
import { StoresService } from '../stores.service';
import { STORE_NON_COLUMN_UPDATE_KEYS, UpdateOwnStoreDto } from './index';

/**
 * QUI-577 — `PATCH store/stores/:id` spread ~17 non-column keys into
 * `prisma.stores.update`; Prisma failed and the controller echoed its raw
 * message (server path + schema) behind an HTTP 200.
 */
const GLOBAL_PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

async function validateBody(payload: Record<string, unknown>) {
  const dto = plainToInstance(UpdateOwnStoreDto, payload, {
    enableImplicitConversion: true,
  });
  return validate(dto, GLOBAL_PIPE_OPTIONS);
}

const SAMPLE_VALUES: Record<string, unknown> = {
  domain: 'tienda.vendix.com',
  description: 'Descripción',
  email: 'tienda@example.com',
  phone: '3001234567',
  website: 'https://tienda.example.com',
  address_line1: 'Calle 1 # 2-3',
  address_line2: 'Local 4',
  city: 'Bogotá',
  state_province: 'Cundinamarca',
  country_code: 'CO',
  postal_code: '110111',
  latitude: 4.6,
  longitude: -74.08,
  currency_code: 'COP',
  color_primary: '#112233',
  color_secondary: '#445566',
  color_accent: '#778899',
};

describe('UpdateOwnStoreDto (QUI-577)', () => {
  it.each(STORE_NON_COLUMN_UPDATE_KEYS.map((key) => [key]))(
    'rejects non-column key %s with whitelistValidation',
    async (key) => {
      const errors = await validateBody({ [key]: SAMPLE_VALUES[key] });
      const error = errors.find((e) => e.property === key);
      expect(Object.keys(error?.constraints ?? {})).toEqual([
        'whitelistValidation',
      ]);
    },
  );

  it('still accepts the stores columns and settings it used to save', async () => {
    const errors = await validateBody({
      name: 'Mi tienda',
      slug: 'mi-tienda',
      store_code: 'T01',
      logo_url: 'stores/1/logo.png',
      timezone: 'America/Bogota',
      store_type: 'physical',
      industries: ['retail'],
      is_active: true,
      manager_user_id: 3,
      department_code: '11',
      municipality_code: '11001',
      settings: { currency_code: 'COP', color_primary: '#112233' },
    });
    expect(errors).toEqual([]);
  });
});

describe('StoresController.update — no raw database message (QUI-577)', () => {
  const prismaError = new Prisma.PrismaClientValidationError(
    'Invalid `prisma.stores.update()` invocation in /app/dist/stores.service.js: Unknown argument `domain`',
    { clientVersion: 'test' },
  );

  it('rethrows unexpected errors for the global filter instead of echoing them', async () => {
    const service = {
      update: jest.fn().mockRejectedValue(prismaError),
    } as unknown as StoresService;
    const controller = new StoresController(service, new ResponseService());

    await expect(controller.update(1, { name: 'X' })).rejects.toBe(
      prismaError,
    );
  });

  it('keeps answering not found for a missing store', async () => {
    const service = {
      update: jest.fn().mockRejectedValue(new Error('Store not found')),
    } as unknown as StoresService;
    const controller = new StoresController(service, new ResponseService());

    await expect(controller.update(1, { name: 'X' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
