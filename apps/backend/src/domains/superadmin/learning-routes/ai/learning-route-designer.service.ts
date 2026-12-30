import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import type { AIMessage } from '../../../../ai-engine/interfaces/ai-provider.interface';
import {
  AiExtractionError,
  AiExtractionService,
} from '../../../../common/ai-ingest/extraction/ai-extraction.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  readLearningContent,
  readLearningExam,
  type LearningAiJob,
  type LearningRouteDraftInput,
} from '../../../../common/learning-routes/learning-routes.contract';
import { withJobOrigin } from '../../../../common/queue/job-origin';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  DESIGNER_SCHEMA,
  buildProposal,
  designerContext,
  type DesignerAnswer,
} from './learning-route-proposal';
import {
  LEARNING_DESIGNER_APP_KEY,
  LEARNING_ROUTES_AI_QUEUE,
  type ProposeJob,
  type ProposeResult,
} from './learning-routes-ai.queue';
import type { LearningAiRequestDto } from './dto/learning-ai.dto';

/** Videos que el modelo alcanza a leer en un pedido. */
const MAX_VIDEOS = 400;
const KEEP_SECONDS = 60 * 60;

export const DESIGNER_ERRORS = {
  too_long: 'La ruta quedó demasiado larga para hacerla de una vez. Pide menos diapositivas.',
  invalid: 'Vex no logró armar una propuesta completa. Pídela con otras palabras.',
  unavailable: 'La IA no respondió. Intenta de nuevo en un momento.',
  not_configured: 'No hay un modelo de texto activo. Revísalo en Motor de IA y vuelve a intentar.',
  lost: 'Se perdió este pedido. Vuelve a enviarlo.',
} as const;

/**
 * «Diseñar con Vex» de las rutas (QUI-1503). Solo propone: este servicio no escribe en
 * la ruta ni conoce cómo publicarla. Aplicar es guardar el borrador por el camino del
 * editor, que vuelve a validar todo.
 */
@Injectable()
export class LearningRouteDesignerService {
  private readonly logger = new Logger(LearningRouteDesignerService.name);

  constructor(
    @InjectQueue(LEARNING_ROUTES_AI_QUEUE) private readonly queue: Queue,
    private readonly prisma: GlobalPrismaService,
    private readonly extraction: AiExtractionService,
  ) {}

  async enqueue(
    routeId: number,
    userId: number,
    request: LearningAiRequestDto,
  ): Promise<{ job_id: string }> {
    const route = await this.prisma.video_series.findFirst({
      where: { id: routeId, kind: 'slides' },
      select: { id: true },
    });
    if (!route)
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró la ruta de aprendizaje.',
      );
    const problem = draftProblem(request);
    if (problem) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, problem);
    const data: ProposeJob = { route_id: routeId, user_id: userId, request };
    const job = await this.queue.add('propose', withJobOrigin(data, 'http:rutas/vex'), {
      attempts: 1,
      removeOnComplete: { age: KEEP_SECONDS },
      removeOnFail: { age: KEEP_SECONDS },
    });
    return { job_id: String(job.id) };
  }

  /** Solo quien la pidió, en esa ruta. */
  async status(routeId: number, userId: number, jobId: string): Promise<LearningAiJob> {
    const job = await this.queue.getJob(jobId);
    const failed = (error: string): LearningAiJob => ({ status: 'failed', proposal: null, error });
    if (
      !job ||
      job.name !== 'propose' ||
      job.data?.route_id !== routeId ||
      job.data?.user_id !== userId
    )
      return failed(DESIGNER_ERRORS.lost);
    const state = await job.getState();
    if (state === 'failed' || state === 'unknown') return failed(DESIGNER_ERRORS.lost);
    if (state !== 'completed') return { status: 'pending', proposal: null, error: null };
    const result = job.returnvalue as ProposeResult | null;
    if (!result) return { status: 'pending', proposal: null, error: null };
    return result.ok
      ? { status: 'ready', proposal: result.proposal, error: null }
      : failed(result.error);
  }

  /** En el proceso de trabajos, ya dentro de `platformContext`. */
  async propose({ request, route_id }: ProposeJob): Promise<ProposeResult> {
    try {
      return await this.design(request);
    } catch (error) {
      this.logger.warn(`Ruta ${route_id}: sin propuesta: ${(error as Error)?.message}`);
      return { ok: false, error: DESIGNER_ERRORS[reasonOf(error)] };
    }
  }

  private async design(request: LearningAiRequestDto): Promise<ProposeResult> {
    const draft = request.draft as unknown as LearningRouteDraftInput;
    const slideKey = request.slide_key ?? null;
    const videos = await this.prisma.videos.findMany({
      where: { status: 'PUBLISHED' },
      orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }, { id: 'desc' }],
      take: MAX_VIDEOS,
      select: { id: true, title: true, summary: true, duration_seconds: true },
    });
    const published = new Map(videos.map((video) => [video.id, video]));
    const messages: AIMessage[] = [
      ...request.history.map((turn) => ({ role: turn.role, content: turn.text })),
      {
        role: 'user',
        content: designerContext(draft, slideKey, request.instruction.trim(), videos),
      },
    ];
    const ask = (extra: AIMessage[] = []) =>
      this.extraction.extract<DesignerAnswer>({
        appKey: LEARNING_DESIGNER_APP_KEY,
        schema: DESIGNER_SCHEMA,
        messages: [...messages, ...extra],
      });

    const first = await ask();
    const built = buildProposal(draft, slideKey, first, published);
    if (built.ok) return built;

    // Una sola corrección, con los problemas concretos.
    this.logger.warn(`Propuesta por corregir: ${built.errors.slice(0, 5).join(' | ')}`);
    const second = await ask([
      { role: 'assistant', content: JSON.stringify(first) },
      {
        role: 'user',
        content: `Tu respuesta tiene estos problemas:\n${built.errors
          .slice(0, 20)
          .map((error) => `- ${error}`)
          .join('\n')}\nDevuelve el JSON completo corregido.`,
      },
    ]);
    const fixed = buildProposal(draft, slideKey, second, published);
    if (fixed.ok) return fixed;
    this.logger.warn(`Propuesta descartada: ${fixed.errors.slice(0, 5).join(' | ')}`);
    return { ok: false, error: DESIGNER_ERRORS.invalid };
  }
}

function draftProblem(request: LearningAiRequestDto): string | null {
  const { slides, exam } = request.draft;
  if (request.slide_key && !slides.some((slide) => slide.key === request.slide_key))
    return 'Esa diapositiva ya no está en la ruta.';
  for (const [index, slide] of slides.entries()) {
    const read = readLearningContent(slide.content);
    if (!read.ok) return `Diapositiva ${index + 1}: ${read.message}`;
  }
  const read = readLearningExam(exam);
  return read.ok ? null : read.message;
}

function reasonOf(error: unknown): keyof typeof DESIGNER_ERRORS {
  if (error instanceof AiExtractionError) {
    if (error.failure === 'truncated') return 'too_long';
    return error.failure === 'invalid' ? 'invalid' : 'unavailable';
  }
  return isNotConfigured(error) ? 'not_configured' : 'unavailable';
}

/** La aplicación o su modelo no existen o están apagados: reintentar no sirve. */
export function isNotConfigured(error: unknown): boolean {
  return (
    error instanceof VendixHttpException &&
    ['AI_APP_001', 'AI_APP_003', 'AI_CONFIG_001', 'AI_PROVIDER_002'].includes(error.errorCode)
  );
}
