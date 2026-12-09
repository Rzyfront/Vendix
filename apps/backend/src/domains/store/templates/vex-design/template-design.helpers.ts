import { MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { AIChatService } from '../../ai-chat/ai-chat.service';

/**
 * The one typed error of the three «Diseñar con Vex» controllers (print,
 * email and WhatsApp): HTTP 400 with `TEMPLATE_DESIGN_INVALID_001` and the
 * message the editor shows.
 */
export function templateDesignError(message: string): VendixHttpException {
  return new VendixHttpException(ErrorCodes.TEMPLATE_DESIGN_INVALID_001, message);
}

/**
 * An existing thread must be a Vex design thread opened on this exact
 * template (same surface and `app_kind`); anything else is rejected.
 */
export async function assertDesignConversation(
  chatService: AIChatService,
  conversationId: number,
  expected: { surface: string; kind: string },
  message: string,
): Promise<void> {
  const existing = await chatService.getConversation(conversationId);
  const metadata = existing?.metadata as Record<string, unknown> | null | undefined;
  if (
    metadata?.agent_key !== 'vex' ||
    metadata?.surface !== expected.surface ||
    metadata?.app_kind !== expected.kind
  ) {
    throw templateDesignError(message);
  }
}

export interface TemplateDesignStreamOptions {
  chatService: AIChatService;
  /** `app_kind` the stream intent was created for. */
  kind: string;
  streamId: string;
  rawConversationId: string;
  afterSequence?: string;
  lastEventId?: string;
  /** Tools that change the draft; a successful one emits a `design_draft` frame. */
  writeTools: ReadonlySet<string>;
  /** Frame to emit after a successful write tool, or `null` when there is none. */
  draftFrame: (toolName: string, storeId: number, conversationId: number) => Promise<unknown | null>;
}

/**
 * SSE of a design chat: the Vex frames plus a `design_draft` frame every time
 * Vex applies or discards a validated change, with a heartbeat and the request
 * context kept inside the stream.
 */
export function streamTemplateDesign(options: TemplateDesignStreamOptions): Observable<MessageEvent> {
  const { chatService, kind, streamId, afterSequence, lastEventId, writeTools, draftFrame } = options;
  const conversationId = Number.parseInt(options.rawConversationId, 10);
  const requestContext = RequestContextService.getContext();
  const storeId = requestContext?.store_id;

  return new Observable<MessageEvent>((subscriber) => {
    const abort = new AbortController();
    const heartbeat = setInterval(() => {
      subscriber.next({ data: `: heartbeat ${Date.now()}` } as MessageEvent);
    }, 15_000);
    const emit = (frame: unknown, id?: string) =>
      subscriber.next({
        data: JSON.stringify(frame),
        type: 'ai-chunk',
        ...(id ? { id } : {}),
      } as MessageEvent);

    const run = async () => {
      try {
        if (!storeId || !Number.isInteger(conversationId) || conversationId < 1) {
          emit({ type: 'error', error: 'Falta un conversation_id válido.' });
          subscriber.complete();
          return;
        }
        for await (const chunk of chatService.sendMessageStream(
          conversationId,
          streamId,
          abort.signal,
          {
            ...((afterSequence ?? lastEventId) !== undefined
              ? { after_sequence: Number(afterSequence ?? lastEventId) }
              : {}),
          },
          { expectedDesignAppKind: kind },
        )) {
          emit(chunk, chunk.replay ? String(chunk.replay.sequence) : undefined);

          if (chunk.type === 'tool_result' && changedTheDraft(chunk.tool, writeTools)) {
            const frame = await draftFrame(chunk.tool?.name ?? '', storeId, conversationId);
            if (frame) emit(frame);
          }
          if (chunk.type === 'done' || chunk.type === 'error') subscriber.complete();
        }
        subscriber.complete();
      } catch (error: unknown) {
        emit({
          type: 'error',
          error: (error as Error)?.message ?? 'Error en el stream de diseño de la plantilla.',
        });
        subscriber.complete();
      }
    };

    if (requestContext) {
      RequestContextService.run(requestContext, run);
    } else {
      void run();
    }

    return () => {
      clearInterval(heartbeat);
      abort.abort();
    };
  });
}

/**
 * A write tool changed the draft only when its result is `ok`. A rejected
 * proposal (the save gate refused it) or a discard with nothing to undo comes
 * back as a recoverable error envelope, never as `failed` (that flag is for
 * exceptions and denied tools): a draft frame then would show the unchanged
 * document as a new proposal.
 */
export function changedTheDraft(
  tool: { name?: string; failed?: boolean; execution?: { status?: string } } | undefined,
  writeTools: ReadonlySet<string>,
): boolean {
  return (
    !!tool &&
    !tool.failed &&
    writeTools.has(tool.name ?? '') &&
    tool.execution?.status === 'ok'
  );
}
