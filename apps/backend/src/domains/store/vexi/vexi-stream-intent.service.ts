import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';

/**
 * What the browser reports about the screen the user is looking at.
 *
 * Treated as **untrusted input**. It is interpolated into the prompt so Vexi
 * can say "veo que estás en el POS", and it is never consulted to authorize
 * anything: a client that claims `visible_modules: ['payroll']` gets a
 * chattier assistant, not access to payroll. Authorization stays where it
 * already is — the permission filter on the tool catalog and the guards behind
 * every endpoint.
 */
export interface VexiUiContext {
  /** Router path, e.g. `/admin/pos`. */
  route?: string;
  /** Module keys currently reachable in the sidebar. */
  visible_modules?: string[];
  /** Hidden modules with the layer that blocks each one. */
  hidden_modules?: Array<{ key: string; blocked_by: string }>;
  /** Shape of the POS cart when the user is standing in it. */
  pos?: {
    item_count?: number;
    total?: number;
    customer?: string | null;
  };
}

export interface VexiStreamIntent {
  conversation_id: number;
  content: string;
  ui_context?: VexiUiContext;
  user_id?: number;
  /** Handles of the documents this turn carries (`att_41`), never bytes. */
  attachment_ids?: string[];
  /**
   * Whether this turn should also be spoken. Travels with the intent for the
   * same reason the UI context does: it describes one turn, and the person can
   * switch modes between turns of the same conversation.
   */
  speak?: boolean;
  /**
   * Replay of a turn whose transport dropped before it produced anything.
   *
   * Tells `sendMessageStream` the `user` row already exists. Necessary because
   * that row is written before the model is called, so a turn that died mid-flight
   * left it behind and a retry would duplicate the person's question.
   */
  skip_user_message?: boolean;
  /**
   * Turno de continuación del plan interno (sin mensaje de la persona). El
   * `content` viaja vacío; el objetivo lo compone `sendMessageStream`.
   */
  continuation?: 'approved' | 'rejected' | 'resume';
  /** Opaque id of a decided write batch when resuming from a batch card. */
  batch_id?: string;
  /**
   * Apps F4 — contexto de diseño compuesto en el servidor para el chat lateral
   * del constructor de apps. Nunca se acepta desde el DTO público de ai-chat.
   */
  design_context?: {
    app_kind: string;
    prompt_context: string;
    allowed_tools: string[];
  };
}

/**
 * Just long enough for the browser to receive the id and open the EventSource.
 * Anything longer is a replayable handle to someone else's prompt.
 */
const INTENT_TTL_SECONDS = 60;

/** Vigencia del claim de turno por conversación. */
const TURN_TTL_SECONDS = 600;

/** Vigencia del lock idempotente de continuación de un lote (evita doble respuesta entre pestañas). */
const BATCH_CONTINUATION_TTL_SECONDS = 300;

/** Ceiling of the in-process fallback used only while Redis is unreachable. */
const LOCAL_BATCH_CLAIMS_MAX = 500;

const RELEASE_IF_OWNER_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

/**
 * Two-step handshake for the chat SSE endpoint.
 *
 * `EventSource` cannot send a body, so the previous design put the user's
 * message in `?content=`. That writes every question a user ever asks into the
 * access logs, next to the JWT that is also in the query string. The message
 * now travels in a `POST` body and the SSE call carries only an opaque,
 * single-use, short-lived id.
 *
 * The UI context rides along here rather than through a separate endpoint
 * because it describes one specific turn. Sent out of band it would race the
 * user: the prompt could end up describing a screen they already left.
 */
@Injectable()
export class VexiStreamIntentService {
  /** Fallback claims while Redis is down; same TTL as the Redis key, bounded. */
  private readonly localBatchClaims = new Map<
    string,
    { streamId: string; expiresAt: number }
  >();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async create(intent: VexiStreamIntent): Promise<string> {
    const streamId = randomUUID();
    await this.redis.set(
      this.key(streamId),
      JSON.stringify(intent),
      'EX',
      INTENT_TTL_SECONDS,
    );
    return streamId;
  }

  /**
   * Reads and consumes the intent. Single use: a reconnecting EventSource must
   * ask for a new id rather than silently re-running the same turn — browsers
   * reconnect automatically on any transport hiccup, and an idempotent-looking
   * replay of an agent turn can re-execute tools.
   */
  async consume(
    streamId: string,
    userId: number | undefined,
  ): Promise<VexiStreamIntent | null> {
    const raw = await this.redis.getdel(this.key(streamId));
    if (!raw) return null;

    const intent = JSON.parse(raw) as VexiStreamIntent;

    // The id is opaque and short-lived, but it is still a bearer handle: bind
    // it to the user who created it so a leaked id cannot be spent by anyone
    // else's session.
    if (intent.user_id !== undefined && intent.user_id !== userId) return null;

    return intent;
  }

