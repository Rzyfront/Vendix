import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Headers,
  Sse,
  MessageEvent,
  ParseIntPipe,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { AIChatService } from './ai-chat.service';
import { ResponseService } from '../../../common/responses/response.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  AiAccessGuard,
  RequireAIFeature,
} from '../subscriptions/guards/ai-access.guard';
import {
  CreateConversationDto,
  SendMessageDto,
  ConversationQueryDto,
  StreamIntentDto,
  UpdateConversationTitleDto,
  SaveFollowupDto,
  MuteFollowupsDto,
  SynthesizeChatSpeechDto,
  TurnRefDto,
  TurnVoiceDto,
} from './dto';
import { SkipSubscriptionGate } from '../subscriptions/decorators/skip-subscription-gate.decorator';
import { VexFollowupService } from './vex-followup.service';

/**
 * T24: `ai_messages.cost_usd` is the provider's real cost, internal to the
 * platform. Message rows leave the store API without it.
 */
export function withoutMessageCost<T extends object>(conversation: T): T {
  if (!('messages' in conversation) || !Array.isArray(conversation.messages))
    return conversation;
  const rows = conversation.messages as Array<Record<string, unknown>>;
  const messages = rows.map(({ cost_usd: _cost, ...rest }) =>
    'metadata' in rest
      ? { ...rest, metadata: withoutNestedCost(rest.metadata) }
      : rest,
  );
  return { ...conversation, messages };
}

/**
 * P2-6: rows persisted before the fix keep `metadata.objective.budget.cost_usd`.
 * Drops every `cost_usd` key at read time; the stored row is untouched.
 */
function withoutNestedCost(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.map((item) => withoutNestedCost(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'cost_usd') continue;
    out[key] = withoutNestedCost(item, depth + 1);
  }
  return out;
}

@Controller('store/ai-chat')
export class AIChatController {
  constructor(
    private readonly chatService: AIChatService,
    private readonly responseService: ResponseService,
    private readonly followups: VexFollowupService,
  ) {}

  // Gate de Vex (paso 3): cuando la conversación es de `agent_key='vex'` el
  // servicio aplica rol owner/admin + `settings.vex.enabled` +
  // `AiAccessGuard('vex_agent')` inline. No hay `@Roles` ni `VexEnabledGuard`
  // acá a propósito: este controlador también sirve a Vexi y a los cajeros,
  // y el gate solo existe para los turnos de Vex.
  @Post('conversations')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('conversations')
  async createConversation(@Body() dto: CreateConversationDto) {
    await this.chatService.assertInternalVexiRetired(null, dto);
    const conversation = await this.chatService.createConversation(dto);
    return this.responseService.success(conversation, 'Conversation created');
  }

  // `?agent_key=` separa los hilos por agente (paso 4): Vex ve solo Vex,
  // Vexi ve Vexi más los legacy sin `agent_key`, y el listado sin filtro
  // excluye los hilos de Vex para que el dock nunca liste lo que no abre.
  @Get('conversations')
  async listConversations(@Query() query: ConversationQueryDto) {
    const result = await this.chatService.listConversations(query);
    return this.responseService.success(
      result.data.map(withoutMessageCost),
      'Conversations retrieved',
      result.meta,
    );
  }

  /** Turnos de Vex que siguen trabajando o terminaron sin que la persona los vea. */
  @Get('turns')
  async listTurns() {
    const turns = await this.chatService.listTurns();
    return this.responseService.success(turns, 'Turns retrieved');
  }

  /**
   * «Detener»: salir de la ventana ya no detiene el turno, esto sí. Sin gate de
   * suscripción a propósito: parar el gasto nunca puede quedar bloqueado.
   */
  @Post('conversations/:id/turn/stop')
  @SkipSubscriptionGate()
  async stopTurn(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TurnRefDto,
  ) {
    const result = await this.chatService.stopTurn(id, dto.stream_id);
    return this.responseService.success(result, 'Turn stopped');
  }

  /** La persona ya vio cómo terminó: el aviso se retira en todas partes. */
  @Post('conversations/:id/turn/seen')
  @SkipSubscriptionGate()
  async markTurnSeen(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TurnRefDto,
  ) {
    await this.chatService.markTurnSeen(id, dto.stream_id);
    return this.responseService.success(null, 'Turn seen');
  }

