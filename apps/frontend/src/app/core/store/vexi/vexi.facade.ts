import { voiceReceiptWasApplied } from '../../services/vexi-voice-consent.model';
import type {
  VoiceConsentApplied,
  VoiceConsentContext,
} from '../../services/vexi-voice-consent.model';
import { Injectable, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import * as VexiActions from './vexi.actions';
import type { ToolStep, VexiProposal } from './vexi.actions';
import * as VexiSelectors from './vexi.selectors';
import {
  AIConversation,
  AIMessage,
  VexiTask,
  VexiObjective,
} from '../../services/vexi-api.service';

@Injectable({ providedIn: 'root' })
export class VexiFacade {
  private store = inject(Store);

  readonly conversations$ = this.store.select(
    VexiSelectors.selectConversations,
  );
  readonly activeConversationId$ = this.store.select(
    VexiSelectors.selectActiveConversationId,
  );
  readonly messages$ = this.store.select(VexiSelectors.selectMessages);
  readonly streamingContent$ = this.store.select(
    VexiSelectors.selectStreamingContent,
  );
  readonly streamingProgress$ = this.store.select(
    VexiSelectors.selectStreamingProgress,
  );
  readonly streamingProgress = toSignal(this.streamingProgress$, {
    initialValue: '',
  });

  cancelStream(): void {
    this.store.dispatch(VexiActions.cancelStream());
  }

  readonly isStreaming$ = this.store.select(VexiSelectors.selectIsStreaming);
  readonly isSending$ = this.store.select(VexiSelectors.selectIsSending);
  readonly loading$ = this.store.select(VexiSelectors.selectLoading);
  readonly error$ = this.store.select(VexiSelectors.selectError);
  readonly toolSteps$ = this.store.select(VexiSelectors.selectToolSteps);
  readonly pendingProposal$ = this.store.select(
    VexiSelectors.selectPendingProposal,
  );
  readonly activeTask$ = this.store.select(VexiSelectors.selectActiveTask);

  readonly objective$ = this.store.select(VexiSelectors.selectObjective);
  readonly objectiveLoading$ = this.store.select(
    VexiSelectors.selectObjectiveLoading,
  );
  readonly objective = toSignal(this.objective$, {
    initialValue: null as VexiObjective | null,
  });
  readonly objectiveLoading = toSignal(this.objectiveLoading$, {
    initialValue: false,
  });

  loadObjective(objectiveId: string): void {
    this.store.dispatch(VexiActions.loadObjective({ objectiveId }));
  }

  resumeObjective(objectiveId: string, confirmExpired = false): void {
    this.store.dispatch(
      VexiActions.resumeObjective({ objectiveId, confirmExpired }),
    );
  }

  // ─── Signal parallels (Angular 20 — backward compatible) ──────────────────
  readonly conversations = toSignal(this.conversations$, {
    initialValue: [] as AIConversation[],
  });
  readonly activeConversationId = toSignal(this.activeConversationId$, {
    initialValue: null as number | null,
  });
  readonly messages = toSignal(this.messages$, {
    initialValue: [] as AIMessage[],
  });
  readonly streamingContent = toSignal(this.streamingContent$, {
    initialValue: '',
  });
  readonly isStreaming = toSignal(this.isStreaming$, { initialValue: false });
  readonly isSending = toSignal(this.isSending$, { initialValue: false });
  readonly loading = toSignal(this.loading$, { initialValue: false });
  readonly error = toSignal(this.error$, {
    initialValue: null as string | null,
  });
  readonly toolSteps = toSignal(this.toolSteps$, {
    initialValue: [] as ToolStep[],
  });
  readonly pendingProposal = toSignal(this.pendingProposal$, {
    initialValue: null as VexiProposal | null,
  });
  readonly activeTask = toSignal(this.activeTask$, {
    initialValue: null as VexiTask | null,
  });

  loadConversations(): void {
    this.store.dispatch(VexiActions.loadConversations());
  }

  createConversation(appKey?: string, title?: string): void {
    this.store.dispatch(VexiActions.createConversation({ appKey, title }));
  }

  selectConversation(conversationId: number): void {
    this.store.dispatch(VexiActions.selectConversation({ conversationId }));
  }

  /**
   * `speak` only adds audio frames to the answer. It never changes the text, the
   * tools, or what gets persisted — a spoken turn is the same turn.
   */
  sendMessage(
    conversationId: number,
    content: string,
    attachmentIds?: string[],
    speak?: boolean,
  ): void {
    this.store.dispatch(
      VexiActions.sendMessage({
        conversationId,
        content,
        attachmentIds,
        speak,
      }),
    );
  }

  /** Sends the first message when no conversation is active yet. */
  startConversation(
    content: string,
    appKey?: string,
    attachmentIds?: string[],
    speak?: boolean,
  ): void {
    this.store.dispatch(
      VexiActions.startConversation({
        content,
        appKey,
        attachmentIds,
        speak,
      }),
    );
  }

  archiveConversation(conversationId: number): void {
    this.store.dispatch(VexiActions.archiveConversation({ conversationId }));
  }

  clearActiveConversation(): void {
    this.store.dispatch(VexiActions.clearActiveConversation());
  }

  /** Applies the pending write. The effect reads the token from the store. */
  /**
   * `speak` comes from the caller because only the surface knows whether the
   * person is looking at the thread or listening to it.
   */
  confirmProposal(speak = false): void {
    this.store.dispatch(VexiActions.confirmProposal({ speak }));
  }

  receiveRealtimeProposal(
    proposal: VexiProposal,
    voiceContext: VoiceConsentContext,
  ): void {
    if (this.activeConversationId() !== voiceContext.conversation_id) return;
    this.store.dispatch(
      VexiActions.proposalReceived({ ...proposal, voiceContext }),
    );
  }

  acceptVoiceReceipt(result: VoiceConsentApplied): void {
    const proposal = this.pendingProposal();
    if (
      this.activeConversationId() !== result.context.conversation_id ||
      proposal?.confirmationToken !== result.confirmationToken ||
      proposal?.voiceContext?.proposal_id !== result.context.proposal_id
    )
      return;
    const applied = voiceReceiptWasApplied(result.receipt);
    this.store.dispatch(
      VexiActions.confirmProposalSuccess({
        receiptApplied: applied,
        proposalId: result.context.proposal_id,
        tool: result.receipt.tool,
        output: result.receipt.output,
        summary: result.receipt.summary,
        audioBase64: applied ? result.receipt.audio_base64 : undefined,
        contentType: result.receipt.content_type,
        voiceNotice: result.receipt.voice_notice?.message,
        conversationId: result.context.conversation_id,
        confirmationToken: result.confirmationToken,
        domain: proposal.preview?.domain,
        planActive: applied && proposal.planActive,
        speak: true,
      }),
    );
  }

  rejectProposal(): void {
    this.store.dispatch(VexiActions.rejectProposal());
  }

  /** Hides the background-task strip. The job keeps running. */
  dismissTask(): void {
    this.store.dispatch(VexiActions.dismissTask());
  }
}
