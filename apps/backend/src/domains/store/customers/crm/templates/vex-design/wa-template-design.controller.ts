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
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { Permissions } from '../../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../../auth/guards/permissions.guard';
import {
  AiAccessGuard,
  RequireAIFeature,
} from '../../../../subscriptions/guards/ai-access.guard';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../../../subscriptions/services/plan-feature-gate.service';
import { AIChatService } from '../../../../ai-chat/ai-chat.service';
import { FINISH_TURN_TOOL } from '../../../../../../ai-engine/tools/domains/turn.tools';
import { DesignChatStreamIntentDto } from '../../../../apps/vex-design/vex-design.dto';
import { TEMPLATES_PERMISSIONS } from '../../../../templates/templates-permissions.constant';
import {
  assertDesignConversation,
  streamTemplateDesign,
  templateDesignError,
} from '../../../../templates/vex-design/template-design.helpers';
import { WhatsappTemplatesService } from '../whatsapp-templates.service';
import { WaTemplateDesignService } from './wa-template-design.service';
import {
  WA_TEMPLATE_DESIGN_CONVERSATION_SURFACE,
  WA_TEMPLATE_DESIGN_TOOL_NAMES,
  WaTemplateDesignState,
  isWaTemplateDesignRef,
  waTemplateDesignKind,
} from './wa-template-design.types';

/** Herramientas permitidas en los turnos de «Diseñar con Vex» de plantillas. */
const WA_TEMPLATE_TURN_TOOLS: string[] = [
  ...WA_TEMPLATE_DESIGN_TOOL_NAMES,
  FINISH_TURN_TOOL,
];

const WRITE_TOOLS = new Set<string>([
  'vex_wa_template_apply',
  'vex_wa_template_discard',
]);

/**
 * QUI-1132 (S4) — «Diseñar con Vex» en el editor de plantillas de WhatsApp.
 * Mismo contrato que el chat de diseño del editor de apps (stream-intent, SSE
 * con frames `design_draft`, deshacer y restaurar), acotado a la plantilla
 * abierta (`:kind` = `new` o el id) y a las herramientas `vex_wa_template_*`.
 *
 * El consumo es el de cualquier turno de Vex: `createDesignStreamIntent` exige
 * Vex habilitado (dueño/admin, `settings.vex.enabled`, feature `vex_agent`) y
 * descuenta de la cuota de IA de la tienda; el plan debe incluir `vex_editor`.
 */
