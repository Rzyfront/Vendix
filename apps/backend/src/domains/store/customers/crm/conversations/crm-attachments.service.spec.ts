import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger, PayloadTooLargeException } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { CrmAttachmentUploadInterceptor } from './crm-attachment-upload.interceptor';
import { CrmAttachmentsService } from './crm-attachments.service';
import { CRM_ATTACHMENT_MAX_BYTES, isConversationAttachmentKey } from './crm-message-attachments';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports

/** Smallest MP4 structure the codec check reads. */
const box = (type: string, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const track = (kind: string, codec: string) =>
  box('trak', box('mdia',
    box('hdlr', Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(12)),
    box('minf', box('stbl', box('stsd', Buffer.alloc(8), box(codec, Buffer.alloc(16))))),
  ));
const mp4 = (tracks: [string, string][], brand = 'isom') =>
  Buffer.concat([
    box('ftyp', Buffer.from(brand), Buffer.alloc(4)),
    box('mdat', Buffer.alloc(32)),
    box('moov', box('mvhd', Buffer.alloc(8)), ...tracks.map(([kind, codec]) => track(kind, codec))),
  ]);

describe('CrmAttachmentsService (QUI-1524)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-attachments-'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      user_id: 1,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
      is_super_admin: false,
      is_owner: false,
    } as never);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const fileOf = (name: string, content: Buffer, size = content.length) => {
    const path = join(dir, 'upload');
    writeFileSync(path, content);
    // Multer gives the UTF-8 bytes of the name read as latin1.
    const originalname = Buffer.from(name, 'utf8').toString('latin1');
    return { path, originalname, mimetype: 'application/octet-stream', size };
  };

  const jpeg = () =>
    sharp({ create: { width: 8, height: 4, channels: 3, background: '#123456' } }).jpeg();

  function setup(conversation: Record<string, unknown> = {}) {
    const stored = new Map<string, { body: Buffer; mime: string }>();
    let part: Buffer = Buffer.alloc(0);
    const s3 = {
      uploadFile: jest.fn(async (body: Buffer, key: string, mime: string) => {
        stored.set(key, { body, mime });
        return key;
      }),
      createMultipartUpload: jest.fn(async (key: string, mime: string) => {
        stored.set(key, { body: Buffer.alloc(0), mime });
        return 'up-1';
      }),
      uploadMultipartPart: jest.fn(async (_key: string, _id: string, _n: number, body: Buffer) => {
        part = Buffer.concat([part, body]);
        return 'etag';
      }),
      completeMultipartUpload: jest.fn(async (key: string) => {
        stored.get(key)!.body = part;
      }),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      signUrl: jest.fn(async (key: string) => `https://signed/${key}`),
    };
    const conversations = {
      findOne: jest.fn().mockResolvedValue({ channel: 'whatsapp', window_open: true, ...conversation }),
    };
    const store = { id: 10, slug: 'tienda', organizations: { id: 1, slug: 'org' } };
    const prisma = {
      withoutScope: () => ({ stores: { findUnique: jest.fn().mockResolvedValue(store) } }),
    };
    const service = new CrmAttachmentsService(
      conversations as never,
      prisma as never,
      s3 as never,
      new S3PathHelper(),
    );
    return { service, s3, stored };
  }

  it('documento: queda en la carpeta de la conversación, con su nombre y su tipo', async () => {
    const { service, stored } = setup();
    const content = Buffer.from('%PDF-1.7 contenido');
    const result = await service.upload(7, 'document', fileOf('Cotización 5.pdf', content));

    expect(result).toMatchObject({
      type: 'document',
      filename: 'Cotización 5.pdf',
      mime: 'application/pdf',
      size_bytes: content.length,
      url: `https://signed/${result.key}`,
    });
    expect(isConversationAttachmentKey(result.key, 10, 7)).toBe(true);
    expect(isConversationAttachmentKey(result.key, 10, 8)).toBe(false);
    expect(stored.get(result.key)).toEqual({ body: content, mime: 'application/pdf' });
  });

  it('foto WebP: se convierte a JPG, que es lo que WhatsApp muestra', async () => {
    const { service, stored } = setup();
    const webp = await jpeg().webp().toBuffer();
    const result = await service.upload(7, 'image', fileOf('foto.webp', webp));

    expect(result).toMatchObject({ mime: 'image/jpeg', filename: 'foto.jpg' });
    expect((await sharp(stored.get(result.key)!.body).metadata()).format).toBe('jpeg');
  });

  it('foto JPG con datos ocultos: sale derecha y sin ellos; sin ellos no se toca', async () => {
    const { service, stored } = setup();
    const turned = await jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const first = await service.upload(7, 'image', fileOf('a.jpg', turned));
    const metadata = await sharp(stored.get(first.key)!.body).metadata();
    expect(metadata.exif).toBeUndefined();
    expect([metadata.width, metadata.height]).toEqual([4, 8]);

    const plain = await jpeg().toBuffer();
    const second = await service.upload(7, 'image', fileOf('b.jpg', plain));
    expect(stored.get(second.key)!.body.equals(plain)).toBe(true);
  });

  it('foto que WhatsApp no acepta por su color (CMYK o 16 bits): sale como JPG normal', async () => {
    const { service, stored } = setup();
    const cmyk = await jpeg().toColourspace('cmyk').toBuffer();
    const deep = await jpeg().toColourspace('rgb16').png().toBuffer();
    expect((await sharp(cmyk).metadata()).space).toBe('cmyk');
    expect((await sharp(deep).metadata()).depth).toBe('ushort');
    for (const [name, content] of [['imprenta.jpg', cmyk], ['16.png', deep]] as const) {
      const result = await service.upload(7, 'image', fileOf(name, content));
      expect(result.mime).toBe('image/jpeg');
      expect(await sharp(stored.get(result.key)!.body).metadata()).toMatchObject({
        format: 'jpeg',
        space: 'srgb',
        depth: 'uchar',
      });
    }
    const png = await jpeg().png().toBuffer();
    const plain = await service.upload(7, 'image', fileOf('b.png', png));
    expect(stored.get(plain.key)!.body.equals(png)).toBe(true);
  });

  it('foto liviana con demasiados píxeles: no se convierte y dice por qué', async () => {
    const { service, stored } = setup();
    const huge = await sharp({
      create: { width: 8000, height: 5001, channels: 3, background: '#fff' },
    }).webp({ effort: 0 }).toBuffer();
    await expect(service.upload(7, 'image', fileOf('g.webp', huge))).rejects.toMatchObject({
      errorCode: 'CRM_INBOX_013',
      message: expect.stringContaining('40 megapíxeles'),
    });
    expect(stored.size).toBe(0);
  });

  it('video MP4 con H.264 y AAC, o sin sonido: se guarda tal cual', async () => {
    const { service, stored } = setup();
    for (const content of [mp4([['vide', 'avc1'], ['soun', 'mp4a']]), mp4([['vide', 'avc1']])]) {
      const result = await service.upload(7, 'video', fileOf('Demostración.mp4', content));
      expect(result).toMatchObject({
        type: 'video',
        mime: 'video/mp4',
        filename: 'Demostración.mp4',
        size_bytes: content.length,
      });
      expect(stored.get(result.key)).toEqual({ body: content, mime: 'video/mp4' });
    }
  });

  it.each([
    ['HEVC', mp4([['vide', 'hvc1'], ['soun', 'mp4a']])],
    ['otro sonido', mp4([['vide', 'avc1'], ['soun', 'Opus']])],
    ['dos pistas de sonido', mp4([['vide', 'avc1'], ['soun', 'mp4a'], ['soun', 'mp4a']])],
    ['solo sonido', mp4([['soun', 'mp4a']])],
    ['MOV renombrado', mp4([['vide', 'avc1']], 'qt  ')],
    ['cortado', mp4([['vide', 'avc1']]).subarray(0, 60)],
    ['otra cosa', Buffer.from('no es un video')],
  ])('rechaza y explica un video con %s', async (_name, content) => {
    const { service, stored } = setup();
    await expect(service.upload(7, 'video', fileOf('v.mp4', content))).rejects.toMatchObject({
      errorCode: 'CRM_INBOX_012',
      message: expect.stringContaining('H.264'),
    });
    expect(stored.size).toBe(0);
  });

  const ogg = (channels = 1, codec = 'OpusHead') =>
    Buffer.concat([
      Buffer.from('OggS'),
      Buffer.alloc(24),
      Buffer.from(codec),
      Buffer.from([1, channels]),
      Buffer.alloc(40),
    ]);

  it('nota de voz: se guarda tal cual, con el tipo que WhatsApp exige', async () => {
    const { service, stored } = setup();
    const result = await service.upload(7, 'audio', fileOf('nota-de-voz.ogg', ogg()));
    expect(result).toMatchObject({
      type: 'audio',
      mime: 'audio/ogg; codecs=opus',
      filename: 'nota-de-voz.ogg',
    });
    expect(stored.get(result.key)).toEqual({ body: ogg(), mime: 'audio/ogg; codecs=opus' });
  });

  it.each([
    ['audio/mp4', 'm4a', mp4([['soun', 'mp4a']], 'M4A ')],
    ['audio/mpeg', 'mp3', Buffer.from('ID3 etiquetas')],
    ['audio/mpeg', 'mp3', Buffer.from([0xff, 0xfb, 0x90, 0x00])],
    ['audio/aac', 'aac', Buffer.from([0xff, 0xf1, 0x50, 0x80])],
    ['audio/amr', 'amr', Buffer.from('#!AMR\n...')],
  ])('audio %s: el tipo y la extensión salen del contenido', async (mime, extension, content) => {
    const { service } = setup();
    await expect(service.upload(7, 'audio', fileOf('saludo.bin', content))).resolves.toMatchObject({
      mime,
      filename: `saludo.${extension}`,
    });
  });

  it.each([
    ['OGG estéreo', ogg(2)],
    ['OGG Vorbis', ogg(1, '\x01vorbis')],
    ['WebM del navegador', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])],
    ['un video', mp4([['vide', 'avc1'], ['soun', 'mp4a']])],
    ['otra cosa', Buffer.from('no es un audio')],
  ])('rechaza y explica un audio con %s', async (_name, content) => {
    const { service, stored } = setup();
    await expect(service.upload(7, 'audio', fileOf('a.ogg', content))).rejects.toMatchObject({
      errorCode: 'CRM_INBOX_012',
      message: expect.stringContaining('nota de voz'),
    });
    expect(stored.size).toBe(0);
  });

  it('rechaza un audio de más de 16 MB', async () => {
    const { service } = setup();
    await expect(
      service.upload(7, 'audio', fileOf('a.ogg', ogg(), 16 * 1024 * 1024 + 1)),
    ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_013' });
  });

  it('rechaza un video de más de 16 MB', async () => {
    const { service } = setup();
    await expect(
      service.upload(7, 'video', fileOf('v.mp4', mp4([['vide', 'avc1']]), 16 * 1024 * 1024 + 1)),
    ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_013' });
  });

  describe('sticker', () => {
    const still = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 4, background: { r: 200, g: 30, b: 30, alpha: 1 } } });
    /** Two different frames, one under the other. */
    const moving = async (side: number) => {
      const frames = await Promise.all(
        ['#ff0000', '#0000ff'].map((background) =>
          sharp({ create: { width: side, height: side, channels: 3, background } }).png().toBuffer(),
        ),
      );
      return sharp(frames, { join: { animated: true } }).webp({ loop: 0 }).toBuffer();
    };
    const noise = (width: number, height: number) =>
      sharp({
        create: {
          width, height, channels: 3, background: '#808080',
          noise: { type: 'gaussian', mean: 128, sigma: 60 },
        },
      });

    it('de 512 px, quieto o animado: se guarda tal cual', async () => {
      const { service, stored } = setup();
      for (const content of [await still(512, 512).webp().toBuffer(), await moving(512)]) {
        const result = await service.upload(7, 'sticker', fileOf('hola.webp', content));
        expect(result).toMatchObject({ type: 'sticker', mime: 'image/webp', filename: 'hola.webp' });
        expect(stored.get(result.key)!.body.equals(content)).toBe(true);
      }
    });

    /** Every frame differs from the previous one, or the encoder joins them. */
    const long = async (side: number, count: number) => {
      const frames = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          still(side, side)
            .linear([0, 0, 0, 1], [(i * 97) % 256, (i * 53) % 256, (i % 2) * 255, 0])
            .png({ compressionLevel: 1 })
            .toBuffer(),
        ),
      );
      const content = await sharp(frames, { join: { animated: true } }).webp({ loop: 0, effort: 0 }).toBuffer();
      expect((await sharp(content, { limitInputPixels: false }).metadata()).pages).toBe(count);
      return content;
    };

    it('animado de muchos cuadros (más de 40 megapíxeles en total): se guarda tal cual', async () => {
      const { service, stored } = setup();
      const content = await long(512, 160);
      const result = await service.upload(7, 'sticker', fileOf('largo.webp', content));
      expect(stored.get(result.key)!.body.equals(content)).toBe(true);
    });

    it('animado de muchos cuadros que no mide 512: se ajusta y conserva todos', async () => {
      const { service, stored } = setup();
      const options = { animated: true, limitInputPixels: false };
      const result = await service.upload(7, 'sticker', fileOf('largo.webp', await long(500, 170)));
      expect(await sharp(stored.get(result.key)!.body, options).metadata()).toMatchObject({
        pages: 170,
        width: 512,
        pageHeight: 512,
      });
    }, 30_000);

    it('demasiado largo o demasiado grande para ajustarlo: no se convierte y dice por qué', async () => {
      const { service, stored } = setup();
      for (const [content, reason] of [
        [await long(16, 301), 'demasiados cuadros'],
        [await still(7000, 6000).webp({ effort: 0 }).toBuffer(), 'mide demasiado'],
      ] as const) {
        await expect(
          service.upload(7, 'sticker', fileOf('s.webp', content)),
        ).rejects.toMatchObject({
          errorCode: 'CRM_INBOX_013',
          message: expect.stringContaining(reason),
        });
      }
      expect(stored.size).toBe(0);
    });

    it('de otra medida: queda de 512 px, con fondo transparente y sin perder el movimiento', async () => {
      const { service, stored } = setup();
      const wide = await service.upload(7, 'sticker', fileOf('a.webp', await still(300, 100).webp().toBuffer()));
      const body = stored.get(wide.key)!.body;
      expect(await sharp(body).metadata()).toMatchObject({ format: 'webp', width: 512, height: 512 });
      expect([...(await sharp(body).ensureAlpha().raw().toBuffer()).subarray(0, 4)][3]).toBe(0);

      const small = await service.upload(7, 'sticker', fileOf('b.webp', await moving(128)));
      expect(await sharp(stored.get(small.key)!.body, { animated: true }).metadata()).toMatchObject({
        pages: 2,
        width: 512,
        pageHeight: 512,
      });
    });

    it('quieto de más de 100 KB: se aligera', async () => {
      const { service, stored } = setup();
      // Soft detail saved without loss: what a drawing app exports.
      const detail = await noise(128, 128).png().toBuffer();
      const heavy = await sharp(detail).resize(512, 512).webp({ lossless: true }).toBuffer();
      expect(heavy.length).toBeGreaterThan(100 * 1024);
      const result = await service.upload(7, 'sticker', fileOf('p.webp', heavy));
      expect(stored.get(result.key)!.body.length).toBeLessThanOrEqual(100 * 1024);
      expect(result.size_bytes).toBe(stored.get(result.key)!.body.length);
    });

    it('rechaza y explica uno de más de 500 KB o que no es WebP', async () => {
      const { service, stored } = setup();
      const webp = await still(512, 512).webp().toBuffer();
      await expect(
        service.upload(7, 'sticker', fileOf('g.webp', webp, 500 * 1024 + 1)),
      ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_013' });
      for (const content of [await jpeg().toBuffer(), Buffer.from('no es un sticker')]) {
        await expect(
          service.upload(7, 'sticker', fileOf('s.webp', content)),
        ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_012', message: expect.stringContaining('WebP') });
      }
      expect(stored.size).toBe(0);
    });
  });

  it.each([
    ['ejecutable', 'document', 'virus.exe', 'MZ', 'CRM_INBOX_012'],
    ['PDF que no es PDF', 'document', 'falso.pdf', 'hola', 'CRM_INBOX_012'],
    ['sin extensión', 'document', 'constructor', 'hola', 'CRM_INBOX_012'],
    ['foto dañada', 'image', 'foto.jpg', 'no es una foto', 'UPLOAD_IMAGE_UNREADABLE_001'],
  ] as const)('rechaza: %s', async (_name, type, name, content, errorCode) => {
    const { service, stored } = setup();
    await expect(
      service.upload(7, type, fileOf(name, Buffer.from(content))),
    ).rejects.toMatchObject({ errorCode });
    expect(stored.size).toBe(0);
  });

  it('rechaza una foto de más de 5 MB; un documento de ese peso sí pasa', async () => {
    const { service } = setup();
    const size = CRM_ATTACHMENT_MAX_BYTES.image + 1;
    await expect(
      service.upload(7, 'image', fileOf('foto.jpg', await jpeg().toBuffer(), size)),
    ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_013' });
    await expect(
      service.upload(7, 'document', fileOf('a.pdf', Buffer.from('%PDF-1.7'), size)),
    ).resolves.toMatchObject({ type: 'document' });
  });

  it('no sube nada fuera de la ventana de 24 h ni por otro canal', async () => {
    const pdf = Buffer.from('%PDF-1.7');
    const closed = setup({ window_open: false });
    await expect(
      closed.service.upload(7, 'document', fileOf('a.pdf', pdf)),
    ).rejects.toMatchObject({ errorCode: 'CRM_WINDOW_CLOSED' });
    const sms = setup({ channel: 'sms' });
    await expect(
      sms.service.upload(7, 'document', fileOf('a.pdf', pdf)),
    ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_012' });
    expect(closed.stored.size + sms.stored.size).toBe(0);
  });

  describe('archivo temporal', () => {
    const contextOf = (file: unknown) =>
      ({ switchToHttp: () => ({ getRequest: () => ({ file }) }) }) as never;
    const gone = async (path: string) => {
      for (let i = 0; i < 50 && existsSync(path); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return !existsSync(path);
    };

    it('se borra al terminar, también si falla', async () => {
      const interceptor = new CrmAttachmentUploadInterceptor();
      const ok = fileOf('a.pdf', Buffer.from('x'));
      await lastValueFrom(interceptor.intercept(contextOf(ok), { handle: () => of(1) }));
      expect(await gone(ok.path)).toBe(true);

      const failed = fileOf('a.pdf', Buffer.from('x'));
      await expect(
        lastValueFrom(
          interceptor.intercept(contextOf(failed), { handle: () => throwError(() => new Error('x')) }),
        ),
      ).rejects.toThrow('x');
      expect(await gone(failed.path)).toBe(true);
    });

    it('un archivo que pasa el tope se explica en español', async () => {
      await expect(
        lastValueFrom(
          new CrmAttachmentUploadInterceptor().intercept(contextOf(undefined), {
            handle: () => throwError(() => new PayloadTooLargeException('File too large')),
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_013' });
    });
  });
});
