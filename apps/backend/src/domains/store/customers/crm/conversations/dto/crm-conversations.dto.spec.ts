import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCrmNoteDto, SendCrmMessageDto, UploadCrmAttachmentDto } from './crm-conversations.dto';

/** Same options as the global `ValidationPipe` (`main.ts`). */
async function check(body: Record<string, unknown>) {
  return checkAs(CreateCrmNoteDto, body);
}

async function checkAs<T extends object>(type: new () => T, body: Record<string, unknown>) {
  const dto = plainToInstance(type, body, {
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

describe('SendCrmMessageDto · adjuntos (QUI-1524)', () => {
  const client_request_id = 'req-00001524';
  const photo = { type: 'image', key: 'organizations/o-1/stores/s-10/crm/a.jpg' };
  const send = (body: Record<string, unknown>) =>
    checkAs(SendCrmMessageDto, { client_request_id, ...body });

  it('acepta el texto de siempre y un archivo con o sin pie de foto', async () => {
    expect((await send({ body: 'Hola' })).invalid).toEqual([]);
    expect((await send({ attachments: [photo] })).invalid).toEqual([]);
    for (const type of ['video', 'audio', 'sticker']) {
      expect((await send({ attachments: [{ ...photo, type }] })).invalid).toEqual([]);
    }
    expect(
      (await send({
        body: 'Mira',
        attachments: [{ ...photo, type: 'document', filename: 'Cotización.pdf', mime: 'application/pdf' }],
      })).invalid,
    ).toEqual([]);
  });

  it('rechaza más de un archivo, otro tipo y una ruta insegura', async () => {
    for (const attachments of [
      [photo, photo],
      [{ ...photo, type: 'contacts' }],
      [{ ...photo, key: 'organizations/o-1/../../secreto.pdf' }],
      [{ type: 'image' }],
    ]) {
      expect((await send({ attachments })).invalid).toEqual(['attachments']);
    }
  });

  it('la subida solo admite foto, video, audio, documento o sticker', async () => {
    for (const type of ['image', 'video', 'audio', 'document', 'sticker']) {
      expect((await checkAs(UploadCrmAttachmentDto, { type })).invalid).toEqual([]);
    }
    expect((await checkAs(UploadCrmAttachmentDto, { type: 'contacts' })).invalid).toEqual(['type']);
  });
});
