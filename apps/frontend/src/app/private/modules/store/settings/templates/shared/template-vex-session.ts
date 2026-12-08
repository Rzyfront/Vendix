import { computed, signal } from '@angular/core';
import {
  cloneDesignDocument,
  type VexDesignDocument,
} from '../../../apps/services/vex-design-chat.service';
import type {
  VexDesignApplyEvent,
  VexDesignDiscardEvent,
  VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';

/**
 * Why the session puts a document in the editor: show a proposal, put back
 * the document from before it, keep an applied one, or revert an applied
 * change («Descartar» on it, «Descartar todo»).
 */
export type TemplateVexLoadReason = 'preview' | 'restore' | 'apply' | 'revert';

/** How the session reads and writes the document an editor shows. */
export interface TemplateVexEditorBinding<T extends VexDesignDocument> {
  /** The editor's current document (signal-backed), or null while it loads. */
  read: () => T | null;
  /** Puts a document in the editor (and therefore in its preview). */
  load: (document: T, reason: TemplateVexLoadReason) => void;
}

/**
 * QUI-1199 (S9, D14) · «Diseñar con Vex» state an editor shares with the
 * chat panel, the same for print, email and WhatsApp:
 *
 * - a pending proposal is shown first in the editor's own preview; the
 *   document from before it is kept aside and the panel keeps working on it
 *   (`draft`), so the proposal stays applicable;
 * - «Aplicar» keeps what the editor shows; «Descartar» puts the previous
 *   document back; reverting an applied change loads what the panel sends;
 * - `mounted` keeps the panel (and its conversation) alive once opened, even
 *   while it is hidden behind the Vista previa tab on a phone.
 */
export class TemplateVexSession<T extends VexDesignDocument> {
  private readonly before = signal<T | null>(null);

  /** Summary of the proposal on screen, or null. */
  readonly proposal = signal<string | null>(null);
  readonly mounted = signal(false);

  /** What the panel works on: the document before the proposal on screen. */
  readonly draft = computed<T | null>(() => this.before() ?? this.editor.read());

  /** The editor is showing a proposal the person has not decided on yet. */
  readonly previewing = computed(() => this.before() !== null);

  constructor(private readonly editor: TemplateVexEditorBinding<T>) {}

  mount(): void {
    this.mounted.set(true);
  }

  /** Panel `previewDraft`: show the pending proposal, or put back what was there. */
  preview(event: VexDesignPreviewEvent<T> | null): void {
    if (event) {
      const current = this.editor.read();
      if (!current) return;
      if (!this.before()) this.before.set(cloneDesignDocument(current));
      this.proposal.set(event.summary);
      this.editor.load(cloneDesignDocument(event.document), 'preview');
      return;
    }
    this.proposal.set(null);
    const before = this.before();
    if (!before) return;
    this.before.set(null);
    this.editor.load(before, 'restore');
  }

  /**
   * Panel `applyDraft`: the editor already shows the proposal (with any touch
   * the person made while looking at it), so it stays; otherwise it loads.
   */
  apply(event: VexDesignApplyEvent<T>): void {
    const shown = this.previewing();
    this.before.set(null);
    this.proposal.set(null);
    if (!shown) this.editor.load(cloneDesignDocument(event.document), 'apply');
  }

  /** Panel `discardDraft`: an applied change reverted, or «Descartar todo». */
  discard(event: VexDesignDiscardEvent<T>): void {
    this.before.set(null);
    this.proposal.set(null);
    this.editor.load(cloneDesignDocument(event.document), 'revert');
  }
}
