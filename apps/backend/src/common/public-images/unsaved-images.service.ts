import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { S3_IMAGE_UNSAVED, S3Service } from '../services/s3.service';
import { classifyPublicImage } from './public-image-policy';

/** Decisión de Rafael (plan S4): una foto subida y no guardada dura 7 días. */
export const UNSAVED_IMAGE_DAYS = 7;
/** Tope por noche: lo que falte sigue la noche siguiente. */
const NIGHTLY_LIMIT = 500;

/**
 * Todos los sitios donde puede quedar guardada una foto, como `tabla.columna`.
 * Primero los habituales: casi todas se encuentran ahí y no se lee el resto.
 *
 * Una columna que falte aquí puede costar una foto en uso. La prueba compara
 * esta lista con `schema.prisma` y falla si aparece una columna de imagen nueva.
 */
export const IMAGE_REFERENCE_COLUMNS = [
  'product_images.image_url',
  'categories.image_url',
  'brands.logo_url',
  'store_settings.settings',
  'stores.logo_url',
  'organizations.logo_url',
  'organization_settings.settings',
  'domain_settings.config',
  // Copias y contenidos que también podrían citar la foto.
  'lodging_unit_types.images',
  'users.avatar_url',
  'service_providers.avatar_url',
  'shipping_methods.logo_url',
  'shipping_methods.custom_config',
  'system_payment_methods.logo_url',
  'store_payment_methods.custom_config',
  'bank_accounts.image_s3_key',
  'loyalty_programs.logo_s3_key',
  'payment_links.image_url',
  'marketing_ad_creatives.image_url',
  'marketing_ad_creatives.thumb_url',
  'marketing_ad_creatives.generation_metadata',
  'marketing_ad_creative_images.image_url',
  'help_articles.cover_image_url',
  'help_articles.content',
  'videos.thumbnail_url',
  'video_series.thumbnail_url',
  'learning_route_slides.image_key',
  'learning_route_slides.content',
  'learning_route_versions.thumbnail_url',
  'learning_route_versions.content',
  'learning_route_media.s3_key',
  'learning_route_media_requests.base_image_key',
  'support_attachments.thumbnail_url',
  'support_attachments.thumbnail_key',
  'store_app_media.thumb_key',
  'store_app_media.s3_key',
  'store_apps.config',
  'crm_landing_pages.content_json',
  'crm_landing_pages.published_json',
  'crm_message_templates.header_media',
  'crm_message_templates.components',
  'email_templates.design_json',
  'email_templates.body_html',
  'print_templates.definition',
  'store_print_format_configs.overrides',
  'document_templates.draft_body',
  'document_template_versions.body',
  'invoice_profile_versions.config',
  'quotation_profile_versions.config',
  'organization_onboarding_state.step_data',
  'organization_onboarding_state.organization_data_draft',
  'organization_onboarding_state.store_data_draft',
  'organization_onboarding_state.app_config_draft',
  'platform_settings.value',
  'default_templates.template_data',
  'user_settings.config',
  'products.description',
  'order_items.variant_image_url',
  'sales_order_items.variant_image_url',
] as const;

/**
 * Formas en que puede estar escrita una ruta: tal cual, como la codifica un
 * navegador y como la firma AWS, que además codifica `( ) & , ' ! *`.
 */
function writtenForms(key: string): string[] {
  const signed = key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');
  return [...new Set([key, encodeURI(key), signed])];
}

/**
 * Las fotos se suben apenas se eligen. Si la persona sale sin guardar, el
 * archivo queda suelto: aquí se anota y, a los 7 días, se borra si nadie lo usa.
 *
 * Solo toca fotos anotadas al subirse: nunca busca archivos viejos en S3.
 */
@Injectable()
export class UnsavedImagesService {
  private readonly logger = new Logger(UnsavedImagesService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
    private readonly config: ConfigService,
  ) {}

  /** Nunca hace fallar la subida: sin anotación, la foto simplemente se queda. */
  @OnEvent(S3_IMAGE_UNSAVED)
  async onUnsaved({ key }: { key: string }): Promise<void> {
    if (!classifyPublicImage(key)) return;
    try {
      await this.prisma.unsaved_image_uploads.upsert({
        where: { source_key: key },
        create: { source_key: key },
        update: { created_at: new Date() },
      });
    } catch (error) {
      this.logger.warn(`No se anotó la foto ${key}: ${(error as Error)?.message}`);
    }
  }

  /**
   * Revisa las anotadas hace más de 7 días. Las usadas salen de la lista; las
   * demás se borran con su miniatura, su original y su copia pública.
   */
  async cleanup(now = Date.now()): Promise<{ kept: number; removed: number }> {
    if (this.config.get<string>('UNSAVED_IMAGES_CLEANUP') === 'off') {
      return { kept: 0, removed: 0 };
    }
    const cutoff = new Date(now - UNSAVED_IMAGE_DAYS * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.unsaved_image_uploads.findMany({
      where: { created_at: { lt: cutoff } },
      select: { source_key: true },
      orderBy: { created_at: 'asc' },
      take: NIGHTLY_LIMIT,
    });
    const keys = rows.map((row) => row.source_key);
    if (keys.length === 0) return { kept: 0, removed: 0 };

    // Si alguna consulta falla, no se borra nada.
    const unused = await this.findUnused(keys);
    const done = keys.filter((key) => !unused.has(key));
    const kept = done.length;
    const failed: string[] = [];
    for (const key of unused) {
      try {
        // Primero la miniatura: si falla, la fila sigue y se reintenta completo.
        await this.s3.deleteFile(key.replace(/[^/]+$/, 'thumb_$&'));
        await this.s3.deleteFile(key);
        done.push(key);
      } catch (error) {
        this.logger.warn(`No se borró la foto sin usar ${key}: ${(error as Error)?.message}`);
        failed.push(key);
      }
    }
    await this.prisma.unsaved_image_uploads.deleteMany({ where: { source_key: { in: done } } });
    if (failed.length > 0) {
      // Al final de la fila: si S3 las niega siempre, no ocupan el cupo de las demás.
      await this.prisma.unsaved_image_uploads.updateMany({
        where: { source_key: { in: failed } },
        data: { created_at: new Date(cutoff.getTime() - 1) },
      });
    }
    return { kept, removed: done.length - kept };
  }

  private async findUnused(keys: string[]): Promise<Set<string>> {
    const unused = new Set(keys);
    for (const reference of IMAGE_REFERENCE_COLUMNS) {
      if (unused.size === 0) break;
      const [table, column] = reference.split('.');
      const texts = [...unused].flatMap((key) => writtenForms(key).map((text) => ({ key, text })));
      const found = await this.prisma.$queryRaw<{ position: number }[]>(Prisma.sql`
        SELECT k.position::int AS position
        FROM unnest(${texts.map(({ text }) => text)}::text[]) WITH ORDINALITY AS k(text, position)
        WHERE EXISTS (
          SELECT 1 FROM ${Prisma.raw(`"${table}"`)} t
          WHERE strpos(t.${Prisma.raw(`"${column}"`)}::text, k.text) > 0
        )`);
      found.forEach(({ position }) => unused.delete(texts[position - 1].key));
    }
    return unused;
  }
}
