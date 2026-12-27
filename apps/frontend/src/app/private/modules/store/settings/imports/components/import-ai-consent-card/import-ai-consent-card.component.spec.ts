import { ComponentFixture, TestBed } from '@angular/core/testing';

import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../../pages/run/review/review.testing';
import type { ImportAiReadAnswer } from '../../services/analyze.api';
import {
  importConsentFixture,
  importRunViewFixture,
  importSourceFixture,
  pagesTo,
} from '../../state/import-run.testing';
import { ImportAiConsentCardComponent } from './import-ai-consent-card.component';

const pdf = (id: number, name: string, unread: number[], total = unread.length) =>
  importSourceFixture({ source_id: id, file_name: name, format: 'pdf', pages_total: total, pages_unread: unread });
const photo = (id: number, name: string) =>
  importSourceFixture({ source_id: id, file_name: name, format: 'image', pages_total: 1, pages_unread: [1] });

/** Como encargado, quiero saber qué lee la IA y cuánto saldo usa antes de decir que sí. */
describe('Permiso de IA (u5-02, §14.4, §14.13)', () => {
  let fixture: ComponentFixture<ImportAiConsentCardComponent>;
  let answers: ImportAiReadAnswer[];
  let topups: number;

  const render = (patch: Partial<ImportRunView>): void => {
    TestBed.configureTestingModule({ imports: [ImportAiConsentCardComponent], providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportAiConsentCardComponent);
    fixture.componentRef.setInput(
      'run',
      importRunViewFixture({
        status: 'needs_input',
        needs_input_reason: 'ai_consent',
        available_actions: ['read_all', 'skip_ai', 'manual_entry'],
        sources: [pdf(1, 'factura-0012.pdf', pagesTo(14)), photo(2, 'conteo.jpg'), pdf(3, 'catalogo.pdf', pagesTo(25))],
        ai_consent: importConsentFixture({ 1: pagesTo(14), 2: [1], 3: pagesTo(25) }),
        ...patch,
      }),
    );
    answers = [];
    topups = 0;
    fixture.componentInstance.answered.subscribe((answer) => answers.push(answer));
    fixture.componentInstance.topup.subscribe(() => (topups += 1));
    fixture.detectChanges();
  };
  const root = (): HTMLElement => fixture.nativeElement;
  const text = (): string => root().textContent!.replace(/\s+/g, ' ');
  const buttons = (): HTMLButtonElement[] =>
    Array.from(root().querySelectorAll<HTMLButtonElement>('section app-button button'));
  const labels = (): string[] => buttons().map((button) => button.textContent!.trim());
  const button = (label: string): HTMLButtonElement => buttons().find((b) => b.textContent!.trim() === label)!;
  const variants = (): Record<string, string> =>
    Object.fromEntries(fixture.componentInstance.buttons().map((b) => [b.label, b.variant]));

  it('dice qué necesita IA y cuánto usa; si alcanza, «Te alcanza» y «Leer con IA»', () => {
    render({});
    expect(root().querySelector('h2')!.textContent!.trim()).toBe('40 páginas escaneadas necesitan IA para leerse');
    expect(root().querySelector('[data-testid="files"]')!.textContent).toBe(
      'factura-0012.pdf (14 págs.) · conteo.jpg (1) · catalogo.pdf (25 págs.)',
    );
    expect(text()).toContain('Leerlas usa ≈ 12 % de tu saldo de IA.');
    expect(text()).toContain('Te alcanza');
    expect(text()).toContain('Si sigues sin IA, podrás escribir a mano los datos de esas páginas.');
    expect(variants()).toEqual({ 'Seguir sin IA': 'outline', 'Leer con IA': 'ai' });
    expect(answers).toEqual([]);
    button('Leer con IA').click();
    button('Seguir sin IA').click();
    expect(answers).toEqual([{ mode: 'all' }, { mode: 'skip' }]);
  });

  it('en un PDF mixto cuenta solo las páginas sin texto', () => {
    render({
      sources: [pdf(1, 'mixto.pdf', [2, 5, 6], 10)],
      ai_consent: importConsentFixture({ 1: [2, 5, 6] }),
    });
    expect(text()).toContain('3 páginas escaneadas necesitan IA para leerse');
    expect(text()).toContain('mixto.pdf (3 págs.)');
  });

  it('una foto y un texto se nombran como lo que son', () => {
    render({ sources: [photo(2, 'conteo.jpg')], ai_consent: importConsentFixture({ 2: [1] }) });
    expect(text()).toContain('1 foto necesita IA para leerse');
    fixture.componentRef.setInput('run', {
      ...fixture.componentInstance.run(),
      sources: [importSourceFixture({ format: 'text', file_name: 'lista.txt', pages_unread: [1] })],
    });
    fixture.detectChanges();
    expect(text()).toContain('Tu texto necesita IA para leerse');
  });

  it('pinta la nota del servidor tal cual; sin nota no hay línea', () => {
    const note = 'Las imágenes viajan a nuestro proveedor de IA.  Texto exacto.';
    render({ ai_consent: importConsentFixture({ 1: pagesTo(14) }, { provider_note: note }) });
    expect(root().querySelector('[data-testid="provider-note"]')!.textContent).toBe(note);
    fixture.componentRef.setInput('run', {
      ...fixture.componentInstance.run(),
      ai_consent: importConsentFixture({ 1: pagesTo(14) }),
    });
    fixture.detectChanges();
    expect(root().querySelector('[data-testid="provider-note"]')).toBeNull();
    expect(text()).not.toMatch(/proveedor|guarda/i);
  });

  it('si no alcanza para todas: «Leer 22 páginas» lee las primeras, y ofrece recarga', () => {
    render({
      available_actions: ['read_range', 'buy_topup', 'skip_ai', 'manual_entry'],
      ai_consent: importConsentFixture(
        { 1: pagesTo(14), 2: [1], 3: pagesTo(25) },
        { available: 27_000, percent_of_available: 178, read_range_pages: 22 },
      ),
    });
    expect(text()).toContain('No te alcanza para todas: puedes leer las primeras 22 páginas');
    expect(text()).not.toContain('Te alcanza');
    expect(text()).not.toContain('178');
    expect(variants()).toEqual({
      'Elegir páginas': 'outline',
      'Comprar recarga': 'outline',
      'Seguir sin IA': 'outline',
      'Leer 22 páginas': 'ai',
    });
    button('Leer 22 páginas').click();
    expect(answers).toEqual([
      {
        mode: 'range',
        ranges: [
          { source_id: 1, from: 1, to: 14 },
          { source_id: 2, from: 1, to: 1 },
          { source_id: 3, from: 1, to: 7 },
        ],
      },
    ]);
    button('Comprar recarga').click();
    expect(topups).toBe(1);
    expect(answers.length).toBe(1);
  });

  it('con el saldo en 0 ofrece «Leer cuando vuelva tu saldo» y no «Elegir páginas»', () => {
    render({
      available_actions: ['read_at_reset', 'buy_topup', 'skip_ai', 'manual_entry'],
      ai_consent: importConsentFixture(
        { 1: pagesTo(14), 2: [1], 3: pagesTo(25) },
        { available_state: 'exhausted', available: 0, percent_of_available: null, read_range_pages: 0, resets_at: '2099-12-04T20:40:00Z' },
      ),
    });
    expect(text()).toContain('Tu saldo de IA se acabó por ahora; vuelve el 4 dic. 2099 a las 15:40');
    expect(variants()).toEqual({
      'Comprar recarga': 'outline',
      'Seguir sin IA': 'outline',
      'Leer cuando vuelva tu saldo': 'ai',
    });
    expect(labels()).not.toContain('Elegir páginas');
    button('Leer cuando vuelva tu saldo').click();
    expect(answers).toEqual([{ mode: 'all', at_reset: true }]);
  });

  it('saldo en 0 que vuelve después del borrador: lo dice y la primaria es la recarga', () => {
    render({
      available_actions: ['buy_topup', 'skip_ai', 'manual_entry'],
      ai_consent: importConsentFixture(
        { 1: pagesTo(14) },
        { available_state: 'exhausted', available: 0, percent_of_available: null, read_range_pages: 0, resets_at: '2099-12-04T20:40:00Z' },
      ),
    });
    expect(text()).toContain('El borrador vence antes de que vuelva tu saldo de IA.');
    expect(variants()['Comprar recarga']).toBe('primary');
  });

  it('si el plan perdió la IA mientras esperaba, dice eso y no que el saldo se acabó', () => {
    render({
      ai_plan_enabled: false,
      available_actions: ['skip_ai', 'manual_entry'],
      ai_consent: importConsentFixture({ 1: pagesTo(14) }, { available_state: 'exhausted', available: 0 }),
    });
    expect(root().querySelector('[data-testid="balance"]')!.textContent!.trim()).toBe('Tu plan no incluye saldo de IA');
    expect(labels()).toEqual(['Seguir sin IA']);
  });

  it('si no se pudo consultar el saldo: sin porcentaje ni «Te alcanza»', () => {
    render({
      ai_consent: importConsentFixture(
        { 1: pagesTo(14) },
        { available_state: 'unknown', available: null, percent_of_available: null },
      ),
    });
    expect(text()).toContain(
      'No pudimos consultar tu saldo de IA ahora; si no alcanza, la lectura se pausará y te avisaremos',
    );
    expect(text()).not.toContain('%');
    expect(text()).not.toContain('Te alcanza');
    expect(variants()['Leer con IA']).toBe('ai');
  });

  it('sin estimado también deja decidir, sin inventar un porcentaje', () => {
    render({ ai_consent: null });
    expect(text()).toContain('No pudimos calcular cuánto saldo de IA usará');
    expect(text()).not.toContain('%');
    expect(labels()).toContain('Leer con IA');
  });

  it('más de 50 páginas: «Leer con IA» deshabilitado con su motivo y «Elegir páginas» es la primaria', () => {
    render({
      available_actions: ['read_range', 'skip_ai', 'manual_entry'],
      sources: [pdf(1, 'catalogo.pdf', pagesTo(60))],
      ai_consent: importConsentFixture({ 1: pagesTo(60) }, { read_range_pages: 50 }),
    });
    expect(root().querySelector('[data-testid="limit"]')!.textContent).toBe('Elige hasta 50 páginas');
    expect(button('Leer con IA').disabled).toBeTrue();
    expect(variants()).toEqual({ 'Seguir sin IA': 'outline', 'Elegir páginas': 'primary' });
    button('Elegir páginas').click();
    fixture.detectChanges();
    expect(root().querySelector('[role="dialog"]')!.textContent).toContain('Elegir páginas');
    expect(answers).toEqual([]);
  });

  it('en una importación sin acciones propias no hay botones', () => {
    render({ available_actions: [] });
    expect(buttons().length).toBe(0);
    expect(text()).not.toContain('Si sigues sin IA');
  });
});
