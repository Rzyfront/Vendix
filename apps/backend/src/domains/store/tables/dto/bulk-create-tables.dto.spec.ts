import { ValidationPipe } from '@nestjs/common';
import {
  BulkCreateTablesDto,
  BulkPreviewQueryDto,
  FloorMapQueryDto,
  ReorderTablesDto,
  TABLE_BULK_MAX,
} from './table.dto';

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

// QUI-1386 — vista previa del grupo y orden guardado.
describe('BulkPreviewQueryDto y ReorderTablesDto', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const validate = (metatype: any, body: Record<string, unknown>) =>
    pipe.transform(body, { type: 'body', metatype });

  it('la vista previa tiene los mismos límites que la creación', async () => {
    await expect(
      validate(BulkPreviewQueryDto, { quantity: '10', name_prefix: 'Mesa' }),
    ).resolves.toMatchObject({ quantity: 10, name_prefix: 'Mesa' });
    await expect(validate(BulkPreviewQueryDto, { quantity: '51' })).rejects.toThrow();
  });

  it('el orden acepta una zona o «sin zona» y rechaza listas vacías o repetidas', async () => {
    await expect(
      validate(ReorderTablesDto, { zone: null, table_ids: [3, 1] }),
    ).resolves.toMatchObject({ table_ids: [3, 1] });
    await expect(validate(ReorderTablesDto, { table_ids: [] })).rejects.toThrow();
    await expect(validate(ReorderTablesDto, { table_ids: [1, 1] })).rejects.toThrow();
    await expect(validate(ReorderTablesDto, { table_ids: ['x'] })).rejects.toThrow();
  });

  it('QUI-1396: table_ids solo acepta ids que caben en la base', async () => {
    await expect(validate(FloorMapQueryDto, { table_ids: '3,2147483647' })).resolves.toMatchObject({
      table_ids: [3, 2147483647],
    });
    for (const metatype of [FloorMapQueryDto, ReorderTablesDto]) {
      await expect(validate(metatype, { table_ids: [2147483648] })).rejects.toThrow();
      await expect(validate(metatype, { table_ids: [0] })).rejects.toThrow();
    }
  });
});
