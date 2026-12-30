import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { createHash } from 'crypto';
import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import { ImageContext } from '../../../../common/config/image-presets';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  learningScriptText,
  type LearningMediaJob,
} from '../../../../common/learning-routes/learning-routes.contract';
import { learningScriptHash } from '../../../../common/learning-routes/script-hash';
import { withJobOrigin } from '../../../../common/queue/job-origin';
import { S3Service } from '../../../../common/services/s3.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VOICE_TTS_APP_KEY } from '../../../store/vexi/vexi-speech.constants';
import { estimateSpeechSeconds } from '../../../store/vexi/vexi-speech.duration';
import { LearningRouteMediaService } from '../../../video-library/learning-routes/learning-route-media.service';
import {
  LEARNING_AUDIO_PATH,
  LEARNING_IMAGES_PATH,
  LearningRoutesAdminService,
} from '../learning-routes-admin.service';
import type { LearningMediaRequestDto } from './dto/learning-ai.dto';
import { isNotConfigured } from './learning-route-designer.service';
import {
  LEARNING_IMAGE_APP_KEY,
  LEARNING_ROUTES_AI_QUEUE,
  LEARNING_VOICE_APP_KEY,
  type LearningVoice,
  type MediaJob,
} from './learning-routes-ai.queue';

/** Tiempo para crear y guardar una pieza. Pasado este, se da por interrumpida. */
const LOCK_MS = 10 * 60_000;
/** Lo más que una pieza puede esperar turno en la cola. */
const QUEUE_WAIT_MS = 30 * 60_000;
/** Lo que se le da a la cola para retomar sola una pieza que quedó a medias. */
const RESUME_GRACE_MS = 60_000;
/** Esperas entre intentos de guardar un archivo que ya se pagó. */
const SAVE_WAITS_MS = [1_000, 3_000];
/** No coincide con ninguna imagen: `attachImage` no la pone. */
const NOT_EXPECTED = '';
export const MEDIA_ATTEMPTS = 3;

export const MEDIA_ERRORS = {
  no_slide: 'Guarda la ruta antes de crear esta parte.',
  no_script: 'Escribe primero lo que dice la voz.',
  no_prompt: 'Escribe qué se debe ver en la imagen.',
  interrupted: 'Se interrumpió. Vuelve a intentarlo.',
  audio: 'No se pudo crear la voz. Vuelve a intentarlo.',
  image: 'No se pudo crear la imagen. Vuelve a intentarlo.',
  audio_config: 'No hay una voz activa. Revísala en Motor de IA y vuelve a intentar.',
  image_config: 'No hay un modelo de imágenes activo. Revísalo en Motor de IA y vuelve a intentar.',
} as const;

interface MediaRow {
  id: number;
  kind: string;
  status: string;
  s3_key: string | null;
  seconds: number | null;
  voice: string | null;
  error: string | null;
  locked_until: Date | null;
  updated_at: Date;
}

/** Vale la pena que la cola lo intente sola otra vez. */
class PassingFailure extends Error {}

/**
 * Voces e imágenes de las rutas (QUI-1503). Cada archivo tiene una huella única en
 * `learning_route_media`: pedir otra vez lo mismo, o tocar dos veces, no lo vuelve a
 * pagar. `learning_route_media_requests` dice qué diapositivas lo esperan.
 */
@Injectable()
export class LearningRouteMediaJobsService {
  private readonly logger = new Logger(LearningRouteMediaJobsService.name);

  constructor(
    @InjectQueue(LEARNING_ROUTES_AI_QUEUE) private readonly queue: Queue,
    private readonly prisma: GlobalPrismaService,
    private readonly ai: AIEngineService,
    private readonly s3: S3Service,
    private readonly media: LearningRouteMediaService,
    private readonly routes: LearningRoutesAdminService,
  ) {}

