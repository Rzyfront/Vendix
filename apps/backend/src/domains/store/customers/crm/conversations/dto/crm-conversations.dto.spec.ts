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

describe('CreateCrmNoteDto · client_request_id (QUI-1254 r1 H2)', () => {
  it('es opcional y, si llega, tiene el formato del envío de mensajes', async () => {
    expect((await check({ body: 'nota' })).invalid).toEqual([]);
    const valid = await check({ body: 'nota', client_request_id: 'req-note-0001' });
    expect(valid.invalid).toEqual([]);
    expect(valid.dto.client_request_id).toBe('req-note-0001');
    expect((await check({ body: 'nota', client_request_id: 'a b' })).invalid).toEqual([
      'client_request_id',
    ]);
    expect((await check({ body: 'nota', client_request_id: 'corto' })).invalid).toEqual([
      'client_request_id',
    ]);
  });
});
