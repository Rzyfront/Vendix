import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { type Observable, Subject } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';
import { NotificationsApiService } from '../../../../../../core/services/notifications.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import type { ImportRunView, ImportTableView } from '../../../../../../shared/constants/imports-contract';
import { ImportProgressSse } from '../../../settings/imports/services/import-progress.sse';
import { importConsentFixture, importRunViewFixture, pagesTo } from '../../../settings/imports/state/import-run.testing';
import { VexBlockImportHandoffComponent } from './vex-block-import-handoff.component';

/**
 * u5-13 (§10.4, §14.9). Como dueño de tienda en Vex, quiero ver en la
 * conversación por qué mi carga sigue en el Importador, cuánto trae, qué
 * costaría y cómo va, con el botón que la abre.
 */
const RUN = 'imp_test_1';
const URL = `/admin/settings/imports/${RUN}?from=vex&conversation=77`;
const API = `${environment.apiUrl}/store/imports/${RUN}`;

const settle = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const table = (target: string, total: number, patch: Partial<ImportTableView> = {}): ImportTableView =>
  ({
    table_id: total, target, movement: 'create', ignored_reason: null, deferred_kind: null, unsupported_kind: null,
    counts: { create: total, update: 0, skip: 0, error: 0, excluded: 0, total },
    ...patch,
  }) as unknown as ImportTableView;