  async list(routeId: number): Promise<LearningMediaJob[]> {
    const slides = await this.prisma.learning_route_slides.findMany({
      where: { route_id: routeId, removed_at: null },
      select: { key: true },
    });
    const rows = await this.prisma.learning_route_media_requests.findMany({
      where: { route_id: routeId, slide_key: { in: slides.map((slide) => slide.key) } },
      include: { media: true },
      orderBy: { id: 'asc' },
    });
    return Promise.all(
      rows.map((row) => this.toJob(row.slide_key, row.media as MediaRow, row)),
    );
  }

  /** Cada pieza responde por su lado: una que no se puede pedir no frena a las demás. */
  async request(
    routeId: number,
    userId: number,
    items: LearningMediaRequestDto[],
  ): Promise<LearningMediaJob[]> {
    const route = await this.prisma.video_series.findFirst({
      where: { id: routeId, kind: 'slides' },
      select: { id: true },
    });
    if (!route)
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró la ruta de aprendizaje.',
      );
    const slides = new Map(
      (
        await this.prisma.learning_route_slides.findMany({
          where: { route_id: routeId, removed_at: null },
          select: { key: true, script: true, image_key: true },
        })
      ).map((slide) => [slide.key, slide]),
    );
    const voice = items.some((item) => item.kind === 'audio') ? await this.voice() : null;
    const canDraw = items.some((item) => item.kind === 'image') && (await this.hasImageModel());

