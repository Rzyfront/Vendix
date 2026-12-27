import {
  Body,
  Controller,
  Get,
  Logger,
  Optional,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AiAttachmentUpload } from './ai-attachment-upload.decorator';
import { VexiContextService } from './vexi-context.service';
import { ResponseService } from '../../../common/responses/response.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import {
  APPLIED_SUMMARY_MAX,
  withUnconfirmedNotice,
} from '../../../ai-engine/tools/applied-output';
import { CapabilityRegistryService } from '../../../ai-engine/tools/bridge/capability-registry.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  AiAccessGuard,
  RequireAIFeature,
} from '../subscriptions/guards/ai-access.guard';
import { ApplyConfirmationDto } from './dto/apply-confirmation.dto';
import { UiResultDto, UploadAttachmentDto } from './dto/ui-result.dto';
import { VexiSurfaceEnabledGuard } from './guards/vexi-surface-enabled.guard';
import { VexiVoiceConfirmationService } from './vexi-voice-confirmation.service';
import {
  VoiceConsentProposal,
  VoiceConsentAudit,
} from './vexi-voice-consent.service';
import {
  CreateVoiceConsentSessionDto,
  VoiceConsentChallengeDto,
  ConsumeVoiceConsentDto,
  ApplyVoiceConsentProposalDto,
  CloseVoiceConsentSessionDto,
} from './dto/voice-consent.dto';
import { VexiAttachmentsService } from './vexi-attachments.service';
import { VexiUiChannelService } from './vexi-ui-channel.service';
import { VexiTaskService } from './vexi-task.service';
import { VexiActivityService } from './vexi-activity.service';
import { VexiSpeechService } from './vexi-speech.service';
import { isSynthesisLoss } from './vexi-speech.pipeline';
import { VexiPlanStateService } from './vexi-plan-state.service';
import {
  clientSafeReceipt,
  USER_NOTICES,
} from '../../../ai-engine/agent-execution.contract';
import { EmbeddingBackfillService } from '../../../ai-engine/embeddings/embedding-backfill.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  ResumeAgentObjectiveDto,
  RejectAgentObjectiveProposalDto,
} from './dto/resume-agent-objective.dto';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import {
  AgentQuotaService,
  VOICE_QUOTA_EXHAUSTED_MESSAGE,
  isQuotaAgentKey,
  voiceNotInPlanMessage,
} from '../subscriptions/services/agent-quota.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

/**
 * Vexi's non-realtime surface.
 *
 * Restricted to owner and admin for the same reason as the voice controller:
 * the snapshot carries revenue, plan state and module configuration.
 *
 * The AI subscription gate lives on individual handlers instead of the class,
 * because only two endpoints here spend anything: `attachments` pays for S3 plus
 * the vision run it exists to feed, and `embeddings/backfill` pays for one
 * embedding per record. Everything else either reads this store's own state or
 * closes a circuit an already-gated turn opened — gating those would take away a
 * flow the user has paid for without saving a cent of provider spend. Each
 * decision is argued at its handler so a later reader does not "fix" the
 * omissions.
 */
