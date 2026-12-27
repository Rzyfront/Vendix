import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../../../shared/components/icon/icon.component';
import { blockEnum, cssBgUrl, safeUrl } from '../../app-page/app-page-view.util';
import { BackgroundImageDirective } from '../../../shared/directives/background-image.directive';
import { AppImageDirective } from '../../../shared/directives/app-image.directive';

const HERO_VARIANTS = ['centered', 'image_right', 'background'] as const;
type HeroVariant = (typeof HERO_VARIANTS)[number];
const MAX_HERO_IMAGES = 6;

/**
 * Portada de impacto visual (Hero).
 * Props: badge?, title, subtitle?, cta_label?, secondary_cta_label?, and (QUI-1091)
 * the optional display options image_url?, images? (carousel) and variant?.
 * Without them the markup is the one published landings always had.
 */
@Component({
  selector: 'app-hero-block',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppImageDirective, BackgroundImageDirective, CommonModule, IconComponent],
  template: `
    <section class="hero-container relative overflow-hidden"
             [attr.data-variant]="variant()"
             [class.hero--on-image]="backgroundImage() !== null"
             [appBackgroundImage]="backgroundImage()"
             [style.background-size]="backgroundImage() ? 'cover' : null"
             [style.background-position]="backgroundImage() ? 'center' : null">

      <!-- Decorative background glow -->
      <div class="hero-glow" aria-hidden="true"></div>

      <div class="hero-content relative z-10 max-w-5xl mx-auto px-4 sm:px-6 lg:px-8"
           [class.hero-split]="variant() === 'image_right' && hasMedia()">
        <!-- Pill Badge -->
        <div class="hero-badge-wrapper inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-xs font-semibold shadow-sm mb-6">
          <app-icon name="sparkles" [size]="14" [color]="'var(--crm-primary, #2563eb)'" />
          <span>{{ badgeText() }}</span>
        </div>

        <!-- Headline H1 -->
        <h1 class="hero-title font-extrabold tracking-tight text-slate-900 mb-6 leading-tight">
          {{ props()['title'] || 'Bienvenido a nuestra tienda' }}
        </h1>

        <!-- Subheadline -->
        @if (props()['subtitle']) {
          <p class="hero-subtitle text-base sm:text-lg md:text-xl text-slate-600 max-w-3xl mx-auto mb-8 leading-relaxed">
            {{ props()['subtitle'] }}
          </p>
        }

        <!-- Dual CTA Actions -->
        <div class="hero-actions flex flex-col sm:flex-row items-center justify-center gap-3.5 mb-12">
          @if (props()['cta_label']) {
            <button
              type="button"
              class="hero-btn-primary inline-flex items-center justify-center gap-2.5 px-7 py-3.5 rounded-full text-white font-semibold shadow-md transition-all duration-200 cursor-pointer"
              (click)="ctaClick.emit()"
            >
              <app-icon name="shopping-bag" [size]="18" color="white" />
              <span>{{ props()['cta_label'] }}</span>
              <app-icon name="arrow-right" [size]="16" color="white" />
            </button>
          }

          <button
            type="button"
            class="hero-btn-secondary inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-full bg-white/90 text-slate-700 font-semibold border border-slate-200/90 shadow-xs hover:bg-slate-50 hover:border-slate-300 transition-all duration-200 cursor-pointer"
            (click)="secondaryCtaClick.emit()"
          >
            <app-icon name="headphones" [size]="17" [color]="'color-mix(in srgb, var(--crm-primary, #2563eb) var(--dark-ink-share, 100%), var(--color-text-primary))'" />
            <span>{{ secondaryCtaLabel() }}</span>
          </button>
        </div>

        <!-- QUI-1091: optional cover image or carousel -->
        @if (hasMedia()) {
          <figure class="hero-media">
            @if (carousel(); as slides) {
              <div class="hero-carousel" data-testid="hero-carousel" role="region" aria-roledescription="carousel" aria-label="Imágenes de la portada">
                <div #track class="hero-carousel-track" tabindex="0">
                  @for (url of slides; track $index) {
                    <div class="hero-slide" role="group" aria-roledescription="slide" [attr.aria-label]="($index + 1) + ' de ' + slides.length">
                      <img [appImage]="url" display="(max-width: 799px) 94vw, 768px" [alt]="'Imagen ' + ($index + 1) + ' de ' + slides.length" loading="lazy" />
                    </div>
                  }
                </div>
                <button type="button" class="hero-carousel-nav hero-carousel-prev" aria-label="Imagen anterior"
                        (click)="track.scrollBy({ left: -track.clientWidth, behavior: 'smooth' })">‹</button>
                <button type="button" class="hero-carousel-nav hero-carousel-next" aria-label="Imagen siguiente"
                        (click)="track.scrollBy({ left: track.clientWidth, behavior: 'smooth' })">›</button>
              </div>
            } @else {
              <img class="hero-image" [appImage]="singleImage()" display="(max-width: 799px) 94vw, 768px" [alt]="props()['title'] || 'Imagen de portada'" loading="lazy" />
            }
          </figure>
        }

        <!-- Trust Badges Bar -->
        <div class="hero-trust-bar grid grid-cols-1 sm:grid-cols-3 gap-4 pt-6 border-t border-slate-200/60 max-w-3xl mx-auto">
          <div class="trust-item flex items-center justify-center gap-2.5 text-xs sm:text-sm font-medium text-slate-600">
            <div class="trust-icon-box p-1.5 rounded-lg bg-emerald-50 text-emerald-600">
              <app-icon name="shield-check" [size]="16" color="color-mix(in srgb, #059669 var(--dark-ink-share, 100%), var(--color-text-primary))" />
            </div>
            <span>Garantía & Confianza</span>
          </div>

          <div class="trust-item flex items-center justify-center gap-2.5 text-xs sm:text-sm font-medium text-slate-600">
            <div class="trust-icon-box p-1.5 rounded-lg bg-blue-50 text-blue-600">
              <app-icon name="truck" [size]="16" color="color-mix(in srgb, #2563eb var(--dark-ink-share, 100%), var(--color-text-primary))" />
            </div>
            <span>Envíos y Retiro Local</span>
          </div>

          <div class="trust-item flex items-center justify-center gap-2.5 text-xs sm:text-sm font-medium text-slate-600">
            <div class="trust-icon-box p-1.5 rounded-lg bg-amber-50 text-amber-600">
              <app-icon name="star" [size]="16" color="color-mix(in srgb, #d97706 var(--dark-ink-share, 100%), var(--color-text-primary))" />
            </div>
            <span>Atención Especializada</span>
          </div>
        </div>
      </div>
    </section>
  `,
  styles: [
    `
      .hero-container {
        padding: 56px 16px 44px;
        background: linear-gradient(
          180deg,
          rgba(37, 99, 235, 0.07) 0%,
          rgba(37, 99, 235, 0.02) 60%,
          transparent 100%
        );
      }
      .hero-glow {
        position: absolute;
        top: -120px;
        left: 50%;
        transform: translateX(-50%);
        width: 600px;
        height: 300px;
        background: radial-gradient(
          circle,
          rgba(37, 99, 235, 0.12) 0%,
          transparent 70%
        );
        filter: blur(50px);
        pointer-events: none;
      }
      .hero-badge-wrapper {
        background: var(--dark-on-strong, rgba(255, 255, 255, 0.9));
        backdrop-filter: blur(8px);
        border: 1px solid rgba(37, 99, 235, 0.2);
        color: var(--crm-primary, #2563eb);
      }
      .hero-title {
        font-size: clamp(2rem, 4.5vw, 3.25rem);
        letter-spacing: -0.025em;
      }
      .hero-btn-primary {
        background: var(--crm-primary, #2563eb);
      }
      .hero-btn-primary:hover {
        transform: translateY(-1px);
        box-shadow: 0 10px 20px -5px rgba(37, 99, 235, 0.35);
        filter: brightness(1.05);
      }
      .hero-btn-secondary:hover {
        transform: translateY(-1px);
      }
      /* QUI-1091: optional cover image, carousel and variants. */
      .hero-media { margin: 0 auto 2.5rem; max-width: 48rem; }
      .hero-image { width: 100%; max-height: 24rem; object-fit: cover; border-radius: 1rem; display: block; }
      .hero-carousel { position: relative; }
      .hero-carousel-track {
        display: flex;
        overflow-x: auto;
        scroll-snap-type: x mandatory;
        scrollbar-width: none;
        border-radius: 1rem;
      }
      .hero-carousel-track::-webkit-scrollbar { display: none; }
      .hero-carousel-track:focus-visible { outline: 2px solid var(--crm-primary, #2563eb); outline-offset: 2px; }
      .hero-slide { flex: 0 0 100%; scroll-snap-align: start; }
      .hero-slide img { width: 100%; max-height: 24rem; object-fit: cover; display: block; }
      .hero-carousel-nav {
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
        width: 2.25rem;
        height: 2.25rem;
        border: 0;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.9);
        color: #0f172a;
        font-size: 1.5rem;
        line-height: 1;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.25);
      }
      .hero-carousel-prev { left: 0.5rem; }
      .hero-carousel-next { right: 0.5rem; }
      .hero-split { display: grid; grid-template-columns: 1fr; gap: 2rem; text-align: left; }
      .hero-split .hero-media { margin: 0; max-width: none; }
      .hero-split .hero-trust-bar { grid-column: 1 / -1; }
      @media (min-width: 768px) {
        .hero-split { grid-template-columns: 1fr 1fr; align-items: center; }
        .hero-split .hero-media { grid-column: 2; grid-row: 1 / span 6; }
        .hero-split .hero-title { font-size: clamp(1.75rem, 3.5vw, 2.75rem); }
      }
      .hero-split .hero-actions { justify-content: flex-start; }
      .hero-split .hero-subtitle { margin-left: 0; }
      .hero--on-image::before {
        content: '';
        position: absolute;
        inset: 0;
        background: rgba(15, 23, 42, 0.55);
        pointer-events: none;
      }
      .hero--on-image .hero-glow { display: none; }
      .hero--on-image .hero-title,
      .hero--on-image .hero-subtitle { color: #ffffff; }
    `,
  ],
})
export class HeroBlockComponent {
  readonly props = input.required<Record<string, unknown>>();
  readonly ctaClick = output<void>();
  readonly secondaryCtaClick = output<void>();

