import {
  BadRequestException,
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
import { EmailDesignSessionDto, EmailDesignStreamIntentDto } from './email-vex-design.dto';
import { EmailVexDesignService } from './email-vex-design.service';
import {
  EmailTemplateKey,
  VEX_EMAIL_DESIGN_CONVERSATION_SURFACE,
  VEX_EMAIL_DESIGN_TOOL_NAMES,
  VexEmailDesignState,
  emailDesignKind,
} from './email-vex-design.types';

/** Herramientas permitidas en los turnos de «Diseñar con Vex» del diseñador de correos. */
export const EMAIL_DESIGN_TURN_TOOLS: string[] = [
  ...VEX_EMAIL_DESIGN_TOOL_NAMES,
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
      throw new BadRequestException('Escribe qué quieres que Vex haga en la plantilla.');
    }

    const kind = emailDesignKind(templateKey);
    let conversationId: number;
    if (dto.conversationId) {
      const existing = await this.chatService.getConversation(dto.conversationId);
      const metadata = existing?.metadata as Record<string, unknown> | null | undefined;
      if (
        metadata?.agent_key !== 'vex' ||
        metadata?.surface !== VEX_EMAIL_DESIGN_CONVERSATION_SURFACE ||
        metadata?.app_kind !== kind
      ) {
        throw new BadRequestException(
          'La conversación no pertenece a «Diseñar con Vex» de esta plantilla.',
        );
      }
      conversationId = dto.conversationId;
    } else {
      // QUI-1199 r6 H15 · without balance no thread is opened: the stream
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
      });
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }

    const promptContext = await this.design.buildPromptContext(storeId, conversationId);
    if (!promptContext) {
      throw new BadRequestException('No fue posible preparar el borrador de la plantilla para Vex.');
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
    const templateKey = this.requireTemplateKey(rawTemplateId);
    const conversationId = Number.parseInt(rawConversationId, 10);
    const requestContext = RequestContextService.getContext();
    const storeId = requestContext?.store_id;
    const kind = emailDesignKind(templateKey);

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
              if (state) emit(this.draftFrame(state));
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
    if (!result.ok) throw new BadRequestException(result.error);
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

  private requireTemplateKey(raw: string): EmailTemplateKey {
    if (raw === 'new') return 'new';
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1) {
      throw new BadRequestException('Plantilla de correo no válida.');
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
