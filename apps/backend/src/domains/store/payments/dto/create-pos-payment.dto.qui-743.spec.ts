import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePosPaymentDto } from './create-pos-payment.dto';

/**
 * QUI-743: `customer_name` and `customer_phone` are deprecated on the POS
 * payment contract. Nothing persists them, but installed clients (mobile POS)
 * still send them, so the global pipe (`whitelist` + `forbidNonWhitelisted`)
 * must keep accepting them instead of answering 400.
 */
describe('CreatePosPaymentDto — deprecated customer_name / customer_phone (QUI-743)', () => {
  const errorsFor = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(CreatePosPaymentDto, body);
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errors.filter((e) =>
      ['customer_name', 'customer_phone', 'customer_email'].includes(e.property),
    );
  };

  it('still accepts customer_name and customer_phone sent by older clients', async () => {
    const errors = await errorsFor({
      customer_id: 9,
      customer_name: 'Ana Gómez',
      customer_email: 'ana@example.co',
      customer_phone: '+57 300 123 4567',
    });

    expect(errors).toEqual([]);
  });

  it('keeps validating the deprecated phone format (no behavior change)', async () => {
    const errors = await errorsFor({ customer_phone: 'abc' });

    expect(errors.map((e) => e.property)).toEqual(['customer_phone']);
  });

  it('keeps customer_email accepted (still used by the Wompi flow)', async () => {
    const errors = await errorsFor({ customer_email: 'ana@example.co' });

    expect(errors).toEqual([]);
  });
});
