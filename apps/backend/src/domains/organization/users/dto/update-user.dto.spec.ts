// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '@prisma/client';
import { ResponseService } from '@common/responses/response.service';
import { UsersController } from '../users.controller';
import type { UsersService } from '../users.service';
import { UpdateUserDto } from './update-user.dto';

// The controller only needs the service as a DI token here; the real module
// drags in mail/S3 providers that a DTO/controller unit test does not need.
jest.mock('../users.service', () => ({ UsersService: class {} }));

/**
 * QUI-577 — `PATCH organization/users/:id` accepted `app` and `role_id`
 * (inherited from CreateUserDto), spread them into `prisma.users.update` and
 * echoed Prisma's raw message (server path + schema) to the client.
 */
const GLOBAL_PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

async function validateBody(payload: Record<string, unknown>) {
  const dto = plainToInstance(UpdateUserDto, payload, {
    enableImplicitConversion: true,
  });
  return validate(dto, GLOBAL_PIPE_OPTIONS);
}

function constraintsOf(
  errors: Awaited<ReturnType<typeof validateBody>>,
  property: string,
): string[] {
  const error = errors.find((e) => e.property === property);
  return Object.keys(error?.constraints ?? {});
}

describe('UpdateUserDto (organization) — app/role_id are not users columns (QUI-577)', () => {
  it('rejects app with whitelistValidation', async () => {
    const errors = await validateBody({ app: 'STORE_ADMIN' });
    expect(constraintsOf(errors, 'app')).toEqual(['whitelistValidation']);
  });

  it('rejects role_id with whitelistValidation', async () => {
    const errors = await validateBody({ role_id: 3 });
    expect(constraintsOf(errors, 'role_id')).toEqual(['whitelistValidation']);
  });

  it('still accepts what the organization edit modal sends', async () => {
    const errors = await validateBody({
      first_name: 'Ana',
      last_name: 'Pérez',
      username: 'ana_perez',
      email: 'ana@example.com',
      phone: '+573001234567',
      document_number: '1234567890',
      state: 'active',
      avatar_url: 'avatars/user-1.jpg',
    });
    expect(errors).toEqual([]);
  });
});

describe('UsersController.update (organization) — no raw database message (QUI-577)', () => {
  it('rethrows errors for the global filter instead of a 2xx envelope with the raw text', async () => {
    const prismaError = new Prisma.PrismaClientValidationError(
      'Invalid `prisma.users.update()` invocation in /app/dist/users.service.js: Unknown argument `role_id`',
      { clientVersion: 'test' },
    );
    const service = {
      update: jest.fn().mockRejectedValue(prismaError),
    } as unknown as UsersService;
    const controller = new UsersController(service, new ResponseService());

    await expect(controller.update(1, { first_name: 'Ana' })).rejects.toBe(
      prismaError,
    );
  });

  it('keeps returning the updated user on success', async () => {
    const service = {
      update: jest.fn().mockResolvedValue({ id: 1, first_name: 'Ana' }),
    } as unknown as UsersService;
    const controller = new UsersController(service, new ResponseService());

    const res = (await controller.update(1, { first_name: 'Ana' })) as {
      success: boolean;
      data: unknown;
    };
    expect(res.success).toBe(true);
    expect(res.data).toEqual({ id: 1, first_name: 'Ana' });
  });
});
