import {
  Body,
  Controller,
  Headers,
  MessageEvent,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import type { print_format_type_enum } from '@prisma/client';
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AiAccessGuard, RequireAIFeature } from '../../subscriptions/guards/ai-access.guard';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';
import { AIChatService } from '../../ai-chat/ai-chat.service';
import { FINISH_TURN_TOOL } from '../../../../ai-engine/tools/domains/turn.tools';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import { ParsePrintFormatTypePipe } from '../lib/parse-print-format-type.pipe';
import { PRINT_FORMAT_AVAILABILITY } from '../lib/print-format-availability';
import { PrintTemplateDesignService } from './print-template-design.service';
import { PrintTemplateDesignStreamIntentDto } from './print-template-design.dto';
import {
  PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE,
  PRINT_TEMPLATE_DESIGN_TOOL_NAMES,
  PrintTemplateDesignState,
  printTemplateDesignKind,
} from './print-template-design.types';

/** Herramientas permitidas en los turnos de «Diseñar con Vex» de impresión. */
const PRINT_TEMPLATE_TURN_TOOLS: string[] = [...PRINT_TEMPLATE_DESIGN_TOOL_NAMES, FINISH_TURN_TOOL];

const WRITE_TOOLS = new Set<string>(['vex_print_template_apply', 'vex_print_template_discard']);

/** Mismo permiso que guardar un formato o una plantilla de impresión. */
const MANAGE_PERMISSIONS = ['store:settings:update', TEMPLATES_PERMISSIONS.MANAGE] as const;

function designError(message: string): VendixHttpException {
  return new VendixHttpException(ErrorCodes.TEMPLATE_DESIGN_INVALID_001, message);
}

/**
 * QUI-1199 (S9) — «Diseñar con Vex» en el editor de plantillas de impresión.
 * Mismo contrato que el chat de diseño de apps y de WhatsApp (stream-intent,
 * SSE con frames `design_draft`, deshacer y restaurar), acotado al formato
 * abierto (`:formatType`) y a las herramientas `vex_print_template_*`.
 *
 * Cobro (D15): `createDesignStreamIntent` exige Vex habilitado y la bolsa de
 * IA de la tienda (`assertTurnAiPool`, 429 `AI_POOL_001` sin saldo); el turno
 * descuenta de esa bolsa como cualquier turno de Vex. El plan debe incluir
 * `vex_editor`. El editor manual no pasa por aquí: nunca se bloquea.
 */
