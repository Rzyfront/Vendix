import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GuestCheckoutCustomerDto } from './checkout.dto';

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