  /**
   * QUI-1446 · Resumen corto para leer en voz alta cómo terminó. Solo la
   * primera pestaña o equipo que lo pide lo recibe: así suena una sola vez.
   */
  @Post('conversations/:id/turn/voice')
  @SkipSubscriptionGate()
  async claimTurnVoice(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TurnVoiceDto,
  ) {
    const result = await this.chatService.claimTurnVoice(
      id,
      dto.stream_id,
      dto.discreet === true,
    );
    return this.responseService.success(result, 'Turn voice');
  }

  /** QUI-1541 · La persona calló la voz: la respuesta sigue, solo en texto. */
  @Post('conversations/:id/turn/voice/stop')
  @SkipSubscriptionGate()
  async silenceTurn(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: TurnRefDto,
  ) {
    await this.chatService.silenceTurn(id, dto.stream_id);
    return this.responseService.success(null, 'Turn voice stopped');
  }

  @Get('conversations/:id')
  async getConversation(@Param('id', ParseIntPipe) id: number) {
    const conversation = await this.chatService.getConversationWithTurn(id);
    return this.responseService.success(
      withoutMessageCost(conversation),
      'Conversation retrieved',
    );
  }

  @Get('conversations/:id/purge-preview')
  async purgePreview(@Param('id', ParseIntPipe) id: number) {
    const preview = await this.chatService.previewConversationPurge(id);
    return this.responseService.success(preview, 'Purge preview retrieved');
  }

  // Borrado físico: solo el dueño y solo hilos de Vex (lo valida el servicio).
  @Delete('conversations/:id')
  async purgeConversation(@Param('id', ParseIntPipe) id: number) {
    const result = await this.chatService.purgeConversation(id);
    return this.responseService.success(result, 'Conversation deleted');
  }

  @Post('conversations/:id/messages')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  async sendMessage(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendMessageDto,
  ) {
    await this.chatService.assertInternalVexiRetired(id, dto);
    const result = await this.chatService.sendMessage(id, dto);
    return this.responseService.success(result, 'Message sent');
  }