    const jobs: LearningMediaJob[] = [];
    for (const { kind, slide_key, prompt: asked } of items) {
      const fail = (error: string) =>
        jobs.push({ slide_key, kind, status: 'failed', error, ...(asked && { prompt: asked }) });
      const slide = slides.get(slide_key);
      if (!slide) {
        fail(MEDIA_ERRORS.no_slide);
        continue;
      }
      if (kind === 'audio') {
        const text = learningScriptText(slide.script);
        if (!text) fail(MEDIA_ERRORS.no_script);
        else if (!voice) fail(MEDIA_ERRORS.audio_config);
        else {
          const fingerprint = hash(['audio', text, voice]);
          jobs.push(
            await this.start(routeId, slide_key, { script_hash: learningScriptHash(text) }, {
              kind,
              text,
              voice,
              fingerprint,
              user_id: userId,
            }),
          );
        }
        continue;
      }
      const prompt = asked?.trim() || (await this.lastPrompt(routeId, slide_key));
      if (!prompt) fail(MEDIA_ERRORS.no_prompt);
      else if (!canDraw) fail(MEDIA_ERRORS.image_config);
      else {
        // Con la imagen actual en la huella, dos toques seguidos son la misma y pedirla
        // de nuevo cuando ya se ve la primera crea otra versión.
        const fingerprint = hash(['image', learningScriptText(prompt), slide.image_key]);
        jobs.push(
          await this.start(routeId, slide_key, { prompt, base_image_key: slide.image_key }, {
            kind,
            prompt,
            fingerprint,
            user_id: userId,
          }),
        );
      }
    }
    return jobs;
  }

  /**
   * Se deshizo la propuesta que pidió la imagen: cuando termine queda disponible, pero ya
   * no se pone sola. Pedirla de nuevo la vuelve a esperar.
   */
  async releaseImage(routeId: number, slideKey: string): Promise<void> {
    await this.prisma.learning_route_media_requests.updateMany({
      where: { route_id: routeId, slide_key: slideKey, kind: 'image' },
      data: { base_image_key: NOT_EXPECTED, updated_at: new Date() },
    });
  }

  private async start(
    routeId: number,
    slideKey: string,
    asked: { prompt?: string; base_image_key?: string | null; script_hash?: string },
    job: Without<MediaJob, 'media_id'>,
  ): Promise<LearningMediaJob> {
    const { kind, fingerprint } = job;
    await this.prisma.learning_route_media.createMany({
      data: [{ kind, fingerprint }],
      skipDuplicates: true,
    });
    const { id } = await this.prisma.learning_route_media.findUniqueOrThrow({
      where: { kind_fingerprint: { kind, fingerprint } },
      select: { id: true },
    });
    const wanted = { media_id: id, ...asked, updated_at: new Date() };
    // Primero se anota quién la espera y después se mira si ya está: quien termina la
    // pieza la marca lista y después lee a quién dársela. Ninguna queda sin entregar.
    await this.prisma.learning_route_media_requests.upsert({
      where: { route_id_slide_key_kind: { route_id: routeId, slide_key: slideKey, kind } },
      create: { route_id: routeId, slide_key: slideKey, kind, ...wanted },
      update: wanted,
    });
    const row = (await this.prisma.learning_route_media.findUniqueOrThrow({
      where: { id },
    })) as MediaRow;
    if (row.status === 'ready') {
      await this.deliver(row, routeId);
      return this.toJob(slideKey, row, asked);
    }
    // Una fallida o interrumpida vuelve a empezar; una en curso sigue como está.
    const now = new Date();
    if (row.status === 'failed' || interrupted(row))
      await this.prisma.learning_route_media.updateMany({
        where: {
          id,
          status: { not: 'ready' },
          OR: [{ locked_until: null }, { locked_until: { lt: now } }],
        },
        data: { status: 'pending', error: null, locked_until: null, updated_at: now },
      });
    try {
      await this.queue.add(
        'media',
        withJobOrigin({ ...job, media_id: id } as MediaJob, 'http:rutas/voz-e-imagen'),
        {
          // El mismo id mientras está en la cola: un segundo toque no agrega otro trabajo.
          jobId: `media-${id}`,
          // Las propuestas pasan primero: una persona las está esperando.
          priority: 10,
          attempts: MEDIA_ATTEMPTS,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (error) {
      this.logger.error(`La pieza ${id} no entró a la cola: ${(error as Error)?.message}`);
      return this.toJob(slideKey, await this.fail(id, MEDIA_ERRORS[kind]), asked);
    }
    return this.toJob(slideKey, { ...row, status: 'pending', updated_at: now }, asked, true);
  }

  /**
   * En el proceso de trabajos, ya dentro de `platformContext`. Devuelve cuándo volver a
   * intentar si otro proceso tiene la pieza: pudo morir con ella en la mano.
   */
  async run(job: MediaJob, lastAttempt: boolean): Promise<Date | null> {
    const now = new Date();
    // Solo uno la crea, aunque el trabajo llegue repetido.
    const { count } = await this.prisma.learning_route_media.updateMany({
      where: {
        id: job.media_id,
        status: { not: 'ready' },
        OR: [{ locked_until: null }, { locked_until: { lt: now } }],
      },
      data: {
        status: 'pending',
        error: null,
        attempts: { increment: 1 },
        locked_until: new Date(now.getTime() + LOCK_MS),
        updated_at: now,
      },
    });
    if (!count) {
      const busy = await this.prisma.learning_route_media.findUnique({
        where: { id: job.media_id },
        select: { status: true, locked_until: true },
      });
      return busy?.status === 'pending' ? busy.locked_until : null;
    }
    let ready: MediaRow;
    try {
      const made = job.kind === 'audio' ? await this.createAudio(job) : await this.createImage(job);
      ready = (await this.prisma.learning_route_media.update({
        where: { id: job.media_id },
        data: { ...made, status: 'ready', error: null, locked_until: null, updated_at: new Date() },
      })) as MediaRow;
    } catch (error) {
      this.logger.warn(
        `Pieza ${job.media_id} (${job.kind}) sin crear: ${(error as Error)?.message}`,
      );
      if (error instanceof PassingFailure && !lastAttempt) {
        await this.prisma.learning_route_media.update({
          where: { id: job.media_id },
          data: { locked_until: null, updated_at: new Date() },
        });
        throw error;
      }
      await this.fail(
        job.media_id,
        MEDIA_ERRORS[isNotConfigured(error) ? (`${job.kind}_config` as const) : job.kind],
      );
      return null;
    }
    await this.deliver(ready);
    return null;
  }

  /** Pone el archivo en todas las diapositivas que lo esperan, o solo en las de una ruta. */
  private async deliver(row: MediaRow, routeId?: number): Promise<void> {
    if (!row.s3_key) return;
    const requests = await this.prisma.learning_route_media_requests.findMany({
      where: { media_id: row.id, ...(routeId && { route_id: routeId }) },
    });
    for (const request of requests) {
      try {
        if (row.kind === 'image') {
          await this.routes.attachImage(
            request.route_id,
            request.slide_key,
            row.s3_key,
            request.base_image_key,
          );
          continue;
        }
        await this.routes.attachAudio(request.route_id, request.slide_key, {
          audio_key: row.s3_key,
          script_hash: request.script_hash ?? '',
          seconds: row.seconds ?? 1,
          voice: row.voice ?? '',
        });
      } catch (error) {
        // La pieza ya está pagada y guardada: pedirla de nuevo la entrega sin crearla.
        this.logger.warn(
          `La pieza ${row.id} no llegó a la ruta ${request.route_id}: ${(error as Error)?.message}`,
        );
      }
    }
  }

  private async createAudio(job: Extract<MediaJob, { kind: 'audio' }>) {
    const { voice, text, fingerprint } = job;
    const spoken = await this.ai.runSpeech(LEARNING_VOICE_APP_KEY, { text }, voice.options, {
      configId: voice.config_id,
      platformAudio: true,
    });
    if (!spoken.success || !spoken.audioBase64) {
      const status = spoken.statusCode ?? 0;
      const Failure = status === 429 || status >= 500 ? PassingFailure : Error;
      throw new Failure(spoken.error ?? 'sin audio');
    }
    const { ext, type } = audioFormat(spoken.contentType);
    const s3_key = `${LEARNING_AUDIO_PATH}/${fingerprint}.${ext}`;
    const file = Buffer.from(spoken.audioBase64, 'base64');
    await this.save(() => this.s3.uploadFile(file, s3_key, type));
    const seconds = estimateSpeechSeconds(spoken.audioBase64, type, text, voice.options.speed);
    return { s3_key, seconds: Math.max(1, Math.round(seconds)), voice: voice.label };
  }

  private async createImage(job: Extract<MediaJob, { kind: 'image' }>) {
    const drawn = await this.ai.runImage(LEARNING_IMAGE_APP_KEY, { prompt: job.prompt });
    if (!drawn.success || !drawn.imageBase64) {
      const passing = drawn.retryable || drawn.failure_reason === 'rate_limited';
      throw new (passing ? PassingFailure : Error)(drawn.error ?? 'sin imagen');
    }
    const file = Buffer.from(drawn.imageBase64.replace(/^data:[^,]+,/, ''), 'base64');
    const { key } = await this.save(() =>
      this.s3.uploadImage(file, `${LEARNING_IMAGES_PATH}/${job.fingerprint}.webp`, {
        context: ImageContext.HELP_CENTER,
      }),
    );
    return { s3_key: key };
  }

  /** El archivo ya se pagó: un tropiezo al guardarlo se reintenta sin volver a la IA. */
  private async save<T>(upload: () => Promise<T>): Promise<T> {
    for (const wait of SAVE_WAITS_MS) {
      try {
        return await upload();
      } catch (error) {
        this.logger.warn(`Archivo sin guardar, se reintenta: ${(error as Error)?.message}`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    return upload();
  }

  /** Sin uno, el motor usaría el modelo de texto y la persona reintentaría en vano. */
  private async hasImageModel(): Promise<boolean> {
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key: LEARNING_IMAGE_APP_KEY },
      select: { config_id: true },
    });
    const config = await this.prisma.ai_engine_configs.findFirst({
      where: {
        is_active: true,
        ...(app?.config_id ? { id: app.config_id } : { model_type: 'image' as const }),
      },
      select: { id: true },
    });
    return !!config;
  }

  /**
   * La voz por defecto del motor: la que tenga la aplicación de las rutas; si no, la
   * que ya usan los agentes; si no, el primer modelo de voz activo.
   */
  private async voice(): Promise<LearningVoice | null> {
    const apps = await this.prisma.ai_engine_applications.findMany({
      where: { key: { in: [LEARNING_VOICE_APP_KEY, VOICE_TTS_APP_KEY] } },
      select: { key: true, config_id: true, metadata: true },
    });
    const own = apps.find((app) => app.key === LEARNING_VOICE_APP_KEY);
    const shared = apps.find((app) => app.key === VOICE_TTS_APP_KEY);
    const source = own?.config_id ? own : shared;
    const active = { is_active: true, model_type: 'speech' as const };
    const select = { id: true, provider: true, model_id: true } as const;
    const config =
      (source?.config_id &&
        (await this.prisma.ai_engine_configs.findFirst({
          where: { id: source.config_id, is_active: true },
          select,
        }))) ||
      (await this.prisma.ai_engine_configs.findFirst({
        where: active,
        orderBy: { id: 'asc' },
        select,
      }));
    if (!config) return null;
    // Una voz solo existe en su proveedor: la de los agentes no sirve con otro modelo.
    const speech = {
      ...(config.id === shared?.config_id && speechOf(shared?.metadata)),
      ...speechOf(own?.metadata),
    };
    const name = typeof speech.voice === 'string' && speech.voice ? speech.voice : undefined;
    const number = (value: unknown) =>
      typeof value === 'number' && value > 0 ? value : undefined;
    return {
      config_id: config.id,
      label: (name ?? config.model_id).slice(0, 80),
      options: {
        voice: name,
        speed: number(speech.speed),
        vol: number(speech.vol),
        responseFormat: 'mp3',
      },
    };
  }

  private async lastPrompt(routeId: number, slideKey: string): Promise<string | null> {
    const last = await this.prisma.learning_route_media_requests.findUnique({
      where: { route_id_slide_key_kind: { route_id: routeId, slide_key: slideKey, kind: 'image' } },
      select: { prompt: true },
    });
    return last?.prompt ?? null;
  }

  private async fail(id: number, error: string): Promise<MediaRow> {
    return (await this.prisma.learning_route_media.update({
      where: { id },
      data: { status: 'failed', error, locked_until: null, updated_at: new Date() },
    })) as MediaRow;
  }

  private async toJob(
    slide_key: string,
    row: MediaRow,
    { prompt, base_image_key }: { prompt?: string | null; base_image_key?: string | null },
    queued = false,
  ): Promise<LearningMediaJob> {
    const lost = !queued && interrupted(row);
    const status = lost ? 'failed' : (row.status as LearningMediaJob['status']);
    return {
      slide_key,
      kind: row.kind as LearningMediaJob['kind'],
      status,
      error: lost ? MEDIA_ERRORS.interrupted : status === 'failed' ? row.error : null,
      ...(prompt && { prompt }),
      ...(row.kind === 'image' &&
        status === 'ready' &&
        row.s3_key && {
          image: {
            key: row.s3_key,
            url: await this.media.sign(row.s3_key),
            replaces: base_image_key ?? null,
          },
        }),
    };
  }
}

type Without<T, K extends string> = T extends unknown ? Omit<T, K> : never;

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

const speechOf = (metadata: unknown): Record<string, unknown> =>
  (metadata as { speech?: Record<string, unknown> } | null)?.speech ?? {};

/** El proceso murió con la pieza en la mano, o nunca llegó a tomarla. */
function interrupted(row: Pick<MediaRow, 'status' | 'locked_until' | 'updated_at'>): boolean {
  if (row.status !== 'pending') return false;
  return row.locked_until
    ? row.locked_until.getTime() < Date.now() - RESUME_GRACE_MS
    : row.updated_at.getTime() < Date.now() - QUEUE_WAIT_MS;
}

function audioFormat(contentType = ''): { ext: string; type: string } {
  const type = contentType.toLowerCase();
  if (type.includes('wav')) return { ext: 'wav', type: 'audio/wav' };
  if (type.includes('ogg') || type.includes('opus')) return { ext: 'ogg', type: 'audio/ogg' };
  if (type.includes('aac') || type.includes('mp4') || type.includes('m4a'))
    return { ext: 'm4a', type: 'audio/mp4' };
  return { ext: 'mp3', type: 'audio/mpeg' };
}
