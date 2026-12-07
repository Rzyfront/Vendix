import { ValidationPipe } from '@nestjs/common';
import { BulkCreateTablesDto, TABLE_BULK_MAX } from './table.dto';

// QUI-899 — the batch size is bounded (1..50) and the base name follows the
// same character rules as a single table name.
describe('BulkCreateTablesDto — batch limits', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype: BulkCreateTablesDto });

  it('accepts a batch of 1 and of the maximum (50) with the shared config', async () => {
    expect(TABLE_BULK_MAX).toBe(50);
    await expect(validate({ quantity: 1 })).resolves.toMatchObject({ quantity: 1 });
    await expect(
      validate({
        quantity: '50',
        name_prefix: 'Mesa',
        zone: 'Terraza',
        capacity: 4,
        status: 'available',
        waiter_user_ids: [7],
      }),
    ).resolves.toMatchObject({ quantity: 50, name_prefix: 'Mesa' });
  });

  it.each([0, 51, 2.5])('rejects quantity %p', async (quantity) => {
    await expect(validate({ quantity })).rejects.toBeDefined();
  });

  it('requires quantity', async () => {
    await expect(validate({ name_prefix: 'Mesa' })).rejects.toBeDefined();
  });

  it('rejects a base name with invalid characters', async () => {
    await expect(
      validate({ quantity: 2, name_prefix: 'Mesa <script>' }),
    ).rejects.toBeDefined();
  });
});
