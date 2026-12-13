import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreatePosPaymentDto } from './create-pos-payment.dto';

/**
 * Release 1209 P1-1: the POS sends an abono (and «Reservar y cobrar anticipo»)
 * charged with ONE method as `payments: [leg]` + `is_partial_payment: true`.
 * The global ValidationPipe must accept it; a contado multi-tender without the
 * abono flag still needs 2..5 legs.
 */
describe('CreatePosPaymentDto — payments[] min legs through the ValidationPipe', () => {
  // Same options as the global pipe in `main.ts`.
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  // Required totals of a $50 000 sale; each case adds its payment fields.
  const base = { subtotal: 50000, total_amount: 50000 };

  const run = (body: Record<string, unknown>) =>
    pipe.transform({ ...base, ...body }, { type: 'body', metatype: CreatePosPaymentDto });

  const leg = (amount: number) => ({ store_payment_method_id: 3, amount });

  const messagesOf = async (body: Record<string, unknown>): Promise<string[]> => {
    try {
      await run(body);
      return [];
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const res = (e as BadRequestException).getResponse() as { message?: unknown };
      return Array.isArray(res.message) ? (res.message as string[]) : [String(res.message)];
    }
  };

  it('accepts an abono with a single payment leg', async () => {
    const dto = await run({ is_partial_payment: true, payments: [leg(20000)] });

    expect(dto).toBeInstanceOf(CreatePosPaymentDto);
    expect(dto.is_partial_payment).toBe(true);
    expect(dto.payments).toHaveLength(1);
  });

  it('accepts an abono split across two legs', async () => {
    await expect(
      run({ is_partial_payment: true, payments: [leg(10000), leg(5000)] }),
    ).resolves.toBeInstanceOf(CreatePosPaymentDto);
  });

  it('still rejects a contado multi-tender with a single leg (400)', async () => {
    const messages = await messagesOf({ payments: [leg(50000)] });

    expect(messages.join(' ')).toMatch(/payments/);
  });

  it('still rejects a single leg when is_partial_payment is false (400)', async () => {
    const messages = await messagesOf({ is_partial_payment: false, payments: [leg(50000)] });

    expect(messages.join(' ')).toMatch(/payments/);
  });

  it('still rejects an empty payments array, even on an abono (400)', async () => {
    const messages = await messagesOf({ is_partial_payment: true, payments: [] });

    expect(messages.join(' ')).toMatch(/payments/);
  });

  it('keeps accepting a contado multi-tender with two legs', async () => {
    await expect(
      run({ payments: [leg(30000), leg(20000)] }),
    ).resolves.toBeInstanceOf(CreatePosPaymentDto);
  });

  it('keeps accepting the scalar contract without payments[]', async () => {
    await expect(
      run({ store_payment_method_id: 3, amount_received: 50000 }),
    ).resolves.toBeInstanceOf(CreatePosPaymentDto);
  });

  it('keeps rejecting more than 5 legs', async () => {
    const messages = await messagesOf({
      is_partial_payment: true,
      payments: [leg(1), leg(1), leg(1), leg(1), leg(1), leg(1)],
    });

    expect(messages.join(' ')).toMatch(/payments/);
  });
});
