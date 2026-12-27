import {Component, input, output, signal, computed, effect, untracked, DestroyRef, inject, ViewChild, ElementRef, AfterViewChecked} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { Subscription } from 'rxjs';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
} from '../../../../../shared/components';
import { markdownToHtml } from '../../../../../shared/utils/markdown.util';
import {
  PosCashRegisterService,
  AIStreamEvent,
} from '../services/pos-cash-register.service';

@Component({
  selector: 'app-pos-ai-summary-modal',
  standalone: true,
  imports: [
    ModalComponent,
    ButtonComponent,
    IconComponent
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="$event || onClose()"
      size="md"
      [dialog]="true"
    >
      <!-- Header with AI styling -->
      <div slot="header" class="ai-summary-header">
        <div class="ai-summary-icon">
          <app-icon name="sparkles" [size]="20"></app-icon>
        </div>
        <div>
          <h2 class="ai-summary-title">Resumen IA del Cierre</h2>
          <p class="ai-summary-subtitle">Análisis generado por inteligencia artificial · Solo lectura</p>
        </div>
      </div>

      <!-- Body -->
      <div class="ai-summary-body" #scrollContainer>
        @if (status() === 'loading') {
          <div class="ai-loading-state" role="status" aria-live="polite">
            <div class="ai-thinking-dots" aria-hidden="true">
              <span></span><span></span><span></span>
            </div>
            <p class="ai-loading-text">
              Analizando movimientos del turno...
            </p>
          </div>
        }

        @if (status() === 'streaming' || status() === 'done') {
          <div class="ai-content-area">
            <div class="ai-markdown-content" [innerHTML]="renderedHtml()"></div>
            @if (status() === 'streaming') {
              <span class="ai-cursor" aria-hidden="true"></span>
            }
          </div>
          @if (status() === 'done') {
            <div class="ai-saved-indicator">
              <app-icon name="check-circle" [size]="14"></app-icon>
              Resumen guardado automáticamente
            </div>
          }
        }

        @if (status() === 'error') {
          <div class="ai-error-state" role="alert">
            <app-icon name="alert-circle" [size]="24"></app-icon>
            <p class="ai-error-text">{{ errorMessage() }}</p>
            <button type="button" class="ai-retry-btn" (click)="retry()">Reintentar</button>
          </div>
        }
      </div>

      <!-- Footer -->
      <div slot="footer" class="ai-summary-footer">
        @if (status() === 'done') {
          <app-button variant="ghost" size="md" (clicked)="regenerate()">
            Generar de nuevo
          </app-button>
        }
        <app-button [variant]="'secondary'" [size]="'md'" (clicked)="onClose()">
          Cerrar
        </app-button>
      </div>
    </app-modal>
  `,
  styles: [
    `
      /* Stitch paso 7 — resumen IA (lectura): subtítulo y estados en
         neutral-600 (text-secondary falla AA), reintentar con target 44px
         y foco 3px primary. El resumen nunca escribe: sin cambios de
         comportamiento. */
      .ai-summary-header {
        display: flex;
        align-items: center;
        gap: 12px;
      }

      .ai-summary-title {
        font-size: 18px;
        font-weight: 600;
        color: var(--color-text-primary);
        margin: 0;
      }

      .ai-summary-subtitle {
        font-size: 14px;
        color: var(--color-neutral-600);
        margin: 0;
      }

      .ai-summary-icon {
        width: 40px;
        height: 40px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.15) 0%,
          rgba(var(--color-primary-rgb), 0.05) 100%
        );
        color: rgb(var(--color-primary-rgb));
      }

      .ai-summary-body {
        min-height: 120px;
        max-height: 60vh;
        overflow-y: auto;
      }

      .ai-content-area {
        padding: 16px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.04) 0%,
          rgba(var(--color-primary-rgb), 0.01) 100%
        );
        border-radius: 12px;
        border: 1px solid rgba(var(--color-primary-rgb), 0.08);
        line-height: 1.7;
        font-size: 14px;
        color: var(--color-text-primary);
      }

      .ai-markdown-content :host ::ng-deep h2 {
        font-size: 16px;
        font-weight: 600;
        margin: 12px 0 6px;
      }

      .ai-markdown-content :host ::ng-deep h3 {
        font-size: 15px;
        font-weight: 600;
        margin: 10px 0 4px;
      }

      .ai-markdown-content :host ::ng-deep p {
        margin: 4px 0;
      }

      .ai-markdown-content :host ::ng-deep ul {
        margin: 4px 0;
        padding-left: 20px;
      }

      .ai-markdown-content :host ::ng-deep li {
        margin: 2px 0;
      }

      .ai-markdown-content :host ::ng-deep strong {
        font-weight: 600;
      }

      .ai-cursor {
        display: inline-block;
        width: 2px;
        height: 1em;
        background: rgba(var(--color-primary-rgb, 99, 102, 241), 0.8);
        margin-left: 2px;
        vertical-align: text-bottom;
        animation: ai-cursor-blink 0.8s ease-in-out infinite;
      }

      @keyframes ai-cursor-blink {
        0%, 100% { opacity: 1; }
        50% { opacity: 0; }
      }

      .ai-loading-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 48px 0;
      }

      .ai-loading-text {
        font-size: 14px;
        color: var(--color-neutral-600);
        margin: 8px 0 0;
      }

      .ai-thinking-dots {
        display: flex;
        gap: 6px;
      }

      .ai-thinking-dots span {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: rgb(var(--color-primary-rgb));
        animation: ai-dot-bounce 1.2s ease-in-out infinite;
      }

      .ai-thinking-dots span:nth-child(2) {
        animation-delay: 0.15s;
      }

      .ai-thinking-dots span:nth-child(3) {
        animation-delay: 0.3s;
      }

      @keyframes ai-dot-bounce {
        0%, 80%, 100% { transform: scale(0.6); opacity: 0.4; }
        40% { transform: scale(1); opacity: 1; }
      }

      .ai-error-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 12px;
        padding: 48px 0;
        color: var(--color-neutral-600);
      }

      .ai-error-text {
        font-size: 14px;
        margin: 0;
        text-align: center;
      }

      .ai-retry-btn {
        min-height: 44px;
        padding: 10px 24px;
        border-radius: 12px;
        font-size: 14px;
        font-weight: 600;
        background: rgba(var(--color-primary-rgb), 0.1);
        color: color-mix(in srgb, rgb(var(--color-primary-rgb)) var(--dark-ink-share, 100%), var(--color-text-primary));
        border: 1px solid rgba(var(--color-primary-rgb), 0.2);
        cursor: pointer;
        transition: background-color 0.2s ease;
      }

      .ai-retry-btn:hover {
        background: rgba(var(--color-primary-rgb), 0.15);
      }

      .ai-retry-btn:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .ai-saved-indicator {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 12px;
        font-size: 13px;
        font-weight: 500;
        color: var(--color-neutral-600);
      }

      .ai-saved-indicator app-icon {
        color: var(--color-success-600);
      }

      .ai-summary-footer {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 8px;
      }

      @media (prefers-reduced-motion: reduce) {
        .ai-cursor,
        .ai-thinking-dots span {
          animation: none;
        }
      }
    `,
  ],
})
export class PosAISummaryModalComponent implements AfterViewChecked {
  @ViewChild('scrollContainer') private scrollContainer?: ElementRef<HTMLElement>;
  private shouldAutoScroll = false;
  readonly isOpen = input<boolean>(false);
  readonly sessionId = input<number | null>(null);
  readonly isOpenChange = output<boolean>();
  /** Texto completo, al terminar. */
  readonly summaryReady = output<string>();

  readonly status = signal<'idle' | 'loading' | 'streaming' | 'done' | 'error'>('idle');
  readonly errorMessage = signal<string | null>(null);
  readonly rawText = signal('');
  readonly renderedHtml = computed(() => markdownToHtml(this.rawText()));

  private subscription: Subscription | null = null;
  /** Texto que «Generar de nuevo» está reemplazando; null si no se pidió otro. */
  private replacedText: string | null = null;
  private connectionLost = false;
  private readonly cashRegisterService = inject(PosCashRegisterService);
  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const sid = this.sessionId();
      if (open && sid) {
        untracked(() => this.startStream(sid));
      }
    });

    this.destroyRef.onDestroy(() => this.cleanup());
  }

  ngAfterViewChecked(): void {
    if (this.shouldAutoScroll && this.scrollContainer) {
      const el = this.scrollContainer.nativeElement;
      el.scrollTop = el.scrollHeight;
      this.shouldAutoScroll = false;
    }
  }

  /**
   * Si se cortó la conexión, sigue la generación en curso. Si falló la IA al
   * pedir otro resumen, vuelve a pedir otro.
   */
  retry(): void {
    const sid = this.sessionId();
    if (sid) {
      this.startStream(sid, this.replacedText !== null && !this.connectionLost);
    }
  }

  regenerate(): void {
    const sid = this.sessionId();
    if (sid) {
      this.replacedText = this.rawText();
      this.startStream(sid, true);
    }
  }

  onClose(): void {
    this.isOpenChange.emit(false);
    this.cleanup();
    this.replacedText = null;
    this.status.set('idle');
    this.rawText.set('');
    this.errorMessage.set(null);
  }

  private startStream(sessionId: number, regenerate = false): void {
    this.cleanup();
    this.connectionLost = false;
    this.status.set('loading');
    this.errorMessage.set(null);
    this.rawText.set('');

    this.subscription = this.cashRegisterService
      .streamClosingSummary(sessionId, { regenerate })
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (event: AIStreamEvent) => {
          if (event.type === 'text' && event.content) {
            if (this.status() === 'loading') {
              this.status.set('streaming');
            }
            this.rawText.update((current) => current + event.content);
            this.shouldAutoScroll = true;
          }
          if (event.type === 'done') {
            // Se pidió otro, se cortó la conexión y volvió el de antes: el
            // nuevo no llegó a guardarse, así que se pide de verdad.
            if (!regenerate && this.replacedText !== null && this.rawText() === this.replacedText) {
              this.startStream(sessionId, true);
              return;
            }
            this.replacedText = null;
            this.status.set('done');
            this.summaryReady.emit(this.rawText());
          }
          if (event.type === 'error') {
            this.connectionLost = event.connection_lost === true;
            this.errorMessage.set(event.error || 'Error al generar el resumen');
            this.status.set('error');
          }
        },
        error: () => {
          this.errorMessage.set('Error inesperado al conectar con el servidor');
          this.status.set('error');
        },
      });
  }

  private cleanup(): void {
    if (this.subscription) {
      this.subscription.unsubscribe();
      this.subscription = null;
    }
  }
}
