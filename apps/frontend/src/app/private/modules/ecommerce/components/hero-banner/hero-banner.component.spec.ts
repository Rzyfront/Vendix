import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { HeroBannerComponent, SliderPhoto } from './hero-banner.component';
import { TenantFacade } from '../../../../../core/store';
import { SliderProfileLogo } from '../../utils/slider-profile-logo.util';

const SLIDES: SliderPhoto[] = [
  { url: 'https://cdn.test/1.jpg', title: 'Promo uno', caption: 'Texto uno', action_label: 'Ver' },
  { url: 'https://cdn.test/2.jpg', title: 'Promo dos', caption: 'Texto dos' },
];

/**
 * QUI-1310 — logo de la tienda como foto de perfil del slider: uno solo para
 * todo el bloque, fijo mientras rotan los banners, montado sobre el borde.
 */
describe('HeroBannerComponent — logo como foto de perfil (QUI-1310)', () => {
  let fixture: ComponentFixture<HeroBannerComponent>;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [HeroBannerComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: TenantFacade, useValue: { getCurrentTenantConfig: () => null } },
      ],
    });
  });

  afterEach(() => fixture?.destroy());

  async function render(
    logo: SliderProfileLogo | null,
    slides: SliderPhoto[] = SLIDES,
    alt = 'Pizzería Sol',
  ): Promise<HTMLElement> {
    fixture = TestBed.createComponent(HeroBannerComponent);
    fixture.componentRef.setInput('slides', slides);
    fixture.componentRef.setInput('profileLogo', logo);
    fixture.componentRef.setInput('profileLogoAlt', alt);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  const logos = (el: HTMLElement) =>
    el.querySelectorAll<HTMLElement>('[data-testid="hero-profile-logo"]');

  it('apagado (sin configuración): no pinta logo ni cambia el marco', async () => {
    const el = await render(null);
    expect(logos(el).length).toBe(0);
    expect(el.querySelector('.hero-banner-frame')!.classList).not.toContain('has-profile-logo');
  });

  it('activo: un solo logo para todo el bloque, fuera del banner que rota', async () => {
    const el = await render({ url: 'https://cdn.test/logo.png', shape: 'circle', position: 'left' });
    expect(logos(el).length).toBe(1);
    const logo = logos(el)[0];
    // Fuera del <section> (que recorta): puede montarse sobre el borde.
    expect(logo.closest('section.hero-banner')).toBeNull();
    expect(el.querySelector('.hero-banner-frame')!.classList).toContain('has-profile-logo');
    const img = logo.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://cdn.test/logo.png');
    expect(img.getAttribute('alt')).toBe('Logo de Pizzería Sol');
  });

  it('queda fijo mientras cambian los banners', async () => {
    const el = await render({ url: 'https://cdn.test/logo.png', shape: 'circle', position: 'left' });
    expect(el.querySelector('.hero-title')!.textContent).toContain('Promo uno');

    fixture.componentInstance.nextSlide();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(el.querySelector('.hero-title')!.textContent).toContain('Promo dos');
    expect(logos(el).length).toBe(1);
    expect(logos(el)[0].querySelector('img')!.getAttribute('src')).toBe('https://cdn.test/logo.png');
  });

  it('forma circular por defecto y semicuadrada cuando se elige', async () => {
    let el = await render({ url: 'l.png', shape: 'circle', position: 'left' });
    expect(logos(el)[0].classList).not.toContain('hero-profile-logo--rounded');
    expect(getComputedStyle(logos(el)[0]).borderTopLeftRadius).toBe('50%');
    fixture.destroy();

    el = await render({ url: 'l.png', shape: 'rounded', position: 'left' });
    expect(logos(el)[0].classList).toContain('hero-profile-logo--rounded');
    expect(getComputedStyle(logos(el)[0]).borderTopLeftRadius).toBe('22%');
  });

  it('posición derecha: el logo va a la derecha y los indicadores pasan a la izquierda', async () => {
    const el = await render({ url: 'l.png', shape: 'circle', position: 'right' });
    expect(logos(el)[0].classList).toContain('hero-profile-logo--right');
    expect(el.querySelector('.hero-banner-frame')!.classList).toContain('profile-logo--right');
    const frame = el.querySelector('.hero-banner-frame')!.getBoundingClientRect();
    const indicators = el.querySelector('.slider-indicators')!.getBoundingClientRect();
    const logo = logos(el)[0].getBoundingClientRect();
    expect(logo.left - frame.left).toBeGreaterThan(frame.width / 2);
    expect(indicators.right - frame.left).toBeLessThan(frame.width / 2);
  });

  it('capa por encima del slider, montada sobre el borde inferior y sin robar el clic', async () => {
    const el = await render({ url: 'l.png', shape: 'circle', position: 'left' });
    const style = getComputedStyle(logos(el)[0]);
    expect(Number(style.zIndex)).toBeGreaterThan(3); // indicadores = 3
    expect(style.position).toBe('absolute');
    expect(style.bottom).toBe('0px');
    expect(style.transform).not.toBe('none'); // translateY(50%): mitad fuera
    expect(style.pointerEvents).toBe('none');
  });

  it('el texto del banner sube por encima de la parte del logo que entra', async () => {
    const el = await render({ url: 'l.png', shape: 'circle', position: 'left' });
    const content = el.querySelector('.hero-content') as HTMLElement;
    const logoSize = parseFloat(getComputedStyle(logos(el)[0]).height);
    expect(parseFloat(getComputedStyle(content).paddingBottom)).toBeGreaterThan(logoSize / 2);
  });

  it('si solo falla el logo liviano, muestra el completo', async () => {
    const sizes = { base: 'https://img.invalid/img/l/', widths: [160, 400], width: 400, height: 200 };
    const el = await render({ url: 'https://cdn.test/logo.png', sizes, shape: 'circle', position: 'left' });
    const img = () => logos(el)[0].querySelector('img')!;
    expect(img().getAttribute('src')).toBe('https://img.invalid/img/l/400.webp');
    img().dispatchEvent(new Event('error'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(img().getAttribute('src')).toBe('https://cdn.test/logo.png');
  });

  it('el banner se pide según su alto real: menor si no hay logo', async () => {
    const url_sizes = { base: 'https://img.invalid/img/b/', widths: [800, 1200, 1531], width: 1531, height: 656 };
    const slides = [{ ...SLIDES[0], url_sizes }];
    const phone = (el: HTMLElement) =>
      el.querySelector('img.hero-background')!.getAttribute('sizes')!.split(', max(').pop();
    expect(phone(await render(null, slides))).toBe('100vw, 411px)');
    fixture.destroy();
    expect(phone(await render({ url: 'l.png', shape: 'circle', position: 'left' }, slides))).toBe('100vw, 495px)');
  });

  it('el banner es una imagen prioritaria que llena el marco', async () => {
    const el = await render(null);
    const banner = el.querySelector<HTMLImageElement>('img.hero-background')!;
    expect(banner.getAttribute('fetchpriority')).toBe('high');
    expect(banner.getAttribute('loading')).toBe('eager');
    expect(getComputedStyle(banner).objectFit).toBe('cover');
    const [image, frame] = [banner, el.querySelector('.hero-banner')!].map((n) => n.getBoundingClientRect());
    expect([image.width, image.height]).toEqual([frame.width, frame.height]);
  });

  it('si la imagen del logo no carga, se oculta en vez de dejar un hueco', async () => {
    const el = await render({ url: 'https://cdn.test/roto.png', shape: 'circle', position: 'left' });
    logos(el)[0].querySelector('img')!.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(logos(el).length).toBe(0);
    expect(el.querySelector('.hero-banner-frame')!.classList).not.toContain('has-profile-logo');
  });

  it('sin nombre de tienda, el texto alternativo es genérico', async () => {
    const el = await render({ url: 'l.png', shape: 'circle', position: 'left' }, SLIDES, '');
    expect(logos(el)[0].querySelector('img')!.getAttribute('alt')).toBe('Logo de la tienda');
  });
});
