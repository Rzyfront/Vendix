import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { RequestContextService } from '../common/context/request-context.service';
import { AiPoolService } from '../domains/store/subscriptions/services/ai-pool.service';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { AgentTraceService } from './observability/agent-trace.service';
import {
  CLASSIFIER_ALLOWED_HOSTS,
  CLASSIFIER_HTTP,
  ClassifierClientService,
  ClassifierHttpClient,
  ClassifierProfile,
  ClassifierVerdict,
} from './classifier/classifier-client.service';

/**
 * Vex tie-breaker classifier: the generic `ClassifierClientService` bound to
 * the `vex_classifier` application, one question per call.
 *
 * The turn state decides; this classifier only gives an opinion when the
 * answer lives in free text (a «sí/no», a promise vs. a description, a missing
 * tool). It NEVER replaces Vex's text and NEVER throws: every failure path
 * resolves to `unavailable`, and callers keep today's behavior.
 *
 * Configuration (see `classifier-client.service.ts` for every field): row
 * `ai_engine_applications.key = 'vex_classifier'`; timeouts come from its
 * `retry_config` (`timeout_ms` 800 ms per POST, `total_timeout_ms` 1.2 s per
 * logical call, both capped at 5 s) and `rate_limit.max_calls_per_turn`
 * (default 3) counts HTTP POSTs per request.
 */

export const VEX_CLASSIFIER_APP_KEY = 'vex_classifier';

export const VEX_CLASSIFIER_PROFILE: ClassifierProfile = {
  appKey: VEX_CLASSIFIER_APP_KEY,
  errorCodePrefix: 'VEX_CLASSIFIER',
  timeoutsFrom: 'retry_config',
  defaultTimeoutMs: 800,
  maxTimeoutMs: 5_000,
  defaultTotalTimeoutMs: 1_200,
  maxTotalTimeoutMs: 5_000,
  defaultMaxCallsPerTurn: 3,
};

// Wire constants and types live in the generic client; re-exported so the
// existing importers (guardrail, engine, tools) keep their paths.
export {
  CHAT_COMPLETIONS_ENDPOINT,
  CHAT_COMPLETIONS_PATH,
  DECISIONS_ENDPOINT,
  DECISIONS_MODEL_PREFIXES,
  DECISIONS_PATH,
  OPENROUTER_ORIGIN,
  supportsDecisions,
} from './classifier/classifier-client.service';
export type {
  ClassifierAdapter,
  ClassifierAdapterSetting,
  ClassifierDegradation,
  ClassifierHttpClient,
  ClassifierHttpResponse,
  ClassifierVerdict,
} from './classifier/classifier-client.service';
export const VEX_CLASSIFIER_ALLOWED_HOSTS = CLASSIFIER_ALLOWED_HOSTS;
/** Same injection token as the generic client. */
export const VEX_CLASSIFIER_HTTP = CLASSIFIER_HTTP;

/** Longest text of one side of the state sent to the classifier. */
const MAX_STATE_CHARS = 4_000;
/** Id of the single question in both adapters (`answers.verdict` / `{"verdict": …}`). */
const QUESTION_ID = 'verdict';

export type ConfirmationReading = 'accept' | 'reject' | 'ambiguous';
export type WritePromiseReading = 'promise' | 'description' | 'question';
export type MissingToolReading = 'exists' | 'missing' | 'unclear';

export type ClassifierQuestion =
  | 'confirmation'
  | 'write_promise'
  | 'missing_tool';

interface ChoiceQuestion<T extends string> {
  question: ClassifierQuestion;
  state: string;
  instructions: string;
  criteria: Record<T, string>;
}

function clip(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_STATE_CHARS
    ? clean.slice(0, MAX_STATE_CHARS)
    : clean;
}

@Injectable()
export class VexClassifierService {
  private readonly client: ClassifierClientService;

  constructor(
    prisma: GlobalPrismaService,
    @Optional() trace?: AgentTraceService,
    @Optional() @Inject(CLASSIFIER_HTTP) http?: ClassifierHttpClient,
    @Optional() private readonly aiPool?: AiPoolService,
  ) {
    // Own instance: Vex's settings cache, json_mode memory and turn counters
    // never mix with other classifier applications.
    this.client = new ClassifierClientService(prisma, trace, http);
  }

