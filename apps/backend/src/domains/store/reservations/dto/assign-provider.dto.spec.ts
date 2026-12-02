import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AssignBookingProviderDto } from './assign-provider.dto';

describe('AssignBookingProviderDto (QUI-1090 S6)', () => {
  const check = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(AssignBookingProviderDto, body);
    return { dto, errors: await validate(dto) };
  };

  it('acepta un prestador numérico (también como texto)', async () => {
    const { dto, errors } = await check({ provider_id: '7' });
    expect(errors).toHaveLength(0);
    expect(dto.provider_id).toBe(7);
  });

  it('acepta null para dejar la reserva sin prestador', async () => {
    const { dto, errors } = await check({ provider_id: null });
    expect(errors).toHaveLength(0);
    expect(dto.provider_id).toBeNull();
  });

  it('exige el campo y rechaza valores no válidos', async () => {
    expect((await check({})).errors).toHaveLength(1);
    expect((await check({ provider_id: 0 })).errors).toHaveLength(1);
    expect((await check({ provider_id: 'abc' })).errors).toHaveLength(1);
  });
});