@Controller('store/templates/print/design-chat')
@UseGuards(PermissionsGuard)
export class PrintTemplateDesignController {
  constructor(
    private readonly design: PrintTemplateDesignService,
    private readonly chatService: AIChatService,
    private readonly responseService: ResponseService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, PrintTemplateDesignController.name);
  }

  /**
   * Handshake previo al SSE: valida plan y formato, crea o reutiliza el hilo
   * de Vex, sincroniza el borrador del editor y emite el `stream_id`.
   */
  @Permissions(...MANAGE_PERMISSIONS)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Post(':formatType/stream-intent')
  async createStreamIntent(
    @Param('formatType', ParsePrintFormatTypePipe) formatType: print_format_type_enum,
    @Body() dto: PrintTemplateDesignStreamIntentDto,
  ) {
    if (PRINT_FORMAT_AVAILABILITY[formatType] === 'not_editable_here') {
      throw designError('Este formato no se diseña desde Plantillas.');
    }
    const kind = printTemplateDesignKind(formatType);
    const { storeId, organizationId, userId } = this.requireActor();
    // El botón se ve en todos los planes; diseñar con Vex exige el switch
    // `vex_editor` (403 PLAN_MODULE_NOT_INCLUDED con los planes que lo incluyen).
    await this.planFeatures?.assertIncludes('vex_editor', storeId);

    const content = dto.content.trim();
    if (!content) {
      throw designError('Escribe qué quieres que Vex haga en la plantilla antes de enviar el mensaje.');
    }

    let conversationId: number;
    if (dto.conversation_id) {
      const existing = await this.chatService.getConversation(dto.conversation_id);
      const metadata = existing?.metadata as Record<string, unknown> | null | undefined;
      if (
        metadata?.agent_key !== 'vex' ||
        metadata?.surface !== PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE ||
        metadata?.app_kind !== kind
      ) {
        throw designError('La conversación no pertenece a «Diseñar con Vex» de este formato.');
      }
      conversationId = dto.conversation_id;
    } else {
      // r5 NIT · without balance no thread is opened: the stream intent would
      // refuse the turn after leaving an empty conversation behind.
      await this.chatService.assertAiPoolAvailable();
      const conversation = await this.chatService.createConversation(
        { agent_key: 'vex', title: 'Diseño de plantilla de impresión' },
        { surface: PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE, app_kind: kind },
      );
      conversationId = conversation.id;
    }

    let session;
    try {
      session = await this.design.initOrSyncSession({
        storeId,
        organizationId,
        userId,
        conversationId,
        formatType,
        draft: dto.draft,
        templateId: dto.template_id,
      });
    } catch (err) {
      throw designError((err as Error).message);
    }

    const promptContext = await this.design.buildPromptContext(storeId, conversationId);
    if (!promptContext) {
      throw designError('No fue posible preparar el borrador de la plantilla para Vex.');
    }

    const streamId = await this.chatService.createDesignStreamIntent(conversationId, content, {
      app_kind: kind,
      prompt_context: promptContext,
      allowed_tools: PRINT_TEMPLATE_TURN_TOOLS,
    });

    return this.responseService.success(
      {
        conversation_id: conversationId,
        stream_id: streamId,
        replay_enabled: true,
        draft: session.current_document,
        history_depth: session.history.length,
        can_discard: session.history.length > 0,
      },
      'Stream de diseño listo',
    );
  }

  /**
   * SSE: los frames de Vex más un frame `design_draft` cada vez que Vex aplica
   * o deshace un cambio validado; el editor lo muestra como propuesta.
   */
  @Permissions(...MANAGE_PERMISSIONS)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Sse(':formatType/stream')
  streamDesignChat(
    @Param('formatType', ParsePrintFormatTypePipe) formatType: print_format_type_enum,
    @Query('conversation_id') rawConversationId: string,
    @Query('stream_id') streamId: string,
    @Query('after_sequence') afterSequence?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<MessageEvent> {
    const kind = printTemplateDesignKind(formatType);
    const conversationId = Number.parseInt(rawConversationId, 10);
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

          for await (const chunk of this.chatService.sendMessageStream(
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

            if (
              chunk.type === 'tool_result' &&
              !chunk.tool?.failed &&
              WRITE_TOOLS.has(chunk.tool?.name ?? '')
            ) {
              const state = await this.design.getState(storeId, conversationId);
              if (state && state.format_type === formatType) {
                emit(this.draftFrame(kind, state, chunk.tool?.name === 'vex_print_template_discard'));
              }
            }

            if (chunk.type === 'done' || chunk.type === 'error') {
              subscriber.complete();
            }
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

  /** «Descartar» la propuesta: revierte el último cambio de Vex. */
  @Permissions(...MANAGE_PERMISSIONS)
  @Post(':formatType/conversations/:conversationId/discard')
  async discardLast(
    @Param('formatType', ParsePrintFormatTypePipe) formatType: print_format_type_enum,
    @Param('conversationId', ParseIntPipe) conversationId: number,
  ) {
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(conversationId);
    await this.assertSessionFormat(storeId, conversationId, formatType);
    const result = await this.design.discardLast(storeId, conversationId);
    if (!result.ok) throw designError(result.error);
    return this.responseService.success(this.discardBody(result, 'discard'), 'Cambio descartado');
  }

  /** Revierte el borrador a la definición previa al inicio de la conversación. */
  @Permissions(...MANAGE_PERMISSIONS)
  @Post(':formatType/conversations/:conversationId/reset')
  async resetConversation(
    @Param('formatType', ParsePrintFormatTypePipe) formatType: print_format_type_enum,
    @Param('conversationId', ParseIntPipe) conversationId: number,
  ) {
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(conversationId);
    await this.assertSessionFormat(storeId, conversationId, formatType);
    const result = await this.design.resetToInitial(storeId, conversationId);
    if (!result.ok) throw designError(result.error);
    return this.responseService.success(
      this.discardBody(result, 'reset'),
      'Borrador restaurado al estado previo a la conversación',
    );
  }

  private discardBody(state: PrintTemplateDesignState, op: 'discard' | 'reset') {
    return {
      ok: true,
      app_kind: printTemplateDesignKind(state.format_type),
      document: state.document,
      discarded_summary: op === 'discard' ? state.summary : null,
      touched_block_id: null,
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  private draftFrame(kind: string, state: PrintTemplateDesignState, discard: boolean) {
    return {
      type: 'design_draft',
      app_kind: kind,
      op: discard ? 'discard' : 'apply',
      document: state.document,
      summary: discard ? 'Último cambio descartado' : (state.summary ?? 'Plantilla actualizada'),
      touched_block_id: null,
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  private async assertSessionFormat(
    storeId: number,
    conversationId: number,
    formatType: print_format_type_enum,
  ) {
    const state = await this.design.getState(storeId, conversationId);
    if (!state || state.format_type !== formatType) {
      throw designError('No hay un borrador de Vex abierto para este formato.');
    }
  }

  private requireActor(): { storeId: number; organizationId: number; userId: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context?.user_id || !context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return { storeId: context.store_id, organizationId: context.organization_id, userId: context.user_id };
  }
}
