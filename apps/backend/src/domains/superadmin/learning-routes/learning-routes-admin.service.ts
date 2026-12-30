import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { ImageContext } from '../../../common/config/image-presets';
import { S3Service } from '../../../common/services/s3.service';
import {
  LEARNING_CONTENT_VERSION,
  isLearningImageKey,
  learningPublishIssues,
  readLearningContent,
  readLearningExam,
  type LearningAdvance,
  type LearningEffect,
  type LearningExam,
  type LearningLayout,
  type LearningPublishResult,
  type LearningRole,
  type LearningRouteDraft,
  type LearningRouteListItem,
  type LearningRouteVersion,
  type LearningSlideContent,
  type LearningSlideKind,
} from '../../../common/learning-routes/learning-routes.contract';
import { learningScriptHash } from '../../../common/learning-routes/script-hash';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  audioState,
  slideSeconds,
  totalSeconds,
  type FrozenContent,
  type FrozenSlide,
  type OutlineItem,
} from '../../video-library/learning-routes/learning-route-content';
import {
  LearningRouteMediaService,
  NO_RATINGS,
  slideVideoIds,
} from '../../video-library/learning-routes/learning-route-media.service';
import type {
  CreateLearningRouteDto,
  LearningRouteQueryDto,
  PublishLearningRouteDto,
  SaveLearningRouteDto,
} from './dto/learning-route.dto';

export const LEARNING_IMAGES_PATH = 'global/learning-routes/images';
export const LEARNING_AUDIO_PATH = 'global/learning-routes/audio';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const NO_EXAM: LearningExam = { enabled: false, questions: [] };
/** Guardar una ruta de 60 diapositivas son ~120 escrituras cortas. */
const TX = { timeout: 20_000, maxWait: 5_000 } as const;

const LIVE_SLIDES = {
  where: { removed_at: null },
  orderBy: [{ position: 'asc' }, { id: 'asc' }],
} satisfies Prisma.video_series$slidesArgs;
const VERSION_REF = { select: { version: true, created_at: true } } as const;
const DRAFT_INCLUDE = {
  slides: LIVE_SLIDES,
  published_version: VERSION_REF,
} satisfies Prisma.video_seriesInclude;

type DraftRow = Prisma.video_seriesGetPayload<{ include: typeof DRAFT_INCLUDE }>;
type SlideRow = Prisma.learning_route_slidesGetPayload<object>;
type Tx = Prisma.TransactionClient;
/** Lo que se guarda de una diapositiva, sin la voz. */
type SlideFields = Omit<
  FrozenSlide,
  'audio_key' | 'audio_script_hash' | 'audio_seconds' | 'audio_voice' | 'duration_seconds'
>;

const json = (value: unknown) => value as Prisma.InputJsonValue;

/** Lo que entrega quien genera la voz (rutas-ia). */
export interface LearningAudioResult {
  /** Dentro de `LEARNING_AUDIO_PATH`. */
  audio_key: string;
  /** `learningScriptHash` del guion que de verdad se leyó. */
  script_hash: string;
  seconds: number;
  voice: string;
}

/**
 * Rutas de aprendizaje en Súper Admin (QUI-1503). El borrador son las filas de
 * `learning_route_slides`; publicar lo congela en `learning_route_versions`, que es
 * lo único que leen las tiendas.
 */
