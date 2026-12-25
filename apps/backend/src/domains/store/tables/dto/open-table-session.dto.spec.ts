import { ValidationPipe } from '@nestjs/common';
import { OpenTableSessionDto } from './table-session.dto';

/**
 * QUI-1316 — «Abrir mesa» con alias: un nombre breve de referencia
 * («Señora de rojo») que se guarda en la cuenta sin crear un cliente.
 */
describe('OpenTableSessionDto — customer_alias (QUI-1316)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, {
      type: 'body',
      metatype: OpenTableSessionDto,
    }) as Promise<OpenTableSessionDto>;

  it('trims the alias before it reaches the service', async () => {
    const dto = await validate({
      table_id: 7,
      customer_alias: '   Señora de rojo  ',
    });
    expect(dto.customer_alias).toBe('Señora de rojo');
  });

  it('collapses a blank alias to undefined', async () => {
    const dto = await validate({ table_id: 7, customer_alias: '    ' });
    expect(dto.customer_alias).toBeUndefined();
  });

  it('accepts an alias of 40 characters, measured after trimming', async () => {
    const alias = 'a'.repeat(40);
    const dto = await validate({ table_id: 7, customer_alias: `  ${alias}  ` });
    expect(dto.customer_alias).toBe(alias);
  });

  it('rejects an alias longer than 40 characters', async () => {
    await expect(
      validate({ table_id: 7, customer_alias: 'a'.repeat(41) }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.arrayContaining([
          expect.stringContaining('customer_alias'),
        ]),
      }),
    });
  });

  it('keeps opening with a registered customer unchanged', async () => {
    const dto = await validate({ table_id: '7', guest_count: '3', customer_id: '12' });
    expect(dto).toMatchObject({ table_id: 7, guest_count: 3, customer_id: 12 });
    expect(dto.customer_alias).toBeUndefined();
  });
});
