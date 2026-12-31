import { VexiRealtimeService } from '../../services/vexi-realtime.service';
import { VexiVoiceSafetyService } from '../../services/vexi-voice-safety.service';
import { voiceReceiptWasApplied } from '../../services/vexi-voice-consent.model';
import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { Action, Store } from '@ngrx/store';
import { EMPTY, Observable, interval, of, timer } from 'rxjs';
import {
  switchMap,
  exhaustMap,
  map,
  catchError,
  filter,
  mergeMap,
  startWith,
  take,
  takeUntil,
  takeWhile,
  withLatestFrom,
} from 'rxjs/operators';
import * as VexiActions from './vexi.actions';
import type { VexiProposalPreview } from './vexi.actions';
import * as VexiSelectors from './vexi.selectors';
import {
  canResumeObjective,
  objectivePointer,
  persistedObjective,
} from './vexi-objective.utils';
import { vexiToolFailed } from './vexi-execution.utils';
import {
  vexiObjectiveConflictNotice,
} from './vexi-user-copy.utils';
import {
  VexiApiService,
  VexiStreamChunk,
} from '../../services/vexi-api.service';
import {
  VexiStreamTransportError,
  isPersistedStreamReply,
} from '../../services/vexi-stream-transport';
import { VexiUiContextService } from '../../services/vexi-ui-context.service';
import { VexiUiCommandService } from '../../services/vexi-ui-command.service';
import { VexiVoicePipelineService } from '../../services/vexi-voice-pipeline.service';
import { PanelVoicePreferencesService } from '../../services/panel-voice-preferences.service';
import { AiPoolNoticeService } from '../../services/ai-pool-notice.service';
import { autoFallbackNotice } from '../../services/voice-readout.types';

@Injectable()
export class VexiEffects {
  /**
   * 5 s. Fast enough that a short job looks responsive, slow enough that a job
   * running for ten minutes costs 120 requests instead of 600.
   */
  private static readonly TASK_POLL_MS = 5000;

  /** Automatic `resume` turns allowed per message the person wrote. */
  private static readonly MAX_AUTO_CONTINUATIONS = 3;

  /**
   * Wait before asking the server whether a dropped turn actually finished.
   *
   * The assistant row is written *after* the last frame is yielded, so querying
   * the instant the socket dies races that write and would report a failure over
   * a turn that completed a few milliseconds later. 700 ms is comfortably longer
   * than that write and short enough that the person reads it as the answer
   * arriving, not as a hang.
   */
  private static readonly RECONCILE_DELAY_MS = 700;

  /**
   * States after which nothing changes, so polling stops.
   *
   * Both the persisted `status` and BullMQ's `live_status` are checked against this
   * list: the row is written by the `vexi.task.finished` listener and the job's own
   * state can settle first, so whichever arrives first ends the poll.
   */
  private static readonly TERMINAL_TASK_STATES = [
    'completed',
    'failed',
    'cancelled',
  ];

  private actions$ = inject(Actions);
  private chatApi = inject(VexiApiService);
  private store = inject(Store);
  private uiContext = inject(VexiUiContextService);
  private uiCommands = inject(VexiUiCommandService);
  private voice = inject(VexiVoicePipelineService);
  private panelVoice = inject(PanelVoicePreferencesService);
  private readonly voiceSafety = inject(VexiVoiceSafetyService);
  private readonly aiPoolNotice = inject(AiPoolNoticeService);
  private readonly realtime = inject(VexiRealtimeService);

  private readonly facadeProposal$ = this.store.select(
    VexiSelectors.selectPendingProposal,
  );

