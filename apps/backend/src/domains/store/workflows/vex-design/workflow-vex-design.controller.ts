import {
  BadRequestException,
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
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import {
  ErrorCodes,
  VendixHttpException,
} from '@common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { AIChatService } from '../../ai-chat/ai-chat.service';
import { FINISH_TURN_TOOL } from '../../../../ai-engine/tools/domains/turn.tools';
import { WorkflowAccessPolicy } from '../access/workflow-access.policy';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { WorkflowAiService } from '../ai/workflow-ai.service';
import { DesignChatStreamIntentDto } from '../../apps/vex-design/vex-design.dto';
import { VexFlowDiscardDto } from './workflow-vex-design.dto';
import { WorkflowVexDesignService } from './workflow-vex-design.service';
import {
  VEX_FLOW_DESIGN_CONVERSATION_SURFACE,
  VEX_FLOW_DESIGN_PLAN_FEATURES,
  VEX_FLOW_DESIGN_TOOL_NAMES,
  VEX_FLOW_DESIGN_USAGE_PURPOSE,
  VexFlowDesignState,
  flowDesignKind,
} from './workflow-vex-design.types';

/** Herramientas permitidas en los turnos de «Diseñar con Vex» del editor de flujos. */
const FLOW_DESIGN_TURN_TOOLS: string[] = [...VEX_FLOW_DESIGN_TOOL_NAMES, FINISH_TURN_TOOL];

const WRITE_TOOLS = new Set<string>(['vex_flow_apply', 'vex_flow_discard']);

/**
 * QUI-1094 — «Diseñar con Vex» en el editor de flujos. Mismo flujo SSE de Vex
 * que el editor de apps (QUI-1091), acotado al flujo abierto y a las
 * herramientas `vex_flow_*`. Lo gobierna un solo switch de plan,
 * `ai_workflow_nodes_enabled` (el mismo de los nodos de IA): sin él, 403
 * `PLAN_MODULE_NOT_INCLUDED` con el detalle del paywall de IA Business.
 */
@Controller('store/workflows/vex-design')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('flows')
export class WorkflowVexDesignController {
  constructor(
    private readonly design: WorkflowVexDesignService,
    private readonly chatService: AIChatService,
    private readonly ai: WorkflowAiService,
    private readonly access: WorkflowAccessPolicy,
    private readonly responseService: ResponseService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  /**
   * Handshake previo al SSE: valida plan, acceso de diseño al flujo y el hilo,
   * sincroniza el borrador del editor y emite el `stream_id`.
   */
  @Permissions('store:workflows:design')
  @Post(':definitionId/stream-intent')
  async createStreamIntent(
    @Param('definitionId', ParseIntPipe) definitionId: number,
    @Body() dto: DesignChatStreamIntentDto,
  ) {
    const { storeId, userId } = this.requireActor();
    await this.assertPlan(storeId);
    await this.access.assertCanDesign(definitionId);

    const content = dto.content.trim();
    if (!content) {
      throw new BadRequestException('Escribe qué quieres que Vex haga en el flujo.');
    }

    const kind = flowDesignKind(definitionId);
    let conversationId: number;
    if (dto.conversation_id) {
      const existing = await this.chatService.getConversation(dto.conversation_id);
      const metadata = existing?.metadata as Record<string, unknown> | null | undefined;
      if (
        metadata?.agent_key !== 'vex' ||
        metadata?.surface !== VEX_FLOW_DESIGN_CONVERSATION_SURFACE ||
        metadata?.app_kind !== kind
      ) {
        throw new BadRequestException(
          'La conversación no pertenece a «Diseñar con Vex» de este flujo.',
        );
      }
      conversationId = dto.conversation_id;
    } else {
      const conversation = await this.chatService.createConversation(
        { agent_key: 'vex', title: `Diseño del flujo ${definitionId}` },
        {
          surface: VEX_FLOW_DESIGN_CONVERSATION_SURFACE,
          app_kind: kind,
          definition_id: definitionId,
        },
      );
      conversationId = conversation.id;
    }

    let session;
    try {
      session = await this.design.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        definitionId,
        draft: dto.draft,
      });
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }

    const promptContext = await this.design.buildPromptContext(storeId, conversationId);
    if (!promptContext) {
      throw new BadRequestException('No fue posible preparar el borrador del flujo para Vex.');
    }

    const streamId = await this.chatService.createDesignStreamIntent(
      conversationId,
      content,
      {
        app_kind: kind,
        prompt_context: promptContext,
        allowed_tools: FLOW_DESIGN_TURN_TOOLS,
      },
    );

    return this.responseService.success(
      {
        conversation_id: conversationId,
        stream_id: streamId,
        replay_enabled: true,
        history_depth: session.history.length,
        can_discard: session.history.length > 0,
      },
      'Stream de diseño listo',
    );
  }

  /**
   * SSE del editor de flujos: los frames de Vex más un frame `flow_draft` cada
   * vez que Vex aplica o deshace un cambio validado; el editor lo pinta en el
   * lienzo y lo guarda como borrador (nunca se publica).
   */
  @Permissions('store:workflows:design')
  @Sse(':definitionId/stream')
  streamDesignChat(
    @Param('definitionId', ParseIntPipe) definitionId: number,
    @Query('conversation_id') rawConversationId: string,
    @Query('stream_id') streamId: string,
    @Query('after_sequence') afterSequence?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<MessageEvent> {
    const conversationId = Number.parseInt(rawConversationId, 10);
    const requestContext = RequestContextService.getContext();
    const storeId = requestContext?.store_id;
    const kind = flowDesignKind(definitionId);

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
          const plan = await this.planDenial(storeId);
          if (plan) {
            emit({ type: 'error', error: plan.message, code: 'PLAN_MODULE_NOT_INCLUDED' });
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
              if (state && state.definition_id === definitionId) {
                emit(this.draftFrame(state, chunk.tool?.name === 'vex_flow_discard'));
              }
            }

            if (chunk.type === 'done' || chunk.type === 'error') {
              // El turno se cuenta en el primer frame terminal que se vea, venga
              // del SSE original o de una reconexión (`after_sequence`); el
              // `stream_id` lo marca para no contarlo dos veces.
              const firstSight = streamId
                ? await this.design.claimTurnUsage(storeId, streamId)
                : (afterSequence ?? lastEventId) === undefined;
              if (firstSight) await this.recordUsage(definitionId, chunk);
              subscriber.complete();
            }
          }
          subscriber.complete();
        } catch (error: unknown) {
          emit({
            type: 'error',
            error: (error as Error)?.message ?? 'Error en el stream de diseño del flujo.',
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

  /** Botón «Deshacer» del panel: revierte el último cambio de Vex. */
  @Permissions('store:workflows:design')
  @Post(':definitionId/conversations/:conversationId/discard')
  async discardLast(
    @Param('definitionId', ParseIntPipe) definitionId: number,
    @Param('conversationId', ParseIntPipe) conversationId: number,
    @Body() dto?: VexFlowDiscardDto,
  ) {
    const { storeId } = this.requireActor();
    await this.assertPlan(storeId);
    await this.access.assertCanDesign(definitionId);
    await this.chatService.getConversation(conversationId);
    const state = await this.design.getState(storeId, conversationId);
    if (!state || state.definition_id !== definitionId) {
      throw new BadRequestException('No hay un borrador de Vex abierto para este flujo.');
    }
    const result = await this.design.discardLast(storeId, conversationId, dto?.draft);
    if (!result.ok) throw new BadRequestException(result.error);
    return this.responseService.success(result, 'Cambio deshecho');
  }

  private draftFrame(state: VexFlowDesignState, discard: boolean) {
    return {
      type: 'flow_draft',
      op: discard ? 'discard' : 'apply',
      definition_id: state.definition_id,
      definition: state.definition,
      summary: state.summary,
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  /** Un turno de Vex en el editor se contabiliza en el uso de IA de flujos. */
  private async recordUsage(
    definitionId: number,
    chunk: { type: string; model?: string; usage?: { totalTokens?: number } },
  ): Promise<void> {
    await this.ai.recordUsage({
      purpose: VEX_FLOW_DESIGN_USAGE_PURPOSE,
      status: chunk.type === 'done' ? 'success' : 'failed',
      appKey: 'vex',
      model: chunk.model ?? null,
      tokens: { total: chunk.usage?.totalTokens ?? 0 },
      definitionId,
    });
  }

  private async planDenial(storeId: number): Promise<VendixHttpException | null> {
    // Una sola consulta del plan para los dos interruptores (nodos de IA y Vex
    // en los editores): solo lanza (con el detalle del paywall del primero
    // apagado) cuando un switch es `false`; `null` o error al resolver permiten.
    try {
      await this.planFeatures?.assertIncludesAll(VEX_FLOW_DESIGN_PLAN_FEATURES, storeId);
      return null;
    } catch (error) {
      if (error instanceof VendixHttpException) return error;
      throw error;
    }
  }

  private async assertPlan(storeId: number): Promise<void> {
    const denial = await this.planDenial(storeId);
    if (denial) throw denial;
  }

  private requireActor(): { storeId: number; userId: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context?.user_id) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return { storeId: context.store_id, userId: context.user_id };
  }
}