  /**
   * Handshake that precedes the SSE connection.
   *
   * `EventSource` cannot send a body, and the previous design worked around
   * that with `?content=`, which put every question the user ever typed into
   * the access logs beside the JWT. The message travels here in a POST body
   * and the stream call carries only a short-lived opaque id.
   */
  @Post('conversations/:id/stream-intent')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  async createStreamIntent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: StreamIntentDto,
  ) {
    await this.chatService.assertInternalVexiRetired(id, {});
    const streamId = await this.chatService.createStreamIntent(id, dto);
    return this.responseService.success(
      {
        stream_id: streamId,
        ...{ replay_enabled: true },
      },
      'Stream ready',
    );
  }

  @Sse('conversations/:id/stream')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  streamMessage(
    @Param('id') id: string,
    @Query('stream_id') streamId: string,
    @Query('after_sequence') afterSequence?: string,
    @Query('objective_id') objectiveId?: string,
    @Query('checkpoint') checkpoint?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<MessageEvent> {
    const conversationId = parseInt(id, 10);

    // Captured HERE, synchronously, while the request's AsyncLocalStorage
    // context is still alive. Nest subscribes to this Observable after the
    // handler returns and the interceptor's ALS scope has been torn down, so
    // everything inside the deferred body — tenant scoping in
    // `StorePrismaService`, the business snapshot, every tool the agent runs —
    // would otherwise fail with "no request context". Re-entering the captured
    // context with `run()` is what makes the whole agent turn tenant-aware.
    const requestContext = RequestContextService.getContext();

    return new Observable<MessageEvent>((subscriber) => {
      // Disconnect only detaches this reader and silences the voice: the turn
      // keeps working and is resumed with `after_sequence`. «Detener» is its
      // own endpoint (`turn/stop`).
      const abort = new AbortController();

      // Keeps the connection alive through the quiet stretches of a turn.
      //
      // The quietest window of a spoken turn is the one right AFTER the text
      // finished: the segmenter flushes its tail and the synthesizer works
      // through it, emitting nothing meanwhile. Any intermediary with an idle
      // read timeout kills the socket there, the browser reports a transport
      // error with no HTTP status to show for it, and the person sees "se cayó
      // la conexión" on a turn whose answer was already generated and persisted.
      //
      // Written as a `setInterval` inside this Observable and NOT as
      // `merge(frames$, interval(...))` — the shape the notifications stream
      // uses — because `merge` only completes once every source completes, and
      // an `interval` never does. Merging would keep this response open forever
      // and defeat the `subscriber.complete()` below, which is what makes the
      // browser close promptly on `done`.
      //
      // The frame carries no `type`, so the client's `ai-chunk` listener never
      // sees it: what matters is bytes on the wire, not their meaning. 15 s
      // rather than the 30 s of the notifications stream because this path also
      // has to survive intermediaries whose idle limit is 30 s, and three
      // latidos inside nginx's 60 s default is the margin that makes a single
      // dropped one harmless.
      const heartbeat = setInterval(() => {
        subscriber.next({ data: `: heartbeat ${Date.now()}` } as MessageEvent);
      }, 15_000);

      const stream = async () => {
        try {
          for await (const chunk of this.chatService.sendMessageStream(
            conversationId,
            streamId,
            abort.signal,
            {
              ...((afterSequence ?? lastEventId) !== undefined
                ? { after_sequence: Number(afterSequence ?? lastEventId) }
                : {}),
              ...(objectiveId ? { objective_id: objectiveId } : {}),
              ...(checkpoint !== undefined
                ? { checkpoint: Number(checkpoint) }
                : {}),
            },
          )) {
            subscriber.next({
              data: JSON.stringify(chunk),
              type: 'ai-chunk',
              ...(chunk.replay ? { id: String(chunk.replay.sequence) } : {}),
            } as MessageEvent);

            if (chunk.type === 'done' || chunk.type === 'error') {
              // Complete the subscriber so the browser closes promptly, but do
              // NOT `return`: leaving the `for await` early calls
              // `generator.return()`, which abandons the generator at its last
              // `yield` and skips everything after the loop — including the
              // writes that persist the assistant reply and its tool trace.
              // `done` is the final chunk, so draining costs one more tick.
              subscriber.complete();
            }
          }
          subscriber.complete();
        } catch (error: any) {
          subscriber.next({
            data: JSON.stringify({ type: 'error', error: error.message }),
            type: 'ai-chunk',
          } as MessageEvent);
          subscriber.complete();
        }
      };

      if (requestContext) {
        RequestContextService.run(requestContext, stream);
      } else {
        void stream();
      }

      // Runs on client disconnect and on `subscriber.complete()`. Harmless in the
      // completion case: `done` is the last frame, so by then the queue is empty.
      // Clearing the heartbeat here is what keeps a finished turn from leaving a
      // timer alive for the life of the process — one per turn adds up fast.
      return () => {
        clearInterval(heartbeat);
        abort.abort();
      };
    });
  }

  /**
   * QUI-1298 (M3): síntesis bajo demanda con la voz de Vexi (ej. «Probar voz»
   * desde el panel). Comparte las reglas de acceso del chat de Vexi —no exige
   * rol OWNER/ADMIN ni `VexEnabledGuard`— y aplica `realtime_voice` + cupo
   * compartido de voz.
   */
  @Post('speech')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('realtime_voice')
  async synthesizeSpeech(@Body() dto: SynthesizeChatSpeechDto) {
    const result = await this.chatService.synthesizeVexiSpeech(dto.text);
    return this.responseService.success(result, 'Audio generado');
  }

  @Patch('conversations/:id/archive')
  async archiveConversation(@Param('id', ParseIntPipe) id: number) {
    const conversation = await this.chatService.archiveConversation(id);
    return this.responseService.success(conversation, 'Conversation archived');
  }

  @Patch('conversations/:id/title')
  async updateTitle(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateConversationTitleDto,
  ) {
    const conversation = await this.chatService.updateTitle(id, dto.title);
    return this.responseService.success(conversation, 'Title updated');
  }

  /** Guardar la ficha de seguimiento: crea el recordatorio en la bitácora. */
  @Post('conversations/:id/followups/:followupId/save')
  async saveFollowup(
    @Param('id', ParseIntPipe) id: number,
    @Param('followupId', ParseUUIDPipe) followupId: string,
    @Body() dto: SaveFollowupDto,
  ) {
    const result = await this.followups.save(id, followupId, dto);
    return this.responseService.success(result, 'Follow-up saved');
  }

  /** «No»: descarta la ficha y no vuelve a sugerirse. */
  @Post('conversations/:id/followups/:followupId/dismiss')
  async dismissFollowup(
    @Param('id', ParseIntPipe) id: number,
    @Param('followupId', ParseUUIDPipe) followupId: string,
  ) {
    const result = await this.followups.dismiss(id, followupId);
    return this.responseService.success(result, 'Follow-up dismissed');
  }

  /** «No sugerir en este chat». */
  @Patch('conversations/:id/followups/mute')
  async muteFollowups(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MuteFollowupsDto,
  ) {
    const result = await this.followups.setMuted(id, dto.muted);
    return this.responseService.success(result, 'Follow-up preference updated');
  }
}
