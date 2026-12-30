import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { IconComponent, ToastService, formatFileSize } from '../../../../../../../shared/components';
import { CrmMessageMedia } from '../crm-inbox.interface';
import {
  DOWNLOAD_NOTICES,
  MediaView,
  clock,
  documentIcon,
  documentType,
  downloadMedia,
  keepSignedUrl,
  mediaKind,
  mediaName,
  mediaUnavailableLabel,
  soundOnly,
} from './message-media.utils';

/**
 * QUI-1524 · One file of a message, inside its bubble: photo, sticker, video,
 * audio player or document card. Full screen belongs to the thread (`view`).
 */
@Component({
  selector: 'app-crm-message-media',
  standalone: true,
  imports: [NgTemplateOutlet, IconComponent],
  // While messages are being chosen a tap goes to the message, not to the file.
  host: { '[attr.inert]': "locked() ? '' : null" },
  template: `
    @if (!url() || media().error) {
      <p
        class="inline-flex items-center gap-1 text-xs text-text-secondary"
        data-testid="media-unavailable"
      >
        <app-icon name="image-off" [size]="14" aria-hidden="true"></app-icon>
        {{ unavailable() }}
      </p>
    } @else if (failed()) {
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="media-failed">
        <span class="text-xs text-text-secondary">No se pudo mostrar: {{ name() }}</span>
        <button
          type="button"
          class="inline-flex min-h-8 items-center gap-1 text-xs font-semibold text-primary hover:underline"
          [disabled]="downloading()"
          (click)="download()"
        >
          <app-icon name="download" [size]="14" aria-hidden="true"></app-icon>
          Descargar
        </button>
      </div>
    } @else {
      @switch (kind()) {
        @case ('image') {
          <button
            type="button"
            class="block h-60 w-60 max-w-full cursor-zoom-in overflow-hidden rounded-xl bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            data-testid="media-image"
            [attr.aria-label]="'Ver foto en grande: ' + name()"
            (click)="open('image')"
          >
            <img
              class="h-full w-full object-cover"
              loading="lazy"
              draggable="false"
              [src]="preview()"
              [alt]="name()"
              (error)="onPreviewError()"
            />
          </button>
        }
        @case ('sticker') {
          <img
            class="h-32 w-32 object-contain"
            loading="lazy"
            draggable="false"
            alt="Sticker"
            data-testid="media-sticker"
            [src]="url()"
            (error)="onFileError()"
          />
        }
        @case ('video') {
          <button
            type="button"
            class="relative block h-40 w-60 max-w-full overflow-hidden rounded-xl bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            data-testid="media-video"
            [attr.aria-label]="'Reproducir video: ' + name()"
            (click)="open('video')"
          >
            @if (thumb(); as poster) {
              <img
                class="h-full w-full object-cover"
                loading="lazy"
                draggable="false"
                alt=""
                [src]="poster"
                (error)="onPreviewError()"
              />
            } @else {
              <!-- «#t» makes Safari paint a first frame. -->
              <video
                class="pointer-events-none h-full w-full object-cover"
                preload="metadata"
                playsinline
                tabindex="-1"
                aria-hidden="true"
                [muted]="true"
                [src]="url() + '#t=0.1'"
                (error)="onFileError()"
              ></video>
            }
            <span class="absolute inset-0 flex items-center justify-center" aria-hidden="true">
              <span
                class="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white"
              >
                <app-icon name="play" [size]="20"></app-icon>
              </span>
            </span>
          </button>
        }
        @case ('audio') {
          <div
            class="flex w-64 max-w-full items-center gap-2"
            role="group"
            aria-label="Audio"
            data-testid="media-audio"
          >
            <audio
              #audio
              class="hidden"
              preload="metadata"
              [src]="url()"
              (loadedmetadata)="onDuration()"
              (durationchange)="onDuration()"
              (timeupdate)="onTime()"
              (play)="onPlay()"
              (pause)="playing.set(false)"
              (ended)="onEnded()"
              (error)="onFileError()"
            ></audio>
            <button
              type="button"
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              data-testid="audio-toggle"
              [attr.aria-label]="playing() ? 'Pausar audio' : 'Reproducir audio'"
              (click)="toggleAudio()"
            >
              <app-icon [name]="playing() ? 'pause' : 'play'" [size]="16"></app-icon>
            </button>
            <div class="min-w-0 flex-1">
              <input
                type="range"
                class="block h-4 w-full cursor-pointer accent-[var(--color-primary)]"
                data-testid="audio-progress"
                aria-label="Avance del audio"
                min="0"
                step="0.1"
                [max]="duration() ?? 0"
                [value]="elapsed()"
                [disabled]="duration() === null"
                [attr.aria-valuetext]="time()"
                (pointerdown)="$event.stopPropagation()"
                (input)="seek($event)"
              />
              <p class="text-xs tabular-nums text-text-secondary" data-testid="audio-time">
                {{ time() }}
              </p>
            </div>
            <button
              type="button"
              [class]="downloadClass"
              aria-label="Descargar audio"
              [disabled]="downloading()"
              (click)="download()"
            >
              <app-icon
                [name]="downloading() ? 'loader-2' : 'download'"
                [spin]="downloading()"
                [size]="16"
              ></app-icon>
            </button>
          </div>
        }
        @default {
          <div
            class="flex w-64 max-w-full items-center gap-1 rounded-xl border border-border bg-background p-1"
            data-testid="media-document"
          >
            @if (kind() === 'pdf') {
              <button
                type="button"
                [class]="cardClass"
                [attr.aria-label]="'Ver documento: ' + name()"
                (click)="open('pdf')"
              >
                <ng-container [ngTemplateOutlet]="card"></ng-container>
              </button>
            } @else {
              <a
                [class]="cardClass"
                target="_blank"
                rel="noopener noreferrer"
                [href]="media().url"
                [attr.aria-label]="'Abrir en una ventana nueva: ' + name()"
              >
                <ng-container [ngTemplateOutlet]="card"></ng-container>
              </a>
            }
            <button
              type="button"
              [class]="downloadClass"
              data-testid="media-download"
              [attr.aria-label]="'Descargar ' + name()"
              [disabled]="downloading()"
              (click)="download()"
            >
              <app-icon
                [name]="downloading() ? 'loader-2' : 'download'"
                [spin]="downloading()"
                [size]="16"
              ></app-icon>
            </button>
          </div>
        }
      }
    }

    <ng-template #card>
      <span
        class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
      >
        <app-icon [name]="icon()" [size]="20" aria-hidden="true"></app-icon>
      </span>
      <span class="min-w-0 flex-1">
        <span
          class="block truncate text-sm font-semibold text-text-primary"
          [attr.title]="name()"
          data-testid="document-name"
          >{{ name() }}</span
        >
        <span class="block text-xs text-text-secondary" data-testid="document-detail">{{
          detail()
        }}</span>
      </span>
    </ng-template>
  `,
})
export class MessageMediaComponent {
  private readonly toast = inject(ToastService);

