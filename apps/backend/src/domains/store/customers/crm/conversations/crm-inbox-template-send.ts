import { Prisma } from '@prisma/client';
import { S3Service } from '../../../../../common/services/s3.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { signCarouselMedia } from '../../../template-flows/carousel-media';
import { WA_TEMPLATE_LANGUAGES } from '../templates/whatsapp-templates';
import { CrmTemplateDto } from './dto/crm-conversations.dto';
import { cleanTemplateValue, fillInboxTemplate, inboxTemplateBlocker } from './crm-inbox-template-fields';

/** The queue sends within minutes; a week covers retries (same as campaigns). */
const MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * QUI-1337 · Checks a template sent from the inbox BEFORE it is queued: it
 * must be approved and active, in that language, in the connected WhatsApp
 * channel, and carry a value for each variable. Returns `template_variables`
 * as the outbound worker reads it (a plain array when only the body has any).
 */
export async function resolveInboxTemplate(
  prisma: StorePrismaService,
  s3: Pick<S3Service, 'getPresignedUrl'>,
  dto: CrmTemplateDto,
): Promise<Prisma.InputJsonValue> {
  // The same channel `MessagingService` sends through.
  const channel = await prisma.social_channels.findFirst({
    where: { channel_type: 'whatsapp', provider: 'meta_cloud', status: 'connected' },
    select: { id: true },
  });
  if (!channel) {
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_010,
      'WhatsApp no está conectado en esta tienda. Conéctalo de nuevo para enviar plantillas.',
    );
  }
  const row = await prisma.crm_message_templates.findFirst({
    where: {
      social_channel_id: channel.id,
      name: dto.name,
      language: dto.language,
      status: 'APPROVED',
      is_active: true,
    },
    select: { components: true, variable_bindings: true, header_media: true },
  });
  if (!row) {
    const language =
      WA_TEMPLATE_LANGUAGES.find((item) => item.code === dto.language)?.label ?? dto.language;
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_010,
      `La plantilla «${dto.name}» no está aprobada y activa en ${language}. Elige otra de la lista o revisa su estado en Plantillas.`,
    );
  }
  const blocker = inboxTemplateBlocker(row.components, row.header_media);
  if (blocker) {
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_010,
      `La plantilla «${dto.name}» no se puede enviar desde aquí. ${blocker}`,
    );
  }

  const values = new Map<string, string>();
  (dto.variables ?? []).forEach((value, i) => values.set(`body.${i}`, cleanTemplateValue(value)));
  for (const { key, value } of dto.parameters ?? []) values.set(key, cleanTemplateValue(value));
  const { params, missing } = fillInboxTemplate(row.components, row.variable_bindings, values);
  if (missing.length) {
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_011,
      `Completa todos los datos de la plantilla antes de enviarla. Falta: ${missing.join(', ')}.`,
    );
  }
  if ((dto.variables?.length ?? 0) > params.body.length) {
    throw new VendixHttpException(
      ErrorCodes.CRM_INBOX_011,
      'Los datos no corresponden a las variables de la plantilla. Vuelve a elegirla de la lista.',
    );
  }

  const mediaMissing = () =>
    new VendixHttpException(
      ErrorCodes.CRM_INBOX_010,
      `No encontramos el archivo de la plantilla «${dto.name}». Revísala en Plantillas.`,
    );
  let headerMedia: { type: string; url: string; filename?: string } | null = null;
  if (params.header_media) {
    const stored = row.header_media as { s3_key?: string; filename?: string } | null;
    const url = await s3
      .getPresignedUrl(String(stored?.s3_key ?? ''), MEDIA_URL_TTL_SECONDS)
      .catch(() => null);
    if (!url) throw mediaMissing();
    headerMedia = {
      type: params.header_media.type,
      url,
      ...(stored?.filename ? { filename: stored.filename } : {}),
    };
  }
  const cardFiles = params.carousel
    ? await signCarouselMedia(s3, row.header_media, params.carousel, MEDIA_URL_TTL_SECONDS)
    : null;
  if (params.carousel && !cardFiles) throw mediaMissing();

  const extra = {
    ...(headerMedia ? { header_media: headerMedia } : {}),
    ...(params.header_text ? { header_text: params.header_text } : {}),
    ...(params.buttons.length ? { buttons: params.buttons } : {}),
    ...(params.carousel && cardFiles
      ? { carousel: params.carousel.map((card, i) => ({ ...card, header_media: cardFiles[i] })) }
      : {}),
    ...(params.limited_time_offer ? { limited_time_offer: params.limited_time_offer } : {}),
  };
  return Object.keys(extra).length
    ? ({ variables: params.body, ...extra } as Prisma.InputJsonValue)
    : params.body;
}
