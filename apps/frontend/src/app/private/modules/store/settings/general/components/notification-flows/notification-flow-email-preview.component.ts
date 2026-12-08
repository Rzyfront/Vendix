import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, input, model, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DomSanitizer } from '@angular/platform-browser';
import { Observable, map, switchMap } from 'rxjs';

import { IconComponent, ModalComponent } from '../../../../../../../shared/components/index';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { EmailTemplatesService } from '../../../../marketing/email-templates/email-templates.service';
import { EmailTemplatePreview } from '../../../../marketing/email-templates/email-templates.interface';
import { NotificationFlowsService } from '../../services/notification-flows.service';
import { NotificationFlowVariable } from './notification-flows.interface';
import { withFlowSamples } from './notification-flow-state';

/**
 * QUI-1196 · Preview of the store template chosen for a notice: the samples
 * of the notice variables first, then the template library fills the
 * rest with its sample data (same preview as Marketing). With `templateId`
 * 0 (the default option) it shows the email Vendix sends by default for the
 * notice, rendered by the server with sample data. The parent mounts
 * it only while open, so it loads once when created.
 */
@Component({
  selector: 'app-notification-flow-email-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: true,
  imports: [IconComponent, ModalComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Vista previa del correo"
      subtitle="Con datos de ejemplo"
      size="lg"
    >
      @if (loading()) {
        <div class="flex h-64 items-center justify-center text-text-secondary">
          <app-icon name="loader-2" [size]="22" [spin]="true" />
        </div>
      } @else if (error()) {
        <p class="text-sm text-error">{{ error() }}</p>
      } @else if (preview(); as rendered) {
        <div class="flex flex-col gap-2">
          <p class="text-sm text-text-secondary">
            <span class="font-medium text-text-primary">Asunto:</span>
            {{ rendered.subject || 'Sin asunto' }}
          </p>
          <iframe
            title="Vista previa del correo"
            sandbox=""
            class="h-96 w-full rounded-md border border-border bg-white"
            [srcdoc]="document()"
          ></iframe>
        </div>
      }
    </app-modal>
  `,
})
export class NotificationFlowEmailPreviewComponent implements OnInit {
  private readonly templates = inject(EmailTemplatesService);
  private readonly flows = inject(NotificationFlowsService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  /** Template to preview; 0 = the default email of `flowKey`. */
  readonly templateId = input.required<number>();
  readonly flowKey = input<string | null>(null);
  /** Variables of the notice, with the sample each one shows. */
  readonly variables = input<NotificationFlowVariable[]>([]);

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly preview = signal<EmailTemplatePreview | null>(null);

  /** The rendered HTML runs in a sandboxed iframe without scripts. */
  readonly document = computed(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.preview()?.body_html ?? ''),
  );

  ngOnInit(): void {
    this.loading.set(true);
    this.error.set(null);
    this.source()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.preview.set(preview);
          this.loading.set(false);
        },
        error: (error) => {
          this.error.set(parseApiError(error).userMessage);
          this.loading.set(false);
        },
      });
  }

  private source(): Observable<EmailTemplatePreview> {
    const flowKey = this.flowKey();
    if (this.templateId() === 0 && flowKey) {
      return this.flows
        .defaultEmailPreview(flowKey)
        .pipe(map(({ subject, html }) => ({ subject, body_html: html })));
    }
    return this.templates.get(this.templateId()).pipe(
      switchMap((res) =>
        this.templates.preview({
          subject: withFlowSamples(res.data.subject ?? '', this.variables(), false),
          body_html: withFlowSamples(res.data.body_html ?? '', this.variables(), true),
        }),
      ),
      map((res) => res.data),
    );
  }
}
