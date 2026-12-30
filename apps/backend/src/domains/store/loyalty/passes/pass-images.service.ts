import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { originalImageKey } from '@common/helpers/s3-path.helper';
import { isSafeS3Key } from '@common/helpers/s3-url.helper';
import { S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- igual que en S3Service

/** Google pide 660×660 y recorta en círculo: el logo ocupa el centro. */
export const PASS_LOGO_PX = 660;
const LOGO_INNER_PX = 462;
const DEFAULT_BACKGROUND = '#ffffff';

/** PNG cuadrado y sin transparencia, con el logo derecho y completo. */
export async function renderPassLogo(source: Buffer, background: string): Promise<Buffer> {
  const logo = await sharp(source)
    .rotate()
    .resize(LOGO_INNER_PX, LOGO_INNER_PX, { fit: 'inside' })
    .png()
    .toBuffer();
  const square = await sharp({
    create: { width: PASS_LOGO_PX, height: PASS_LOGO_PX, channels: 3, background },
  })
    .composite([{ input: logo, gravity: 'centre' }])
    .png()
    .toBuffer();
  // `flatten` va aparte: en la misma pasada corre antes que `composite`.
  return sharp(square).flatten({ background }).png().toBuffer();
}

/** QUI-1492 — imágenes del pase: las billeteras no leen WebP, que es lo que publica Vendix. */
@Injectable()
export class PassImagesService {
  private readonly logger = new Logger(PassImagesService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
  ) {}

  /**
   * Ruta en S3 del logo del programa en PNG; lo crea si el logo o el color cambiaron.
   * `null`: el programa no tiene un logo utilizable.
   */
  async logo(program_id: number): Promise<string | null> {
    const program = await this.prisma.loyalty_programs.findUnique({
      where: { id: program_id },
      select: { public_id: true, organization_id: true, logo_s3_key: true, bg_color: true },
    });
    const key = program?.logo_s3_key;
    if (!program || !key) return null;
    // Solo archivos de su propia organización, nunca una dirección de internet.
    const folder = /^organizations\/[^/]+-(\d+)\//.exec(key);
    if (!folder || Number(folder[1]) !== program.organization_id || !isSafeS3Key(key)) {
      this.logger.warn(`El logo del programa ${program_id} no es de su organización`);
      return null;
    }
    const original = originalImageKey(key);
    const source = await this.s3.downloadFile(
      (await this.s3.objectExistsStrict(original)) ? original : key,
    );
    const background = /^#[0-9a-f]{6}/i.exec(program.bg_color ?? '')?.[0] ?? DEFAULT_BACKGROUND;
    const version = createHash('sha256').update(background).update(source).digest('hex').slice(0, 16);
    const target = `${folder[0]}loyalty/passes/${program.public_id}/logo-${version}.png`;
    if (!(await this.s3.objectExistsStrict(target))) {
      await this.s3.uploadFile(await renderPassLogo(source, background), target, 'image/png');
    }
    return target;
  }
}