@Controller('store/customers/crm/whatsapp-templates/design-chat')
@UseGuards(PermissionsGuard)
export class WaTemplateDesignController {
  constructor(
    private readonly design: WaTemplateDesignService,
    private readonly chatService: AIChatService,
    private readonly responseService: ResponseService,
    private readonly templates: WhatsappTemplatesService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, WaTemplateDesignController.name);
  }

  /**
   * Handshake previo al SSE: valida plan y plantilla, crea o reutiliza el hilo
   * de Vex, sincroniza el borrador del editor y emite el `stream_id`.
   */
  @Permissions('store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Post(':kind/stream-intent')
  async createStreamIntent(
    @Param('kind') rawRef: string,
    @Body() dto: DesignChatStreamIntentDto,
  ) {
    const ref = this.requireRef(rawRef);
    const kind = waTemplateDesignKind(ref);
    const { storeId, userId } = this.requireActor();
    // El botón se ve en todos los planes; diseñar con Vex exige el switch
    // `vex_editor` (403 PLAN_MODULE_NOT_INCLUDED con los planes que lo incluyen).
    await this.planFeatures?.assertIncludes('vex_editor', storeId);

    const content = dto.content.trim();
    if (!content) {
      throw templateDesignError(
        'Escribe qué plantilla quieres diseñar antes de enviar el mensaje a Vex.',
      );
    }
    // The baseline is what is STORED, resolved here (a template of this
    // store), never the draft the editor sends. No AI balance is spent on a
    // template the store cannot open.
    const baselineInvalidBindings = await this.storedBaseline(ref);

    let conversationId: number;
    if (dto.conversation_id) {
      await assertDesignConversation(
        this.chatService,
        dto.conversation_id,
        { surface: WA_TEMPLATE_DESIGN_CONVERSATION_SURFACE, kind },
        'La conversación no pertenece a una sesión de diseño de Vex para esta plantilla.',
      );
      conversationId = dto.conversation_id;
    } else {
      // QUI-1199 r6 H15 · without balance no thread is opened: the stream
      // intent would refuse the turn after leaving an empty conversation.
      await this.chatService.assertAiPoolAvailable();
      const conversation = await this.chatService.createConversation(
        {
          agent_key: 'vex',
          title:
            ref === 'new'
              ? 'Diseño de plantilla de WhatsApp'
              : `Diseño de plantilla de WhatsApp ${ref}`,
        },
        { surface: WA_TEMPLATE_DESIGN_CONVERSATION_SURFACE, app_kind: kind },
      );
      conversationId = conversation.id;
    }

    let session;
    try {
      session = await this.design.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        templateRef: ref,
        draft: dto.draft,
        baselineInvalidBindings,
      });
    } catch (err) {
      throw templateDesignError((err as Error).message);
    }

    const promptContext = await this.design.buildPromptContext(storeId, conversationId);
    if (!promptContext) {
      throw templateDesignError('No fue posible preparar el contexto del borrador para Vex.');
    }

    const streamId = await this.chatService.createDesignStreamIntent(
      conversationId,
      content,
      {
        app_kind: kind,
        prompt_context: promptContext,
        allowed_tools: WA_TEMPLATE_TURN_TOOLS,
      },
    );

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
   * o deshace un cambio validado; el panel lo muestra como propuesta.
   */
  @Permissions('store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Sse(':kind/stream')
  streamDesignChat(
    @Param('kind') rawRef: string,
    @Query('conversation_id') rawConversationId: string,
    @Query('stream_id') streamId: string,
    @Query('after_sequence') afterSequence?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<MessageEvent> {
    const ref = this.requireRef(rawRef);
    const kind = waTemplateDesignKind(ref);
    return streamTemplateDesign({
      chatService: this.chatService,
      kind,
      streamId,
      rawConversationId,
      afterSequence,
      lastEventId,
      writeTools: WRITE_TOOLS,
      draftFrame: async (toolName, storeId, conversationId) => {
        const state = await this.design.getState(storeId, conversationId);
        return state && state.template_ref === ref
          ? this.draftFrame(kind, state, toolName === 'vex_wa_template_discard')
          : null;
      },
    });
  }

  /** Descarta el último cambio de la pila del borrador (undo de un paso). */
  @Permissions('store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE)
  @Post(':kind/conversations/:conversationId/discard')
  async discardLast(
    @Param('kind') rawRef: string,
    @Param('conversationId', ParseIntPipe) conversationId: number,
  ) {
    const ref = this.requireRef(rawRef);
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(conversationId);
    await this.assertSessionRef(storeId, conversationId, ref);
    const result = await this.design.discardLast(storeId, conversationId);
    if (!result.ok) throw templateDesignError(result.error);
    return this.responseService.success(
      this.discardBody(result, 'discard'),
      'Cambio descartado',
    );
  }

  /** Revierte el borrador al documento previo al inicio de la conversación. */
  @Permissions('store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE)
  @Post(':kind/conversations/:conversationId/reset')
  async resetConversation(
    @Param('kind') rawRef: string,
    @Param('conversationId', ParseIntPipe) conversationId: number,
  ) {
    const ref = this.requireRef(rawRef);
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(conversationId);
    await this.assertSessionRef(storeId, conversationId, ref);
    const result = await this.design.resetToInitial(storeId, conversationId);
    if (!result.ok) throw templateDesignError(result.error);
    return this.responseService.success(
      this.discardBody(result, 'reset'),
      'Borrador restaurado al estado previo a la conversación',
    );
  }

  private discardBody(state: WaTemplateDesignState, op: 'discard' | 'reset') {
    return {
      ok: true,
      app_kind: waTemplateDesignKind(state.template_ref),
      document: state.document,
      discarded_summary: op === 'discard' ? state.summary : null,
      touched_block_id: null,
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  private draftFrame(kind: string, state: WaTemplateDesignState, discard: boolean) {
    return {
      type: 'design_draft',
      app_kind: kind,
      op: discard ? 'discard' : 'apply',
      document: state.document,
      summary: discard
        ? 'Último cambio descartado'
        : (state.summary ?? 'Plantilla actualizada'),
      touched_block_id: null,
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  private async assertSessionRef(storeId: number, conversationId: number, ref: string) {
    const state = await this.design.getState(storeId, conversationId);
    if (!state || state.template_ref !== ref) {
      throw templateDesignError('No hay un borrador de Vex abierto para esta plantilla.');
    }
  }

  /** Invalid data the stored template already has; `undefined` for a new one. */
  private async storedBaseline(ref: string): Promise<string[] | undefined> {
    if (ref === 'new') return undefined;
    try {
      return await this.templates.storedInvalidBindings(Number(ref));
    } catch {
      throw templateDesignError(
        'La plantilla que tienes abierta no existe o no está disponible para esta tienda.',
      );
    }
  }

  private requireRef(raw: string): string {
    if (!isWaTemplateDesignRef(raw)) {
      throw templateDesignError('La plantilla no es válida: usa "new" o el id de una plantilla.');
    }
    return raw;
  }

  private requireActor(): { storeId: number; userId: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context?.user_id) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return { storeId: context.store_id, userId: context.user_id };
  }
}
