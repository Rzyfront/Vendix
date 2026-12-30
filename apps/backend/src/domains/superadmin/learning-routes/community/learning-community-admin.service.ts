import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  LEARNING_LIMITS,
  learningContentText,
  type LearningAnswerDraft,
  type LearningCommentAdminItem,
  type LearningCommunitySummary,
  type LearningQuestionInboxItem,
  type LearningRole,
} from '../../../../common/learning-routes/learning-routes.contract';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NotificationFlowPolicyService } from '../../../store/notifications/flows/notification-flow-policy.service';
import { NotificationDispatcher } from '../../../store/notifications/notification-dispatcher.service';
import {
  cleanCommunityText,
  excerpt,
  mentionsFullName,
  mentionsStore,
} from '../../../video-library/learning-routes/community/community-text';
import type { FrozenContent } from '../../../video-library/learning-routes/learning-route-content';
import type {
  LearningAnswerDto,
  LearningCommentQueryDto,
  LearningQuestionQueryDto,
} from './dto/learning-community-admin.dto';

const ANSWER_DRAFT_APP_KEY = 'learning_answer_draft';
const NEWEST = [{ created_at: 'desc' }, { id: 'desc' }] as const;
const ROUTE_SELECT = {
  select: { id: true, title: true, published_version: { select: { title: true } } },
} as const;

/** Nombre y tienda: solo este servicio los lee, y solo Súper Admin lo usa. */
const QUESTION_INCLUDE = {
  route: ROUTE_SELECT,
  learner: {
    select: {
      alias: true,
      user_id: true,
      store_id: true,
      user: { select: { first_name: true, last_name: true } },
      store: { select: { name: true } },
    },
  },
} satisfies Prisma.learning_route_questionsInclude;
type QuestionRow = Prisma.learning_route_questionsGetPayload<{ include: typeof QUESTION_INCLUDE }>;

const COMMENT_INCLUDE = {
  route: ROUTE_SELECT,
  learner: { select: { alias: true } },
} satisfies Prisma.learning_route_commentsInclude;
type CommentRow = Prisma.learning_route_commentsGetPayload<{ include: typeof COMMENT_INCLUDE }>;

export interface Page<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

/** Bandeja de preguntas y comentarios de las rutas en Súper Admin (QUI-1503). */
@Injectable()
export class LearningCommunityAdminService {
  private readonly logger = new Logger(LearningCommunityAdminService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly flows: NotificationFlowPolicyService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly ai: AIEngineService,
  ) {}

  async summary(): Promise<LearningCommunitySummary> {
    const [byStatus, byRoute, routes] = await Promise.all([
      this.prisma.learning_route_questions.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.learning_route_questions.groupBy({
        by: ['route_id'],
        where: { status: 'pending' },
        _count: { _all: true },
      }),
      this.prisma.video_series.findMany({
        where: {
          kind: 'slides',
          OR: [{ questions: { some: {} } }, { comments: { some: { status: { not: 'deleted' } } } }],
        },
        orderBy: { id: 'desc' },
        ...ROUTE_SELECT,
      }),
    ]);
    const count = (status: string) =>
      byStatus.find((row) => row.status === status)?._count._all ?? 0;
    const pending = new Map(byRoute.map((row) => [row.route_id, row._count._all]));
    return {
      pending: count('pending'),
      answered: count('answered'),
      hidden: count('hidden'),
      routes: routes.map((route) => ({
        id: route.id,
        title: titleOf(route),
        pending: pending.get(route.id) ?? 0,
      })),
    };
  }

  async questions(query: LearningQuestionQueryDto): Promise<Page<LearningQuestionInboxItem>> {
    const { page, limit, skip } = paging(query);
    const where: Prisma.learning_route_questionsWhereInput = {
      ...(query.id && { public_id: query.id }),
      ...(query.status && { status: query.status }),
      ...(query.route_id && { route_id: query.route_id }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.learning_route_questions.findMany({
        where,
        orderBy: [...NEWEST],
        skip,
        take: limit,
        include: QUESTION_INCLUDE,
      }),
      this.prisma.learning_route_questions.count({ where }),
    ]);
    return { data: rows.map(toInboxItem), total, page, limit };
  }

