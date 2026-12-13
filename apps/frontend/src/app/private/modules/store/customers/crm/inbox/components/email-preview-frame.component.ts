import {
  Component,
  DestroyRef,
  computed,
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
import { CrmEmailPreview } from '../crm-inbox.interface';
import { withBlockedRemoteImages, withLinksInNewTab } from '../crm-inbox.utils';

/**
 * Email exactly as the customer received it (QUI-1198), isolated in a
 * sandboxed iframe: no scripts, no forms and an opaque origin, so the email
 * cannot read or touch the app. The HTML is only trusted for the `srcdoc` of
 * that iframe; it is never written into the DOM of the app.
 *
 * The `sandbox` must NEVER gain `allow-scripts` nor `allow-same-origin`:
 * `bypassSecurityTrustHtml` below is only safe because of them. It only
 * allows popups that escape the sandbox (r6 H7): a link the advisor clicks
 * opens the site in a new tab, like a mail client, instead of inside the
 * frame.
 *
 * Remote images (and CSS or fonts) are blocked by a Content-Security-Policy
 * until the advisor presses «Mostrar imágenes» (r2 H11): opening the email
 * never tells an outside sender nor leaks the advisor's IP. Its own inline
 * images (signed URLs) and Vendix's public email images (r6 H2) always load. The policy is always applied (r5 H2):
 * `remote_images` is a server-side guess (it can miss a `<link>` stylesheet,
 * an `@import` or an SVG `<image>`), so it only decides whether the notice
 * with «Mostrar imágenes» is offered, never whether the email is protected.
 */
@Component({
  selector: 'app-crm-email-preview-frame',
  standalone: true,
  imports: [EmptyStateComponent, IconComponent],
  template: `
    @if (error()) {
      <app-empty-state
        size="sm"
        icon="alert-triangle"
        iconColor="error"
        title="No pudimos cargar la vista previa"
        [description]="error() ?? ''"
        [showActionButton]="false"
        [showRefreshButton]="true"
        (refreshClick)="load(messageId())"
      ></app-empty-state>
    } @else if (loading() || !html()) {
      <div
        class="flex h-64 items-center justify-center gap-2 rounded-xl border border-border bg-background text-sm text-text-secondary"
        role="status"
      >
        <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
        Cargando vista previa…
      </div>
    } @else {
      @if (remoteBlocked()) {
        <div
          class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2 text-xs text-text-secondary"
          role="note"
        >
          <span class="inline-flex min-w-0 items-center gap-1">
            <app-icon name="image-off" [size]="14" class="shrink-0"></app-icon>
            Las imágenes externas están ocultas para proteger tu privacidad.
          </span>
          <button
            type="button"
            class="inline-flex min-h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2 py-1 font-semibold text-primary hover:bg-primary/5"
            data-testid="show-remote-images"
            (click)="showRemoteImages.set(true)"
          >
            <app-icon name="image" [size]="14"></app-icon>
            Mostrar imágenes
          </button>
        </div>
      }
      <!-- bg-white on purpose: email HTML is designed for a white page, also in dark mode. -->
      <iframe
        class="block h-[60vh] min-h-80 w-full rounded-xl border border-border bg-white"
        sandbox="allow-popups allow-popups-to-escape-sandbox"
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

  private readonly preview = signal<CrmEmailPreview | null>(null);
  /** The advisor chose to load the remote images of this email. */
  protected readonly showRemoteImages = signal(false);
  /** Offer «Mostrar imágenes» only when the email is known to load remote content. */
  protected readonly remoteBlocked = computed(
    () => !!this.preview()?.remote_images && !this.showRemoteImages(),
  );
  /** Trusted only as the srcdoc of the sandboxed iframe above. */
  protected readonly html = computed<SafeHtml | null>(() => {
    const preview = this.preview();
    if (!preview) return null;
    const linked = withLinksInNewTab(preview.html);
    // The policy goes first: a CSP <meta> only covers what follows it.
    const source = this.showRemoteImages()
      ? linked
      : withBlockedRemoteImages(linked, preview.inline_image_origins);
    return this.sanitizer.bypassSecurityTrustHtml(source);
  });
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
    this.preview.set(null);
    this.showRemoteImages.set(false);
    try {
      const preview = await firstValueFrom(this.emails.preview(id));
      if (seq !== this.seq || this.destroyed) return;
      this.preview.set(preview);
    } catch (error) {
      if (seq !== this.seq || this.destroyed) return;
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.seq) this.loading.set(false);
    }
  }
}
