import { ValidationPipe } from '@nestjs/common';
import { IsBoolean, IsOptional } from 'class-validator';
import { QueryBoolean } from './query-boolean.decorator';

class FlagsQueryDto {
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  flag?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  with_default?: boolean = true;
}

/**
 * QUI-742 — `@QueryBoolean()` contra el ValidationPipe REAL (mismas
 * `transformOptions` que `main.ts`). Un `plainToInstance` aislado no lleva
 * `enableImplicitConversion` y daría verde aunque el decorador leyera `value`.
 */
describe('QueryBoolean (ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, {
      type: 'query',
      metatype: FlagsQueryDto,
    }) as Promise<FlagsQueryDto>;

  it("'false' llega como false, no como Boolean('false') === true", async () => {
    const result = await transform({ flag: 'false' });
    expect(result.flag).toBe(false);
  });

  it("'true' llega como true", async () => {
    const result = await transform({ flag: 'true' });
    expect(result.flag).toBe(true);
  });

  it('omitido queda undefined (sin filtro)', async () => {
    const result = await transform({});
    expect(result.flag).toBeUndefined();
  });

  it('la cadena vacía es ausencia, no false', async () => {
    const result = await transform({ flag: '' });
    expect(result.flag).toBeUndefined();
  });

  it('conserva un booleano real', async () => {
    expect((await transform({ flag: true })).flag).toBe(true);
    expect((await transform({ flag: false })).flag).toBe(false);
  });

  it('omitido respeta el default del DTO', async () => {
    const result = await transform({});
    expect(result.with_default).toBe(true);
  });

  it("'false' gana sobre el default true", async () => {
    const result = await transform({ with_default: 'false' });
    expect(result.with_default).toBe(false);
  });

  it.each(['0', '1', 'yes', 'TRUE'])(
    "rechaza '%s' con 400 en vez de adivinar",
    async (raw) => {
      await expect(transform({ flag: raw })).rejects.toMatchObject({
        status: 400,
      });
    },
  );
});
