import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import type {
  LearningExamInput,
  LearningExamReply,
  LearningExamResult,
  LearningProgress,
  LearningProgressInput,
  LearningRatingSummary,
  LearningRole,
  LearningRouteCard,
  LearningRouteList,
  LearningRouteView,
  LearningSlideView,
} from '../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { LearnerService, type LearningSession } from './learner.service';
import {
  audioState,
  gradeExam,
  readProgress,
  type FrozenContent,
  type FrozenSlide,
  type OutlineItem,
  type ProgressRow,
} from './learning-route-content';
import {
  LearningRouteMediaService,
  NO_RATINGS,
  slideVideoIds,
} from './learning-route-media.service';

/** Sin `content`: la lista no lo necesita y es lo pesado. */
const CARD_SELECT = {
  id: true,
  title: true,
  summary: true,
  thumbnail_url: true,
  industries: true,
  roles: true,
  outline: true,
  has_exam: true,
  duration_seconds: true,
  created_at: true,
} as const;
const PROGRESS_SELECT = {
  slide_key: true,
  position: true,
  seconds: true,
  finished_at: true,
  updated_at: true,
} as const;

/**
 * Lo que una tienda ve de las rutas: siempre la versión publicada, nunca el
 * borrador. El avance es de la persona EN la tienda de la sesión.
 */
