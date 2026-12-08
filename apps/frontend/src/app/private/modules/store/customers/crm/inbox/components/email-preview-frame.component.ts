import {
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { firstValueFrom } from 'rxjs';
import { EmptyStateComponent, IconComponent } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { CrmEmailsService } from '../crm-emails.service';

/**
 * Email exactly as the customer received it (QUI-1198), isolated in an
 * iframe with an empty `sandbox`: no scripts, no forms, no popups and an
 * opaque origin, so the email cannot read or touch the app. The HTML is only
 * trusted for the `srcdoc` of that iframe; it is never written into the DOM
 * of the app.
 */
@Component({
  selector: 'app-crm-email-preview-frame',
  standalone: true,
  imports: [EmptyStateComponent, IconComponent],
  template: `
    @if (error()) {
      <app-empty-state
        size="sm"
        icon="triangle-alert"
        iconColor="error"
        title="No pudimos cargar la vista previa"
        [description]="error() ?? ''"
        [showActionButton]="false"
        [showRefreshButton]="true"
        (refreshClick)="load(messageId())"
      ></app-empty-state>
    } @else if (loading() || !html()) {
      <div
        class="flex h-64 items-center justify-center gap-2 rounded-xl border border-[var(--color-border)] bg-background text-sm text-[var(--color-text-secondary)]"
        role="status"
      >
        <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
        Cargando vista previa…
      </div>
    } @else {
      <iframe
        class="block h-[60vh] min-h-80 w-full rounded-xl border border-[var(--color-border)] bg-white"
        sandbox=""
        referrerpolicy="no-referrer"
        loading="lazy"
        [title]="frameTitle()"
        [srcdoc]="html()"
      ></iframe>
    }
  `,
})
export class EmailPreviewFrameComponent {
  private readonly emails = inject(CrmEmailsService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);

  readonly messageId = input.required<number>();
  /** Accessible name of the frame (the email subject). */
  readonly frameTitle = input('Vista previa del correo');

  protected readonly html = signal<SafeHtml | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  private seq = 0;
  private destroyed = false;

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    effect(() => {
      const id = this.messageId();
      untracked(() => void this.load(id));
    });
  }

  async load(id: number): Promise<void> {
    const seq = ++this.seq;
    this.loading.set(true);
    this.error.set(null);
    this.html.set(null);
    try {
      const raw = await firstValueFrom(this.emails.preview(id));
      if (seq !== this.seq || this.destroyed) return;
      // Trusted only as the srcdoc of the sandboxed iframe above.
      this.html.set(this.sanitizer.bypassSecurityTrustHtml(raw));
    } catch (error) {
      if (seq !== this.seq || this.destroyed) return;
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }
}
