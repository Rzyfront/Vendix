import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  type AiConfigKeySource,
  checkAiBaseUrl,
  resolveConfigApiKey,
} from '../ai-config-security';
import {
  DECISIONS_PATH,
  OPENROUTER_ORIGIN,
  VEX_CLASSIFIER_ALLOWED_HOSTS,
  supportsDecisions,
} from '../vex-classifier.service';

/**
 * Cliente genérico de UNA pregunta `choice` del API de decisions
 * (`POST {origin}/api/alpha/decisions`). No conoce ningún dominio: quien lo
 * usa pasa instrucciones y criterios. Nunca lanza y nunca registra el
 * `state` (puede contener datos de negocio). El cobro al ai-pool es del
 * llamador (decisions no pasa por `AIEngineService.run`).
 */

export interface DecisionsHttpResponse {
  status: number;
  json(): Promise<unknown>;
}

export type DecisionsHttpClient = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: 'error';
  },
) => Promise<DecisionsHttpResponse>;

/** Token del cliente HTTP inyectable (por defecto `globalThis.fetch`). */
export const DECISIONS_CHOICE_HTTP = Symbol('DECISIONS_CHOICE_HTTP');

/** Read the row with `AI_CONFIG_KEY_INCLUDE` so its saved key applies. */
export interface DecisionsConfigLike extends AiConfigKeySource {
  model_id?: string | null;
}

export interface DecisionsTarget {
  endpoint: string;
  model: string;
  apiKey: string;
}

export type DecisionsChoiceFailure =
  | 'timeout'
  | 'provider_error'
  | 'invalid_response'
  | 'refusal';

export type DecisionsChoiceResult =
  | { ok: true; choice: string; confidence: number; tokens: number; cost: number }
  | { ok: false; reason: DecisionsChoiceFailure; tokens: number; cost: number };

const QUESTION_KEY = 'q1';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseUsage(body: unknown): { tokens: number; cost: number } {
  const raw = asRecord(asRecord(body)?.usage);
  if (!raw) return { tokens: 0, cost: 0 };
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const total = num(raw.total_tokens) || num(raw.prompt_tokens) + num(raw.completion_tokens);
  const cost =
    typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost > 0 ? raw.cost : 0;
  return { tokens: total, cost };
}

@Injectable()
export class DecisionsChoiceClient {
  private readonly http: DecisionsHttpClient;

  constructor(@Optional() @Inject(DECISIONS_CHOICE_HTTP) http?: DecisionsHttpClient) {
    this.http =
      http ??
      ((url, init) =>
        globalThis.fetch(url, init).then((res) => ({
          status: res.status,
          json: () => res.json() as Promise<unknown>,
        })));
  }

  /** Destino de la llamada o `null` si la config no sirve para decisions. */
  resolveTarget(config: DecisionsConfigLike | null | undefined): DecisionsTarget | null {
    const model = config?.model_id?.trim();
    if (!config || !model || !supportsDecisions(model)) return null;
    const apiKey = resolveConfigApiKey(
      config,
      (name) => process.env[name],
      config.base_url?.trim() || OPENROUTER_ORIGIN,
    ).trim();
    if (!apiKey) return null;
    let origin: string = OPENROUTER_ORIGIN;
    const baseUrl = config.base_url?.trim();
    if (baseUrl) {
      const check = checkAiBaseUrl(baseUrl, VEX_CLASSIFIER_ALLOWED_HOSTS);
      if (!check.ok) return null;
      origin = check.url.origin;
    }
    return { endpoint: `${origin}${DECISIONS_PATH}`, model, apiKey };
  }

  async askChoice(input: {
    target: DecisionsTarget;
    state: string;
    instructions: string;
    criteria: Record<string, string>;
    timeoutMs: number;
  }): Promise<DecisionsChoiceResult> {
    const { target, criteria } = input;
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<DecisionsChoiceResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({ ok: false, reason: 'timeout', tokens: 0, cost: 0 });
      }, input.timeoutMs);
    });
    const fail = (reason: DecisionsChoiceFailure, tokens = 0, cost = 0): DecisionsChoiceResult => ({
      ok: false,
      reason,
      tokens,
      cost,
    });

    const run = (async (): Promise<DecisionsChoiceResult> => {
      let res: DecisionsHttpResponse;
      try {
        res = await this.http(target.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: target.model,
            state: input.state,
            questions: {
              [QUESTION_KEY]: { type: 'choice', instructions: input.instructions, criteria },
            },
          }),
          signal: controller.signal,
          redirect: 'error',
        });
      } catch {
        return fail(timedOut ? 'timeout' : 'provider_error');
      }
      if (res.status < 200 || res.status >= 300) return fail('provider_error');
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        return fail(timedOut ? 'timeout' : 'invalid_response');
      }
      const usage = parseUsage(json);
      const answer = asRecord(asRecord(asRecord(json)?.answers)?.[QUESTION_KEY]);
      if (!answer) return fail('invalid_response', usage.tokens, usage.cost);
      if (answer.type === 'refusal') return fail('refusal', usage.tokens, usage.cost);
      const choice = answer.choice;
      if (
        answer.type !== 'choice' ||
        typeof choice !== 'string' ||
        !Object.prototype.hasOwnProperty.call(criteria, choice)
      ) {
        return fail('invalid_response', usage.tokens, usage.cost);
      }
      const conf = answer.confidence;
      const confidence =
        typeof conf === 'number' && Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0;
      return { ok: true, choice, confidence, tokens: usage.tokens, cost: usage.cost };
    })();

    try {
      return await Promise.race([run, timeout]);
    } catch {
      return fail('provider_error');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