@Injectable()
export class LearningRoutesAdminService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly media: LearningRouteMediaService,
    private readonly s3: S3Service,
  ) {}

  async findAll(query: LearningRouteQueryDto) {
    const { page = 1, limit = 20, search, status, industry, role } = query;
    const where: Prisma.video_seriesWhereInput = {
      kind: 'slides',
      ...(status && { published_version_id: status === 'published' ? { not: null } : null }),
      ...(industry && { industries: { has: industry } }),
      ...(role && { roles: { has: role } }),
      ...(search && {
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { summary: { contains: search, mode: 'insensitive' } },
        ],
      }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.video_series.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
        include: DRAFT_INCLUDE,
      }),
      this.prisma.video_series.count({ where }),
    ]);
    const [ratings, durations] = await Promise.all([
      this.media.ratings(rows.map((row) => row.id)),
      this.videoDurations(this.prisma, rows.flatMap((row) => row.slides.map(toFields))),
    ]);
    const data = await Promise.all(
      rows.map(async (row): Promise<LearningRouteListItem> => ({
        ...(await this.head(row, durations)),
        slide_count: row.slides.length,
        rating: ratings.get(row.id) ?? NO_RATINGS,
      })),
    );
    return { data, total, page, limit };
  }

  async findOne(id: number): Promise<LearningRouteDraft> {
    const row = await this.prisma.video_series.findFirst({
      where: { id, kind: 'slides' },
      include: DRAFT_INCLUDE,
    });
    if (!row) this.notFound();
    const all = row.slides.map(toFields);
    const [videos, durations] = await Promise.all([
      this.media.publishedVideos(all.flatMap(slideVideoIds)),
      this.videoDurations(this.prisma, all),
    ]);
    return {
      ...(await this.head(row, durations)),
      revision: row.draft_revision,
      description: row.description ?? '',
      thumbnail_key: row.thumbnail_url,
      exam: toExam(row.exam),
      slides: await Promise.all(
        row.slides.map(async (slide) => {
          const fields = toFields(slide);
          const [content, image_url, audio_url] = await Promise.all([
            this.media.contentWithMedia(fields.content, videos),
            this.media.sign(slide.image_key),
            this.media.sign(slide.audio_key),
          ]);
          return {
            ...fields,
            content,
            image_url,
            video: slide.video_id ? (videos.get(slide.video_id) ?? null) : null,
            audio_state: audioState(slide),
            audio_url,
            audio_seconds: slide.audio_seconds,
            audio_voice: slide.audio_voice,
            duration_seconds: slideSeconds({ ...slide, ...fields }, durations),
          };
        }),
      ),
    };
  }

  async create(userId: number, dto: CreateLearningRouteDto): Promise<LearningRouteDraft> {
    const { id } = await this.prisma.video_series.create({
      data: {
        kind: 'slides',
        title: dto.title.trim(),
        slug: newSlug(dto.title),
        exam: json(NO_EXAM),
        created_by_id: userId,
      },
      select: { id: true },
    });
    return this.findOne(id);
  }

  /**
   * Guarda el borrador completo: el orden del arreglo es el de la ruta y lo que no
   * viene se quita. Nunca toca la voz, que se compara por su huella al leer.
   */
  async saveDraft(id: number, dto: SaveLearningRouteDto): Promise<LearningRouteDraft> {
    const slides = dto.slides.map((slide, index): SlideFields => {
      const read = readLearningContent(slide.content);
      if (!read.ok) this.invalid(`Diapositiva ${index + 1}: ${read.message}`);
      return {
        key: slide.key.toLowerCase(),
        kind: slide.kind,
        title: slide.title,
        content: read.content,
        layout: slide.layout,
        effect: slide.effect,
        advance: slide.advance,
        image_key: this.imageKey(slide.image_key),
        image_alt: slide.image_alt,
        // Un video escondido en una diapositiva de texto no dejaría borrarlo de la biblioteca.
        video_id: slide.kind === 'video' ? (slide.video_id ?? null) : null,
        script: slide.script,
      };
    });
    const exam = readLearningExam(dto.exam);
    if (!exam.ok) this.invalid(exam.message);
    const thumbnail_url = this.imageKey(dto.thumbnail_key);
    const copies = new Map(
      dto.slides.flatMap((slide) =>
        slide.copy_audio_from
          ? [[slide.key.toLowerCase(), slide.copy_audio_from.toLowerCase()] as const]
          : [],
      ),
    );

    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockDraft(tx, id, dto.revision, {
        title: dto.title.trim(),
        summary: dto.summary,
        description: dto.description,
        thumbnail_url,
        industries: dto.industries,
        roles: dto.roles,
        exam: json(exam.exam),
      });
      await this.assertVideosExist(tx, slides);
      await this.writeSlides(tx, id, slides, (key, rows) => {
        // La original puede ser otra copia que tampoco se ha guardado.
        let from = copies.get(key);
        for (let hops = copies.size; from && !rows.has(from) && hops > 0; hops -= 1)
          from = copies.get(from);
        const source = rows.get(from ?? '');
        return source ? audioOf(source) : null;
      });
    }, TX);
    return this.findOne(id);
  }

  async duplicate(userId: number, id: number): Promise<LearningRouteDraft> {
    const source = await this.prisma.video_series.findFirst({
      where: { id, kind: 'slides' },
      include: { slides: LIVE_SLIDES },
    });
    if (!source) this.notFound();
    const title = `Copia de ${source.title}`.slice(0, 160);
    const copy: { id: number } = await this.prisma.$transaction(async (tx: Tx) => {
      const route = await tx.video_series.create({
        data: {
          kind: 'slides',
          title,
          slug: newSlug(title),
          summary: source.summary,
          description: source.description,
          thumbnail_url: source.thumbnail_url,
          industries: source.industries,
          roles: source.roles,
          exam: json(toExam(source.exam)),
          created_by_id: userId,
        },
        select: { id: true },
      });
      await tx.learning_route_slides.createMany({
        data: source.slides.map((slide, index) => ({
          ...toRow({ ...toFields(slide), key: randomUUID() }, index),
          ...audioOf(slide),
          route_id: route.id,
        })),
      });
      return route;
    }, TX);
    return this.findOne(copy.id);
  }

  /** Congela el borrador que la persona está viendo. Editar después no cambia lo publicado. */
  async publish(
    userId: number,
    id: number,
    dto: PublishLearningRouteDto,
  ): Promise<LearningPublishResult> {
    const silenced: string[] = await this.prisma.$transaction(async (tx: Tx) => {
      const row = await this.lockCurrent(tx, id, dto.revision);
      const exam = toExam(row.exam);
      const fields = row.slides.map(toFields);
      const videos = await tx.videos.findMany({
        where: { id: { in: fields.flatMap(slideVideoIds) }, status: 'PUBLISHED' },
        select: { id: true, duration_seconds: true },
      });
      const durations = new Map(videos.map((video) => [video.id, video.duration_seconds]));
      const issues = learningPublishIssues(
        { title: row.title, slides: fields, exam },
        new Set(durations.keys()),
      );
      if (issues.length)
        throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, issues[0].message, {
          issues,
        });

      // Una voz que ya no dice lo mismo que el guion no se publica.
      const muted: string[] = [];
      const slides = row.slides.map((slide, index): FrozenSlide => {
        const state = audioState(slide);
        if (state === 'outdated') muted.push(slide.key);
        const frozen = {
          ...fields[index],
          ...(state === 'current' ? audioOf(slide) : NO_AUDIO),
        };
        return {
          ...frozen,
          duration_seconds: slideSeconds(frozen, durations),
        };
      });
      const outline: OutlineItem[] = slides.map((slide) => ({
        key: slide.key,
        title: slide.title,
        seconds: slide.duration_seconds,
      }));
      const last = await tx.learning_route_versions.findFirst({
        where: { route_id: id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const version = await tx.learning_route_versions.create({
        data: {
          route_id: id,
          version: (last?.version ?? 0) + 1,
          title: row.title,
          summary: row.summary,
          description: row.description,
          thumbnail_url: row.thumbnail_url ?? firstImage(slides),
          industries: row.industries,
          roles: row.roles,
          content_version: LEARNING_CONTENT_VERSION,
          content: json({ slides, exam } satisfies FrozenContent),
          outline: json(outline),
          has_exam: exam.enabled,
          duration_seconds: totalSeconds(outline),
          note: dto.note?.trim() || null,
          created_by_id: userId,
        },
        select: { id: true },
      });
      await tx.video_series.update({
        where: { id },
        data: { published_version_id: version.id, has_unpublished_changes: false },
      });
      return muted;
    }, TX);
    return { route: await this.findOne(id), silenced_slides: silenced };
  }

  /** Las tiendas dejan de verla; borrador, historial y avances se conservan. */
  async unpublish(id: number): Promise<LearningRouteDraft> {
    const { count } = await this.prisma.video_series.updateMany({
      where: { id, kind: 'slides' },
      data: {
        published_version_id: null,
        has_unpublished_changes: false,
        updated_at: new Date(),
      },
    });
    if (!count) this.notFound();
    return this.findOne(id);
  }

  async versions(id: number): Promise<LearningRouteVersion[]> {
    const route = await this.prisma.video_series.findFirst({
      where: { id, kind: 'slides' },
      select: {
        published_version_id: true,
        versions: {
          orderBy: { version: 'desc' },
          select: {
            id: true,
            version: true,
            title: true,
            outline: true,
            duration_seconds: true,
            note: true,
            created_at: true,
            created_by: { select: { first_name: true, last_name: true } },
          },
        },
      },
    });
    if (!route) this.notFound();
    return route.versions.map((row) => ({
      version: row.version,
      title: row.title,
      slide_count: (row.outline as unknown as OutlineItem[]).length,
      duration_seconds: row.duration_seconds,
      note: row.note,
      created_by: row.created_by
        ? `${row.created_by.first_name} ${row.created_by.last_name}`.trim()
        : null,
      created_at: row.created_at.toISOString(),
      is_current: row.id === route.published_version_id,
    }));
  }

  /** Trae una versión al borrador. Lo publicado no cambia hasta volver a publicar. */
  async restore(id: number, version: number, revision: number): Promise<LearningRouteDraft> {
    const frozen = await this.prisma.learning_route_versions.findFirst({
      where: { route_id: id, version, route: { kind: 'slides' } },
    });
    if (!frozen) this.notFound('No se encontró esa versión.');
    const { slides, exam } = frozen.content as unknown as FrozenContent;
    await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockDraft(tx, id, revision, {
        title: frozen.title,
        summary: frozen.summary,
        description: frozen.description,
        thumbnail_url: frozen.thumbnail_url,
        industries: frozen.industries,
        roles: frozen.roles,
        exam: json(exam),
      });
      // Un video borrado de la biblioteca deja la diapositiva por completar.
      const found = await this.videoDurations(tx, slides);
      const byKey = new Map(slides.map((slide) => [slide.key, slide]));
      await this.writeSlides(
        tx,
        id,
        slides.map((slide) => ({
          ...slide,
          video_id: slide.video_id && found.has(slide.video_id) ? slide.video_id : null,
          content: {
            ...slide.content,
            blocks: slide.content.blocks.filter(
              (block) => block.type !== 'video' || found.has(block.video_id),
            ),
          },
        })),
        (key) => {
          // Publicada sin voz: si el borrador ya tiene una, se conserva.
          const slide = byKey.get(key);
          return slide?.audio_key ? audioOf(slide) : null;
        },
        true,
      );
    }, TX);
    return this.findOne(id);
  }

  /**
   * Guarda la voz recién generada. No cambia la revisión, para no chocar con quien
   * edita: si el guion cambió mientras tanto, se lee como «desactualizada». Una voz
   * atrasada no reemplaza a la que ya dice el guion de hoy.
   */
  async attachAudio(id: number, slideKey: string, audio: LearningAudioResult): Promise<void> {
    if (!audio.audio_key.startsWith(`${LEARNING_AUDIO_PATH}/`) || audio.audio_key.includes('..'))
      this.invalid('La voz no está en la carpeta de las rutas.');
    await this.prisma.$transaction(async (tx: Tx) => {
      // Mismo orden que guardar y publicar: primero la ruta, después la diapositiva.
      const route = await tx.video_series.updateMany({
        where: { id, kind: 'slides' },
        data: { updated_at: new Date() },
      });
      const slide = await tx.learning_route_slides.findFirst({
        where: { route_id: id, key: slideKey },
      });
      if (!route.count || !slide) this.notFound('No se encontró esa diapositiva.');
      if (audioState(slide) === 'current' && audio.script_hash !== learningScriptHash(slide.script))
        return;
      await tx.learning_route_slides.update({
        where: { id: slide.id },
        data: {
          audio_key: audio.audio_key,
          audio_script_hash: audio.script_hash,
          audio_seconds: Math.max(1, Math.round(audio.seconds)),
          audio_voice: audio.voice,
          updated_at: new Date(),
        },
      });
      await this.markChanged(tx, id);
    }, TX);
  }

  /**
   * Pone la imagen recién creada, solo si la diapositiva sigue con la que tenía al
   * pedirla. Como la voz, no cambia la revisión.
   */
  async attachImage(
    id: number,
    slideKey: string,
    imageKey: string,
    previousKey: string | null,
  ): Promise<void> {
    if (!isLearningImageKey(imageKey)) this.invalid('Una imagen no es de Vendix.');
    await this.prisma.$transaction(async (tx: Tx) => {
      await tx.video_series.updateMany({
        where: { id, kind: 'slides' },
        data: { updated_at: new Date() },
      });
      const { count } = await tx.learning_route_slides.updateMany({
        where: { route_id: id, key: slideKey, image_key: previousKey },
        data: { image_key: imageKey, updated_at: new Date() },
      });
      if (count) await this.markChanged(tx, id);
    }, TX);
  }

  async uploadImage(file: Express.Multer.File | undefined) {
    if (!file) throw new VendixHttpException(ErrorCodes.MEDIA_FILE_REQUIRED_001);
    if (!IMAGE_TYPES.includes(file.mimetype))
      throw new VendixHttpException(ErrorCodes.MEDIA_FILE_TYPE_001);
    const { key } = await this.s3.uploadImage(file.buffer, `${LEARNING_IMAGES_PATH}/${randomUUID()}.webp`, {
      context: ImageContext.HELP_CENTER,
    });
    return { key, url: await this.media.sign(key) };
  }

  // ---- helpers ----

  private async head(
    row: DraftRow,
    durations: ReadonlyMap<number, number>,
  ): Promise<Omit<LearningRouteListItem, 'slide_count' | 'rating'>> {
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      summary: row.summary ?? '',
      thumbnail_url: await this.media.sign(row.thumbnail_url ?? firstImage(row.slides)),
      status: row.published_version ? 'published' : 'draft',
      has_unpublished_changes: row.has_unpublished_changes,
      published_version: row.published_version?.version ?? null,
      published_at: row.published_version?.created_at.toISOString() ?? null,
      industries: row.industries,
      roles: row.roles as LearningRole[],
      duration_seconds: row.slides.reduce(
        (sum, slide) => sum + slideSeconds({ ...slide, ...toFields(slide) }, durations),
        0,
      ),
      updated_at: row.updated_at.toISOString(),
    };
  }

  /** Bloquea la ruta y sube la revisión solo si nadie guardó antes. */
  private async lockDraft(
    tx: Tx,
    id: number,
    revision: number,
    data: Prisma.video_seriesUpdateManyMutationInput,
  ): Promise<void> {
    const { count } = await tx.video_series.updateMany({
      where: { id, kind: 'slides', draft_revision: revision },
      data: { ...data, draft_revision: { increment: 1 }, updated_at: new Date() },
    });
    if (!count) await this.conflictOrMissing(tx, id);
    await this.markChanged(tx, id);
  }

  private async lockCurrent(tx: Tx, id: number, revision: number): Promise<DraftRow> {
    const { count } = await tx.video_series.updateMany({
      where: { id, kind: 'slides', draft_revision: revision },
      data: { updated_at: new Date() },
    });
    if (!count) await this.conflictOrMissing(tx, id);
    return tx.video_series.findUniqueOrThrow({ where: { id }, include: DRAFT_INCLUDE });
  }

  private async markChanged(tx: Tx, id: number): Promise<void> {
    await tx.video_series.updateMany({
      where: { id, published_version_id: { not: null } },
      data: { has_unpublished_changes: true },
    });
  }

  /**
   * Deja en el borrador exactamente estas diapositivas. Las que salen no se borran:
   * si vuelven (deshacer, restaurar) recuperan la voz ya pagada.
   */
  private async writeSlides(
    tx: Tx,
    routeId: number,
    slides: SlideFields[],
    audioFor: (key: string, rows: Map<string, SlideRow>) => Audio | null,
    replaceAudio = false,
  ): Promise<void> {
    const rows = new Map(
      (await tx.learning_route_slides.findMany({ where: { route_id: routeId } })).map((row) => [
        row.key,
        row,
      ]),
    );
    const now = new Date();
    const added: Prisma.learning_route_slidesCreateManyInput[] = [];
    for (const [index, slide] of slides.entries()) {
      const row = rows.get(slide.key);
      const data = toRow(slide, index);
      if (!row) {
        added.push({ ...data, ...audioFor(slide.key, rows), route_id: routeId });
        continue;
      }
      await tx.learning_route_slides.update({
        where: { id: row.id },
        data: {
          ...data,
          ...(replaceAudio && audioFor(slide.key, rows)),
          removed_at: null,
          updated_at: now,
        },
      });
    }
    if (added.length) await tx.learning_route_slides.createMany({ data: added });
    await tx.learning_route_slides.updateMany({
      where: {
        route_id: routeId,
        removed_at: null,
        key: { notIn: slides.map((slide) => slide.key) },
      },
      // Sin video: una diapositiva quitada no debe impedir borrarlo de la biblioteca.
      data: { removed_at: now, video_id: null, updated_at: now },
    });
  }

  /** Los videos que siguen en la biblioteca, publicados o no, con lo que duran. */
  private async videoDurations(
    db: Pick<Tx, 'videos'>,
    slides: Pick<SlideFields, 'video_id' | 'content'>[],
  ): Promise<Map<number, number>> {
    const ids = [...new Set(slides.flatMap(slideVideoIds))];
    if (!ids.length) return new Map();
    const rows = await db.videos.findMany({
      where: { id: { in: ids } },
      select: { id: true, duration_seconds: true },
    });
    return new Map(rows.map((row) => [row.id, row.duration_seconds]));
  }

  private async assertVideosExist(tx: Tx, slides: SlideFields[]): Promise<void> {
    const found = await this.videoDurations(tx, slides);
    const index = slides.findIndex((slide) => slideVideoIds(slide).some((id) => !found.has(id)));
    if (index >= 0)
      throw new VendixHttpException(
        ErrorCodes.VIDEO_NOT_FOUND,
        `Diapositiva ${index + 1}: ese video ya no existe en la biblioteca.`,
      );
  }

  private imageKey(key: string | null | undefined): string | null {
    if (!key) return null;
    if (!isLearningImageKey(key)) this.invalid('Una imagen no es de Vendix.');
    return key;
  }

  private async conflictOrMissing(tx: Tx, id: number): Promise<never> {
    const route = await tx.video_series.findFirst({
      where: { id, kind: 'slides' },
      select: { id: true },
    });
    if (!route) this.notFound();
    throw new VendixHttpException(
      ErrorCodes.SYS_CONFLICT_001,
      'Alguien más guardó cambios en esta ruta. Ábrela de nuevo para verlos.',
    );
  }

  private notFound(message = 'No se encontró la ruta de aprendizaje.'): never {
    throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001, message);
  }

  private invalid(message: string): never {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, message);
  }
}