@Controller('store/vexi')
@UseGuards(RolesGuard, VexiSurfaceEnabledGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class VexiController {
  private readonly logger = new Logger(VexiController.name);

  constructor(
    private readonly context: VexiContextService,
    private readonly responseService: ResponseService,
    private readonly toolRegistry: AIToolRegistry,
    private readonly attachments: VexiAttachmentsService,
    private readonly uiChannel: VexiUiChannelService,
    private readonly capabilities: CapabilityRegistryService,
    private readonly tasks: VexiTaskService,
    private readonly activity: VexiActivityService,
    private readonly embeddingBackfill: EmbeddingBackfillService,
    private readonly speech: VexiSpeechService,
    private readonly planState: VexiPlanStateService,
    @Optional()
    private readonly voiceConfirmations?: VexiVoiceConfirmationService,
    // T14 — voz de lectura por agente en el acuse. Opcionales y al final por
    // las construcciones posicionales: sin ellos el acuse habla como antes.
    @Optional() private readonly agentQuota?: AgentQuotaService,
    @Optional() private readonly prisma?: StorePrismaService,
  ) {}

  /**
   * The exact variable map that gets interpolated into Vexi's system prompt.
   *
   * Exposed as an endpoint so the prompt's inputs are inspectable without
   * reading provider logs: when Vexi says something wrong about the business,
   * this tells you whether the prompt or the model is at fault.
   */
  @Get('context')
  async getContext() {
    const snapshot = await this.context.buildSnapshot();
    return this.responseService.success(snapshot, 'Vexi context snapshot');
  }

  /**
   * Applies a write the user approved in the confirmation card.
   *
   * Nothing about authorization is delegated to the token: `executeTool()`
   * still checks the caller's permissions on the way through, and the write
   * tool still re-verifies its own preconditions. The token only proves *this
   * user saw this exact diff*, and it is consumed atomically, so a
   * double-clicked "Aprobar" applies once.
   *
   * Deliberately NOT behind `AiAccessGuard`. A confirmation token can only have
   * been minted inside an agent turn, and that turn already passed the AI gate in
   * `store/ai-chat` — the plan question was answered before this request could
   * exist, and no provider call happens on this path. Re-asking it here would add
   * a failure mode and no protection: a store that crossed its daily message cap
   * or slid into `grace_hard` between the proposal and the "Aprobar" click would
   * be locked out of a change it already reviewed and authorised, with the token
   * expiring in its hand. What genuinely must not happen — writing into a
   * terminal-state subscription — is already enforced on this POST by the global
   * `StoreOperationsGuard`, which gates every write under `/api/store/**`.
   */
  @Post('confirmations/apply')
  async applyConfirmation(
    @Body() dto: ApplyConfirmationDto,
    voice?: {
      proposal: Readonly<VoiceConsentProposal>;
      audit?: VoiceConsentAudit;
    },
  ) {
    if (voice) await this.voiceConfirmations!.validate(voice.proposal);
    const voiceEffectStepId = voice
      ? await this.voiceConfirmations!.effectStepId(voice.proposal)
      : undefined;
    // Voice and text share the conversation, so they share its limits too.
    // Vex approves its single cards here as well, so the thread says who asks.
    const own = await this.ownConversation(dto.conversation_id);
    const invocation = {
      invokingAgentKey:
        voice?.proposal.agentKey ??
        (await this.conversationAgentKey(own.conversationId)) ??
        'agent',
      ...own,
    };
    const execution = await this.planState.applyDurableEffect(
      {
        conversationId: dto.conversation_id,
        ...(voiceEffectStepId && { stepId: voiceEffectStepId }),
        ...(voice?.audit && { consent: voice.audit }),
        tool: dto.tool,
        args: dto.arguments,
      },
      () => {
        const dispatch = () =>
          this.toolRegistry.executeTool(
            dto.tool,
            dto.arguments as Record<string, any>,
            {
              confirmationToken: dto.confirmation_token,
              ...invocation,
              ...(voice && { expectedPreviewHash: voice.proposal.previewHash }),
            },
          );
        return voice
          ? this.voiceConfirmations!.runAuthorized(voice.proposal, dispatch)
          : dispatch();
      },
    );
    const { output, result } = execution;
    if (
      result &&
      (result.status !== 'ok' || result.effect_status !== 'applied')
    ) {
      const uncertain =
        result.status === 'unknown_effect' ||
        result.effect_status !== 'not_applied';
      // `next_action` is guidance for the model; the bubble, the voice and the
      // plan step show a catalog line (same boundary as vex.controller).
      const notice = uncertain
        ? USER_NOTICES.unknown_effect
        : USER_NOTICES.apply_failed;
      // Voice shares the click path's persisted semantic outcome, not just its
      // successful receipt sink. No applied activity/quota/narration below.
      const voicePlanState = voice
        ? await this.voiceConfirmations!.recordResult(voice.proposal, {
            outcome: uncertain ? 'unknown' : 'failed',
            error: notice,
          })
        : null;
      return this.responseService.success(
        {
          tool: dto.tool,
          output,
          summary: notice,
          execution: clientSafeReceipt(result),
          ...(voice?.proposal.agentKey === 'vex' && {
            step_status: uncertain ? 'unknown' : 'failed',
            plan_status: uncertain ? 'unknown_effect' : 'partially_applied',
            ...(voicePlanState && typeof voicePlanState === 'object'
              ? voicePlanState
              : {}),
          }),
        },
        'Resultado pendiente de verificación',
      );
    }

    // Recorded HERE and not in the agent loop, because this is the only place an
    // applied write exists. The loop persists the PROPOSAL; the approval arrives on
    // a separate request, so a trail built only from the turn's `tool_calls` shows
    // every proposal and not one of the changes that actually landed.
    await this.activity.recordApplied({
      conversationId: dto.conversation_id,
      tool: dto.tool,
      args: dto.arguments,
      output,
      ...(voice?.proposal.agentKey === 'vex' && { agent_key: 'vex' }),
    });

    // The sentence the tool wrote about its own change, which is what the person
    // gets told. Extracted here rather than in the browser so the text that is
    // spoken and the text that is shown are the same string by construction —
    // two renderings of one truth, never two truths.
    const summary = withUnconfirmedNotice(
      output,
      this.applySummary(output),
      APPLIED_SUMMARY_MAX,
    );

    // Marcar el plan NUNCA puede hacer fallar una escritura ya aplicada: solo se
    // registra el error.
    if (dto.conversation_id) {
      try {
        await this.planState.markCurrentChangeStep(
          dto.conversation_id,
          'done',
          summary ? summary.slice(0, 300) : undefined,
        );
      } catch (err) {
        this.logger.warn(
          `No se pudo marcar el paso del plan (conversación ${dto.conversation_id}): ${(err as Error).message}`,
        );
      }
    }

    // Persistido aparte del registro de auditoría: esa fila va sin prosa, y sin
    // esta el transcripto de una conversación reabierta mostraba la propuesta y
    // ningún desenlace.
    await this.activity.recordAppliedNarration({
      conversationId: dto.conversation_id,
      summary,
    });
    const voicePlanState = voice
      ? await this.voiceConfirmations!.recordResult(voice.proposal, {
          outcome: 'applied',
        })
      : null;

    // Voice mode only. A spoken approval that answers only in writing leaves the
    // person waiting for a reply they were never going to hear, which is exactly
    // how an applied change ends up looking like a hung one.
    //
    // A failed synthesis degrades to text: `synthesize()` returns null or a
    // `SynthesisLoss` instead of throwing, and both mean "no audio" here — never
    // an audio field with nothing in it. Losing the audio of an acknowledgement
    // must never lose the acknowledgement — much less suggest the write did not
    // happen. It already happened, above.
    let audio: { audioBase64: string; contentType: string } | null = null;
    let voiceNotice: { code: string; message: string } | null = null;
    if (dto.speak && summary) {
      // La moneda va también acá porque el resumen de una escritura es
      // justamente donde aparecen los montos: "subí el precio de la Coca a
      // $3.500" es el caso típico de este camino, no la excepción.
      try {
        // T14: el acuse habla con la voz y el cupo del agente del hilo.
        const ackAgent =
          voice?.proposal.agentKey ??
          (await this.conversationAgentKey(dto.conversation_id));
        voiceNotice = await this.ackVoiceNotice(ackAgent);
        if (!voiceNotice) {
          const [params, currency] = await Promise.all([
            this.speech.resolveParams(ackAgent),
            this.speech.resolveCurrency(),
          ]);
          const spoken = await this.speech.synthesize(
            summary,
            params,
            currency,
          );
          if (!isSynthesisLoss(spoken)) {
            audio = spoken;
            this.meterAckVoice(ackAgent, spoken, dto.conversation_id);
          }
        }
      } catch {
        this.logger.warn(
          'El cambio quedó aplicado; el acuse de voz no está disponible.',
        );
      }
    }

    return this.responseService.success(
      {
        tool: dto.tool,
        output,
        summary,
        ...(result && { execution: result }),
        ...(voicePlanState && typeof voicePlanState === 'object'
          ? voicePlanState
          : {}),
        ...(audio && {
          audio_base64: audio.audioBase64,
          content_type: audio.contentType,
        }),
        ...(voiceNotice && { voice_notice: voiceNotice }),
      },
      'Cambio aplicado',
    );
  }

  /**
   * The thread the approval says it comes from, when it is the person's own
   * (same rule as the chat). Any other id is dropped: nobody spends the limits
   * of somebody else's conversation.
   */
  private async ownConversation(
    conversationId?: number,
  ): Promise<{ conversationId?: number }> {
    const userId = RequestContextService.getContext()?.user_id;
    if (!conversationId || !userId || !this.prisma) return {};
    const own = await this.prisma.ai_conversations.findFirst({
      where: { id: conversationId, user_id: userId },
      select: { id: true },
    });
    return own ? { conversationId } : {};
  }

  /**
   * Agente dueño del hilo, con la misma regla que el chat: `metadata.agent_key`
   * o, en el chat por defecto, Vexi. Sin hilo o sin lectura posible, Vexi.
   */
  private async conversationAgentKey(
    conversationId?: number,
  ): Promise<string | null> {
    if (!conversationId || !this.prisma) return 'vexi';
    const row = await this.prisma.ai_conversations.findFirst({
      where: { id: conversationId },
      select: { metadata: true, app_key: true },
    });
    const raw = (row?.metadata as Record<string, unknown> | null)?.agent_key;
    if (typeof raw === 'string' && raw.trim()) return raw;
    // Otra app con su propio agente: sin cupo por agente, como en el chat.
    return !row?.app_key || row.app_key === 'chat_assistant' ? 'vexi' : null;
  }

  /**
   * T14 — aviso cuando el acuse no puede hablar: voz fuera del plan del agente
   * o cupo del mes agotado. `null` = habla (también si la decisión no está
   * disponible: fail-open, como antes de T14).
   */
  private async ackVoiceNotice(
    agentKey: string | null,
  ): Promise<{ code: string; message: string } | null> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!this.agentQuota || !storeId || !isQuotaAgentKey(agentKey)) return null;
    const decision = await this.agentQuota.checkAgentVoice(storeId, agentKey);
    if (decision.status === 'exhausted')
      return {
        code: 'voice_quota_exhausted',
        message: VOICE_QUOTA_EXHAUSTED_MESSAGE,
      };
    if (decision.status === 'disabled')
      return {
        code: 'voice_not_in_plan',
        message: voiceNotInPlanMessage(agentKey),
      };
    return null;
  }

  /** T14 — mide el audio del acuse; un acierto de caché no cuenta. */
  private meterAckVoice(
    agentKey: string | null,
    spoken: { generated?: boolean; seconds?: number } | null,
    conversationId?: number,
  ): void {
    const storeId = RequestContextService.getContext()?.store_id;
    if (
      !this.agentQuota ||
      !storeId ||
      !isQuotaAgentKey(agentKey) ||
      !spoken?.generated ||
      !(spoken.seconds && spoken.seconds > 0)
    )
      return;
    const requestId = `${RequestContextService.getRequestId() ?? `ack-${conversationId ?? 0}-${Date.now()}`}:ack-tts`;
    void this.agentQuota
      .consumeAgentVoice(
        storeId,
        agentKey,
        Math.round(spoken.seconds * 1000),
        requestId,
      )
      .catch((err: unknown) =>
        this.logger.warn(
          `AGENT_VOICE_METER failed (ack) store=${storeId}: ${(err as Error).message}`,
        ),
      );
  }

  // G endpoints choose the agent toggle from the server-bound conversation.
  @Get('voice/confirmations/capability')
  voiceConsentCapability() {
    return this.responseService.success(this.voiceConfirmations!.capability());
  }

  @Post('voice/confirmations/session')
  async createVoiceConsentSession(@Body() dto: CreateVoiceConsentSessionDto) {
    return this.responseService.success(
      await this.voiceConfirmations!.session(dto),
    );
  }

  @Post('voice/confirmations/transcribe')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('realtime_voice')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 1024 * 1024, files: 1 } }),
  )
  async transcribeAgentVoice(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: CreateVoiceConsentSessionDto,
  ) {
    return this.responseService.success(
      await this.voiceConfirmations!.transcribeTurn(dto, file),
    );
  }

  @Post('voice/confirmations/challenge')
  async createVoiceConsentChallenge(@Body() dto: VoiceConsentChallengeDto) {
    return this.responseService.success(
      await this.voiceConfirmations!.challenge(dto),
    );
  }

  @Post('voice/confirmations/consent')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('realtime_voice')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 2 * 1024 * 1024, files: 1 },
    }),
  )
  async consentVoiceProposal(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: ConsumeVoiceConsentDto,
  ) {
    return this.voiceConfirmations!.consentAudio(dto, file, (proposal, audit) =>
      this.applyConfirmation(
        {
          tool: proposal.tool,
          arguments: proposal.arguments,
          confirmation_token: proposal.confirmationToken,
          conversation_id: proposal.conversationId,
          speak: dto.speak === true,
        },
        { proposal, audit },
      ),
    );
  }

  @Post('voice/confirmations/apply')
  async applyVoiceProposalWithClick(@Body() dto: ApplyVoiceConsentProposalDto) {
    return this.voiceConfirmations!.applyClick(dto, (proposal) =>
      this.applyConfirmation(
        {
          tool: proposal.tool,
          arguments: proposal.arguments,
          confirmation_token: proposal.confirmationToken,
          conversation_id: proposal.conversationId,
          speak: dto.speak === true,
        },
        { proposal },
      ),
    );
  }

  @Post('voice/confirmations/cancel')
  async cancelVoiceConsent(@Body() dto: CloseVoiceConsentSessionDto) {
    return this.responseService.success(
      await this.voiceConfirmations!.cancel(dto.session_id),
    );
  }

  /**
   * The human sentence inside a tool's applied output.
   *
   * Write tools answer with `JSON.stringify({ summary, data, note })`, so the
   * sentence is already written — by the code that made the change, which is the
   * only place that knows what actually happened. Anything reconstructed out here
   * from the arguments would describe the *request*, and those differ: a price
   * change re-computes against the value in force at confirm time, not the one the
   * preview showed.
   *
   * Returns null rather than a fallback phrase when there is nothing quotable. The
   * caller decides what to say when the tool said nothing, and a generic "listo"
   * invented here would be indistinguishable from one the tool meant.
   */
  private applySummary(output: string): string | null {
    try {
      const parsed = JSON.parse(output) as { summary?: unknown };
      return typeof parsed?.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : null;
    } catch {
      // Not every tool answers with JSON, and a plain-string answer is already
      // the sentence — as long as it is short enough to be one.
      const text = output?.trim();
      return text && text.length <= 400 ? text : null;
    }
  }

  /**
   * Stages a document so a later turn can hand it to a vision application.
   *
   * Separate from the chat handshake because a photo of an invoice is megabytes
   * and the handshake is a small JSON body the browser sends synchronously before
   * opening the EventSource. Uploading first means the SSE call still carries only
   * an opaque id, and the person sees the upload progress on its own.
   *
   * The response is a handle, never a URL: what the model receives must not be
   * something it can leak into a message.
   *
   * Gated on `text_generation` because that is the budget the document actually
   * draws from: the upload exists to be handed to a vision application, and a
   * vision application is an `AIEngineService.run()` call metered against
   * `text_generation.monthly_tokens_cap`. Checking the key the downstream
   * consumption bills to means the bucket is never paid for when the extraction
   * behind it is impossible.
   *
   * `StoreOperationsGuard` does not cover this: it answers "is this subscription
   * in a state that may write?", and an `active` store on a plan with every AI
   * flag off passes it cleanly — it would still push megabytes into S3 for a run
   * its plan can never make. The guard is declared before the interceptor for a
   * reason beyond style: Nest runs guards ahead of interceptors, so a blocked
   * request is rejected before Multer buffers the file at all.
   */
  @Post('attachments')
  @UseGuards(AiAccessGuard)
  @RequireAIFeature('text_generation')
  @AiAttachmentUpload()
  async uploadAttachment(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UploadAttachmentDto,
  ) {
    const stored = await this.attachments.store(file, dto.conversation_id);
    return this.responseService.created(stored, 'Documento recibido');
  }

  /**
   * What actually happened on screen, reported back into the waiting turn.
   *
   * This is the return leg of the UI loop. The agent emitted a `tool_call`, the
   * browser executed it against the registered host, and this hands the real result
   * to the suspended loop — which is what lets Vexi say "no pude, ese producto pide
   * variante" instead of claiming success it never observed.
   *
   * A mismatched owner is rejected rather than ignored: a leaked `stream_id` would
   * otherwise let any authenticated user inject fabricated screen results into
   * somebody else's agent turn, and the model treats those as ground truth.
   *
   * Also deliberately NOT behind `AiAccessGuard`. Rejecting this call cannot save
   * provider spend — the tokens were already spent when the agent emitted the
   * `tool_call` — it can only strand a loop that is suspended on this exact
   * `(stream_id, tool_call_id)` until it times out. The store would pay for the
   * turn and receive "no pude confirmarlo" instead of an answer. The owner check
   * below, not a plan check, is what protects this endpoint.
   */
  @Post('ui-result')
  async submitUiResult(@Body() dto: UiResultDto) {
    const userId = RequestContextService.getContext()?.user_id;

    const accepted = await this.uiChannel.submitResult(
      dto.stream_id,
      dto.tool_call_id,
      dto.result,
      userId,
    );

    if (!accepted) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_006,
        'Ese turno ya no está esperando resultados de pantalla.',
      );
    }

    return this.responseService.success(
      { accepted: true },
      'Resultado recibido',
    );
  }

  /**
   * What this user can actually do, in business language.
   *
   * Derived from their real permissions crossed with the route catalog, so it is the
   * same answer the agent gets from `list_capabilities`. Exposed over HTTP so the
   * scope can be audited without going through a conversation — "¿por qué Vexi dice
   * que no puede liquidar nómina?" is answerable with one call.
   */
  @Get('capabilities')
  async getCapabilities(@Query('domain') domain?: string) {
    if (domain) {
      return this.responseService.success(
        { domain, scopes: this.capabilities.describeDomain(domain) },
        'Capacidades del dominio',
      );
    }

    return this.responseService.success(
      {
        domains: this.capabilities.listDomains(),
        gaps: this.capabilities.gaps(),
      },
      'Capacidades de Vexi para este usuario',
    );
  }

  /** Progress only. No route below starts inference or changes the work budget. */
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
      'Objetivo seleccionado; requiere revalidación antes de continuar',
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

  // `GET objectives/:id/results` y `.../results/:resultId` viven en
  // `VexiObjectiveResultsController`: el @Roles de esta clase le negaba al
  // cajero la lectura de sus propios artefactos (ver ese archivo).

  /** State of a background task, for the panel's task strip. */
  @Get('tasks/:id')
  async getTask(@Param('id', ParseIntPipe) id: number) {
    const task = await this.tasks.get(id);
    return this.responseService.success(task, 'Estado del trabajo');
  }

  @Get('tasks')
  async listTasks() {
    const tasks = await this.tasks.listRecent();
    return this.responseService.success(tasks, 'Trabajos recientes');
  }

  /**
   * Indexes the store's existing records for semantic search.
   *
   * Needed because the entity listeners only fire on new writes: a commerce with
   * three years of history has an empty index, so Vexi answers "no encontré" about its
   * own best customer. Idempotent — the embedding upsert keys on
   * `(store_id, entity_type, entity_id)`, so a second pass refreshes instead of
   * duplicating, which also makes it the way to re-index after changing how an
   * entity's searchable text is composed.
   *
   * No AI gate: la indexación es enriquecimiento de la plataforma y no se cobra
   * ni se topa por tienda (decisión del dueño, 2026-11-24). Antes colgaba de
   * `rag_embeddings`/`indexed_docs_cap`, y una tienda con el cupo agotado
   * dejaba su búsqueda con IA sin índice.
   */
  @Post('embeddings/backfill')
  async backfillEmbeddings() {
    const report = await this.embeddingBackfill.backfillCurrentStore();
    return this.responseService.success(report, 'Indexación encolada');
  }

  /**
   * Everything Vexi has changed in this store, with what justified it.
   *
   * An agent that can write into a commerce's accounting has to be reviewable after
   * the fact, by the owner, without reading logs. Each entry carries the record that
   * changed, the document that originated it when there was one, and who approved.
   */
  @Get('activity')
  async getActivity(@Query('limit') limit?: string) {
    const entries = await this.activity.list(limit ? Number(limit) : undefined);
    return this.responseService.success(entries, 'Actividad de Vexi');
  }
}
