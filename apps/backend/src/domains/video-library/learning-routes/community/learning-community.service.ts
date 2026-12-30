import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  LEARNING_LIMITS,
  type LearningComment,
  type LearningCommunity,
  type LearningQuestion,
  type LearningRatingSummary,
} from '../../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformNotificationsService } from '../../../superadmin/platform-notifications/platform-notifications.service';
import type { OutlineItem } from '../learning-route-content';
import { LearningRouteMediaService, NO_RATINGS } from '../learning-route-media.service';
import { LearnerService, type Learner, type LearningSession } from '../learner.service';
import { excerpt, readCommunityText, type CommunityAuthor } from './community-text';
import type { LearningQuestionDto } from './dto/learning-community.dto';

const COMMENTS_PAGE = 20;
const PENDING_MAX = 20;
/** Pantalla de Súper Admin a la que lleva el aviso de una pregunta. */
export const LEARNING_INBOX_PATH = '/super-admin/learning-routes/questions';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Cuántos puede escribir una persona en una tienda, en todas las rutas. */
export const COMMUNITY_RATE = {
  comments: { burst: 5, day: 20 },
  questions: { burst: 3, day: 10 },
} as const;
const BURST_MS = 10 * MINUTE;

const COMMENT_SELECT = {
  public_id: true,
  learner_id: true,
  body: true,
  created_at: true,
  learner: { select: { alias: true } },
} as const;
const QUESTION_SELECT = {
  public_id: true,
  learner_id: true,
  slide_key: true,
  slide_title: true,
  body: true,
  answer: true,
  created_at: true,
  answered_at: true,
  learner: { select: { alias: true } },
} as const;
const NEWEST = [{ created_at: 'desc' }, { id: 'desc' }] as const;

type CommentRow = Prisma.learning_route_commentsGetPayload<{ select: typeof COMMENT_SELECT }>;
type QuestionRow = Prisma.learning_route_questionsGetPayload<{ select: typeof QUESTION_SELECT }>;
type Tx = Prisma.TransactionClient;

/**
 * Estrellas, comentarios y preguntas de una ruta, compartidos entre todas las tiendas.
 * De otra persona solo sale su alias: ningún `select` de aquí lee nombre, usuario ni
 * tienda ajenos, y `learner_id` se usa para saber qué es mío, nunca se devuelve. El nombre
 * y la tienda propios se leen solo para no dejarlos publicar.
 */
