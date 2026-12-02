import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { HoldBookingDto } from './hold-booking.dto';
import { CreateEcommerceBookingDto } from './create-ecommerce-booking.dto';
import { CheckoutBookingDto } from '../../checkout/dto/checkout.dto';
import { OrderLineBookingDto } from '../../../store/orders/dto/order-line-booking.dto';
import { CreateBookingDto } from '../../../store/reservations/dto/create-booking.dto';

// PR #1510 r4 P3-6: every booking DTO rejects a non-positive event id, like PlanQuoteDto.
describe('departure_id ≥ 1 en los DTOs de reserva (r4 P3-6)', () => {
  const cases: Array<[string, new () => object]> = [
    ['HoldBookingDto', HoldBookingDto],
    ['CreateEcommerceBookingDto', CreateEcommerceBookingDto],
    ['CheckoutBookingDto', CheckoutBookingDto],
    ['OrderLineBookingDto', OrderLineBookingDto],
    ['CreateBookingDto', CreateBookingDto],
  ];

  it.each(cases)('%s: departure_id 0 se rechaza y 9 no da error en ese campo', async (_name, dto) => {
    const errorsOf = async (departure_id: number) =>
      (await validate(plainToInstance(dto, { departure_id }) as object)).map((e) => e.property);
    expect(await errorsOf(0)).toContain('departure_id');
    expect(await errorsOf(9)).not.toContain('departure_id');
  });
});
