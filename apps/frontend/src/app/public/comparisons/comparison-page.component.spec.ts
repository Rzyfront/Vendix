import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { provideRouter } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import { environment } from '../../../environments/environment';
import { vendixLandingPublicRoutes } from '../../routes/public/vendix_landing.public.routes';
import { ComparisonPageComponent, formatCheckedAt } from './comparison-page.component';
import { COMPARISON_ROWS } from './comparison-page.content';
import {
  COMPARISON_PAGE_ENABLED,
  COMPARISON_PAGE_INDEXABLE,
  COMPARISON_PAGE_PATH,
} from './comparison-page.config';

/** SEO-OPS-30: comparativa honesta, con fuente y fecha, y noindex hasta la firma. */
describe('ComparisonPageComponent (SEO-OPS-30)', () => {
  let fixture: ComponentFixture<ComparisonPageComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ComparisonPageComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([{ path: '**', children: [] }])],
    }).compileComponents();
    fixture = TestBed.createComponent(ComparisonPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  afterEach(() => fixture.destroy());

  it('renders one row per provider, each with an official source link', () => {
    const rows = (fixture.nativeElement as HTMLElement).querySelectorAll('.comparison-table tbody tr');
    expect(rows.length).toBe(COMPARISON_ROWS.length);
    expect(COMPARISON_ROWS.every((row) => /^https:\/\//.test(row.sourceUrl))).toBeTrue();
    const links = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.comparison-table a'),
    );
    expect(links.every((a) => a.getAttribute('rel') === 'noopener nofollow')).toBeTrue();
  });

  it('discloses that Vendix publishes it and shows the date prices were checked', () => {
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Publicado por Vendix.');
    expect(text).toContain('Precios consultados el 3 de diciembre de 2026');
  });

  it('never leaves a cell empty: missing data says «no publicado»', () => {
    for (const row of COMPARISON_ROWS) {
      for (const value of [row.plan, row.price, row.invoices, row.locations, row.restaurant, row.trial]) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('is published after the legal review and sign-off: indexable and without the draft label', () => {
    expect(COMPARISON_PAGE_INDEXABLE).toBeTrue();
    expect((fixture.nativeElement as HTMLElement).querySelector('.preview-label')).toBeNull();
  });

  it('formats the checked date without depending on the timezone', () => {
    expect(formatCheckedAt('2026-11-19')).toBe('19 de noviembre de 2026');
    expect(formatCheckedAt('2027-01-05')).toBe('5 de enero de 2027');
  });

  it('never renders «NaN de undefined» for a malformed checked date', () => {
    expect(formatCheckedAt('19-11-2026')).toBe('19-11-2026');
    expect(formatCheckedAt('2026-13-01')).toBe('2026-13-01');
    expect(formatCheckedAt('')).toBe('');
  });

  it('labels each official link with its provider, and the scroll region is not a duplicate of its section', () => {
    const host = fixture.nativeElement as HTMLElement;
    const labels = Array.from(host.querySelectorAll('.comparison-table a')).map((a) =>
      a.getAttribute('aria-label'),
    );
    expect(labels).toEqual(
      COMPARISON_ROWS.map((row) => `Página oficial de ${row.provider} (abre en una pestaña nueva)`),
    );
    const region = host.querySelector('.comparison-scroll');
    expect(region?.hasAttribute('aria-labelledby')).toBeFalse();
    expect(region?.getAttribute('aria-label')).toBeTruthy();
  });
});

/** SEO-OPS-30: en el host comercial la página escribe index, canonical y og:url propios, y los restaura al salir. */
describe('ComparisonPageComponent metadata on the marketing host (SEO-OPS-30)', () => {
  function marketingDocument(): Document {
    const doc = document.implementation.createHTMLDocument('Vendix — Plataforma');
    Object.defineProperty(doc, 'URL', {
      value: 'https://vendix.online/comparativas/software-pos-colombia',
    });
    const meta = new Meta(doc);
    meta.updateTag({ name: 'robots', content: 'index, follow' });
    meta.updateTag({ property: 'og:url', content: 'https://vendix.online/' });
    const link = doc.createElement('link');
    link.rel = 'canonical';
    link.href = 'https://vendix.online/';
    doc.head.appendChild(link);
    return doc;
  }

  it('sets robots «index, follow» with its own canonical and og:url, and restores them on destroy', async () => {
    const doc = marketingDocument();
    await TestBed.configureTestingModule({
      imports: [ComparisonPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: DOCUMENT, useValue: doc },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(ComparisonPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    const meta = TestBed.inject(Meta);
    const title = TestBed.inject(Title);
    const canonical = doc.querySelector('link[rel="canonical"]');
    const pageUrl = 'https://vendix.online/comparativas/software-pos-colombia';
    expect(meta.getTag('name="robots"')?.content).toBe('index, follow');
    expect(canonical?.getAttribute('href')).toBe(pageUrl);
    expect(meta.getTag('property="og:url"')?.content).toBe(pageUrl);
    expect(title.getTitle().length).toBeLessThanOrEqual(70);

    fixture.destroy();
    expect(meta.getTag('name="robots"')?.content).toBe('index, follow');
    expect(canonical?.getAttribute('href')).toBe('https://vendix.online/');
    expect(title.getTitle()).toBe('Vendix — Plataforma');
  });
});

/** SEO-OPS-30: el build de producción (environment.ts) enciende la comparativa desde el 3-dic-2026. */
describe('Comparison page flag in production (SEO-OPS-30)', () => {
  it('turns comparisonPageEnabled on in environment.ts', () => {
    expect(environment.comparisonPageEnabled).toBeTrue();
    expect(COMPARISON_PAGE_ENABLED).toBeFalse();
  });

  it('does not register the comparison route while the flag is off', () => {
    expect(vendixLandingPublicRoutes.some((route) => route.path === COMPARISON_PAGE_PATH)).toBeFalse();
  });
});
