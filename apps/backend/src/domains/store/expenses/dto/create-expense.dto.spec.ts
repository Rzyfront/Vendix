import { ValidationPipe } from '@nestjs/common';
import { flattenValidationMessages } from '@common/validators/bulk-validation.util';
import { CreateExpenseDto } from './create-expense.dto';

/** QUI-1270 — a rejected expense says what to fix, in Spanish. */
describe('CreateExpenseDto messages (QUI-1270)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
    exceptionFactory: (errors) => ({ messages: flattenValidationMessages(errors) }),
  });
  const run = (patch: Record<string, unknown>) =>
    pipe
      .transform(
        { amount: 1000, expense_date: '2026-12-15', description: 'Luz', ...patch },
        { type: 'body', metatype: CreateExpenseDto },
      )
      .then(
        () => [] as string[],
        (e) => e.messages as string[],
      );

  it('accepts an expense without category, receipt or items', async () => {
    expect(await run({})).toEqual([]);
  });

  it('accepts the largest amount the column holds', async () => {
    expect(await run({ amount: 9999999999.99 })).toEqual([]);
  });

  it.each([
    [{ amount: 10000000000 }, 'El monto debe ser un número de máximo 9.999.999.999,99.'],
    [{ description: 'x'.repeat(501) }, 'La descripción no puede superar los 500 caracteres.'],
    [{ expense_date: '15/12/2026' }, 'La fecha del gasto no es válida. Elígela de nuevo.'],
    [{ currency: 'Pesos colombianos' }, 'La moneda debe ser un código corto, por ejemplo COP.'],
    [
      { items: [{ description: 'a', quantity: 100000000, unit_price: 1, amount: 1 }] },
      'items.0.quantity: La cantidad no puede superar 99.999.999,99.',
    ],
  ])('%j is rejected with its reason', async (patch, message) => {
    expect(await run(patch)).toEqual([message]);
  });
});
