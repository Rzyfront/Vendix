// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateOrderDto } from './create-order.dto';
import { UpdateOrderDto } from './update-order.dto';

/**
 * QUI-577 — `orders` has no `payment_status` column. The DTO used to declare it,
 * so the global ValidationPipe let it through and Prisma rejected it, leaking the
 * container path and the full `orders` schema behind an HTTP 200. Not declaring
 * it makes the global pipe (`forbidNonWhitelisted`) answer a clean 400 before
 * the request reaches the service.
 */
const GLOBAL_PIPE_OPTIONS = {
  whitelist: true,
  forbidNonWhitelisted: true,
};

/** Mirrors `main.ts`: transform + implicit conversion ON. */
async function validateAs<T extends object>(
  cls: new () => T,
  payload: unknown,
) {
  const dto = plainToInstance(cls, payload, {
    enableImplicitConversion: true,
  });
  return validate(dto, GLOBAL_PIPE_OPTIONS);
}

function constraintsOf(
  errors: Awaited<ReturnType<typeof validateAs>>,
  property: string,
): string[] {
  const error = errors.find((e) => e.property === property);
  return Object.keys(error?.constraints ?? {});
}

const validCreatePayload = {
  subtotal: 1000,
  total_amount: 1000,
  items: [
    {
      product_name: 'Producto de prueba',
      quantity: 1,
      unit_price: 1000,
      total_price: 1000,
    },
  ],
};

describe('UpdateOrderDto — payment_status is not an orders column (QUI-577)', () => {
  it('rejects payment_status on PATCH with whitelistValidation', async () => {
    const errors = await validateAs(UpdateOrderDto, {
      payment_status: 'succeeded',
    });

    expect(constraintsOf(errors, 'payment_status')).toEqual([
      'whitelistValidation',
    ]);
  });

  it('still accepts the metadata fields the UI sends (notes, state)', async () => {
    const errors = await validateAs(UpdateOrderDto, {
      internal_notes: 'Nota interna',
      state: 'shipped',
    });

    expect(errors).toEqual([]);
  });
});

describe('CreateOrderDto — payment_status is not an orders column (QUI-577)', () => {
  it('rejects payment_status on POST with whitelistValidation', async () => {
    const errors = await validateAs(CreateOrderDto, {
      ...validCreatePayload,
      payment_status: 'succeeded',
    });

    expect(constraintsOf(errors, 'payment_status')).toEqual([
      'whitelistValidation',
    ]);
  });

  it('still accepts a valid order without payment_status', async () => {
    const errors = await validateAs(CreateOrderDto, validCreatePayload);

    expect(errors).toEqual([]);
  });
});
