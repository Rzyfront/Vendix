import {
  Body,
  Controller,
  Headers,
  MessageEvent,
  Optional,
  Param,
  Post,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { AiAccessGuard, RequireAIFeature } from '../subscriptions/guards/ai-access.guard';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../subscriptions/services/plan-feature-gate.service';
import { AIChatService } from '../ai-chat/ai-chat.service';
import { FINISH_TURN_TOOL } from '../../../ai-engine/tools/domains/turn.tools';
import { TEMPLATES_PERMISSIONS } from '../templates/templates-permissions.constant';
import {
  assertDesignConversation,
  streamTemplateDesign,
  templateDesignError,
} from '../templates/vex-design/template-design.helpers';
import { EmailTemplateLibraryService } from '../settings/email-template-library/email-template-library.service';
import { EmailDesignSessionDto, EmailDesignStreamIntentDto } from './email-vex-design.dto';
import { EmailVexDesignService } from './email-vex-design.service';
import {
  EmailTemplateKey,
  VEX_EMAIL_DESIGN_CONVERSATION_SURFACE,
  VEX_EMAIL_DESIGN_TOOL_NAMES,
  VexEmailDesignState,
  VexVariableIssueRef,
  emailDesignKind,
} from './email-vex-design.types';

/**
 * Herramientas permitidas en los turnos de «Diseñar con Vex» del diseñador de correos.
 * QUI-1294: incluye `get_store_settings` (solo lectura, gated por permisos del
 * usuario) para que Vex pueda consultar el `branding`/colores de la tienda
 * antes de afirmar que no los conoce.
 */
export const EMAIL_DESIGN_TURN_TOOLS: string[] = [
  ...VEX_EMAIL_DESIGN_TOOL_NAMES,
  'get_store_settings',
  FINISH_TURN_TOOL,
];

const WRITE_TOOLS = new Set<string>(['vex_email_apply', 'vex_email_discard']);

/**
 * QUI-1131 — «Diseñar con Vex» en el diseñador de plantillas de correo. Mismo
 * flujo SSE de Vex que el editor de apps y el de flujos, acotado a la plantilla
 * abierta y a las herramientas `vex_email_*`. Misma cuota y mismo switch de
 * plan (`vex_editor`) que el editor de apps. `templateId` es `new` mientras la
 * plantilla no se haya guardado.
 */
@Controller('store/marketing/email-templates/vex-design')
@UseGuards(PermissionsGuard)
export class EmailVexDesignController {
  constructor(
    private readonly design: EmailVexDesignService,
    private readonly chatService: AIChatService,
    private readonly responseService: ResponseService,
    private readonly templates: EmailTemplateLibraryService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, EmailVexDesignController.name);
  }

  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Post(':templateId/stream-intent')
  async createStreamIntent(
    @Param('templateId') rawTemplateId: string,
    @Body() dto: EmailDesignStreamIntentDto,
  ) {
    const templateKey = this.requireTemplateKey(rawTemplateId);
    const { storeId, userId } = this.requireActor();
    await this.planFeatures?.assertIncludes('vex_editor', storeId);

    const content = dto.content.trim();
    if (!content) {
      throw templateDesignError('Escribe qué quieres que Vex haga en la plantilla.');
    }
    // The baseline is what is STORED, resolved here (a template of this store),
    // never the draft the editor sends. No AI balance is spent on a template
    // the store cannot open.
    const baselineVariableIssues = await this.storedBaseline(templateKey);

    const kind = emailDesignKind(templateKey);
    let conversationId: number;
    if (dto.conversationId) {
      await assertDesignConversation(
        this.chatService,
        dto.conversationId,
        { surface: VEX_EMAIL_DESIGN_CONVERSATION_SURFACE, kind },
        'La conversación no pertenece a «Diseñar con Vex» de esta plantilla.',
      );
      conversationId = dto.conversationId;
    } else {
      // QUI-1199 · without balance no thread is opened: the stream
      // intent would refuse the turn after leaving an empty conversation.
      await this.chatService.assertAiPoolAvailable();
      const conversation = await this.chatService.createConversation(
        { agent_key: 'vex', title: 'Diseño de plantilla de correo' },
        { surface: VEX_EMAIL_DESIGN_CONVERSATION_SURFACE, app_kind: kind },
      );
      conversationId = conversation.id;
    }

    let session;
    try {
      session = await this.design.initOrSyncSession({
        storeId,
        userId,
        conversationId,
        templateKey: String(templateKey),
        draft: dto.draft,
        baselineVariableIssues,
      });
    } catch (err) {
      throw templateDesignError((err as Error).message);
    }

    const promptContext = await this.design.buildPromptContext(storeId, conversationId);
    if (!promptContext) {
      throw templateDesignError('No fue posible preparar el borrador de la plantilla para Vex.');
    }

    const streamId = await this.chatService.createDesignStreamIntent(conversationId, content, {
      app_kind: kind,
      prompt_context: promptContext,
      allowed_tools: EMAIL_DESIGN_TURN_TOOLS,
    });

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
   * SSE: los frames de Vex más un frame `design_draft` `{ subject, mjml,
   * summary }` cada vez que Vex aplica o deshace un cambio validado.
   */
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('streaming_chat')
  @Sse(':templateId/stream')
  streamDesignChat(
    @Param('templateId') rawTemplateId: string,
    @Query('conversation_id') rawConversationId: string,
    @Query('stream_id') streamId: string,
    @Query('after_sequence') afterSequence?: string,
    @Headers('last-event-id') lastEventId?: string,
  ): Observable<MessageEvent> {
    const kind = emailDesignKind(this.requireTemplateKey(rawTemplateId));
    return streamTemplateDesign({
      chatService: this.chatService,
      kind,
      streamId,
      rawConversationId,
      afterSequence,
      lastEventId,
      writeTools: WRITE_TOOLS,
      draftFrame: async (_tool, storeId, conversationId) => {
        const state = await this.design.getState(storeId, conversationId);
        return state ? this.draftFrame(state) : null;
      },
    });
  }

  /** «Descartar» la propuesta: revierte el último cambio de Vex en la sesión. */
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  @Post(':templateId/discard')
  async discardLast(
    @Param('templateId') rawTemplateId: string,
    @Body() dto: EmailDesignSessionDto,
  ) {
    this.requireTemplateKey(rawTemplateId);
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(dto.conversationId);
    const result = await this.design.discardLast(storeId, dto.conversationId, dto.draft);
    if (!result.ok) throw templateDesignError(result.error);
    return this.responseService.success(result, 'Cambio descartado');
  }

  /** «Nueva conversación»: borra el borrador efímero del hilo. */
  @Permissions('store:email_templates:write', TEMPLATES_PERMISSIONS.MANAGE)
  @Post(':templateId/reset')
  async resetConversation(
    @Param('templateId') rawTemplateId: string,
    @Body() dto: EmailDesignSessionDto,
  ) {
    this.requireTemplateKey(rawTemplateId);
    const { storeId } = this.requireActor();
    await this.chatService.getConversation(dto.conversationId);
    await this.design.reset(storeId, dto.conversationId);
    return this.responseService.success({ ok: true }, 'Conversación reiniciada');
  }

  private draftFrame(state: VexEmailDesignState) {
    return {
      type: 'design_draft',
      subject: state.subject,
      mjml: state.mjml,
      summary: state.summary ?? 'Plantilla actualizada',
      history_depth: state.history_depth,
      can_discard: state.can_discard,
    };
  }

  /** Variable problems the stored template already has; `undefined` for a new one. */
  private async storedBaseline(
    templateKey: EmailTemplateKey,
  ): Promise<VexVariableIssueRef[] | undefined> {
    if (templateKey === 'new') return undefined;
    try {
      return await this.templates.storedVariableBaseline(templateKey);
    } catch {
      throw templateDesignError(
        'La plantilla que tienes abierta no existe o no está disponible para esta tienda.',
      );
    }
  }

  private requireTemplateKey(raw: string): EmailTemplateKey {
    if (raw === 'new') return 'new';
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1) {
      throw templateDesignError('Plantilla de correo no válida.');
    }
    return id;
  }

  private requireActor(): { storeId: number; userId: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context?.user_id) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return { storeId: context.store_id, userId: context.user_id };
  }
}
