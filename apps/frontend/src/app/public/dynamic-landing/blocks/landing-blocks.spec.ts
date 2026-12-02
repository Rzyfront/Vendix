import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { GalleryBlockComponent } from './gallery-block.component';
import { HeroBlockComponent } from './hero-block.component';
import { CRM_BLOCK_TYPES } from './landing-blocks.types';

const classes = (n: Element) => Array.from(n.classList).sort();
const GRID_CLASSES = 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5'.split(' ').sort();
const IMG = (n: number) => `https://cdn.example.com/${n}.jpg`;

describe('landing blocks (QUI-1091 S2/S4)', () => {
  beforeEach(() => TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] }));

  describe('CRM_BLOCK_TYPES', () => {
    it('mirrors the backend contract', () => {
      expect(([...CRM_BLOCK_TYPES] as string[]).sort()).toEqual(
        ['about', 'contact', 'faq', 'features', 'footer_cta', 'hero', 'location_hours', 'products_grid', 'promo_banner', 'store_gallery', 'testimonials'].sort(),
      );
    });
  });

  describe('HeroBlockComponent', () => {
    let fixture: ComponentFixture<HeroBlockComponent>;
    const render = async (props: Record<string, unknown>) => {
      fixture = TestBed.createComponent(HeroBlockComponent);
      fixture.componentRef.setInput('props', props);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const el = () => fixture.nativeElement as HTMLElement;
    const section = () => el().querySelector('section')!;

    it('without images or variant keeps today\'s markup (no image, no carousel, no extra class)', async () => {
      await render({ title: 'Hola', cta_label: 'Ver' });
      expect(section().className).toBe('hero-container relative overflow-hidden');
      expect(el().querySelector('img')).toBeNull();
      expect(el().querySelector('[data-testid="hero-carousel"]')).toBeNull();
      expect(section().getAttribute('style')).toBeNull();
    });

    it('shows a single safe image_url', async () => {
      await render({ title: 'Hola', image_url: IMG(1) });
      const imgs = el().querySelectorAll('img');
      expect(imgs.length).toBe(1);
      expect(imgs[0].getAttribute('src')).toBe(IMG(1));
      expect(el().querySelector('[data-testid="hero-carousel"]')).toBeNull();
    });

    it('ignores unsafe image urls', async () => {
      await render({ title: 'Hola', image_url: 'javascript:alert(1)', images: [{ url: 'data:x' }, { url: 'ftp://x' }] });
      expect(el().querySelectorAll('img').length).toBe(0);
    });

    it('renders an accessible carousel with 2 or more safe images', async () => {
      await render({ title: 'Hola', images: [{ url: IMG(1) }, { url: IMG(2) }, { url: 'ftp://bad' }, { url: IMG(3) }] });
      const carousel = el().querySelector('[data-testid="hero-carousel"]')!;
      expect(carousel).not.toBeNull();
      expect(carousel.getAttribute('aria-roledescription')).toBe('carousel');
      expect(carousel.querySelectorAll('[aria-roledescription="slide"]').length).toBe(3);
      expect(carousel.querySelectorAll('img').length).toBe(3);
      expect(el().querySelectorAll('button[aria-label="Imagen anterior"], button[aria-label="Imagen siguiente"]').length).toBe(2);
    });

    it('variant image_right lays the image beside the text', async () => {
      await render({ title: 'Hola', image_url: IMG(1), variant: 'image_right' });
      expect(section().getAttribute('data-variant')).toBe('image_right');
    });

    it('variant background paints the first image behind the content', async () => {
      await render({ title: 'Hola', images: [{ url: IMG(1) }, { url: IMG(2) }], variant: 'background' });
      expect(section().getAttribute('data-variant')).toBe('background');
      expect(section().style.backgroundImage).toContain(IMG(1));
      expect(el().querySelector('[data-testid="hero-carousel"]')).toBeNull();
    });
  });

  describe('GalleryBlockComponent', () => {
    let fixture: ComponentFixture<GalleryBlockComponent>;
    const render = async (props: Record<string, unknown>) => {
      fixture = TestBed.createComponent(GalleryBlockComponent);
      fixture.componentRef.setInput('props', props);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const el = () => fixture.nativeElement as HTMLElement;
    const images = [{ url: IMG(1) }, { url: IMG(2) }, { url: IMG(3) }];

    it('without variant (or grid) renders today\'s grid exactly', async () => {
      await render({ images });
      const grid = el().querySelector('.grid')!;
      expect(classes(grid)).toEqual(GRID_CLASSES);
      expect(grid.getAttribute('role')).toBeNull();
      const card = grid.firstElementChild as HTMLElement;
      expect(classes(card)).toEqual(
        'gallery-card group relative bg-slate-100 rounded-2xl overflow-hidden aspect-[4/3] sm:aspect-square shadow-sm hover:shadow-xl transition-all duration-300'.split(' ').sort(),
      );
      const firstHtml = grid.innerHTML;
      await render({ images, variant: 'grid' });
      expect(el().querySelector('.grid')!.innerHTML).toBe(firstHtml);
    });

    it('carousel variant is a scroll-snap region with one slide per photo', async () => {
      await render({ images, variant: 'carousel' });
      const track = el().querySelector('[data-testid="gallery-carousel"]')!;
      expect(track.getAttribute('aria-roledescription')).toBe('carousel');
      expect(track.querySelectorAll('img').length).toBe(3);
    });

    it('mosaic variant keeps every photo and highlights the first', async () => {
      await render({ images, variant: 'mosaic' });
      const grid = el().querySelector('[data-testid="gallery-mosaic"]')!;
      expect(grid.querySelectorAll('img').length).toBe(3);
      expect((grid.firstElementChild as HTMLElement).className).toContain('col-span-2');
    });

    it('ignores an unknown variant', async () => {
      await render({ images, variant: 'spiral' });
      expect(classes(el().querySelector('.grid')!)).toEqual(GRID_CLASSES);
    });
  });
});
