import { PASS_LOGO_PX, PassImagesService } from './pass-images.service';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment

const KEY = 'organizations/org-9/stores/sol-4/logos/logo.webp';
const ORIGINAL = 'organizations/org-9/stores/sol-4/logos/original_logo.webp';

const image = (background: string) =>
  sharp({ create: { width: 400, height: 200, channels: 4, background } }).webp().toBuffer();

async function pixel(png: Buffer, left: number, top: number): Promise<number[]> {
  return [...(await sharp(png).extract({ left, top, width: 1, height: 1 }).raw().toBuffer())];
}

describe('PassImagesService (QUI-1492)', () => {
  let files: Map<string, Buffer>;
  let program: Record<string, unknown> | null;
  const s3 = {
    objectExistsStrict: jest.fn(async (key: string) => files.has(key)),
    downloadFile: jest.fn(async (key: string) => files.get(key)!),
    uploadFile: jest.fn(async (body: Buffer, key: string, _type: string) => {
      files.set(key, body);
      return key;
    }),
  };
  const prisma = { loyalty_programs: { findUnique: async () => program } };
  const service = new PassImagesService(prisma as never, s3 as never);

  beforeEach(() => {
    jest.clearAllMocks();
    files = new Map();
    program = { public_id: 'p-1', organization_id: 9, logo_s3_key: KEY, bg_color: '#0000ff' };
  });

  it('crea un PNG cuadrado desde el original, sobre el color del programa', async () => {
    files.set(KEY, await image('#00ff00'));
    files.set(ORIGINAL, await image('#ff0000'));
    const key = (await service.logo(1))!;
    expect(key).toMatch(/^organizations\/org-9\/loyalty\/passes\/p-1\/logo-[0-9a-f]{16}\.png$/);
    expect(s3.uploadFile).toHaveBeenCalledWith(expect.any(Buffer), key, 'image/png');
    const png = files.get(key)!;
    expect(await sharp(png).metadata()).toMatchObject({
      format: 'png', width: PASS_LOGO_PX, height: PASS_LOGO_PX, hasAlpha: false,
    });
    expect(await pixel(png, 5, 5)).toEqual([0, 0, 255]);
    const [red, green] = await pixel(png, PASS_LOGO_PX / 2, PASS_LOGO_PX / 2);
    expect(red).toBeGreaterThan(200);
    expect(green).toBeLessThan(50);
  });

  it('no lo repite si nada cambió y lo rehace si cambia el logo o el color', async () => {
    files.set(KEY, await image('#00ff00'));
    const first = await service.logo(1);
    expect(await service.logo(1)).toBe(first);
    expect(s3.uploadFile).toHaveBeenCalledTimes(1);
    program!.bg_color = null;
    const second = await service.logo(1);
    files.set(KEY, await image('#ff0000'));
    const third = await service.logo(1);
    expect(new Set([first, second, third]).size).toBe(3);
  });

  it.each([
    null,
    'https://example.com/logo.png',
    'organizations/otra-8/stores/x-1/logos/logo.webp',
    'organizations/org-9/../otra-8/logo.webp',
  ])('no usa un logo que no es de su organización (%s)', async (logo_s3_key) => {
    program!.logo_s3_key = logo_s3_key;
    expect(await service.logo(1)).toBeNull();
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });

  it('si el almacenamiento falla, lo dice en vez de usar otra imagen', async () => {
    s3.objectExistsStrict.mockRejectedValueOnce(new Error('S3 caído'));
    await expect(service.logo(1)).rejects.toThrow('S3 caído');
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });
});
