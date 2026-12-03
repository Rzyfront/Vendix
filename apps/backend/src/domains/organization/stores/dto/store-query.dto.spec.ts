import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StoreQueryDto } from './index';

// QUI-1075: GET /organization/stores must reject page/limit below 1 with a
// 400 (ValidationPipe) instead of answering 200 with odd data.
async function check(query: Record<string, string>) {
  const dto = plainToInstance(StoreQueryDto, query, {
    enableImplicitConversion: true,
  });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, errors };
}

describe('StoreQueryDto (organization) pagination bounds', () => {
  it.each([
    [{ page: '0' }, 'page'],
    [{ page: '-3' }, 'page'],
    [{ limit: '-1' }, 'limit'],
    [{ limit: '0' }, 'limit'],
  ])('rejects %j', async (query, field) => {
    const { errors } = await check(query);
    const error = errors.find((e) => e.property === field);
    expect(error?.constraints).toHaveProperty('min');
  });

  it('accepts page=1&limit=200 (no upper cap)', async () => {
    const { dto, errors } = await check({ page: '1', limit: '200' });
    expect(errors).toHaveLength(0);
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(200);
  });

  it('accepts a query without page/limit and keeps the defaults', async () => {
    const { dto, errors } = await check({});
    expect(errors).toHaveLength(0);
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(10);
  });
});
