import {
  AgentObjectiveResultsQueryDto,
  ResumeAgentObjectiveDto,
  RejectAgentObjectiveProposalDto,
} from '../vexi/dto/resume-agent-objective.dto';

import {
  Body,
  Controller,
  Get,
  Logger,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFile,
  UseGuards,
} from '@nestjs/common';
import { AiAttachmentUpload } from '../vexi/ai-attachment-upload.decorator';
import { randomUUID } from 'node:crypto';
import { ResponseService } from '../../../common/responses/response.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  VendixHttpException,
  ErrorCodes,
  ErrorCodeEntry,
} from '../../../common/errors';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  AiAccessGuard,
  RequireAIFeature,
} from '../subscriptions/guards/ai-access.guard';
import { AIFeatureKey } from '../subscriptions/types/access.types';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import {
  APPLIED_SUMMARY_MAX,
  withUnconfirmedNotice,
} from '../../../ai-engine/tools/applied-output';
import { SubscriptionAccessService } from '../subscriptions/services/subscription-access.service';
import { UploadAttachmentDto } from '../vexi/dto/ui-result.dto';
import { VexiAttachmentsService } from '../vexi/vexi-attachments.service';
import { VexiConfirmationService } from '../vexi/vexi-confirmation.service';
import { VexiPlanStateService } from '../vexi/vexi-plan-state.service';
import { VexiActivityService } from '../vexi/vexi-activity.service';
import { VexiSpeechService } from '../vexi/vexi-speech.service';
import { VoiceMeter } from '../vexi/vexi-speech.pipeline';
import {
  AgentQuotaService,
  VOICE_QUOTA_EXHAUSTED_MESSAGE,
  voiceNotInPlanMessage,
} from '../subscriptions/services/agent-quota.service';
import { VexEnabledGuard } from './guards/vex-enabled.guard';
import { ApprovePlanDto } from './dto/approve-plan.dto';
import { ApplyVexStepDto, PlanConversationDto } from './dto/plan-lifecycle.dto';
import { BlockInteractionDto } from './dto/block-interaction.dto';
import { SynthesizeVexSpeechDto } from './dto/synthesize-speech.dto';
import {
  PLAN_TOKEN_TTL_SECONDS,
  PlanApprovalService,
} from './services/plan-approval.service';
import { VexBlockService } from './services/vex-block.service';
import {
  clientSafeReceipt,
  USER_NOTICES,
} from '../../../ai-engine/agent-execution.contract';
import { VexActivityFeedService } from './services/vex-activity-feed.service';
import { VexSuggestionsService } from './services/vex-suggestions.service';
import { WriteBatchService } from './services/write-batch.service';
import { WriteBatchExecutorService } from './services/write-batch-executor.service';
import { WriteBatchCompensationService } from './services/write-batch-compensation.service';
import { ApproveWriteBatchDto } from './dto/write-batch.dto';
import { PlaybookService } from '../../../ai-engine/playbooks/playbook.service';

/**
 * Vex's surface: whole-plan approval, plan-token applies, UI blocks, the
 * business log and attachments.
 *
 * Restricted to owner and admin behind the store's own `vex.enabled` switch —
 * same shape as `VexiController`, different agent. Each handler documents its
 * own gating decision so a later reader does not "fix" the omissions.
 */
/**
 * TTL de los tokens de un solo uso de `VexiConfirmationService`
 * (`TOKEN_TTL_SECONDS`, 300 s, privado a ese archivo): lo que `expires_in`
 * de la confirmación por paso le dice al cliente.
 */
const CONFIRMATION_TOKEN_TTL_SECONDS = 300;

/**
 * «Escuchar» refusals. Same codes and copy as the streaming `voice_notice`
 * frame, so the client handles both paths with one mapping.
 */