@Injectable()
export class LearningCommunityService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly learners: LearnerService,
    private readonly media: LearningRouteMediaService,
    private readonly platform: PlatformNotificationsService,
  ) {}

  /** Con `cursor` solo se piden más comentarios: las preguntas ya llegaron con la primera. */
  async view(
    session: LearningSession,
    routeId: number,
    cursor?: string,
  ): Promise<LearningCommunity> {
    await this.publishedRoute(routeId);
    // El formulario dice con qué alias va a aparecer, así que ya debe tener uno.
    const me = await this.learners.ensure(session);
    const [rating, mine, page, pending, answered] = await Promise.all([
      this.rating(routeId),
      this.prisma.learning_route_ratings.findFirst({
        where: { route_id: routeId, learner_id: me.id },
        select: { stars: true },
      }),
      this.comments(routeId, me, cursor),
      cursor
        ? []
        : this.prisma.learning_route_questions.findMany({
            where: { route_id: routeId, learner_id: me.id, status: 'pending' },
            orderBy: [...NEWEST],
            take: PENDING_MAX,
            select: QUESTION_SELECT,
          }),
      // Sin tope: lo respondido lo ven siempre todos, y cada una la respondió una persona.
      cursor
        ? []
        : this.prisma.learning_route_questions.findMany({
            where: { route_id: routeId, status: 'answered' },
            orderBy: [{ answered_at: 'desc' }, { id: 'desc' }],
            select: QUESTION_SELECT,
          }),
    ]);
    return {
      me: { alias: me.alias },
      my_stars: mine?.stars ?? null,
      rating,
      ...page,
      questions: [...pending, ...answered].map((row) => this.toQuestion(row, me)),
    };
  }

  /** Una por persona, tienda y ruta: volver a calificar cambia la que hay. */
  async rate(
    session: LearningSession,
    routeId: number,
    stars: number,
  ): Promise<LearningRatingSummary> {
    await this.publishedRoute(routeId);
    const me = await this.learners.ensure(session);
    const key = { route_id: routeId, learner_id: me.id };
    await this.prisma.learning_route_ratings.upsert({
      where: { route_id_learner_id: key },
      create: { ...key, stars },
      update: { stars, updated_at: new Date() },
    });
    return this.rating(routeId);
  }

  async comment(session: LearningSession, routeId: number, raw: string): Promise<LearningComment> {
    await this.publishedRoute(routeId);
    const body = readCommunityText(
      raw,
      LEARNING_LIMITS.comment,
      await this.authorOf(session),
    );
    const me = await this.learners.ensure(session);
    const row: CommentRow = await this.prisma.$transaction(async (tx: Tx) => {
      const recent = await this.recent(tx, 'comments', me);
      if (recent.some((item) => item.route_id === routeId && item.body === body && item.status !== 'deleted'))
        this.refuse('Ya habías publicado ese comentario.');
      return tx.learning_route_comments.create({
        data: { route_id: routeId, learner_id: me.id, body, created_at: new Date() },
        select: COMMENT_SELECT,
      });
    });
    const mine = await this.prisma.learning_route_ratings.findFirst({
      where: { route_id: routeId, learner_id: me.id },
      select: { stars: true },
    });
    return this.toComment(row, me, mine?.stars ?? null);
  }

  /** Solo el suyo. Uno ajeno responde igual que uno que no existe. */
  async removeComment(session: LearningSession, routeId: number, publicId: string): Promise<void> {
    const me = await this.learners.find(session);
    const { count } = me
      ? await this.prisma.learning_route_comments.updateMany({
          where: {
            public_id: publicId,
            route_id: routeId,
            learner_id: me.id,
            status: { not: 'deleted' },
          },
          data: { status: 'deleted', updated_at: new Date() },
        })
      : { count: 0 };
    if (!count)
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001, 'Ese comentario ya no está.');
  }

  /** Nadie más la ve hasta que Vendix la responde. */
  async ask(
    session: LearningSession,
    routeId: number,
    dto: LearningQuestionDto,
  ): Promise<LearningQuestion> {
    const route = await this.publishedRoute(routeId);
    const body = readCommunityText(
      dto.body,
      LEARNING_LIMITS.question,
      await this.authorOf(session),
    );
    const slideTitle = dto.slide_key
      ? await this.slideTitle(routeId, route.outline, dto.slide_key)
      : null;
    const me = await this.learners.ensure(session);
    const row: QuestionRow = await this.prisma.$transaction(async (tx: Tx) => {
      const recent = await this.recent(tx, 'questions', me);
      const same = recent.find((item) => item.route_id === routeId && item.body === body);
      if (same)
        this.refuse(
          same.status === 'pending'
            ? 'Ya enviaste esa pregunta. Te avisamos cuando esté respondida.'
            : 'Ya habías enviado esa pregunta.',
        );
      return tx.learning_route_questions.create({
        data: {
          route_id: routeId,
          learner_id: me.id,
          slide_key: dto.slide_key ?? null,
          slide_title: slideTitle,
          body,
          industries: session.industries,
          roles: session.roles,
          created_at: new Date(),
        },
        select: QUESTION_SELECT,
      });
    });
    // Nunca lanza. Nombre y tienda solo se ven al abrir la bandeja.
    await this.platform.notifyPlatform({
      type: 'learning_question_new',
      title: 'Nueva pregunta en una ruta',
      body: `${me.alias} en «${route.title}»: ${excerpt(body)}`,
      data: {
        route: `${LEARNING_INBOX_PATH}?pregunta=${row.public_id}`,
        question_id: row.public_id,
      },
    });
    return this.toQuestion(row, me);
  }

  // ---- helpers ----

  private async comments(
    routeId: number,
    me: Learner,
    cursor?: string,
  ): Promise<Pick<LearningCommunity, 'comments' | 'next_cursor'>> {
    // El cursor es el último que se vio; si lo borraron mientras tanto, sigue sirviendo.
    const last = cursor
      ? await this.prisma.learning_route_comments.findFirst({
          where: { public_id: cursor, route_id: routeId },
          select: { id: true, created_at: true },
        })
      : null;
    if (cursor && !last) return { comments: [], next_cursor: null };
    const rows = await this.prisma.learning_route_comments.findMany({
      where: {
        route_id: routeId,
        status: 'visible',
        ...(last && {
          OR: [
            { created_at: { lt: last.created_at } },
            { created_at: last.created_at, id: { lt: last.id } },
          ],
        }),
      },
      orderBy: [...NEWEST],
      take: COMMENTS_PAGE + 1,
      select: COMMENT_SELECT,
    });
    const page = rows.slice(0, COMMENTS_PAGE);
    const ratings = await this.prisma.learning_route_ratings.findMany({
      where: { route_id: routeId, learner_id: { in: page.map((row) => row.learner_id) } },
      select: { learner_id: true, stars: true },
    });
    const stars = new Map(ratings.map((row) => [row.learner_id, row.stars]));
    return {
      comments: page.map((row) => this.toComment(row, me, stars.get(row.learner_id) ?? null)),
      next_cursor: rows.length > page.length ? page[page.length - 1].public_id : null,
    };
  }

  private toComment(row: CommentRow, me: Learner, stars: number | null): LearningComment {
    return {
      id: row.public_id,
      author: { alias: row.learner.alias },
      body: row.body,
      stars,
      created_at: row.created_at.toISOString(),
      mine: row.learner_id === me.id,
    };
  }

  private toQuestion(row: QuestionRow, me: Learner): LearningQuestion {
    return {
      id: row.public_id,
      author: { alias: row.learner.alias },
      slide_key: row.slide_key,
      slide_title: row.slide_title,
      body: row.body,
      answer: row.answer,
      created_at: row.created_at.toISOString(),
      answered_at: row.answered_at?.toISOString() ?? null,
      mine: row.learner_id === me.id,
    };
  }

  /**
   * Lo del último día, con la fila del aprendiz bloqueada: varios envíos a la vez hacen
   * fila y ninguno se salta el límite. Lo borrado también cuenta.
   */
  private async recent(tx: Tx, kind: keyof typeof COMMUNITY_RATE, me: Learner) {
    await tx.$queryRaw`SELECT id FROM learning_learners WHERE id = ${me.id} FOR UPDATE`;
    const { burst, day } = COMMUNITY_RATE[kind];
    const now = Date.now();
    const args = {
      where: { learner_id: me.id, created_at: { gt: new Date(now - DAY) } },
      select: { route_id: true, body: true, status: true, created_at: true },
    };
    const rows =
      kind === 'comments'
        ? await tx.learning_route_comments.findMany(args)
        : await tx.learning_route_questions.findMany(args);
    if (rows.length >= day) this.slowDown('Por hoy llegaste al límite. Vuelve a escribir mañana.');
    if (rows.filter((row) => row.created_at.getTime() > now - BURST_MS).length >= burst)
      this.slowDown('Vas muy rápido. Espera unos minutos y vuelve a escribir.');
    return rows;
  }

  private async publishedRoute(id: number): Promise<{ title: string; outline: OutlineItem[] }> {
    const route = await this.prisma.video_series.findFirst({
      where: { id, kind: 'slides', published_version_id: { not: null } },
      select: { published_version: { select: { title: true, outline: true } } },
    });
    const version = route?.published_version;
    if (!version)
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Esta ruta de aprendizaje ya no está disponible.',
      );
    return { title: version.title, outline: version.outline as unknown as OutlineItem[] };
  }

  /** De la versión publicada o de una anterior que la persona tenía abierta; nunca del borrador. */
  private async slideTitle(routeId: number, outline: OutlineItem[], key: string): Promise<string> {
    const current = outline.find((item) => item.key === key);
    if (current) return current.title;
    const older = await this.prisma.learning_route_versions.findFirst({
      where: { route_id: routeId, outline: { array_contains: [{ key }] } },
      orderBy: { version: 'desc' },
      select: { outline: true },
    });
    const item = ((older?.outline ?? []) as unknown as OutlineItem[]).find((row) => row.key === key);
    return item ? item.title : this.refuse('Esa diapositiva no es de esta ruta.');
  }

  private async rating(routeId: number): Promise<LearningRatingSummary> {
    return (await this.media.ratings([routeId])).get(routeId) ?? NO_RATINGS;
  }

  private async authorOf({ user_id, store_id }: LearningSession): Promise<CommunityAuthor> {
    const [person, store] = await Promise.all([
      this.prisma.users.findFirst({
        where: { id: user_id },
        select: { first_name: true, last_name: true },
      }),
      this.prisma.stores.findFirst({ where: { id: store_id }, select: { name: true } }),
    ]);
    return {
      first_name: person?.first_name ?? null,
      last_name: person?.last_name ?? null,
      store_name: store?.name ?? null,
    };
  }

  private refuse(message: string): never {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, message);
  }

  private slowDown(message: string): never {
    throw new VendixHttpException(ErrorCodes.RATE_LIMIT_001, message);
  }
}