  /** Drop the cached application so the next call re-reads the row. */
  invalidate(): void {
    this.client.invalidate(VEX_CLASSIFIER_APP_KEY);
  }

  /**
   * Reads the person's reply to a pending card. Opinion only: the card is
   * still the only thing that authorizes a write.
   */
  readConfirmation(
    reply: string,
    pendingQuestion: string,
  ): Promise<ClassifierVerdict<ConfirmationReading>> {
    return this.ask<ConfirmationReading>({
      question: 'confirmation',
      state: `Pregunta pendiente de Vex: ${clip(pendingQuestion)}\nRespuesta de la persona: ${clip(reply)}`,
      instructions:
        'Vex le hizo a la persona la pregunta pendiente y quedó una tarjeta esperando aprobación. Clasifica solo lo que la persona respondió a esa pregunta.',
      criteria: {
        accept:
          'Acepta sin condiciones lo que se le propuso (sí, dale, hágale, de una, listo, ok, apruebo).',
        reject:
          'Rechaza o cancela lo propuesto (no, mejor no, cancela, déjalo así, espera, todavía no).',
        ambiguous:
          'No responde la pregunta, pone condiciones, pide cambios, pregunta otra cosa o no se puede saber.',
      },
    });
  }

  /**
   * Prepared for the next cycle (not wired yet): whether a text of Vex
   * promises an action, describes something or asks.
   */
  isWritePromise(text: string): Promise<ClassifierVerdict<WritePromiseReading>> {
    return this.ask<WritePromiseReading>({
      question: 'write_promise',
      state: `Texto de Vex: ${clip(text)}`,
      instructions:
        'Clasifica el texto de un asistente de una tienda según lo que le dice a la persona.',
      criteria: {
        promise:
          'Promete hacer, aplicar, crear, cambiar o encargarse de algo en el sistema (voy a, ya lo hago, lo aplico, me encargo).',
        description:
          'Describe datos, resultados o cómo se hace algo, sin comprometerse a ejecutar un cambio.',
        question:
          'Pregunta a la persona o le pide un dato o una decisión antes de seguir.',
      },
    });
  }

  /**
   * Whether the person's request needs a capability the catalog lacks. The
   * deterministic catalog check always runs first and wins.
   */
  needsMissingTool(
    request: string,
    catalogSummary: string,
  ): Promise<ClassifierVerdict<MissingToolReading>> {
    return this.ask<MissingToolReading>({
      question: 'missing_tool',
      state: `Lo que pide la persona: ${clip(request)}\nResumen del catálogo de Vendix: ${clip(catalogSummary)}`,
      instructions:
        'Decide si lo que pide la persona en una tienda Vendix ya se puede hacer con alguna capacidad del catálogo resumido, o si de verdad falta.',
      criteria: {
        exists:
          'Alguna capacidad del catálogo ya lo hace, aunque sea en parte o con otro nombre.',
        missing:
          'Ninguna capacidad del catálogo lo hace y la petición es concreta: es una capacidad que falta.',
        unclear:
          'La petición es vaga, mezcla varias cosas o no alcanza para decidir.',
      },
    });
  }

  private async ask<T extends string>(
    q: ChoiceQuestion<T>,
  ): Promise<ClassifierVerdict<T>> {
    const result = await this.client.ask(VEX_CLASSIFIER_PROFILE, {
      label: q.question,
      state: q.state,
      questions: {
        [QUESTION_ID]: { instructions: q.instructions, criteria: q.criteria },
      },
    });
    const verdict = (result.answers[QUESTION_ID] ?? {
      value: 'unavailable',
      reason: 'config_error',
      latency_ms: result.latency_ms,
    }) as ClassifierVerdict<T>;
    if (verdict.value !== 'unavailable') await this.charge();
    return verdict;
  }

  /** QUI-1477 — one answered classification of the store's AI balance. */
  private async charge(): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!this.aiPool || !storeId) return;
    const callId = randomUUID();
    const base = RequestContextService.getRequestId() ?? 'internal';
    try {
      await this.aiPool.consumeUse(
        storeId,
        'classification',
        1,
        `${base}:vex-classifier:${callId}:pool`,
        { userId: RequestContextService.getUserId() ?? null },
      );
    } catch {
      // The pool logs its own failures; the verdict never waits for them.
    }
  }
}
