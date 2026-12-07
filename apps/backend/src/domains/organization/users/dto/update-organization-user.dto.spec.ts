// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateOrganizationUserDto, UpdateUserDto } from './update-user.dto';

/**
 * Multi-store security — `PATCH organization/users/:id` accepted
 * `organization_id`, so an organization admin could move a user to another
 * organization. The super-admin console (`UpdateUserDto`) still may.
 */
const GLOBAL_PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

function validateBody<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) {
  return validate(
    plainToInstance(cls, payload, { enableImplicitConversion: true }),
    GLOBAL_PIPE_OPTIONS,
  );
}

describe('UpdateOrganizationUserDto — organization_id is not editable', () => {
  it('rejects organization_id with whitelistValidation (400)', async () => {
    const errors = await validateBody(UpdateOrganizationUserDto, {
      organization_id: 2,
    });
    const error = errors.find((e) => e.property === 'organization_id');
    expect(Object.keys(error?.constraints ?? {})).toEqual([
      'whitelistValidation',
    ]);
  });

  it('still accepts what the organization edit modal sends', async () => {
    const errors = await validateBody(UpdateOrganizationUserDto, {
      first_name: 'Ana',
      last_name: 'Pérez',
      username: 'ana_perez',
      email: 'ana@example.com',
      phone: '+573001234567',
      document_number: '1234567890',
      state: 'active',
    });
    expect(errors).toEqual([]);
  });

  it('the super-admin DTO keeps accepting organization_id', async () => {
    expect(
      await validateBody(UpdateUserDto, { organization_id: 2 }),
    ).toEqual([]);
  });
});
