import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCrmNoteDto } from './crm-conversations.dto';

/** Same options as the global `ValidationPipe` (`main.ts`). */
async function check(body: Record<string, unknown>) {
  const dto = plainToInstance(CreateCrmNoteDto, body, {
    enableImplicitConversion: true,
  });
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto, invalid: errors.map((error) => error.property).sort() };
}

describe('CreateCrmNoteDto (QUI-1254 r1)', () => {
  it('H5 · recorta el texto y rechaza una nota de solo espacios', async () => {
    expect((await check({ body: '  \n\t ' })).invalid).toEqual(['body']);
    expect((await check({ body: '' })).invalid).toEqual(['body']);

    const { dto, invalid } = await check({ body: '  Llamar mañana  ' });
    expect(invalid).toEqual([]);
    expect(dto.body).toBe('Llamar mañana');
  });
});