  /** The intent is still waiting for whoever starts it. Never consumes it. */
  async isPending(streamId: string): Promise<boolean> {
    return (await this.redis.exists(this.key(streamId))) === 1;
  }

  /**
   * Marca `streamId` como el único turno vigente de la conversación. Un turno
   * nuevo desplaza al anterior: el bucle del agente consulta `isCurrentTurn`
   * entre iteraciones y se detiene si ya no es el vigente.
   *
   * Un fallo de Redis nunca debe romper el turno: solo se pierde la capacidad
   * de cancelar al anterior.
   */
  async claimTurn(conversationId: number, streamId: string): Promise<void> {
    try {
      await this.redis.set(
        this.turnKey(conversationId),
        streamId,
        'EX',
        TURN_TTL_SECONDS,
      );
    } catch {
      // Sin claim no hay cancelación; el turno sigue.
    }
  }

  /**
   * `true` salvo que otro turno haya reclamado la conversación después. Ante
   * cualquier error de infraestructura (o clave ausente) responde `true`: jamás
   * se aborta un turno por un fallo de Redis.
   */
  async isCurrentTurn(
    conversationId: number,
    streamId: string,
  ): Promise<boolean> {
    try {
      const current = await this.redis.get(this.turnKey(conversationId));
      return current === null || current === streamId;
    } catch {
      return true;
    }
  }

  /**
   * Atomic idempotent claim for resuming Vex after a write-batch decision.
   * Ensures double clicks, reloads or two open tabs never launch two
   * continuation turns for the same batch.
   */
  async claimBatchContinuation(
    conversationId: number,
    batchId: string,
    streamId: string,
  ): Promise<boolean> {
    const key = this.batchContinuationKey(conversationId, batchId);
    try {
      const result = await this.redis.set(
        key,
        streamId,
        'EX',
        BATCH_CONTINUATION_TTL_SECONDS,
        'NX',
      );
      return result === 'OK';
    } catch {
      if (this.localBatchClaim(key)) return false;
      if (this.localBatchClaims.size >= LOCAL_BATCH_CLAIMS_MAX) {
        // Oldest first (Map keeps insertion order).
        const oldest = this.localBatchClaims.keys().next().value;
        if (oldest !== undefined) this.localBatchClaims.delete(oldest);
      }
      this.localBatchClaims.set(key, {
        streamId,
        expiresAt: Date.now() + BATCH_CONTINUATION_TTL_SECONDS * 1000,
      });
      return true;
    }
  }

  async isBatchContinuationClaimed(
    conversationId: number,
    batchId: string,
  ): Promise<boolean> {
    const key = this.batchContinuationKey(conversationId, batchId);
    try {
      return (await this.redis.get(key)) !== null;
    } catch {
      return this.localBatchClaim(key) !== null;
    }
  }

  /**
   * Releases the batch continuation claim only if `streamId` still owns it
   * (called when a turn ends without narrating the batch — it failed, or it
   * was cut before the model said anything — so a reload or retry can still
   * resume it).
   */
  async releaseBatchContinuation(
    conversationId: number,
    batchId: string,
    streamId: string,
  ): Promise<void> {
    const key = this.batchContinuationKey(conversationId, batchId);
    try {
      await this.redis.eval(RELEASE_IF_OWNER_LUA, 1, key, streamId);
    } catch {
      if (this.localBatchClaim(key)?.streamId === streamId) {
        this.localBatchClaims.delete(key);
      }
    }
  }

  /** Live local fallback claim for `key`, dropping it once expired. */
  private localBatchClaim(
    key: string,
  ): { streamId: string; expiresAt: number } | null {
    const claim = this.localBatchClaims.get(key);
    if (!claim) return null;
    if (claim.expiresAt <= Date.now()) {
      this.localBatchClaims.delete(key);
      return null;
    }
    return claim;
  }

  private batchContinuationKey(conversationId: number, batchId: string): string {
    return `vex:batch-continuation:${conversationId}:${batchId}`;
  }

  private turnKey(conversationId: number): string {
    return `vexi:turn:${conversationId}`;
  }

  private key(streamId: string): string {
    return `vexi:stream-intent:${streamId}`;
  }
}
