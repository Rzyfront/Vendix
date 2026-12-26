import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { S3PathHelper } from '../../common/helpers/s3-path.helper';
import {
  PublicImageReferenceDb,
  backfillPublicImages,
} from '../../common/public-images/public-image-backfill';
import { IMAGE_SIZES_RECIPE } from '../../common/public-images/image-sizes';
import { PublicImagesService } from '../../common/public-images/public-images.service';
import { S3Service } from '../../common/services/s3.service';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { parsePublicImagesArgs } from './build-public-images.args';

/**
 * Crea los tamaños livianos de las imágenes que ya existen. No borra ni cambia
 * las originales. Sin `--run` solo simula: no escribe en la base ni en S3.
 *
 * Producción (dentro del contenedor de la API):
 *   node dist/src/scripts/images/build-public-images.js --stores=94,34 --sample=20
 *   node dist/src/scripts/images/build-public-images.js --stores=94,34 --run
 *   node dist/src/scripts/images/build-public-images.js --all --run --limit=2000
 *
 * Pausar: Ctrl+C (termina la imagen en curso). Retomar: el mismo comando.
 * Guía: infra/cloudfront/images/README.md
 */
export async function runPublicImagesCli(argv: string[]): Promise<number> {
  const options = parsePublicImagesArgs(argv);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL no está definida.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const config = new ConfigService();
  const s3 = new S3Service(config, new S3PathHelper());
  const images = new PublicImagesService(prisma as unknown as GlobalPrismaService, s3, config);
  let stop = false;
  const onSignal = () => {
    stop = true;
    console.log('Pausando al terminar la imagen en curso…');
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const report = await backfillPublicImages(
      {
        db: prisma as unknown as PublicImageReferenceDb,
        bucket: s3.getBucketName(),
        recipe: IMAGE_SIZES_RECIPE,
        generate: (key, opts) => images.generate(key, opts),
        download: (key) => s3.downloadFile(key),
        log: (message) => console.log(message),
        shouldStop: () => stop,
      },
      options,
    );
    console.log(JSON.stringify(report, null, 2));
    console.log(
      report.simulated
        ? `SIMULACIÓN: ${report.pending} imágenes por convertir. No se escribió nada. Agrega --run para convertir.`
        : `LISTO: ${report.converted} convertidas, ${report.already_done} ya estaban, ${report.failed.length} con error.`,
    );
    return report.failed.length > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

if (require.main === module) {
  runPublicImagesCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
