import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injectable,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

/** Renders running at once: a tab with twenty cards must not flood the API. */
const MAX_CONCURRENT_RENDERS = 2;
/** Width the scaled document takes in the card (fits the narrowest card). */
const THUMBNAIL_WIDTH_PX = 240;
/** Height of the thumbnail area of `app-template-card` (`h-36`) minus its top gap. */
const THUMBNAIL_VISIBLE_HEIGHT_PX = 136;
/** Never enlarge: a narrow ticket shows at half size at most. */
const MAX_SCALE = 0.5;

/** What a card shows: the rendered document and its natural width. */
export interface TemplateThumbnailContent {
  html: string;
  /** Paper width for print (mm converted to px), 600 for email. */
  widthPx: number;
}

/** Rendered thumbnails kept in memory; the oldest unused ones go first. */
export const THUMBNAIL_CACHE_LIMIT = 50;

/**
 * QUI-1199 (S5) · Rendered HTML of the card thumbnails, once per key for the
 * session (the last {@link THUMBNAIL_CACHE_LIMIT} used, least recently used
 * first out), with at most two renders in flight. The key must change when the
 * template changes (the pages use `ref` + `updated_at`). A failed render is
 * forgotten, so the next time the card shows it tries again.
 */
@Injectable({ providedIn: 'root' })
export class TemplateThumbnailsService {
  private readonly cache = new Map<string, Promise<TemplateThumbnailContent>>();
  private readonly queue: Array<() => void> = [];
  private running = 0;

  get(key: string, render: () => Promise<TemplateThumbnailContent>): Promise<TemplateThumbnailContent> {
    const cached = this.cache.get(key);
    if (cached) {
      // Most recently used goes last: a Map iterates in insertion order.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const content = this.schedule(render);
    this.cache.set(key, content);
    while (this.cache.size > THUMBNAIL_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    content.catch(() => {
      if (this.cache.get(key) === content) this.cache.delete(key);
    });
    return content;
  }

  private schedule(render: () => Promise<TemplateThumbnailContent>): Promise<TemplateThumbnailContent> {
    return new Promise<TemplateThumbnailContent>((resolve, reject) => {
      const run = () => {
        this.running++;
        render()
          .then(resolve, reject)
          .finally(() => {
            this.running--;
            this.queue.shift()?.();
          });
      };
      if (this.running < MAX_CONCURRENT_RENDERS) run();
      else this.queue.push(run);
    });
  }
}

/**
 * QUI-1199 (S5) · Thumbnail of a template card: the real document rendered by
 * the backend (the same engine that prints or sends), scaled down in a
 * sandboxed frame without scripts. It renders only once the card scrolls
 * into view. Decorative: the card's button carries the name.
 */
@Component({
  selector: 'app-template-thumbnail',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block h-full w-full', 'aria-hidden': 'true' },
  template: `
    <div class="relative h-full w-full overflow-hidden">
      @switch (state()) {
        @case ('ready') {
          <iframe
            title="Miniatura de la plantilla"
            sandbox=""
            tabindex="-1"
            class="pointer-events-none absolute left-1/2 top-2 origin-top rounded-sm border-0 bg-white shadow-md"
            [style.width.px]="widthPx()"
            [style.height.px]="frameHeight()"
            [style.transform]="transform()"
            [srcdoc]="html()"
            data-testid="template-thumbnail-frame"
          ></iframe>
        }
        @case ('error') {
          <div class="flex h-full w-full items-center justify-center text-text-secondary" data-testid="template-thumbnail-fallback">
            <app-icon [name]="fallbackIcon()" [size]="28" />
          </div>
        }
        @default {
          <div class="flex h-full w-full justify-center px-6 pt-2" data-testid="template-thumbnail-loading">
            <div class="h-full w-32 animate-pulse rounded-sm bg-surface"></div>
          </div>
        }
      }
    </div>
  `,
})
export class TemplateThumbnailComponent {
  private readonly thumbnails = inject(TemplateThumbnailsService);
  private readonly sanitizer = inject(DomSanitizer);

  /** Changes when the template changes; equal keys share one render. */
  readonly cacheKey = input.required<string>();
  /** Renders the template; read when `cacheKey` changes. */
  readonly render = input.required<() => Promise<TemplateThumbnailContent>>();
  readonly fallbackIcon = input('file-text');

  protected readonly state = signal<'idle' | 'ready' | 'error'>('idle');
  protected readonly html = signal<SafeHtml>('');
  protected readonly widthPx = signal(600);
  private readonly visible = signal(typeof IntersectionObserver === 'undefined');

  protected readonly scale = computed(() => Math.min(MAX_SCALE, THUMBNAIL_WIDTH_PX / this.widthPx()));
  protected readonly frameHeight = computed(() => Math.ceil(THUMBNAIL_VISIBLE_HEIGHT_PX / this.scale()));
  protected readonly transform = computed(() => `translateX(-50%) scale(${this.scale()})`);

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      if (this.visible()) return;
      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          this.visible.set(true);
          observer.disconnect();
        },
        { rootMargin: '200px' },
      );
      observer.observe(host);
      destroyRef.onDestroy(() => observer.disconnect());
    });

    // Only the key decides a new render: pages may pass a fresh closure on
    // every change detection.
    effect(() => {
      if (!this.visible()) return;
      const key = this.cacheKey();
      untracked(() => void this.load(key, this.render()));
    });
  }

  private async load(key: string, render: () => Promise<TemplateThumbnailContent>): Promise<void> {
    this.state.set('idle');
    try {
      const content = await this.thumbnails.get(key, render);
      if (this.cacheKey() !== key) return;
      // Backend HTML; the frame runs no scripts and has no origin.
      this.html.set(this.sanitizer.bypassSecurityTrustHtml(content.html));
      this.widthPx.set(content.widthPx > 0 ? content.widthPx : 600);
      this.state.set('ready');
    } catch {
      if (this.cacheKey() === key) this.state.set('error');
    }
  }
}