@Injectable()
export class LearningRoutesService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly learners: LearnerService,
    private readonly media: LearningRouteMediaService,
  ) {}

  async list(session: LearningSession): Promise<LearningRouteList> {
    const routes = await this.prisma.video_series.findMany({
      where: { kind: 'slides', published_version_id: { not: null } },
      orderBy: [{ sort_order: 'asc' }, { id: 'desc' }],
      select: { id: true, slug: true, published_version: { select: CARD_SELECT } },
    });
    const ids = routes.map((route) => route.id);
    const [ratings, progress] = await Promise.all([
      this.media.ratings(ids),
      this.progressRows(session, ids),
    ]);

    const list: LearningRouteList = { for_you: [], your_industry: [], others: [] };
    for (const { id, slug, published_version: version } of routes) {
      if (!version) continue;
      const card = await this.card(
        { id, slug },
        version,
        ratings.get(id) ?? NO_RATINGS,
        progress.get(id) ?? null,
      );
      list[this.groupOf(session, version)].push(card);
    }
    return list;
  }

  async getOne(session: LearningSession, id: number): Promise<LearningRouteView> {
    const route = await this.prisma.video_series.findFirst({
      where: { id, kind: 'slides', published_version_id: { not: null } },
      select: {
        id: true,
        slug: true,
        published_version: {
          select: { ...CARD_SELECT, version: true, description: true, content: true },
        },
      },
    });
    const version = route?.published_version;
    if (!route || !version) this.notFound();
    const { slides, exam } = version.content as unknown as FrozenContent;
    const [ratings, progress, videos, exam_result] = await Promise.all([
      this.media.ratings([id]),
      this.progressRows(session, [id]),
      this.media.publishedVideos(slides.flatMap(slideVideoIds)),
      this.examResult(session, id),
    ]);
    return {
      ...(await this.card(
        route,
        version,
        ratings.get(id) ?? NO_RATINGS,
        progress.get(id) ?? null,
      )),
      description: version.description ?? '',
      version: version.version,
      slides: await Promise.all(slides.map((slide, index) => this.slide(slide, index, videos))),
      // Sin la respuesta correcta ni la explicación: llegan al contestar.
      exam: exam.enabled
        ? {
            questions: exam.questions.map(({ id: key, question, options }) => ({
              id: key,
              question,
              options,
            })),
          }
        : null,
      exam_result,
    };
  }

  /**
   * Califica con la versión que la persona tiene abierta, aunque ya haya otra. El
   * resultado se guarda al contestar todas; repetir lo reemplaza. No toca el avance.
   */
  async answerExam(
    session: LearningSession,
    routeId: number,
    dto: LearningExamInput,
  ): Promise<LearningExamReply> {
    const version = await this.prisma.learning_route_versions.findFirst({
      where: {
        route_id: routeId,
        version: dto.version,
        has_exam: true,
        route: { kind: 'slides', published_version_id: { not: null } },
      },
      select: { id: true, content: true },
    });
    if (!version) this.notFound();
    const { exam } = version.content as unknown as FrozenContent;
    const answers = gradeExam(exam, dto.answers);
    if (!answers)
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Esa respuesta no es de este examen.',
      );
    if (answers.length < exam.questions.length) return { answers, result: null };

    const learner = await this.learners.ensure(session);
    const key = { route_id: routeId, learner_id: learner.id };
    const data = {
      version_id: version.id,
      correct: answers.filter((answer) => answer.is_correct).length,
      total: answers.length,
      completed_at: new Date(),
    };
    await this.prisma.learning_route_exam_results.upsert({
      where: { route_id_learner_id: key },
      create: { ...key, ...data },
      update: data,
    });
    return {
      answers,
      result: {
        version: dto.version,
        correct: data.correct,
        total: data.total,
        completed_at: data.completed_at.toISOString(),
      },
    };
  }

  async saveProgress(
    session: LearningSession,
    routeId: number,
    dto: LearningProgressInput,
  ): Promise<LearningProgress> {
    const route = await this.prisma.video_series.findFirst({
      where: { id: routeId, kind: 'slides', published_version_id: { not: null } },
      select: { published_version: { select: { outline: true } } },
    });
    if (!route?.published_version) this.notFound();
    const outline = route.published_version.outline as unknown as OutlineItem[];
    const position = await this.positionOf(routeId, outline, dto.slide_key);

    const learner = await this.learners.ensure(session);
    const where = { route_id: routeId, learner_id: learner.id };
    const now = new Date();
    const data = {
      slide_key: dto.slide_key,
      position,
      seconds: dto.seconds,
      updated_at: now,
    };
    const updated = await this.prisma.learning_route_progress.updateMany({ where, data });
    if (!updated.count) {
      const created = await this.prisma.learning_route_progress.createMany({
        data: [{ ...where, ...data }],
        skipDuplicates: true,
      });
      // Otra pestaña la creó en medio.
      if (!created.count)
        await this.prisma.learning_route_progress.updateMany({ where, data });
    }
    // La primera vez que se termina es la que queda.
    if (dto.finished)
      await this.prisma.learning_route_progress.updateMany({
        where: { ...where, finished_at: null },
        data: { finished_at: now },
      });
    const row = await this.prisma.learning_route_progress.findFirst({
      where,
      select: PROGRESS_SELECT,
    });
    return readProgress(outline, row);
  }

  // ---- helpers ----

  /** Una ruta sin industrias sirve para todas; sin roles, no es de nadie en especial. */
  private groupOf(
    session: LearningSession,
    route: { industries: string[]; roles: string[] },
  ): keyof LearningRouteList {
    const mine =
      !route.industries.length ||
      route.industries.some((item) => (session.industries as string[]).includes(item));
    if (!mine) return 'others';
    return route.roles.some((item) => (session.roles as string[]).includes(item))
      ? 'for_you'
      : 'your_industry';
  }

  private async progressRows(
    session: LearningSession,
    routeIds: number[],
  ): Promise<Map<number, ProgressRow>> {
    const learner = routeIds.length ? await this.learners.find(session) : null;
    if (!learner) return new Map();
    const rows = await this.prisma.learning_route_progress.findMany({
      where: { learner_id: learner.id, route_id: { in: routeIds } },
      select: { route_id: true, ...PROGRESS_SELECT },
    });
    return new Map(rows.map((row) => [row.route_id, row]));
  }

  private async examResult(
    session: LearningSession,
    routeId: number,
  ): Promise<LearningExamResult | null> {
    const learner = await this.learners.find(session);
    if (!learner) return null;
    const row = await this.prisma.learning_route_exam_results.findFirst({
      where: { route_id: routeId, learner_id: learner.id },
      select: {
        correct: true,
        total: true,
        completed_at: true,
        version: { select: { version: true } },
      },
    });
    return (
      row && {
        version: row.version.version,
        correct: row.correct,
        total: row.total,
        completed_at: row.completed_at.toISOString(),
      }
    );
  }

  /**
   * Lugar de la diapositiva en la versión publicada. Quien tenía la ruta abierta
   * cuando se publicó otra versión sigue en la anterior: su avance también se guarda.
   */
  private async positionOf(routeId: number, outline: OutlineItem[], key: string): Promise<number> {
    const index = outline.findIndex((item) => item.key === key);
    if (index >= 0) return index + 1;
    const older = await this.prisma.learning_route_versions.findFirst({
      where: { route_id: routeId, outline: { array_contains: [{ key }] } },
      orderBy: { version: 'desc' },
      select: { outline: true },
    });
    const at = ((older?.outline ?? []) as unknown as OutlineItem[]).findIndex(
      (item) => item.key === key,
    );
    if (at < 0)
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Esa diapositiva no es de esta ruta.',
      );
    return at + 1;
  }

  private async card(
    route: { id: number; slug: string },
    version: {
      title: string;
      summary: string | null;
      thumbnail_url: string | null;
      industries: LearningRouteCard['industries'];
      roles: string[];
      outline: unknown;
      has_exam: boolean;
      duration_seconds: number;
      created_at: Date;
    },
    rating: LearningRatingSummary,
    progress: ProgressRow | null,
  ): Promise<LearningRouteCard> {
    const outline = version.outline as OutlineItem[];
    return {
      id: route.id,
      slug: route.slug,
      title: version.title,
      summary: version.summary ?? '',
      thumbnail_url: await this.media.sign(version.thumbnail_url),
      industries: version.industries,
      roles: version.roles as LearningRole[],
      slide_count: outline.length,
      duration_seconds: version.duration_seconds,
      has_exam: version.has_exam,
      published_at: version.created_at.toISOString(),
      rating,
      progress: readProgress(outline, progress),
    };
  }

  private async slide(
    slide: FrozenSlide,
    index: number,
    videos: Awaited<ReturnType<LearningRouteMediaService['publishedVideos']>>,
  ): Promise<LearningSlideView> {
    const voiced = audioState(slide) === 'current';
    const [content, image_url, audio_url] = await Promise.all([
      this.media.contentWithMedia(slide.content, videos),
      this.media.sign(slide.image_key),
      voiced ? this.media.sign(slide.audio_key) : null,
    ]);
    return {
      key: slide.key,
      position: index + 1,
      kind: slide.kind,
      title: slide.title,
      content,
      layout: slide.layout,
      effect: slide.effect,
      advance: slide.advance,
      image_url,
      image_alt: slide.image_alt,
      video: slide.video_id ? (videos.get(slide.video_id) ?? null) : null,
      script: slide.script,
      audio_url,
      audio_seconds: audio_url ? slide.audio_seconds : null,
      duration_seconds: slide.duration_seconds,
    };
  }

  private notFound(): never {
    throw new VendixHttpException(
      ErrorCodes.SYS_NOT_FOUND_001,
      'Esta ruta de aprendizaje ya no está disponible.',
    );
  }
}