  /** Publica la respuesta en la ruta, con el alias, y le avisa a quien preguntó. */
  async answer(
    adminId: number,
    publicId: string,
    dto: LearningAnswerDto,
  ): Promise<LearningQuestionInboxItem> {
    const question = await this.question(publicId);
    const answer = cleanCommunityText(dto.answer);
    if (!answer) this.refuse('Escribe la respuesta.');
    if (answer.length > LEARNING_LIMITS.answer)
      this.refuse(`La respuesta admite hasta ${LEARNING_LIMITS.answer} caracteres.`);
    if (mentionsFullName(answer, question.learner.user))
      this.refuse('Quita el nombre de quien preguntó: esta respuesta la ven todas las tiendas.');
    if (mentionsStore(answer, question.learner.store?.name))
      this.refuse('Quita la tienda de quien preguntó: esta respuesta la ven todas las tiendas.');

    const now = new Date();
    // La condición va en la escritura: si dos responden a la vez, solo entra una; y si
    // alguien la ocultó mientras tanto, responderla no la publica.
    const { count } = await this.prisma.learning_route_questions.updateMany({
      where: {
        id: question.id,
        ...(dto.edit ? { answered_at: { not: null } } : { status: 'pending', answered_at: null }),
      },
      data: {
        answer,
        answered_by_id: adminId,
        updated_at: now,
        ...(!dto.edit && { status: 'answered', answered_at: now }),
      },
    });
    if (!count) {
      const { answered_at } = await this.question(publicId);
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        dto.edit
          ? 'Esa pregunta todavía no tiene respuesta.'
          : answered_at
            ? 'Otra persona del equipo ya respondió esta pregunta. Actualiza la bandeja para verla.'
            : 'Otra persona del equipo ocultó esta pregunta. Vuelve a mostrarla para responderla.',
      );
    }
    if (!dto.edit) await this.notifyAsker(question, answer);
    return toInboxItem(await this.question(publicId));
  }

  async hideQuestion(publicId: string): Promise<LearningQuestionInboxItem> {
    const { id } = await this.question(publicId);
    await this.prisma.learning_route_questions.updateMany({
      where: { id },
      data: { status: 'hidden', updated_at: new Date() },
    });
    return toInboxItem(await this.question(publicId));
  }

  /** Vuelve a como estaba: respondida y pública, o nueva. */
  async showQuestion(publicId: string): Promise<LearningQuestionInboxItem> {
    const { id } = await this.question(publicId);
    for (const [status, answered_at] of [
      ['answered', { not: null }],
      ['pending', null],
    ] as const)
      await this.prisma.learning_route_questions.updateMany({
        where: { id, status: 'hidden', answered_at },
        data: { status, updated_at: new Date() },
      });
    return toInboxItem(await this.question(publicId));
  }

  /** Los que borró su autor no se listan. */
  async comments(query: LearningCommentQueryDto): Promise<Page<LearningCommentAdminItem>> {
    const { page, limit, skip } = paging(query);
    const where: Prisma.learning_route_commentsWhereInput = {
      status: query.status ?? { in: ['visible', 'hidden'] },
      ...(query.route_id && { route_id: query.route_id }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.learning_route_comments.findMany({
        where,
        orderBy: [...NEWEST],
        skip,
        take: limit,
        include: COMMENT_INCLUDE,
      }),
      this.prisma.learning_route_comments.count({ where }),
    ]);
    return { data: await this.toComments(rows), total, page, limit };
  }

  async setCommentHidden(
    adminId: number,
    publicId: string,
    hidden: boolean,
  ): Promise<LearningCommentAdminItem> {
    const now = new Date();
    // Uno que su autor borró no vuelve a aparecer.
    await this.prisma.learning_route_comments.updateMany({
      where: { public_id: publicId, status: hidden ? 'visible' : 'hidden' },
      data: {
        status: hidden ? 'hidden' : 'visible',
        hidden_by_id: hidden ? adminId : null,
        hidden_at: hidden ? now : null,
        updated_at: now,
      },
    });
    const row = await this.prisma.learning_route_comments.findFirst({
      where: { public_id: publicId, status: { not: 'deleted' } },
      include: COMMENT_INCLUDE,
    });
    if (!row)
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001, 'Ese comentario ya no está.');
    return (await this.toComments([row]))[0];
  }

  /**
   * Solo propone un texto: no guarda ni envía. Al modelo le llegan la pregunta y la
   * diapositiva; nunca el nombre, la tienda ni el alias.
   */
  async draftAnswer(adminId: number, publicId: string): Promise<LearningAnswerDraft> {
    const question = await this.question(publicId);
    const content = JSON.stringify({
      pregunta: question.body,
      ruta: titleOf(question.route),
      diapositiva: await this.slideContext(question),
      industrias: question.industries,
      roles: question.roles,
    });
    let text: string | undefined;
    try {
      // Sin tienda: la sesión de Súper Admin puede traer una y no debe pagar ella.
      const reply = await RequestContextService.runIsolated(
        { user_id: adminId, is_super_admin: true, is_owner: false, request_id: randomUUID() },
        () => this.ai.run(ANSWER_DRAFT_APP_KEY, {}, [{ role: 'user', content }]),
      );
      if (reply.success) text = reply.content;
      else this.logger.warn(`Sin borrador de respuesta: ${reply.error_code ?? 'error del modelo'}`);
    } catch (error) {
      this.logger.warn(`Sin borrador de respuesta: ${(error as Error)?.message}`);
    }
    const answer = cleanCommunityText(text ?? '').slice(0, LEARNING_LIMITS.answer);
    if (!answer)
      throw new VendixHttpException(
        ErrorCodes.SYS_BUSY_001,
        'La IA no pudo proponer una respuesta. Intenta de nuevo o escríbela tú.',
      );
    return { answer };
  }

  // ---- helpers ----

  private async question(publicId: string): Promise<QuestionRow> {
    const row = await this.prisma.learning_route_questions.findFirst({
      where: { public_id: publicId },
      include: QUESTION_INCLUDE,
    });
    if (!row)
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001, 'Esa pregunta ya no está.');
    return row;
  }

  /**
   * Solo a quien preguntó, en la tienda desde la que preguntó. Sin las copias que la
   * tienda pueda tener configuradas: dirían a otros quién preguntó.
   */
  private async notifyAsker(question: QuestionRow, answer: string): Promise<void> {
    const { user_id, store_id } = question.learner;
    if (!user_id || !store_id) return;
    try {
      const type = 'learning_question_answered';
      const data = {
        route: `/admin/help/learning-routes/${question.route_id}/community?pregunta=${question.public_id}`,
        question_id: question.public_id,
      };
      const flow = await this.flows.resolveEmission(store_id, type, data);
      await this.dispatcher.notify({
        store_id,
        user_ids: [user_id],
        type,
        title: 'Respondimos tu pregunta',
        body: `En la ruta «${titleOf(question.route)}»: ${excerpt(answer)}`,
        data,
        dedupe_key: `learning-question:${question.public_id}`,
        flow: { ...flow, copies: null },
      });
    } catch (error) {
      // La respuesta ya está publicada: sin aviso, igual la ve en la ruta.
      this.logger.error(`Sin aviso de respuesta: ${(error as Error)?.message}`);
    }
  }

  /** Lo que la persona tenía en pantalla, de la última versión publicada que la incluye. */
  private async slideContext(question: QuestionRow) {
    if (!question.slide_key) return null;
    const version = await this.prisma.learning_route_versions.findFirst({
      where: {
        route_id: question.route_id,
        outline: { array_contains: [{ key: question.slide_key }] },
      },
      orderBy: { version: 'desc' },
      select: { content: true },
    });
    const slide = (version?.content as unknown as FrozenContent | undefined)?.slides.find(
      (item) => item.key === question.slide_key,
    );
    return slide
      ? { titulo: slide.title, texto: learningContentText(slide.content), guion: slide.script }
      : { titulo: question.slide_title };
  }

  private async toComments(rows: CommentRow[]): Promise<LearningCommentAdminItem[]> {
    const ratings = await this.prisma.learning_route_ratings.findMany({
      where: {
        route_id: { in: rows.map((row) => row.route_id) },
        learner_id: { in: rows.map((row) => row.learner_id) },
      },
      select: { route_id: true, learner_id: true, stars: true },
    });
    const stars = new Map(ratings.map((row) => [`${row.route_id}:${row.learner_id}`, row.stars]));
    return rows.map((row) => ({
      id: row.public_id,
      author: { alias: row.learner.alias },
      body: row.body,
      stars: stars.get(`${row.route_id}:${row.learner_id}`) ?? null,
      created_at: row.created_at.toISOString(),
      status: row.status as LearningCommentAdminItem['status'],
      route_id: row.route_id,
      route_title: titleOf(row.route),
    }));
  }

  private refuse(message: string): never {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, message);
  }
}

/** El nombre que ven las tiendas; el del borrador solo si no está publicada. */
const titleOf = (route: { title: string; published_version: { title: string } | null }): string =>
  route.published_version?.title ?? route.title;

const personName = ({ learner }: QuestionRow): string | null =>
  [learner.user?.first_name, learner.user?.last_name].filter(Boolean).join(' ') || null;

function paging(query: { page?: number; limit?: number }) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  return { page, limit, skip: (page - 1) * limit };
}

function toInboxItem(row: QuestionRow): LearningQuestionInboxItem {
  return {
    id: row.public_id,
    route_id: row.route_id,
    route_title: titleOf(row.route),
    route_published: !!row.route.published_version,
    slide_key: row.slide_key,
    slide_title: row.slide_title,
    body: row.body,
    status: row.status as LearningQuestionInboxItem['status'],
    answer: row.answer,
    created_at: row.created_at.toISOString(),
    answered_at: row.answered_at?.toISOString() ?? null,
    alias: row.learner.alias,
    industries: row.industries,
    roles: row.roles as LearningRole[],
    person_name: personName(row),
    store_name: row.learner.store?.name ?? null,
  };
}
