import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { DomainConfigService } from '@common/config/domain.config';
import { originalImageKey } from '@common/helpers/s3-path.helper';
import { extractS3KeyFromUrl, isSafeS3Key } from '@common/helpers/s3-url.helper';
import { isS3NotFoundError, S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- igual que en S3Service

/** Google pide 660×660 y recorta en círculo: el logo ocupa el centro. */
export const PASS_LOGO_PX = 660;
const LOGO_INNER_PX = 462;
const DEFAULT_BACKGROUND = '#ffffff';
const STAR_BACKGROUND = '#1f1f1f';
/** Ruta pública de `PassLogoController`. */
export const PASS_LOGO_PATH = 'public/loyalty/logos';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const PROGRAM = {
  public_id: true,
  organization_id: true,
  logo_s3_key: true,
  bg_color: true,
  owner_store: { select: { logo_url: true } },
} as const;

interface ProgramLogo {
  public_id: string;
  organization_id: number;
  logo_s3_key: string | null;
  owner_store?: { logo_url: string | null };
}

/** El color sin transparencia, o `null` si no es un color. */
const solid = (color: string | null | undefined): string | null =>
  /^#[0-9a-f]{6}/i.exec(color ?? '')?.[0] ?? null;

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

/** Una estrella sobre el color de la tarjeta, sin letras: el servidor puede no tener fuentes. */
export function renderPassStar(background: string): Promise<Buffer> {
  const [red, green, blue] = [1, 3, 5].map((at) => parseInt(background.slice(at, at + 2), 16));
  const light = red * 0.299 + green * 0.587 + blue * 0.114 > 150;
  const points = Array.from({ length: 10 }, (_, index) => {
    const radius = index % 2 ? 88 : 210;
    const angle = (Math.PI / 5) * index - Math.PI / 2;
    return [Math.cos(angle), Math.sin(angle)].map((side) => (PASS_LOGO_PX / 2 + side * radius).toFixed(1)).join(',');
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PASS_LOGO_PX}" height="${PASS_LOGO_PX}"><rect width="100%" height="100%" fill="${background}"/><polygon points="${points.join(' ')}" fill="${light ? '#1f1f1f' : '#ffffff'}"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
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
   * Sin logo propio usa el de la tienda, igual que la página de la tarjeta.
   * `null`: no hay un logo utilizable.
   */
  async logo(program_id: number): Promise<string | null> {
    const program = await this.prisma.loyalty_programs.findUnique({ where: { id: program_id }, select: PROGRAM });
    const found = program && this.source(program);
    if (!program || !found) return null;
    const { key } = found;
    const original = originalImageKey(key);
    let source: Buffer;
    try {
      source = await this.s3.downloadFile((await this.s3.objectExistsStrict(original)) ? original : key);
    } catch (error) {
      if (!isS3NotFoundError(error)) throw error;
      this.logger.warn(`El logo del programa ${program_id} ya no existe`);
      return null;
    }
    const background = solid(program.bg_color) ?? DEFAULT_BACKGROUND;
    const version = createHash('sha256').update(background).update(source).digest('hex').slice(0, 16);
    const target = `${found.folder}logo-${version}.png`;
    if (await this.s3.objectExistsStrict(target)) return target;
    let png: Buffer;
    try {
      png = await renderPassLogo(source, background);
    } catch {
      this.logger.warn(`El logo del programa ${program_id} no se puede convertir`);
      return null;
    }
    await this.s3.uploadFile(png, target, 'image/png');
    return target;
  }

  /** Dirección pública del logo; sin uno utilizable, una estrella: Google lo exige. */
  async publicUrl(program_id: number): Promise<string> {
    const { public_id, bg_color } = await this.prisma.loyalty_programs.findUniqueOrThrow({
      where: { id: program_id },
      select: { public_id: true, bg_color: true },
    });
    const key = await this.logo(program_id);
    const file =
      key?.split('/').pop() ?? `star-${(solid(bg_color) ?? STAR_BACKGROUND).slice(1).toLowerCase()}.png`;
    return `https://api.${DomainConfigService.getBaseDomain()}/api/${PASS_LOGO_PATH}/${public_id}/${file}`;
  }

  /** Solo los archivos que nombra `publicUrl`. */
  async read(public_id: string, file: string): Promise<Buffer | null> {
    const star = /^star-([0-9a-f]{6})\.png$/.exec(file);
    if ((!star && !/^logo-[0-9a-f]{16}\.png$/.test(file)) || !UUID.test(public_id)) return null;
    const program = await this.prisma.loyalty_programs.findUnique({ where: { public_id }, select: PROGRAM });
    if (program && star) return renderPassStar(`#${star[1]}`);
    const found = program && this.source(program);
    if (!found) return null;
    try {
      return await this.s3.downloadFile(`${found.folder}${file}`);
    } catch (error) {
      if (isS3NotFoundError(error)) return null;
      throw error;
    }
  }

  /** Solo archivos de su propia organización, nunca una dirección de internet. */
  private source(program: ProgramLogo): { key: string; folder: string } | null {
    const key =
      program.logo_s3_key ?? extractS3KeyFromUrl(program.owner_store?.logo_url, this.s3.getBucketName());
    if (!key) return null;
    const folder = /^organizations\/[^/]+-(\d+)\//.exec(key);
    if (!folder || Number(folder[1]) !== program.organization_id || !isSafeS3Key(key)) {
      this.logger.warn(`El logo del programa ${program.public_id} no es de su organización`);
      return null;
    }
    return { key, folder: `${folder[0]}loyalty/passes/${program.public_id}/` };
  }
}