describe('VexBlockImportHandoffComponent (u5-13)', () => {
  let http: HttpTestingController;
  let navigated: unknown[];
  let signals: Subject<{ kind: string }>;
  let allowed: boolean;
  let watch: (id: string) => Observable<{ kind: string }>;

  beforeEach(() => {
    navigated = [];
    signals = new Subject();
    allowed = true;
    watch = () => signals;
    TestBed.configureTestingModule({
      imports: [VexBlockImportHandoffComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: (id: string) => watch(id) } },
        { provide: NotificationsApiService, useValue: { getSseUrl: async () => '/stream?t=1' } },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasPermission: (p: string) => allowed && p === 'store:imports:use' } },
        {
          provide: Router,
          useValue: {
            navigateByUrl: async (url: string) => navigated.push(url),
            navigate: async (path: unknown[], extras?: unknown) => navigated.push([path, extras]),
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  // Anything else the block asked for would be a tool or a change of the import.
  afterEach(() => http.verify());

  const paint = (data: Record<string, unknown> = {}) => {
    const fixture = TestBed.createComponent(VexBlockImportHandoffComponent);
    fixture.componentRef.setInput('block', {
      block_id: 'b1', kind: 'import_handoff', version: 1, spec: { kind: 'import_handoff' },
      data: { public_id: RUN, context: 'customers', reason: 'rows', message: 'Son 501 filas: se cargan en el Importador', url: URL, from_attachment: true, ...data },
    });
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const answer = async (view: Partial<ImportRunView>) => {
      const request = http.expectOne(API);
      expect(request.request.method).toBe('GET');
      request.flush({ success: true, data: importRunViewFixture({ public_id: RUN, ...view }) });
      await settle();
      fixture.detectChanges();
    };
    return {
      fixture, root, answer,
      text: () => root.textContent?.replace(/\s+/g, ' ') ?? '',
      buttons: () => Array.from(root.querySelectorAll('button')),
      button: (label: string) => Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes(label)),
    };
  };

  it('en Revisar: motivo, conteos por módulo y el botón abre el enlace del servidor', async () => {
    const block = paint();
    expect(block.root.querySelector('[role="status"]')).not.toBeNull();
    await block.answer({ status: 'ready', tables: [table('products', 412), table('customers', 1230), table('customers', 9, { ignored_reason: 'totals' })] });
    expect(block.text()).toContain('Revisa y confirma en el Importador');
    expect(block.text()).toContain('Son 501 filas: se cargan en el Importador');
    expect(block.text()).toContain('Productos 412');
    expect(block.text()).toContain('Clientes 1.230');
    expect(block.text()).not.toContain('saldo de IA');
    block.button('Abrir en el Importador')!.click();
    expect(navigated).toEqual([URL]);
  });

  it('esperando permiso para la IA: costo guardado, tokens y mes, y se acepta allá', async () => {
    const block = paint({ reason: 'ai_consent', message: 'Hay páginas por leer con IA' });
    const consent = importConsentFixture({ 1: pagesTo(3) }, { percent_of_available: 4 });
    consent.estimate = { ...consent.estimate, tokens_with_margin: 12_400, plan_month_percent: 2 };
    await block.answer({ status: 'needs_input', needs_input_reason: 'ai_consent', ai_consent: consent });
    expect(block.text()).toContain('Leer 3 páginas usa ≈ 4 % de tu saldo de IA');
    expect(block.text()).toContain('Hasta 12.400 unidades de tu saldo de IA · ≈ 2 % de lo que trae tu plan al mes');
    // §14.9: words the person is not shown.
    expect(block.text()).not.toMatch(/token|cupo|pool|saldo mensual/i);
    expect(block.buttons().length).toBe(1);
    block.button('Abrir el Importador para leer con IA')!.click();
    expect(navigated).toEqual([URL]);
  });

  it('con un plan sin IA no muestra ninguna cifra', async () => {
    const block = paint();
    await block.answer({ status: 'needs_input', needs_input_reason: 'ai_consent', ai_plan_enabled: false, ai_consent: importConsentFixture({ 1: [1] }) });
    expect(block.text()).not.toMatch(/token|unidades|saldo de IA usa|%/);
  });

  it('se mueve solo: la persona confirma en otra pestaña y el bloque pasa a cargando', async () => {
    const block = paint();
    await block.answer({ status: 'ready', tables: [table('customers', 3)] });
    expect(block.root.querySelector('app-import-progress-bar')).toBeNull();
    signals.next({ kind: 'progress' });
    await block.answer({ status: 'applying', revision: 2 });
    expect(block.root.querySelector('app-import-progress-bar')).not.toBeNull();
    expect(block.text()).not.toContain('Son 501 filas');
  });

  it('terminada: dice cuántos quedaron y «Ver en el Importador»', async () => {
    const block = paint();
    await block.answer({ status: 'completed', counters: { ...importRunViewFixture().counters, created: 1200, updated: 1 } });
    expect(block.text()).toContain('Importación completada: 1.200 creados y 1 actualizado');
    block.button('Ver en el Importador')!.click();
    expect(navigated).toEqual([URL]);
  });

  for (const [status, said] of [
    ['failed', 'Este análisis falló'], ['cancelled', 'Descartaste esta importación'], ['expired', 'Este análisis venció'],
  ] as const) {
    it(`${status}: «Subir de nuevo» solo navega a una importación nueva con su módulo`, async () => {
      const block = paint();
      await block.answer({ status });
      expect(block.text()).toContain(said);
      expect(block.text()).toContain('También puedes pedirle a Vex que lo analice de nuevo');
      block.button('Subir de nuevo')!.click();
      expect(navigated).toEqual([[['/admin/settings/imports', 'new'], { queryParams: { context: 'customers', from: 'vex', conversation: '77' } }]]);
      // `http.verify()` after each test: no tool, no API of the importer.
    });
  }

  it('si lo que falló fue la carga, no dice que falló el análisis (u5-42)', async () => {
    const block = paint();
    await block.answer({ status: 'failed', failure_code: 'apply_nothing_applied' });
    expect(block.text()).toContain('La carga se detuvo y no se escribió nada. Tu archivo quedó guardado');
    expect(block.text()).not.toContain('Este análisis falló');
    expect(block.button('Subir de nuevo')).toBeDefined();
  });

  it('si no se pudo verificar el archivo, lo dice así (u5-45)', async () => {
    const block = paint();
    await block.answer({ status: 'failed', failure_code: 'upload_unverified' });
    expect(block.text()).toContain('No pudimos verificar el archivo que subiste');
    expect(block.text()).not.toContain('Este análisis falló');
    block.button('Subir de nuevo')!.click();
    expect(navigated.length).toBe(1);
  });

  for (const failure_code of ['analysis_infra', 'file_unreadable'] as const) {
    it(`${failure_code}: falló el análisis y se ofrece «Subir de nuevo» (u5-42)`, async () => {
      const block = paint();
      await block.answer({ status: 'failed', failure_code });
      expect(block.text()).toContain('Este análisis falló');
      block.button('Subir de nuevo')!.click();
      expect(navigated.length).toBe(1);
    });
  }

  it('dos tarjetas de la misma importación en espera: una conexión, y ninguna al cerrarlas (u5-42)', async () => {
    const sources: { closed: boolean; close: () => void }[] = [];
    const sse = TestBed.runInInjectionContext(() => new ImportProgressSse());
    sse.useFactory(() => {
      const source = { closed: false, close: () => { source.closed = true; } };
      sources.push(source);
      return source as unknown as EventSource;
    });
    watch = (id) => sse.watch(id);
    const first = paint();
    await first.answer({ status: 'ready' });
    const second = paint();
    await second.answer({ status: 'ready' });
    await settle();
    expect(sources.length).toBe(1);
    first.fixture.destroy();
    expect(sources[0].closed).toBeFalse();
    second.fixture.destroy();
    expect(sources[0].closed).toBeTrue();
    expect(sources.length).toBe(1);
  });

  it('sin archivo del chat no ofrece que Vex lo analice de nuevo', async () => {
    const block = paint({ from_attachment: false });
    await block.answer({ status: 'expired' });
    expect(block.text()).not.toContain('pedirle a Vex');
  });

  for (const url of [
    'https://otro.sitio/admin/settings/imports/x?from=vex', '//otro.sitio', 'javascript:alert(1)', '/admin/settings/roles?from=vex', null,
  ]) {
    it(`un enlace que no armó el servidor no se pinta como botón: ${url}`, async () => {
      const block = paint({ url });
      await block.answer({ status: 'ready' });
      expect(block.buttons()).toEqual([]);
    });
  }

  it('sin importación todavía: motivo y botón, sin consultar nada', () => {
    const block = paint({ public_id: null, reason: 'stock', message: 'El inventario se carga en el Importador', url: '/admin/settings/imports/new?context=inventory_adjustments&from=vex' });
    expect(block.text()).toContain('El inventario se carga en el Importador');
    block.button('Abrir en el Importador')!.click();
    expect(navigated).toEqual(['/admin/settings/imports/new?context=inventory_adjustments&from=vex']);
  });

  it('sin permiso del Importador: lo dice, sin botón y sin pedir la importación', () => {
    allowed = false;
    const block = paint();
    expect(block.text()).toContain('No tienes acceso a esta importación');
    expect(block.buttons()).toEqual([]);
  });

  it('si ya no es suya (404) dice lo mismo; si falla la red, conserva el motivo y el enlace', async () => {
    const gone = paint();
    http.expectOne(API).flush({ message: 'x' }, { status: 404, statusText: 'Not Found' });
    await settle();
    gone.fixture.detectChanges();
    expect(gone.text()).toContain('No tienes acceso a esta importación');
    expect(gone.buttons()).toEqual([]);
    gone.fixture.destroy();

    const offline = paint();
    http.expectOne(API).flush({ message: 'x' }, { status: 500, statusText: 'Error' });
    await settle();
    offline.fixture.detectChanges();
    expect(offline.text()).toContain('No pudimos ver cómo va esta importación');
    expect(offline.text()).toContain('Son 501 filas');
    expect(offline.button('Abrir en el Importador')).toBeDefined();
  });
});
