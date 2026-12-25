import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CheckoutDto, GuestCheckoutCustomerDto } from './checkout.dto';
import { WhatsappCheckoutDto } from './whatsapp-checkout.dto';

/** Same options as the global ValidationPipe: an undeclared field is a 400. */
const errorsFor = (guest: Record<string, unknown>) =>
  validateSync(plainToInstance(GuestCheckoutCustomerDto, guest), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);

describe('GuestCheckoutCustomerDto.person_type', () => {
  it.each([['NATURAL'], ['JURIDICA'], [undefined]])('acepta %s', (person_type) => {
    expect(errorsFor({ first_name: 'Ana', person_type })).toEqual([]);
  });

  it('rechaza otro valor', () => {
    expect(errorsFor({ first_name: 'Ana', person_type: 'EMPRESA' })).toEqual(['person_type']);
  });
});

/** QUI-1373 — el envío que vio el comprador llega al servidor en web y WhatsApp. */
describe.each([
  ['CheckoutDto', CheckoutDto, { payment_method_id: 1 }],
  ['WhatsappCheckoutDto', WhatsappCheckoutDto, {}],
])('%s.quoted_shipping_cost', (_name, dto, base) => {
  const errors = (quoted_shipping_cost: unknown) =>
    validateSync(plainToInstance(dto as typeof CheckoutDto, { ...base, quoted_shipping_cost }), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).map((e) => e.property);

  it.each([[undefined], [0], [9000.5]])('acepta %s', (value) => {
    expect(errors(value)).toEqual([]);
  });

  it.each([[-1], ['9000']])('rechaza %p', (value) => {
    expect(errors(value)).toEqual(['quoted_shipping_cost']);
  });
});
