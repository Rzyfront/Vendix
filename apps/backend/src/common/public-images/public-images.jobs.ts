import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { Job, Queue } from 'bullmq';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { S3_FILE_DELETED, S3_IMAGE_UPLOADED, S3Service } from '../services/s3.service';
import { IMAGE_SIZES_RECIPE } from './image-sizes';
import {
  PublicImageCleanupDb,
  backfillPublicImages,
  removeUnusedPublicImages,
} from './public-image-backfill';
import { classifyPublicImage } from './public-image-policy';
import { PublicImagesService } from './public-images.service';
import { UnsavedImagesService } from './unsaved-images.service';

export const PUBLIC_IMAGE_QUEUE = 'public-image-sizes';

/** Tope por noche: lo que falte sigue la noche siguiente. */
const NIGHTLY_LIMIT = 2000;
const NIGHTLY_PAUSE_MS = 100;

/** Reacciona a subidas y borrados. Nunca hace fallar la acción de la persona. */
@Injectable()
export class PublicImagesListener {
  private readonly logger = new Logger(PublicImagesListener.name);

  constructor(
    @InjectQueue(PUBLIC_IMAGE_QUEUE) private readonly queue: Queue,
    private readonly images: PublicImagesService,
  ) {}

  @OnEvent(S3_IMAGE_UPLOADED)
  async onUploaded({ key }: { key: string }): Promise<void> {
    const image = classifyPublicImage(key);
    if (!image) return;
    if (!this.images.config.allows(image.store_id)) {
      // Tienda convertida pero apagada: si el archivo se reemplazó en la misma
      // ruta, su copia ya no sirve. Sin ella, el próximo lote la crea de nuevo.
      await this.onDeleted({ key });
      return;
    }
    try {
      await this.queue.add(
        'build',
        { key },
        {
          // Sin `jobId`: BullMQ descartaría la segunda subida en la misma ruta
          // si la primera está en curso o falló, y quedaría la foto vieja.
          attempts: 3,
          backoff: { type: 'exponential', delay: 10_000 },
          removeOnComplete: true,
          removeOnFail: 100,
        },
      );
    } catch (error) {
      this.logger.warn(`No se encoló ${key}: ${(error as Error)?.message}`);
    }
  }

  @OnEvent(S3_FILE_DELETED)
  async onDeleted({ key }: { key: string }): Promise<void> {
    // Aunque la entrega esté apagada: lo borrado no debe seguir público.
    if (!classifyPublicImage(key, { usedByProduct: true })) return;
    try {
      await this.images.remove(key);
    } catch (error) {
      this.logger.warn(`No se quitó la copia pública de ${key}: ${(error as Error)?.message}`);
    }
  }
}

/** De a una imagen: convertir usa procesador y no debe frenar otras tareas. */
@Processor(PUBLIC_IMAGE_QUEUE, { concurrency: 1 })
export class PublicImagesProcessor extends WorkerHost {
  constructor(private readonly images: PublicImagesService) {
    super();
  }

  async process(job: Job<{ key: string }>): Promise<string> {
    // `force`: si la subida reemplazó un archivo en la misma ruta, la copia cambia.
    return (await this.images.generate(job.data.key, { force: true })).status;
  }
}

/**
 * Repaso nocturno de las tiendas encendidas: recoge lo que la cola no alcanzó y
 * las fotos creadas con Vex, que son públicas solo al usarse en un producto.
 * Antes borra las fotos subidas que nadie guardó en 7 días y quita las copias de imágenes que ya nadie usa, de cualquier tienda.
 */
@Injectable()
export class PublicImagesNightlyJob {
  private readonly logger = new Logger(PublicImagesNightlyJob.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
    private readonly images: PublicImagesService,
    private readonly unsaved: UnsavedImagesService,
  ) {}

  /** 2:30 a. m. en Colombia. Como todo `@Cron`, no corre en el rol `api`. */
  @Cron('30 7 * * *', { timeZone: 'UTC' })
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.removeUnsaved();
      await this.removeUnused();
      if (!this.images.config.base_url) return;
      const stores = await this.prisma.stores.findMany({ select: { id: true } });
      const store_ids = stores.map((s) => s.id).filter((id) => this.images.config.allows(id));
      if (store_ids.length === 0) return;
      const report = await backfillPublicImages(
        {
          db: this.prisma as unknown as PublicImageCleanupDb,
          bucket: this.s3.getBucketName(),
          recipe: IMAGE_SIZES_RECIPE,
          generate: (key, options) => this.images.generate(key, options),
          download: (key) => this.s3.downloadFile(key),
        },
        { store_ids, run: true, limit: NIGHTLY_LIMIT, pause_ms: NIGHTLY_PAUSE_MS },
      );
      this.logger.log(
        `Imágenes livianas: ${report.converted} creadas, ${report.already_done} ya estaban, ${report.failed.length} con error`,
      );
    } catch (error) {
      this.logger.error(`Falló el repaso de imágenes: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  /** Corre aunque la entrega esté apagada: la subida inmediata no depende de ella. */
  private async removeUnsaved(): Promise<void> {
    try {
      const { removed } = await this.unsaved.cleanup();
      if (removed > 0) this.logger.log(`Fotos subidas y nunca guardadas, borradas: ${removed}`);
    } catch (error) {
      this.logger.error(`Falló la limpieza de fotos sin guardar: ${(error as Error)?.message}`);
    }
  }

  /** Corre aunque la entrega esté apagada: lo que ya no se usa no sigue público. */
  private async removeUnused(): Promise<void> {
    try {
      const removed = await removeUnusedPublicImages(
        this.prisma as unknown as PublicImageCleanupDb,
        this.s3.getBucketName(),
        (key) => this.images.remove(key),
      );
      if (removed > 0) this.logger.log(`Copias públicas sin uso quitadas: ${removed}`);
    } catch (error) {
      this.logger.error(`Falló la limpieza de copias sin uso: ${(error as Error)?.message}`);
    }
  }
}