  /** Optional layout; `null` keeps the classic cover. */
  readonly variant = computed<HeroVariant | null>(() => blockEnum(this.props(), 'variant', HERO_VARIANTS));

  /** Safe https URLs of the carousel images (`images`: strings or `{ url }`). */
  private readonly safeImages = computed<string[]>(() => {
    const raw = this.props()['images'];
    if (!Array.isArray(raw)) return [];
    return raw
      .map((img: unknown) => safeUrl(typeof img === 'string' ? img : (img as { url?: string } | null)?.url))
      .filter((url): url is string => !!url)
      .slice(0, MAX_HERO_IMAGES);
  });

  /** The one image when there is no carousel: `image_url`, else the first of `images`. */
  readonly singleImage = computed<string | null>(() => {
    const own = this.props()['image_url'];
    return safeUrl(typeof own === 'string' ? own : undefined) ?? this.safeImages()[0] ?? null;
  });

  /** Two or more images become a carousel (not behind the text in the `background` variant). */
  readonly carousel = computed<string[] | null>(() =>
    this.variant() !== 'background' && this.safeImages().length >= 2 ? this.safeImages() : null,
  );

  readonly hasMedia = computed(() => this.variant() !== 'background' && (!!this.carousel() || !!this.singleImage()));

  readonly backgroundImage = computed<string | null>(() => {
    if (this.variant() !== 'background') return null;
    const image = this.singleImage();
    return image ? cssBgUrl(image) : null;
  });

  readonly badgeText = computed(() => {
    return this.props()['badge'] || '✨ Calidad & Servicio Garantizado';
  });

  readonly secondaryCtaLabel = computed(() => {
    return this.props()['secondary_cta_label'] || 'Contactar un asesor';
  });
}
