import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateProductDto, UpdateProductDto } from './index';

/**
 * QUI-1160 — a service can be saved at $0 ("Sin costo": a free tour, a
 * courtesy appointment). Runs against the real global pipe options
 * (`main.ts`) so implicit conversion and whitelist match production.
 */
describe('Servicio con precio $0 (QUI-1160)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const create = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'body', metatype: CreateProductDto });
  const update = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'body', metatype: UpdateProductDto });

  it('crear un servicio con precio 0 es válido', async () => {
    const dto = await create({
      name: 'Tour gratuito al centro histórico',
      product_type: 'service',
      base_price: 0,
    });

    expect(dto.base_price).toBe(0);
    expect(dto.product_type).toBe('service');
  });

  it('editar un servicio a precio 0 es válido', async () => {
    const dto = await update({ base_price: '0' });

    expect(dto.base_price).toBe(0);
  });

  it('un precio negativo sigue rechazándose', async () => {
    await expect(
      create({ name: 'Tour', product_type: 'service', base_price: -1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      create({ name: 'Tour', product_type: 'service', base_price: -1 }),
    ).rejects.toMatchObject({
      response: {
        message: expect.arrayContaining([
          'El precio base no puede ser negativo',
        ]),
      },
    });
  });
});
