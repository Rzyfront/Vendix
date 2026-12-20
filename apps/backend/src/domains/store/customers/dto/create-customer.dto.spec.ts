import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCustomerDto } from './create-customer.dto';

/**
 * QUI-1320 — Como cajero en el POS o en Órdenes, quiero crear un cliente con
 * solo el nombre, para no frenar la venta. El contrato acepta los demás campos
 * vacíos y sigue validando los que vienen.
 */
describe('CreateCustomerDto — QUI-1320 solo con el nombre', () => {
  const errorsFor = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(CreateCustomerDto, body);
    const errors = await validate(dto, { forbidUnknownValues: false });
    return errors.map((e) => e.property);
  };

  it('solo con el nombre no tiene errores', async () => {
    expect(await errorsFor({ first_name: 'Ana' })).toEqual([]);
  });

  it('correo, apellido, teléfono y documento vacíos tampoco', async () => {
    expect(
      await errorsFor({
        first_name: 'Ana',
        email: '',
        last_name: '',
        phone: '',
        document_number: '',
      }),
    ).toEqual([]);
  });

  it('un correo escrito se sigue validando', async () => {
    expect(await errorsFor({ first_name: 'Ana', email: 'no-es-correo' })).toContain('email');
  });

  it('un número de documento sin tipo se sigue rechazando', async () => {
    expect(
      await errorsFor({ first_name: 'Ana', document_number: '1020304050' }),
    ).toContain('document_number');
  });
});