  readonly media = input.required<CrmMessageMedia>();
  /** Messages are being chosen (QUI-1312): the file does not react. */
  readonly locked = input(false);
  /** Asks the thread to open it in full screen. */
  readonly view = output<MediaView>();

  private readonly audio = viewChild<ElementRef<HTMLAudioElement>>('audio');

  protected readonly url = linkedSignal<string | null, string | null>({
    source: () => this.media().url,
    computation: (next, previous) => keepSignedUrl(next, previous?.value),
  });
  private readonly thumbUrl = linkedSignal<string | null, string | null>({
    source: () => this.media().thumb_url ?? null,
    computation: (next, previous) => keepSignedUrl(next, previous?.value),
  });
  /** The preview could not be read: the original takes its place. */
  private readonly thumbFailed = linkedSignal<string | null, boolean>({
    source: () => this.thumbUrl(),
    computation: () => false,
  });
  protected readonly failed = linkedSignal<string | null, boolean>({
    source: () => this.url(),
    computation: () => false,
  });

  protected readonly kind = computed(() => mediaKind(this.media()));
  protected readonly name = computed(() => mediaName(this.media()));
  protected readonly icon = computed(() => documentIcon(this.media()));
  protected readonly unavailable = computed(() => mediaUnavailableLabel(this.kind()));
  protected readonly detail = computed(
    () =>
      [documentType(this.media()), formatFileSize(this.media().size_bytes)]
        .filter(Boolean)
        .join(' · ') || 'Documento',
  );
  protected readonly thumb = computed(() => (this.thumbFailed() ? null : this.thumbUrl()));
  protected readonly preview = computed(() => this.thumb() ?? this.url());

  protected readonly playing = signal(false);
  protected readonly elapsed = signal(0);
  /** Comes from the file itself; null until known. */
  protected readonly duration = signal<number | null>(null);
  protected readonly time = computed(() => `${clock(this.elapsed())} / ${clock(this.duration())}`);
  protected readonly downloading = signal(false);

  protected readonly cardClass =
    'flex min-w-0 flex-1 items-center gap-2 rounded-xl p-1 text-left hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
  protected readonly downloadClass =
    'flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50';

  constructor() {
    // An <audio> taken out of the page keeps sounding.
    inject(DestroyRef).onDestroy(() => this.audio()?.nativeElement.pause());
  }

  protected open(kind: MediaView['kind']): void {
    const url = this.media().url;
    if (!url) return;
    soundOnly(null);
    this.view.emit({ kind, url, name: this.name(), poster: this.thumb() });
  }

  protected onPreviewError(): void {
    if (this.thumb()) this.thumbFailed.set(true);
    else this.onFileError();
  }

  /** The kept URL may have expired: the last one signed gets a try. */
  protected onFileError(): void {
    const latest = this.media().url;
    if (latest && latest !== this.url()) this.url.set(latest);
    else this.failed.set(true);
  }

  protected toggleAudio(): void {
    const audio = this.audio()?.nativeElement;
    if (!audio) return;
    if (audio.paused) {
      // A file it cannot read also fires `error`; a pause before it starts is no failure.
      audio.play().catch(() => this.playing.set(false));
    } else {
      audio.pause();
    }
  }

  protected onPlay(): void {
    soundOnly(this.audio()?.nativeElement ?? null);
    this.playing.set(true);
  }

  protected onDuration(): void {
    const seconds = this.audio()?.nativeElement.duration;
    this.duration.set(seconds !== undefined && Number.isFinite(seconds) ? seconds : null);
  }

  protected onTime(): void {
    this.elapsed.set(this.audio()?.nativeElement.currentTime ?? 0);
  }

  protected onEnded(): void {
    const audio = this.audio()?.nativeElement;
    if (audio) audio.currentTime = 0;
    this.playing.set(false);
    this.elapsed.set(0);
  }

  protected seek(event: Event): void {
    const audio = this.audio()?.nativeElement;
    if (!audio) return;
    audio.currentTime = Number((event.target as HTMLInputElement).value);
    this.elapsed.set(audio.currentTime);
  }

  protected async download(): Promise<void> {
    const url = this.media().url;
    if (!url || this.downloading()) return;
    this.downloading.set(true);
    const result = await downloadMedia(url, this.name());
    this.downloading.set(false);
    if (result === 'opened') this.toast.info(DOWNLOAD_NOTICES.opened);
    if (result === 'blocked') this.toast.error(DOWNLOAD_NOTICES.blocked);
  }
}