  loadConversations$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.loadConversations),
      switchMap(() =>
        this.chatApi.getConversations({ limit: 50 }).pipe(
          map((result) =>
            VexiActions.loadConversationsSuccess({
              conversations: result.data,
            }),
          ),
          catchError((error) =>
            of(
              VexiActions.loadConversationsFailure({
                error: error.message || 'Failed to load conversations',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  createConversation$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.createConversation),
      switchMap(({ appKey, title }) =>
        this.chatApi.createConversation({ app_key: appKey, title }).pipe(
          map((conversation) =>
            VexiActions.createConversationSuccess({ conversation }),
          ),
          catchError((error) =>
            of(
              VexiActions.createConversationFailure({
                error: error?.message || 'Failed to create conversation',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  /**
   * Creates the conversation and immediately sends the pending text as one
   * chain. Emits `createConversationSuccess` first so the reducer has set
   * `activeConversationId` by the time `sendMessage` lands — its handler
   * bails out when there is no active conversation.
   */
  startConversation$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.startConversation),
      switchMap(({ content, appKey, attachmentIds, speak }) =>
        this.chatApi.createConversation({ app_key: appKey }).pipe(
          switchMap((conversation) =>
            of(
              VexiActions.createConversationSuccess({ conversation }),
              VexiActions.sendMessage({
                conversationId: conversation.id,
                content,
                // Threaded through so a first message CAN carry a document. Without
                // it, attaching an invoice to the very first thing you ever say to
                // Vexi silently dropped the file.
                attachmentIds,
                // Same reason for `speak`: the first thing a person ever says to
                // Vexi can be spoken, and dropping it here would answer their
                // very first voice turn in silence.
                speak,
              }),
            ),
          ),
          catchError((error) =>
            of(
              VexiActions.createConversationFailure({
                error: error?.message || 'Failed to start conversation',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  selectConversation$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.selectConversation),
      switchMap(({ conversationId }) =>
        this.chatApi.getConversation(conversationId).pipe(
          switchMap((conversation) => {
            const pointer =
              objectivePointer(conversation.metadata) ??
              [...(conversation.messages ?? [])]
                .reverse()
                .map((message) => objectivePointer(message.metadata))
                .find(Boolean);
            return of(
              VexiActions.loadMessagesSuccess({
                messages: conversation.messages || [],
              }),
              ...(pointer
                ? [VexiActions.loadObjective({ objectiveId: pointer })]
                : []),
            );
          }),
          catchError((error) =>
            of(
              VexiActions.selectConversationFailure({
                error: error?.message || 'Failed to load conversation',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  loadObjective$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.loadObjective),
      switchMap(({ objectiveId }) =>
        this.chatApi.getObjective(objectiveId).pipe(
          map((objective) =>
            VexiActions.objectiveReceived({
              objective,
              requestedId: objectiveId,
            }),
          ),
          catchError(() =>
            of(
              VexiActions.objectiveFailure({
                error: 'No pude consultar el objetivo.',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  resumeObjective$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.resumeObjective),
      withLatestFrom(this.store.select(VexiSelectors.selectObjective)),
      // Explicit objective + current version. No generic resume of whichever plan is latest.
      exhaustMap(([{ objectiveId, confirmExpired }, objective]) => {
        if (
          !objective ||
          objective.id !== objectiveId ||
          !canResumeObjective(objective, confirmExpired)
        ) {
          return of(
            VexiActions.objectiveFailure({
              error:
                'Revisa y selecciona el objetivo antes de reanudarlo; si expiró, confirma esa elección.',
            }),
          );
        }
        return this.chatApi
          .resumeObjective(objectiveId, {
            expected_version: objective.version,
            ...(confirmExpired ? { confirm_expired: true } : {}),
          })
          .pipe(
            map((resumed) =>
              VexiActions.resumeObjectiveSuccess({
                objective: resumed,
                requestedId: objectiveId,
              }),
            ),
            catchError(() =>
              of(
                VexiActions.objectiveFailure({
                  error:
                    'No se reanudó el objetivo. Actualiza su estado antes de intentarlo de nuevo.',
                }),
              ),
            ),
          );
      }),
    ),
  );

  /**
   * Sends a turn over SSE and translates the stream into actions.
   *
   * Two steps, not one: `EventSource` cannot send a body, so the message and
   * the UI context go over POST first (`stream-intent`) and the stream URL
   * carries only the opaque id it returns. The previous shape was a plain POST
   * that blocked until the whole answer was ready — for an agent turn that ran
   * tools, that is 30-40 seconds of nothing on screen.
   *
   * `switchMap` cancels the previous turn if the user sends another, and the
   * teardown below closes the socket on unsubscribe as well as on `done` and
   * `error`. All three matter: an EventSource left open reconnects on its own
   * and would re-run the turn.
   */
  sendMessage$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.sendMessage),
      switchMap(
        ({
          conversationId,
          content,
          attachmentIds,
          speak,
          isRetry,
          skipUserMessage,
          continuation,
        }) =>
          this.chatApi
            .createStreamIntent(
              conversationId,
              content,
              this.uiContext.build(),
              attachmentIds,
              speak === true && this.panelVoice.mode() !== 'device',
              skipUserMessage,
              continuation,
            )
            .pipe(
              switchMap((streamId) =>
                this.streamTurn(
                  conversationId,
                  streamId,
                  speak === true,
                  isRetry === true,
                ),
              ),
              takeUntil(this.actions$.pipe(ofType(VexiActions.cancelStream))),
              startWith(VexiActions.streamStarted({ conversationId })),
              catchError((error) => {
                // 409 of a blocked/busy conversation: a human notice the panel
                // pairs with "Empezar de nuevo", never the raw conflict body.
                const conflict = vexiObjectiveConflictNotice(error);
                return of(
                  VexiActions.sendMessageFailure({
                    error:
                      conflict ?? (error?.message || 'No pude enviar el mensaje'),
                  }),
                );
              }),
            ),
      ),
    ),
  );

  releaseRealtimeProposal$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          VexiActions.confirmProposalSuccess,
          VexiActions.rejectProposalSuccess,
        ),
        map((action) => {
          const pending = this.realtime.pendingProposal();
          if (
            pending?.context.agent_key === 'vexi' &&
            pending.context.conversation_id === action.conversationId &&
            pending.proposal.confirmationToken === action.confirmationToken
          ) {
            this.realtime.clearProposal();
            void this.realtime.stop();
          }
        }),
      ),
    { dispatch: false },
  );

  voiceBoundary$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          VexiActions.sendMessage,
          VexiActions.selectConversation,
          VexiActions.clearActiveConversation,
          VexiActions.cancelStream,
        ),
        map(() => this.voiceSafety.invalidate()),
      ),
    { dispatch: false },
  );

  cancelStream$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(VexiActions.cancelStream),
        map(() => this.voice.interrupt()),
      ),
    { dispatch: false },
  );

  /**
   * Decides what a dropped connection actually meant, before saying anything.
   *
   * Three outcomes, in the order they are checked, because each one is strictly
   * better for the person than the next:
   *
   * 1. **The answer is already there.** The backend keeps draining its generator
   *    after the browser disconnects, so a turn whose socket died late is usually
   *    a turn that finished. The server's copy replaces the truncated buffer and
   *    nothing is said — the person never learns there was a problem. This is the
   *    common case, and reporting a failure over it was the actual bug.
   * 2. **Nothing happened yet.** No text emitted, no tool run, and no reply
   *    persisted: the turn is inert, so it is sent again silently. Bounded to one
   *    attempt by `wasRetry`, and `skipUserMessage` keeps the replay from writing
   *    the person's question a second time.
   * 3. **It really broke.** Anything else — text half-emitted, a tool already
   *    executed, a retry that dropped too. Those cannot be replayed without
   *    duplicating an effect, so this is the only path that shows the notice.
   *
   * The small delay is not cosmetic: the assistant row is written *after* the last
   * frame, so querying the instant the socket dies races the very write this is
   * looking for and would send a finished turn down path 3.
   */
  streamDropped$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.streamDropped),
      withLatestFrom(this.store.select(VexiSelectors.selectLastTurn)),
      mergeMap(([drop, lastTurn]) =>
        timer(VexiEffects.RECONCILE_DELAY_MS).pipe(
          switchMap(() => this.chatApi.getConversation(drop.conversationId)),
          mergeMap((conversation) => {
            const messages = conversation.messages ?? [];
            const last = messages[messages.length - 1];

            // The turn completed. `loadMessagesSuccess` carries the real answer;
            // `streamReconciled` drops the partial buffer and clears the spinner
            // without ever setting `error`.
            if (isPersistedStreamReply(last, drop.streamId)) {
              return of(
                VexiActions.loadMessagesSuccess({ messages }),
                ...(() => {
                  const objective = persistedObjective(
                    last.metadata,
                    drop.conversationId,
                  );
                  return objective
                    ? [VexiActions.objectiveReceived({ objective })]
                    : [];
                })(),
                VexiActions.streamReconciled(),
              );
            }

            const replayable =
              !drop.emittedText &&
              !drop.ranTools &&
              !drop.wasRetry &&
              lastTurn?.conversationId === drop.conversationId;

            if (replayable && lastTurn) {
              return of(
                VexiActions.sendMessage({
                  ...lastTurn,
                  isRetry: true,
                  // Only when the dead attempt got far enough to persist the
                  // question. It writes that row before calling the model, so a
                  // trailing `user` row is the evidence that it did.
                  skipUserMessage: last?.role === 'user',
                }),
              );
            }

            return of(
              VexiActions.streamError({
                error: 'Se perdió la conexión con Vexi. Intenta de nuevo.',
              }),
            );
          }),
          // The reconciliation query itself failing says nothing new about the
          // turn, so it falls back to the honest message rather than swallowing
          // the drop.
          catchError(() =>
            of(
              VexiActions.streamError({
                error: 'Se perdió la conexión con Vexi. Intenta de nuevo.',
              }),
            ),
          ),
        ),
      ),
    ),
  );

  /**
   * Applies the write the user approved.
   *
   * `withLatestFrom` reads the proposal from the store rather than carrying it
   * in the action: the card can be approved from anywhere (panel, toast, voice)
   * and none of those surfaces should have to hold the token.
   */
  confirmProposal$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.confirmProposal),
      withLatestFrom(
        this.facadeProposal$,
        this.store.select(VexiSelectors.selectActiveConversationId),
      ),
      switchMap(([{ speak }, proposal, conversationId]) => {
        if (!proposal) {
          return of(
            VexiActions.confirmProposalFailure({
              error: 'Ya no hay ningún cambio pendiente por aprobar.',
            }),
          );
        }

        // QUI-1298: «Voz de este equipo» nunca pide audio al servidor ni descuenta minutos.
        const serverSpeak = speak === true && this.panelVoice.mode() !== 'device';

        const apply =
          proposal.voiceContext?.session_id &&
          proposal.voiceContext?.proposal_id
            ? this.chatApi.applyDisplayedVoiceProposal(
                proposal.voiceContext,
                serverSpeak,
              )
            : this.chatApi.applyConfirmation(
                proposal.tool,
                proposal.arguments,
                proposal.confirmationToken,
                conversationId ?? undefined,
                serverSpeak,
              );
        return apply.pipe(
          map((result) =>
            VexiActions.confirmProposalSuccess({
              tool: proposal.tool,
              conversationId: conversationId ?? undefined,
              confirmationToken: proposal.confirmationToken,
              proposalId: proposal.voiceContext?.proposal_id,
              receiptApplied: voiceReceiptWasApplied(result),
              output: result.output,
              domain: proposal.preview?.domain,
              // Solo el acuse que escribe la herramienta al aplicar. El
              // `message` de la propuesta NO sirve de respaldo: es la frase
              // que pide permiso ("Confírmalo y lo aplico."), así que usarla
              // después de aplicar anunciaba el cambio ya hecho como si
              // todavía lo estuviera pidiendo. Cuando no hay acuse, el
              // reducer pone "Listo, apliqué el cambio." — honesto y en
              // pasado.
              summary: result.summary ?? null,
              audioBase64: voiceReceiptWasApplied(result)
                ? result.audio_base64
                : undefined,
              contentType: result.content_type,
              voiceNotice: result.voice_notice?.message,
              planActive:
                voiceReceiptWasApplied(result) && proposal.planActive === true,
              speak,
            }),
          ),
          catchError((error) =>
            of(
              VexiActions.confirmProposalFailure({
                conversationId: conversationId ?? undefined,
                confirmationToken: proposal.confirmationToken,
                proposalId: proposal.voiceContext?.proposal_id,
                error:
                  error?.error?.message ||
                  error?.message ||
                  'No pude aplicar el cambio.',
              }),
            ),
          ),
        );
      }),
    ),
  );

  /**
   * Reopens the agent's turn after the person resolved a proposal that belonged
   * to its internal plan. No user bubble: the server composes the instruction.
   */
  continueAfterConfirmation$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.confirmProposalSuccess),
      filter(({ planActive }) => planActive === true),
      withLatestFrom(
        this.store.select(VexiSelectors.selectActiveConversationId),
      ),
      filter(
        ([action, conversationId]) =>
          conversationId !== null &&
          (action.conversationId === undefined ||
            action.conversationId === conversationId),
      ),
      map(([{ speak }, conversationId]) =>
        VexiActions.sendMessage({
          conversationId: conversationId as number,
          content: '',
          speak,
          continuation: 'approved',
        }),
      ),
    ),
  );

  rejectProposal$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.rejectProposal),
      withLatestFrom(
        this.facadeProposal$,
        this.store.select(VexiSelectors.selectActiveConversationId),
      ),
      exhaustMap(([, proposal, conversationId]) => {
        if (!proposal) return EMPTY;
        const identity = {
          conversationId,
          confirmationToken: proposal.confirmationToken,
        };
        // A first D1 proposal arrives just before done.objective. Wait for that
        // terminal snapshot before deciding that absent metadata means legacy.
        return this.store.select(VexiSelectors.selectIsStreaming).pipe(
          filter((streaming) => !streaming),
          take(1),
          withLatestFrom(
            this.store.select(VexiSelectors.selectObjective),
            this.store.select(VexiSelectors.selectActiveConversationId),
            this.facadeProposal$,
          ),
          switchMap(([, objective, selectedConversation, currentProposal]) => {
            if (
              selectedConversation !== conversationId ||
              currentProposal?.confirmationToken !== proposal.confirmationToken
            )
              return EMPTY;
            // Legacy/default-OFF never probes a new endpoint.
            if (!objective || objective.conversation_id !== conversationId) {
              return of(VexiActions.rejectProposalSuccess(identity));
            }
            return this.chatApi
              .rejectObjectiveProposal(objective.id, objective.version)
              .pipe(
                map((updated) =>
                  VexiActions.rejectProposalSuccess({
                    ...identity,
                    objective: updated,
                  }),
                ),
                catchError(() =>
                  of(
                    VexiActions.rejectProposalFailure({
                      ...identity,
                      error:
                        'No se confirmó el rechazo. Actualiza el objetivo antes de intentarlo de nuevo.',
                    }),
                  ),
                ),
              );
          }),
          takeUntil(
            this.actions$.pipe(
              ofType(
                VexiActions.selectConversation,
                VexiActions.clearActiveConversation,
              ),
            ),
          ),
        );
      }),
    ),
  );

  /**
   * Same for a rejection. The reducer has already cleared the proposal by the
   * time effects run, so it leaves `rejectedPlanActive` behind for this to read;
   * `speak` comes from the last turn because the action does not carry it.
   */
  continueAfterRejection$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.rejectProposalSuccess),
      withLatestFrom(
        this.store.select(VexiSelectors.selectRejectedPlanActive),
        this.store.select(VexiSelectors.selectActiveConversationId),
        this.store.select(VexiSelectors.selectLastTurn),
      ),
      filter(
        ([, planActive, conversationId]) =>
          planActive && conversationId !== null,
      ),
      map(([, , conversationId, lastTurn]) =>
        VexiActions.sendMessage({
          conversationId: conversationId as number,
          content: '',
          speak: lastTurn?.speak,
          continuation: 'rejected',
        }),
      ),
    ),
  );

  /**
   * Chains the next turn when the one that just ended announced `plan_continue`.
   * Capped at 3 automatic turns per person message; past that, it asks instead.
   */
  chainPlanContinue$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.streamComplete),
      withLatestFrom(
        this.store.select(VexiSelectors.selectPlanContinuePending),
        this.store.select(VexiSelectors.selectAutoContinuations),
        this.store.select(VexiSelectors.selectActiveConversationId),
        this.store.select(VexiSelectors.selectLastTurn),
        this.store.select(VexiSelectors.selectObjective),
      ),
      filter(
        ([, pending, , conversationId]) => pending && conversationId !== null,
      ),
      map(([, , count, conversationId, lastTurn, objective]) =>
        // `requires_revalidation` is not read here: it is born TRUE on every
        // objective, so honouring it capped every read-only plan at its first
        // turn. Pending effects already surface as non-resumable states
        // (awaiting approval, unknown effect), which canResumeObjective rejects.
        count < VexiEffects.MAX_AUTO_CONTINUATIONS &&
        (!objective ||
          (['active', 'partial'].includes(objective.semantic_status) &&
            canResumeObjective(objective)))
          ? VexiActions.sendMessage({
              conversationId: conversationId as number,
              content: '',
              speak: lastTurn?.speak,
              continuation: 'resume',
            })
          : VexiActions.planContinueCapped(),
      ),
    ),
  );

  /**
   * Plays the spoken acknowledgement of an approved change.
   *
   * `dispatch: false` because there is no state to change: the visible turn was
   * already appended by the reducer, and audio is browser state — an mp3 in the
   * store is megabytes the devtools cannot render and nothing ever reads back.
   *
   * Goes through the same `startTurn` / `enqueue` / `finishTurn` sequence as a
   * streamed turn, which buys the interruption semantics for free: claiming a turn
   * id stops whatever was still playing. That is the behaviour you want — the
   * person just approved something, so the acknowledgement is the newest thing to
   * say and has to talk over the tail of the question that proposed it.
   */
  confirmProposalAudio$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(VexiActions.confirmProposalSuccess),
        map(({ audioBase64, contentType, summary, speak, receiptApplied, voiceNotice }) => {
          const mode = this.panelVoice.mode();

          if (audioBase64 && mode !== 'device') {
            this.panelVoice.resetActiveSource();
            // Namespaced so it can never collide with a stream id: those are UUIDs
            // minted by the server, and a collision would make the player drop this
            // audio as belonging to an interrupted turn.
            const turnId = `confirm-${Date.now()}`;
            this.voice.startTurn(turnId);
            this.voice.enqueue(turnId, {
              index: 0,
              audio_base64: audioBase64,
              content_type: contentType ?? 'audio/mpeg',
            });
            // Immediately: a single segment turn has nothing more coming, and
            // without this the player would hold it waiting for an index 1 that
            // never arrives.
            this.voice.finishTurn(turnId);
            return;
          }

          if (!speak || receiptApplied === false) return;

          const ackText = (summary ?? '').trim() || 'Listo, apliqué el cambio.';
          if (mode === 'device') {
            void this.voice.speakWithDevice(
              `confirm-device-${Date.now()}`,
              ackText,
              this.panelVoice.snapshot(),
            );
            return;
          }

          if (mode === 'auto') {
            const notice = autoFallbackNotice(voiceNotice);
            if (this.panelVoice.markFallbackToDevice(notice)) {
              this.voice.notice(notice);
            }
            void this.voice.speakWithDevice(
              `confirm-auto-device-${Date.now()}`,
              ackText,
              this.panelVoice.snapshot(),
            );
          }
        }),
      ),
    { dispatch: false },
  );

  /**
   * Opens the EventSource and turns each frame into an action.
   *
   * Built by hand rather than with a helper because the teardown is the whole
   * point: `close()` has to run on completion, on error and on unsubscribe.
   */
  private streamTurn(
    conversationId: number,
    streamId: string,
    speak = false,
    isRetry = false,
  ): Observable<Action> {
    const voiceMode = speak ? this.panelVoice.mode() : null;
    const serverSpeak = speak && voiceMode !== 'device';
    // Claims playback for this stream. Frames from a turn the person interrupted
    // are dropped by id — the old EventSource is still open and still emitting
    // audio that was already paid for, and it must not talk over the new question.
    if (serverSpeak) this.voice.startTurn(streamId, conversationId);

    return new Observable<Action>((subscriber) => {
      const executedUiIds = new Set<string>();

      // Side effects this turn already produced, read only by `onerror`.
      //
      // They are what separates a drop that can be retried transparently from
      // one that must not be: re-sending a turn that already ran a tool would
      // run it twice, and re-sending one that already emitted text would
      // duplicate the answer. A turn that dropped before either is inert, so
      // replaying it costs a provider call and nothing else.
      let emittedText = false;
      let emittedBuffer = '';
      let receivedAudio = false;
      let voiceNoticeMessage: string | null = null;
      let reconcileRequired = false;
      let ranTools = false;

      const transport = this.chatApi
        .streamTurn(conversationId, streamId)
        .subscribe({
          next: (chunk) => {
            switch (chunk.type) {
              case 'progress':
                reconcileRequired ||= chunk.reconcile_required === true;
                if (chunk.content)
                  subscriber.next(
                    VexiActions.receiveStreamProgress({
                      content: chunk.content,
                    }),
                  );
                break;
              case 'text':
                if (chunk.content) {
                  emittedText = true;
                  emittedBuffer += chunk.content;
                  subscriber.next(
                    VexiActions.receiveStreamChunk({ content: chunk.content }),
                  );
                }
                break;

              case 'tool_call': {
                if (!chunk.tool) break;
                ranTools = true;
                const { id, name, arguments: args } = chunk.tool;
                subscriber.next(
                  VexiActions.toolCallStarted({ id, name, arguments: args }),
                );

                // UI commands run here, not on the server — there is no router or
                // cart in that process. The backend emits the frame and moves on,
                // so this is the only place the command actually happens.
                if (this.uiCommands.handles(name) && !executedUiIds.has(id)) {
                  executedUiIds.add(id);
                  void this.uiCommands
                    .execute(name, args ?? {})
                    .then((summary) => {
                      // Back to the waiting turn. The agent loop is suspended on
                      // this exact `(stream_id, tool_call_id)` pair, so this is what
                      // lets the model reason about what really happened on screen
                      // instead of assuming its command worked. Fire-and-forget: the
                      // loop has its own timeout, and a failed POST must not also
                      // break the trace the user is watching.
                      this.chatApi
                        .postUiResult(streamId, id, summary)
                        .subscribe({
                          error: () => undefined,
                        });

                      subscriber.next(
                        VexiActions.toolCallFinished({
                          id,
                          name,
                          summary,
                          // A UI command that resolves with `status: 'error'` is a
                          // failure the promise never rejected on — the cart
                          // refused the product, the POS was not open. Without
                          // this the trace narrates it in the past tense of
                          // success ("Añadí Cafe sello rojo") over a refusal.
                          failed: this.uiCommandFailed(summary),
                          ...(chunk.tool?.execution
                            ? { execution: chunk.tool.execution }
                            : {}),
                        }),
                      );
                    })
                    .catch(() => {
                      // The turn is told about the failure too, otherwise it waits
                      // out the full 25 s for a result that is never coming and then
                      // reports "no llegó respuesta" for something that did answer.
                      const failure = JSON.stringify({
                        status: 'error',
                        message:
                          'El comando de interfaz falló en el navegador.',
                      });

                      this.chatApi
                        .postUiResult(streamId, id, failure)
                        .subscribe({
                          error: () => undefined,
                        });

                      subscriber.next(
                        VexiActions.toolCallFinished({
                          id,
                          name,
                          summary: 'El comando de interfaz falló.',
                          failed: true,
                          ...(chunk.tool?.execution
                            ? { execution: chunk.tool.execution }
                            : {}),
                        }),
                      );
                    });
                }
                break;
              }

              case 'tool_result': {
                if (!chunk.tool) break;

                // A queued job is announced here and nowhere else. The result frame is
                // the only place the id appears, so missing it means the person has no
                // handle on work that is already running.
                const queued = this.readQueuedTask(
                  chunk.tool.name,
                  chunk.tool.summary,
                );
                if (queued) {
                  subscriber.next(VexiActions.taskQueued(queued));
                }

                const proposal = this.readProposal(chunk.tool.summary);
                if (proposal) {
                  // The backend signals a pending write by sending the token and
                  // diff as a tool result — the same channel, so no extra frame
                  // type and no second connection to keep in sync.
                  subscriber.next(
                    VexiActions.proposalReceived({
                      tool: chunk.tool.name,
                      arguments: proposal.arguments ?? {},
                      confirmationToken: proposal.confirmation_token,
                      preview: proposal.preview,
                      planActive: proposal.plan_active === true,
                    }),
                  );
                }
                subscriber.next(
                  VexiActions.toolCallFinished({
                    id: chunk.tool.id,
                    name: chunk.tool.name,
                    // Internal recovery notes travel in the summary of a
                    // non-ok receipt; the trace shows the catalog label instead.
                    summary:
                      proposal ||
                      (chunk.tool.execution &&
                        chunk.tool.execution.status !== 'ok')
                        ? undefined
                        : chunk.tool.summary,
                    failed: vexiToolFailed(
                      chunk.tool.execution,
                      chunk.tool.failed,
                    ),
                    ...(chunk.tool.execution
                      ? { execution: chunk.tool.execution }
                      : {}),
                  }),
                );
                break;
              }

              case 'plan_continue':
                // The turn ran out of budget with work pending. Only noted here: the
                // chain is opened when `done` completes the stream, never mid-turn.
                subscriber.next(VexiActions.planContinueReceived());
                break;

              case 'audio':
                // Handed straight to the player, never dispatched. A base64 mp3 in
                // a reducer is megabytes of state the devtools cannot render and the
                // store has no reason to remember — playback is browser state, like
                // the `HTMLAudioElement` that holds it.
                if (
                  chunk.audio_base64 !== undefined &&
                  chunk.index !== undefined
                ) {
                  receivedAudio = true;
                  this.panelVoice.resetActiveSource();
                  this.voice.enqueue(streamId, {
                    index: chunk.index,
                    audio_base64: chunk.audio_base64,
                    content_type: chunk.content_type ?? 'audio/mpeg',
                    filler: chunk.filler,
                  });
                }
                break;

              case 'timing':
                if (chunk.mark && chunk.ms !== undefined) {
                  this.voice.serverMark(chunk.mark, chunk.ms);
                }
                break;

              case 'voice_notice':
                // T14 / QUI-1298: en modo automático se anuncia el paso a la voz del equipo al cerrar.
                if (chunk.message) {
                  voiceNoticeMessage = chunk.message;
                  if (voiceMode !== 'auto') {
                    this.voice.notice(chunk.message);
                  }
                }
                break;

              case 'done':
                this.aiPoolNotice.show(chunk.ai_pool_notice);
                if (chunk.objective)
                  subscriber.next(
                    VexiActions.objectiveReceived({
                      objective: chunk.objective,
                    }),
                  );
                // Before completing: lets the player stop waiting on an index that a
                // failed synthesis means will never arrive, instead of holding the
                // remaining segments behind the gap.
                if (serverSpeak) this.voice.finishTurn(streamId);
                if (voiceMode === 'device' && emittedBuffer.trim()) {
                  void this.voice.speakWithDevice(
                    streamId,
                    emittedBuffer,
                    this.panelVoice.snapshot(),
                  );
                } else if (
                  voiceMode === 'auto' &&
                  !receivedAudio &&
                  !this.voice.wasSilenced?.(streamId) &&
                  emittedBuffer.trim()
                ) {
                  const notice = autoFallbackNotice(voiceNoticeMessage);
                  if (this.panelVoice.markFallbackToDevice(notice)) {
                    this.voice.notice(notice);
                  }
                  void this.voice.speakWithDevice(
                    streamId,
                    emittedBuffer,
                    this.panelVoice.snapshot(),
                  );
                }
                subscriber.next(
                  reconcileRequired
                    ? VexiActions.streamDropped({
                        conversationId,
                        streamId,
                        emittedText,
                        ranTools,
                        wasRetry: true,
                      })
                    : VexiActions.streamComplete(),
                );
                subscriber.complete();
                break;

              case 'error': {
                this.voice.finishTurn(streamId);
                const conflict = vexiObjectiveConflictNotice(chunk);
                subscriber.next(
                  VexiActions.streamError({
                    error:
                      conflict ?? (chunk.error || 'La respuesta se interrumpió.'),
                  }),
                );
                subscriber.complete();
                break;
              }
            }
          },
          error: (error: unknown) => {
            this.voice.finishTurn(streamId);
            subscriber.next(
              VexiActions.streamDropped({
                conversationId,
                ...(error instanceof VexiStreamTransportError &&
                error.replaySupported
                  ? { streamId }
                  : {}),
                emittedText,
                ranTools,
                // H reconnects only attach to transport; exhausted replay MUST NOT
                // fall through to the legacy fresh-intent retry, even before text.
                wasRetry:
                  isRetry ||
                  (error instanceof VexiStreamTransportError &&
                    error.replaySupported),
              }),
            );
            subscriber.complete();
          },
          complete: () => subscriber.complete(),
        });
      return () => transport.unsubscribe();
    });
  }

  /**
   * Whether a UI command reported a failure inside a resolved promise.
   *
   * `needs_user_input` is deliberately not a failure: the command did what it
   * could and handed the decision to the person, which the narration already
   * describes correctly.
   */
  private uiCommandFailed(summary: string): boolean {
    if (!summary.includes('"status"') && !summary.includes('"error"')) {
      return false;
    }
    try {
      const parsed = JSON.parse(summary) as {
        status?: unknown;
        error?: unknown;
      };
      return parsed?.status === 'error' || typeof parsed?.error === 'string';
    } catch {
      return false;
    }
  }

  /**
   * A `tool_result` whose summary is a confirmation envelope rather than data.
   * Returns `null` for ordinary results, which is the common case.
   */
  private readProposal(summary?: string): {
    confirmation_token: string;
    arguments?: Record<string, unknown>;
    preview?: VexiProposalPreview;
    plan_active?: boolean;
  } | null {
    if (!summary || !summary.includes('confirmation_token')) return null;
    try {
      const parsed = JSON.parse(summary);
      return parsed?.requires_confirmation && parsed?.confirmation_token
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  /**
   * The id of a job `queue_task` just enqueued, or `null` for every other result.
   *
   * Reads `queued === true` and not merely the presence of `task_id`, because the
   * refusal path (`queued: false`, an active job already running) carries no id and
   * must not put a strip on screen for work that never started.
   */
  private readQueuedTask(
    name: string,
    summary?: string,
  ): { taskId: number; goal?: string } | null {
    if (name !== 'queue_task' || !summary) return null;
    try {
      const parsed = JSON.parse(summary) as {
        queued?: unknown;
        task_id?: unknown;
        goal?: unknown;
      };
      return parsed?.queued === true && typeof parsed.task_id === 'number'
        ? {
            taskId: parsed.task_id,
            goal: typeof parsed.goal === 'string' ? parsed.goal : undefined,
          }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Whether a poll reading says the job is over.
   *
   * `live_status` (BullMQ) wins over the persisted `status` because the job settles
   * before the `vexi.task.finished` listener writes the row; trusting only the row
   * would keep polling a job that already finished.
   *
   * A failed poll is deliberately NOT settled: the network hiccuped, the job did not
   * end, so the poller keeps trying.
   */
  private taskSettled(
    action:
      | ReturnType<typeof VexiActions.pollTaskSuccess>
      | ReturnType<typeof VexiActions.pollTaskFailure>,
  ): boolean {
    if (action.type !== VexiActions.pollTaskSuccess.type) return false;
    const task = action.task;
    return VexiEffects.TERMINAL_TASK_STATES.includes(
      task.live_status ?? task.status,
    );
  }

  /**
   * Follows a queued job until it settles.
   *
   * Polling rather than SSE on purpose: the job's lifetime is unrelated to the turn
   * that started it — it can outlive the panel being open — and a second event-stream
   * per background job would hold a connection open for minutes for a payload that
   * changes twice.
   *
   * `switchMap` is what makes a newer task cancel the previous poller, so two strips
   * can never fight over the same slot.
   */
  pollTask$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.taskQueued),
      switchMap(({ taskId }) =>
        interval(VexiEffects.TASK_POLL_MS).pipe(
          startWith(0),
          switchMap(() =>
            this.chatApi.getTask(taskId).pipe(
              map((task) => VexiActions.pollTaskSuccess({ task })),
              catchError((error) =>
                of(
                  VexiActions.pollTaskFailure({
                    error:
                      error?.message ??
                      'No pude consultar el estado del trabajo.',
                  }),
                ),
              ),
            ),
          ),
          // Stops on the first terminal reading. `takeWhile(..., true)` keeps that
          // last emission, so the strip shows the outcome instead of freezing on
          // the previous "corriendo".
          takeWhile((action) => !this.taskSettled(action), true),
          // Only `dismissTask` needs an explicit stop; a newer `taskQueued` is
          // already cancelled by the outer `switchMap`.
          takeUntil(this.actions$.pipe(ofType(VexiActions.dismissTask))),
        ),
      ),
    ),
  );

  archiveConversation$ = createEffect(() =>
    this.actions$.pipe(
      ofType(VexiActions.archiveConversation),
      mergeMap(({ conversationId }) =>
        this.chatApi.archiveConversation(conversationId).pipe(
          map(() => VexiActions.archiveConversationSuccess({ conversationId })),
          catchError((error) =>
            of(
              VexiActions.archiveConversationFailure({
                error: error?.message || 'Failed to archive conversation',
              }),
            ),
          ),
        ),
      ),
    ),
  );
}