type Audio = Pick<
  FrozenSlide,
  'audio_key' | 'audio_script_hash' | 'audio_seconds' | 'audio_voice'
>;
const NO_AUDIO: Audio = {
  audio_key: null,
  audio_script_hash: null,
  audio_seconds: null,
  audio_voice: null,
};

function audioOf(slide: Audio): Audio {
  const { audio_key, audio_script_hash, audio_seconds, audio_voice } = slide;
  return { audio_key, audio_script_hash, audio_seconds, audio_voice };
}

/** Las columnas de texto solo se escriben desde este servicio, ya validadas. */
function toFields(row: Omit<SlideRow, 'id'>): SlideFields {
  return {
    key: row.key,
    kind: row.kind as LearningSlideKind,
    title: row.title,
    content: row.content as unknown as LearningSlideContent,
    layout: row.layout as LearningLayout,
    effect: row.effect as LearningEffect,
    advance: row.advance as LearningAdvance,
    image_key: row.image_key,
    image_alt: row.alt_text,
    video_id: row.video_id,
    script: row.script,
  };
}

function toRow(slide: SlideFields, index: number) {
  return {
    key: slide.key,
    position: index + 1,
    kind: slide.kind,
    title: slide.title,
    content_version: slide.content.version,
    content: json(slide.content),
    layout: slide.layout,
    effect: slide.effect,
    advance: slide.advance,
    image_key: slide.image_key,
    alt_text: slide.image_alt,
    video_id: slide.video_id,
    script: slide.script,
  };
}

function toExam(raw: Prisma.JsonValue | null): LearningExam {
  return raw ? (raw as unknown as LearningExam) : NO_EXAM;
}

function firstImage(slides: { image_key: string | null }[]): string | null {
  return slides.find((slide) => slide.image_key)?.image_key ?? null;
}

/** El sufijo al azar evita choques con otra ruta o serie del mismo nombre. */
function newSlug(title: string): string {
  const base = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
  return `${base || 'ruta'}-${randomUUID().slice(0, 8)}`;
}