const VOICE_QUOTA_EXHAUSTED_ENTRY: ErrorCodeEntry = {
  code: 'voice_quota_exhausted',
  httpStatus: 429,
  devMessage: VOICE_QUOTA_EXHAUSTED_MESSAGE,
};
const VOICE_NOT_IN_PLAN_ENTRY: ErrorCodeEntry = {
  code: 'voice_not_in_plan',
  httpStatus: 403,
  devMessage: voiceNotInPlanMessage('vex'),
};

@Controller('store/vex')
@UseGuards(RolesGuard, VexEnabledGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class VexController {
  private readonly logger = new Logger(VexController.name);

  constructor(
    private readonly responseService: ResponseService,
    private readonly toolRegistry: AIToolRegistry,
    private readonly planApproval: PlanApprovalService,
    private readonly confirmations: VexiConfirmationService,
    private readonly planState: VexiPlanStateService,
    private readonly activity: VexiActivityService,
    private readonly blocks: VexBlockService,
    private readonly feed: VexActivityFeedService,
    private readonly attachments: VexiAttachmentsService,
    private readonly subscriptionAccess: SubscriptionAccessService,
    private readonly suggestions: VexSuggestionsService,
    private readonly writeBatches: WriteBatchService,
    private readonly writeBatchExecutor: WriteBatchExecutorService,
    private readonly writeBatchCompensation: WriteBatchCompensationService,
    private readonly playbooks: PlaybookService,
    @Optional() private readonly speech?: VexiSpeechService,
    // Per-agent voice plan and quota for «Escuchar». Optional and last for the
    // positional constructions: without it the endpoint fails open.
    @Optional() private readonly agentQuota?: AgentQuotaService,
  ) {}

  /**
   * Approves a whole plan with one click and mints its single-use token.
   *
   * The pre-check only proves the thread holds a proposed write plan (server
   * step hashes exist); the rest is owned by `PlanApprovalService.approvePlan`,
   * which verifies the caller owns the thread (403 otherwise) and each client
   * step against the hashes the proposing turn persisted server-side — the
   * body only SELECTS the subset, it never declares the approved content. The
   * step hashes are written by the loop at proposal time, deliberately NOT
   * here: persisting client steps at approve time would let altered arguments
   * bind their own token. Deliberately NOT behind `AiAccessGuard`: the token
   * was proposed inside an already-gated turn, no provider call happens here,
   * and re-asking the plan question could strand an approval the person
   * already reviewed. Terminal-state subscriptions are still enforced on this
   * POST by the global `StoreOperationsGuard`.
   *
   * NOT gated on `agent_plan`: the internal task list and the write plan are
   * different systems — a Vex turn proposes writes without one (the loop does
   * not even receive `params.plan`), so requiring it 404s every approval.
   * Hallazgo live E2E-1 (2026-10-01).
   */
  @Post('plans/:id/approve')
  async approvePlan(
    @Param('id', ParseUUIDPipe) planId: string,
    @Body() dto: ApprovePlanDto,
  ) {
    const userId = RequestContextService.getContext()?.user_id;
    // Propiedad, estado del plan (`proposed`), `plan_id` y antigüedad de los
    // hashes se validan dentro del servicio, en ese orden y ANTES de leer
    // hashes — un 404 previo filtraría la existencia del plan frente al 403.
    // El servicio también mueve `metadata.plan.status` a `approved`.
    const approved = await this.planApproval.approvePlan({
      planId,
      conversationId: dto.conversation_id,
      userId,
      clientSteps: dto.steps.map((s) => ({
        order: s.order,
        tool: s.tool,
        args: s.arguments as Record<string, any>,
      })),
    });

    return this.responseService.success(
      {
        plan_id: planId,
        plan_token: approved.plan_token,
        expires_in_seconds: PLAN_TOKEN_TTL_SECONDS,
        covered_steps: approved.covered_steps,
        reconfirm_steps: approved.reconfirm_steps,
        ignored_steps: approved.ignored_steps,
      },
      approved.reconfirm_steps.length > 0
        ? 'Plan aprobado. Los pasos irreversibles pedirán su propia confirmación.'
        : 'Plan aprobado.',
    );
  }

  /**
   * Cancels a plan server-side. `pending` steps become `cancelled`, the plan
   * `rejected`, and the step hashes are deleted so a cancelled plan can never
   * be approved again. 403 when the caller does not own the thread; 409 when
   * the plan already ended (`applied`, `partially_applied`, `rejected`).
   * Same `AiAccessGuard` omission rationale as approve.
   */
  @Post('plans/:id/reject')
  async rejectPlan(
    @Param('id', ParseUUIDPipe) planId: string,
    @Body() dto: PlanConversationDto,
  ) {
    const userId = RequestContextService.getContext()?.user_id;
    const result = await this.planApproval.rejectPlan({
      planId,
      conversationId: dto.conversation_id,
      userId,
    });
    return this.responseService.success(result, 'Plan cancelado');
  }

  /**
   * Mints the single-use confirmation token of ONE irreversible step of an
   * approved plan — what lets a reloaded page (whose in-memory tokens are
   * gone) apply it. The token is minted over the tool+arguments the server
   * persisted for that step, never over client input. Only for the owner, plan
   * `approved`, step irreversible and `pending`.
   */
  @Post('plans/:id/steps/:step_id/confirmation')
  async stepConfirmation(
    @Param('id', ParseUUIDPipe) planId: string,
    @Param('step_id') stepId: string,
    @Body() dto: PlanConversationDto,
  ) {
    const userId = RequestContextService.getContext()?.user_id;
    const step = await this.planApproval.resolveStepForConfirmation({
      planId,
      stepId,
      conversationId: dto.conversation_id,
      userId,
    });
    const token = await this.confirmations.issue(
      step.tool,
      step.arguments,
      userId,
    );
    return this.responseService.success(
      {
        confirmation_token: token,
        expires_in: CONFIRMATION_TOKEN_TTL_SECONDS,
      },
      'Confirmación emitida',
    );
  }

  /**
   * Applies one step of an approved plan.
   *
   * Per-step path (`step_id` present): tool and arguments come from the plan
   * the server persisted, and exactly one of `plan_token` (plan token,
   * reversible steps) / `confirmation_token` (single-use token from
   * `plans/:id/steps/:step_id/confirmation`) authorizes it. Legacy path (no
   * `step_id`): the caller declares `tool` + `arguments` and sends the PLAN
   * token in `confirmation_token` — kept so the current client keeps working.
   *
   * On success the step is executed through the same choke point as every
   * other write (permissions re-checked, audit row), one `vex_agent` quota
   * unit is consumed, the step result is persisted and the plan status
   * recomputed (all steps terminal → `applied`, or `partially_applied` if any
   * failed). Any non-ok plan-token outcome answers `AI_AGENT_005` carrying a
   * FRESH single-use token, so the browser renders the step's own card.
   *
   * `plan_id` comes from the caller (the approve URL it just called), NOT
   * re-resolved from the thread: the internal task plan and the write plan
   * are different systems. Same `AiAccessGuard` omission rationale as the
   * approve handler above.
   */
  @Post('confirmations/apply')
  async applyPlanStep(@Body() dto: ApplyVexStepDto) {
    const userId = RequestContextService.getContext()?.user_id;
    const perStep = dto.step_id !== undefined;

    let tool: string;
    let args: Record<string, any>;
    let planId: string | undefined = dto.plan_id;
    let singleUseToken: string | undefined;
    const conversationId = dto.conversation_id;

    if (perStep) {
      if (
        conversationId === undefined ||
        !dto.plan_id ||
        (dto.plan_token ? 1 : 0) + (dto.confirmation_token ? 1 : 0) !== 1
      ) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Aplicar un paso requiere conversation_id, plan_id, step_id y exactamente uno de plan_token o confirmation_token.',
        );
      }
      const step = await this.planApproval.resolveStepForApply({
        planId: dto.plan_id,
        stepId: dto.step_id!,
        conversationId,
        userId,
      });
      tool = step.tool;
      args = step.arguments;
      if (dto.plan_token) {
        const outcome = await this.planApproval.redeemPlanStep(
          dto.plan_token,
          dto.plan_id,
          userId,
          tool,
          args,
        );
        if (outcome !== 'ok') {
          return this.singleStepFallback(tool, args, userId, outcome);
        }
        singleUseToken = await this.confirmations.issue(tool, args, userId);
      } else {
        // `executeTool` canjea el token y lanza `AI_AGENT_005` si venció, ya se
        // usó o no corresponde a este tool+args: ahí el paso NO se marca fallido.
        singleUseToken = dto.confirmation_token;
      }
    } else {
      if (!dto.tool || !dto.arguments || !dto.confirmation_token) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Se requieren tool, arguments y confirmation_token.',
        );
      }
      tool = dto.tool;
      args = dto.arguments as Record<string, any>;
      if (!dto.plan_id) {
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_005,
          'Esta aplicación necesita el plan aprobado.',
          { reason: 'missing' } as any,
        );
      }
      // Un plan cancelado conserva su token vivo hasta 15 min en Redis: el
      // estado persistido es lo que lo invalida.
      if (conversationId !== undefined) {
        await this.planApproval.assertConversationOwner(conversationId, userId);
        const persisted = await this.planApproval.getPlan(
          conversationId,
          dto.plan_id,
        );
        if (persisted && persisted.status !== 'approved') {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'El plan no está aprobado: no se pueden aplicar sus pasos.',
            { reason: 'plan_not_approved', plan_status: persisted.status },
          );
        }
      }
      const outcome = await this.planApproval.redeemPlanStep(
        dto.confirmation_token,
        dto.plan_id,
        userId,
        tool,
        args,
      );
      if (outcome !== 'ok') {
        return this.singleStepFallback(tool, args, userId, outcome);
      }
      singleUseToken = await this.confirmations.issue(tool, args, userId);
    }

    let output: string;
    try {
      const execution = await this.planState.applyDurableEffect(
        {
          conversationId,
          stepId: dto.step_id ? `${planId}:${dto.step_id}` : undefined,
          tool,
          args,
        },
        () =>
          this.toolRegistry.executeTool(tool, args, {
            confirmationToken: singleUseToken,
            invokingAgentKey: 'vex',
            // Owner already checked above: the limits of the chat count per conversation.
            ...(conversationId !== undefined ? { conversationId } : {}),
          }),
      );
      output = execution.output;
      if (
        execution.result &&
        (execution.result.status !== 'ok' ||
          execution.result.effect_status !== 'applied')
      ) {
        // Unknown is not failed/applied: do not charge a successful tool, narrate
        // success, close the plan, or issue a fresh confirmation for replay.
        const uncertain =
          execution.result.status === 'unknown_effect' ||
          execution.result.effect_status !== 'not_applied';
        // `next_action` is guidance for the model; the card and the plan step
        // show a human line.
        const notice = uncertain
          ? USER_NOTICES.unknown_effect
          : USER_NOTICES.apply_failed;
        const state =
          planId && conversationId !== undefined
            ? await this.persistStepResult({
                planId,
                conversationId,
                stepId: dto.step_id,
                tool,
                args,
                outcome: uncertain ? 'unknown' : 'failed',
                error: notice,
              })
            : null;
        return this.responseService.success(
          {
            tool,
            output,
            summary: notice,
            execution: clientSafeReceipt(execution.result),
            step_status:
              state?.step_status ?? (uncertain ? 'unknown' : 'failed'),
            plan_status:
              state?.plan_status ??
              (uncertain ? 'unknown_effect' : 'partially_applied'),
          },
          'Resultado pendiente de verificación',
        );
      }
    } catch (err) {
      // Una propuesta/confirmación rechazada no ejecutó nada: el paso sigue
      // pendiente. Cualquier otro fallo sí lo consumió: queda `failed`.
      const isConfirmationRejection =
        err instanceof VendixHttpException &&
        err.errorCode === ErrorCodes.AI_AGENT_005.code;

      throw err;
    }

    // Cuota post-ejecución exitosa, mismo mecanismo que el loop por tool call.
    await this.consumeVexQuota(planId, dto.step_id ?? tool);

    await this.activity.recordApplied({
      conversationId,
      tool,
      args,
      output,
      agent_key: 'vex',
    });
    const summary = withUnconfirmedNotice(
      output,
      this.applySummary(output),
      APPLIED_SUMMARY_MAX,
    );
    await this.activity.recordAppliedNarration({
      conversationId,
      summary,
    });

    if (conversationId !== undefined) {
      try {
        await this.planState.markCurrentChangeStep(
          conversationId,
          'done',
          summary ? summary.slice(0, 300) : undefined,
        );
      } catch (err) {
        this.logger.warn(
          `No se pudo marcar el paso del plan (conversación ${conversationId}): ${(err as Error).message}`,
        );
      }
    }

    const state =
      planId && conversationId !== undefined
        ? await this.persistStepResult({
            planId,
            conversationId,
            stepId: dto.step_id,
            tool,
            args,
            outcome: 'applied',
          })
        : null;

    return this.responseService.success(
      {
        tool,
        output,
        summary,
        step_status: state?.step_status ?? 'applied',
        plan_status: state?.plan_status ?? 'approved',
      },
      'Paso del plan aplicado',
    );
  }

  // Vex readers use the Vex switch/guards, never the independent Vexi setting.
  @Get('objectives/:id')
  async getObjective(@Param('id', ParseUUIDPipe) id: string) {
    return this.responseService.success(
      await this.planState.getObjectiveProgress(id),
      'Estado del objetivo',
    );
  }

  @Post('objectives/:id/resume')
  async resumeObjective(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResumeAgentObjectiveDto,
  ) {
    return this.responseService.success(
      await this.planState.resumeObjective(id, {
        expected_version: dto.expected_version,
        allow_expired: dto.confirm_expired === true,
      }),
      'Objetivo seleccionado; requiere revalidación',
    );
  }

  @Post('objectives/:id/reject-proposal')
  async rejectObjectiveProposal(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectAgentObjectiveProposalDto,
  ) {
    return this.responseService.success(
      await this.planState.rejectObjectiveProposal(id, dto.expected_version),
      'Propuesta rechazada; no se aplicó ningún cambio',
    );
  }

  @Get('objectives/:id/results')
  async getObjectiveResults(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: AgentObjectiveResultsQueryDto,
  ) {
    return this.responseService.success(
      await this.planState.listObjectiveResults(id, query),
      'Resultados del objetivo',
    );
  }

  @Get('objectives/:id/results/:resultId')
  async getObjectiveResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('resultId', ParseUUIDPipe) resultId: string,
    @Query() query: AgentObjectiveResultsQueryDto,
  ) {
    return this.responseService.success(
      await this.planState.getObjectiveArtifact(id, resultId, query),
      'Resultado observado del objetivo',
    );
  }

  /**
   * One UI block. Signed URLs for image/file kinds are minted fresh per read
   * and never persisted — see `VexBlockService`.
   */
  /**
   * Welcome suggestions for this store: ids only, ordered by real pending work
   * (reminders due, open cash register, stock under its minimum). Read-only
   * counts; no provider call, so it is not behind `AiAccessGuard`.
   */
  @Get('suggestions')
  async getSuggestions() {
    return this.responseService.success(
      { suggestions: await this.suggestions.getSuggestions() },
      'Sugerencias',
    );
  }

  // ── F5 write batches ─────────────────────────────────────────────────
  // Same gating rationale as `plans/:id/approve`: NOT behind `AiAccessGuard`
  // (no provider call happens here and the batch was proposed inside an
  // already-gated turn); owner/admin + `vex.enabled` from the class guards and
  // the global `StoreOperationsGuard`. Ownership (404 other store, 403 other
  // user) is enforced by `WriteBatchService.loadOwned`. No action quota is
  // consumed (N4): the batch cost its messages/tokens in the proposing turn.

  /** Live state of a batch: the card reads it on render, reload and while executing. */
  @Get('batches/:id')
  async getWriteBatch(@Param('id', ParseUUIDPipe) batchId: string) {
    const userId = RequestContextService.getContext()?.user_id;
    const batch = await this.writeBatches.getView(batchId, userId);
    return this.responseService.success(batch, 'Lote');
  }

  /**
   * Approves the ticked steps with ONE click and runs them in order. The
   * executor claims the batch atomically (`proposed` → `executing`): a second
   * approval (double click, another tab) runs nothing and answers the current
   * state with `replayed: true`. Answers once the batch is terminal; its
   * `summary.message` says exactly what was applied (D2).
   */
  @Post('batches/:id/approve')
  async approveWriteBatch(
    @Param('id', ParseUUIDPipe) batchId: string,
    @Body() dto: ApproveWriteBatchDto,
  ) {
    const userId = RequestContextService.getContext()?.user_id;
    const result = await this.writeBatchExecutor.approve({
      batchId,
      userId,
      stepIds: dto.step_ids,
    });
    return this.responseService.success(
      result,
      result.batch.summary?.message ?? 'Lote procesado',
    );
  }

  /** Cancels a proposed batch; nothing runs. Idempotent (`replayed` on repeat). */
  @Post('batches/:id/reject')
  async rejectWriteBatch(@Param('id', ParseUUIDPipe) batchId: string) {
    const userId = RequestContextService.getContext()?.user_id;
    const result = await this.writeBatchExecutor.reject({ batchId, userId });
    return this.responseService.success(result, 'Lote cancelado');
  }

  /**
   * «Deshacer» of one applied step whose tool declares an honest inverse,
   * inside the undo window. The role is re-checked (T13) and the step is
   * claimed atomically, so a double click undoes once.
   */
  @Post('batches/:id/steps/:step_id/undo')
  async undoWriteBatchStep(
    @Param('id', ParseUUIDPipe) batchId: string,
    @Param('step_id') stepId: string,
  ) {
    if (!/^s\d{1,3}$/.test(stepId)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No encontré ese paso en el lote.',
      );
    }
    const userId = RequestContextService.getContext()?.user_id;
    const batch = await this.writeBatchCompensation.undoStep({
      batchId,
      stepId,
      userId,
    });
    return this.responseService.success(batch, 'Cambio deshecho');
  }

  /**
   * F5/T39 — the «Tareas» gallery: playbooks that end in ONE batch card
   * (`approval: 'batch'`). Picking one only sends its starter prompt as a
   * normal message; the turn is gated like any other and nothing is written
   * until the person approves the card. Pure read of the release catalog.
   */
  @Get('playbooks/launchable')
  async launchablePlaybooks() {
    return this.responseService.success(
      this.playbooks.listLaunchable(),
      'Tareas',
    );
  }

  @Get('blocks/:id')
  async getBlock(@Param('id', ParseUUIDPipe) id: string) {
    const block = await this.blocks.getUiBlock(id);
    return this.responseService.success(block, 'Bloque');
  }

  /**
   * Stores what the person did on a block (row selection, chart point) so the
   * next turn receives it as context. Deliberately NOT behind `AiAccessGuard`:
   * rejecting it saves no provider spend and would only blind the next turn.
   */
  @Post('blocks/:id/interaction')
  async blockInteraction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BlockInteractionDto,
  ) {
    // The panel sends the payload under kind-specific keys; `payload` stays
    // the canonical stored shape.
    const payload =
      dto.payload ??
      (dto.selection !== undefined
        ? { selection: dto.selection }
        : dto.point !== undefined
          ? { point: dto.point }
          : dto.filter !== undefined
            ? { filter: dto.filter }
            : {});
    const block = await this.blocks.recordInteraction(id, {
      type: dto.type,
      payload,
    });
    return this.responseService.success(block, 'Interacción registrada');
  }

  /**
   * The business log: domain notifications plus applied Vex/Vexi actions.
   * Pure read of this store's own state — no AI gate.
   */
  @Get('activity-feed')
  async activityFeed(@Query('limit') limit?: string) {
    const entries = await this.feed.list(limit ? Number(limit) : undefined);
    return this.responseService.success(entries, 'Bitácora empresarial');
  }

  /**
   * Stages a document so a later Vex turn can hand it to a vision application.
   * Same contract as the Vexi twin: the response is a handle, never a URL.
   *
   * Gated on `vex_agent`, the feature whose caps budget Vex's consumption.
   * Until the sibling step registers that key in `access.types.ts` the guard
   * no-ops (unknown keys pass) and only roles + the store toggle protect this
   * — the cast below is removed with that step, not before. The guard stays
   * declared before the interceptor so a blocked request is rejected before
   * Multer buffers the file.
   */
  @Post('attachments')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('vex_agent' as AIFeatureKey)
  @AiAttachmentUpload()
  async uploadAttachment(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UploadAttachmentDto,
  ) {
    const stored = await this.attachments.store(file, dto.conversation_id);
    return this.responseService.created(stored, 'Documento recibido');
  }

  /**
   * Short-lived signed read URL of a staged attachment, so the chat can open an
   * image or PDF inline. Scoped by store and by user through the attachments
   * service (B2): another person's handle, like one from another store,
   * resolves to nothing.
   */
  @Get('attachments/:handle/url')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('vex_agent' as AIFeatureKey)
  async attachmentUrl(@Param('handle') handle: string) {
    // A deleted attachment (D5: an import removes it once loaded, SP22), one
    // of another store or person, or one that vanished between the lookup
    // and the signature answers a controlled 404, never a 500.
    const link = await this.attachments.availableSignedUrl(handle, 300);
    if (!link) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'El documento adjunto no existe o ya no está disponible.',
      );
    }
    return this.responseService.success(link, 'Documento adjunto');
  }

  /**
   * Synthesizes a Vex message on demand when the user clicks «Escuchar».
   *
   * Never pre-generated: runs only on explicit click and reuses `VexiSpeechCache`
   * segment-for-segment with streaming voice turns so repeated listens cost zero
   * provider calls. Gated on `realtime_voice` (same feature bucket as
   * `vexi_voice_tts`) and behind `VexEnabledGuard` (independent from Vexi).
   */
  @Post('speech')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('realtime_voice')
  async synthesizeSpeech(@Body() dto: SynthesizeVexSpeechDto) {
    if (!this.speech) {
      throw new VendixHttpException(
        ErrorCodes.AI_PROVIDER_002,
        'La síntesis de voz no está disponible en este momento.',
      );
    }
    const storeId = RequestContextService.getContext()?.store_id;
    await this.assertVexVoiceAllowed(storeId);
    const { frames: segments, complete } = await this.speech.synthesizeText(
      dto.text,
      { agentKey: 'vex', meter: this.speechMeter(storeId) },
    );
    // `complete: false` = some segment was lost after the retries; the client
    // plays what came but must not keep it as this message's audio.
    return this.responseService.success(
      { segments, complete },
      'Audio generado',
    );
  }

  /**
   * Same plan and quota gate as a streaming voice turn: a plan without Vex's
   * voice or an exhausted monthly quota refuses the synthesis. Fails open when
   * the decision is unavailable, like the Vexi acknowledgement.
   */
  private async assertVexVoiceAllowed(storeId?: number): Promise<void> {
    if (!this.agentQuota || !storeId) return;
    let status: string;
    try {
      status = (await this.agentQuota.checkAgentVoice(storeId, 'vex')).status;
    } catch (err) {
      this.logger.warn(
        `AGENT_VOICE_CHECK failed (speech) store=${storeId}: ${(err as Error).message}`,
      );
      return;
    }
    if (status === 'exhausted')
      throw new VendixHttpException(VOICE_QUOTA_EXHAUSTED_ENTRY);
    if (status === 'disabled')
      throw new VendixHttpException(VOICE_NOT_IN_PLAN_ENTRY);
  }

  /** Meters generated audio only; the pipeline never calls it on cache hits. */
  private speechMeter(storeId?: number): VoiceMeter | undefined {
    if (!this.agentQuota || !storeId) return undefined;
    const quota = this.agentQuota;
    // The dedupe id must not be derivable from the request: `X-Request-Id` is
    // caller-supplied, so reusing it would let an owner replay distinct texts
    // under one id and never add a second to the counter.
    const base = `speech-${randomUUID()}:speech-tts`;
    return (seconds, index) => {
      void quota
        .consumeAgentVoice(
          storeId,
          'vex',
          Math.round(seconds * 1000),
          `${base}:${index}`,
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `AGENT_VOICE_METER failed (speech) store=${storeId}: ${(err as Error).message}`,
          ),
        );
    };
  }

  // ── internals ─────────────────────────────────────────────────────────

  /**
   * Persists a step result without hiding it behind a bookkeeping failure: the
   * write already happened (or already failed), so an error here is logged and
   * the caller answers with what it knows.
   */
  private async persistStepResult(input: {
    planId: string;
    conversationId: number;
    stepId?: string;
    tool: string;
    args: Record<string, any>;
    outcome: 'applied' | 'failed' | 'unknown';
    error?: string;
  }) {
    try {
      return await this.planApproval.recordStepResult({
        planId: input.planId,
        conversationId: input.conversationId,
        stepId: input.stepId,
        tool: input.stepId === undefined ? input.tool : undefined,
        args: input.stepId === undefined ? input.args : undefined,
        outcome: input.outcome,
        error: input.error,
      });
    } catch (err) {
      this.logger.warn(
        `No se pudo persistir el estado del paso (plan ${input.planId}): ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * One `vex_agent` unit per executed step, post-success, with the same
   * dedup-keyed Lua counter the loop uses per tool call (`consumeAIQuota`).
   * The metering never breaks an apply that already landed.
   */
  private async consumeVexQuota(
    planId: string | undefined,
    callId: string,
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    try {
      const base =
        RequestContextService.getRequestId() ?? `internal-${randomUUID()}`;
      await this.subscriptionAccess.consumeAIQuota(
        storeId,
        'vex_agent',
        1,
        `${base}:tool:${planId ?? 'plan'}:${callId}`,
      );
    } catch (err) {
      this.logger.warn(
        `vex_agent quota not consumed (store ${storeId}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Every non-ok plan outcome becomes the step's own confirmation proposal,
   * in the exact details shape `executeTool()` uses — so the browser renders
   * one card component for both paths and the person confirms the step alone.
   */
  private async singleStepFallback(
    tool: string,
    args: Record<string, any>,
    userId: number | undefined,
    outcome: string,
  ): Promise<never> {
    const token = await this.confirmations.issue(tool, args, userId);
    const message =
      outcome === 'irreversible'
        ? `El paso "${tool}" es irreversible y necesita su propia confirmación aunque el plan esté aprobado.`
        : outcome === 'unknown_step'
          ? `Los argumentos de "${tool}" cambiaron después de aprobar el plan. Revísalos y confirma este paso por separado.`
          : outcome === 'replayed'
            ? `El paso "${tool}" ya se ejecutó con esta aprobación.`
            : `La aprobación del plan expiró o ya se usó. Vuelve a aprobar el plan.`;
    throw new VendixHttpException(ErrorCodes.AI_AGENT_005, message, {
      tool,
      arguments: args,
      confirmation_token: token,
    } as any);
  }

  /**
   * The human sentence inside a tool's applied output — same extraction as
   * `VexiController.applySummary`, so spoken and shown acknowledgements stay
   * one string by construction.
   */
  private applySummary(output: string): string | null {
    try {
      const parsed = JSON.parse(output) as { summary?: unknown };
      return typeof parsed?.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : null;
    } catch {
      const text = output?.trim();
      return text && text.length <= 400 ? text : null;
    }
  }
}
