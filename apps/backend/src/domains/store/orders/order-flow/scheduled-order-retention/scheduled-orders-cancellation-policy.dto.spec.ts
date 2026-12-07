import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ScheduledOrdersSettingsDto } from '../../../settings/dto/settings-schemas.dto';
import { CancelOrderDto } from '../dto/cancel-order.dto';

const check = async (cancellation_policy: unknown) =>
  validate(plainToInstance(ScheduledOrdersSettingsDto, { cancellation_policy }));
const fields = (errors: any[]) =>
  errors.flatMap((e) => (e.children ?? []).flatMap((c: any) => [c.property]));

describe('scheduled orders cancellation policy DTO (QUI-1015)', () => {
  it('accepts a valid percent policy and the default policy', async () => {
    expect(await check({ mode: 'retain_percent', percent: 30, fixed_amount: null, tax_category_id: 4 })).toHaveLength(0);
    expect(await check({ mode: 'refund_all', percent: null, fixed_amount: null, tax_category_id: null })).toHaveLength(0);
    expect(await check({ mode: 'retain_all', percent: null, fixed_amount: null, tax_category_id: null })).toHaveLength(0);
  });

  it('rejects retain_percent without percent and retain_fixed without fixed_amount', async () => {
    expect(fields(await check({ mode: 'retain_percent', percent: null, fixed_amount: null, tax_category_id: null }))).toContain('percent');
    expect(fields(await check({ mode: 'retain_fixed', percent: null, fixed_amount: null, tax_category_id: null }))).toContain('fixed_amount');
  });

  it('rejects out-of-range or over-precise values and unknown modes', async () => {
    expect(fields(await check({ mode: 'retain_percent', percent: 101, fixed_amount: null, tax_category_id: null }))).toContain('percent');
    expect(fields(await check({ mode: 'retain_percent', percent: 10.123, fixed_amount: null, tax_category_id: null }))).toContain('percent');
    expect(fields(await check({ mode: 'retain_fixed', percent: null, fixed_amount: -1, tax_category_id: null }))).toContain('fixed_amount');
    expect(fields(await check({ mode: 'retain_fixed', percent: null, fixed_amount: 1000, tax_category_id: 0 }))).toContain('tax_category_id');
    expect(fields(await check({ mode: 'keep_it', percent: null, fixed_amount: null, tax_category_id: null }))).toContain('mode');
  });

  it('CancelOrderDto: retention fields are optional, bounded and trimmed', async () => {
    const ok = plainToInstance(CancelOrderDto, { reason: 'abc', retention_amount: 30000, retention_reason: '  motivo  ' });
    expect(await validate(ok)).toHaveLength(0);
    expect(ok.retention_reason).toBe('motivo');
    expect(await validate(plainToInstance(CancelOrderDto, { reason: 'abc' }))).toHaveLength(0);
    expect((await validate(plainToInstance(CancelOrderDto, { reason: 'abc', retention_amount: -1 }))).map((e) => e.property)).toContain('retention_amount');
    expect((await validate(plainToInstance(CancelOrderDto, { reason: 'abc', retention_amount: 1.234 }))).map((e) => e.property)).toContain('retention_amount');
    expect((await validate(plainToInstance(CancelOrderDto, { reason: 'abc', retention_reason: 'x'.repeat(501) }))).map((e) => e.property)).toContain('retention_reason');
  });
});
