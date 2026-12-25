import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { NEVER } from 'rxjs';

import { IMPORTS_ROUTES } from '../../../imports.routes';
import { ImportProgressSse } from '../../../services/import-progress.sse';
import { importRunViewFixture, importSourceFixture } from '../../../state/import-run.testing';
import { importScreenFor } from '../../../state/import-run-screen';
import { importStatusBadge } from '../../../components/import-status-badge/import-status-badge';
import { IMPORT_FAILURE_COPY } from '../../../constants/copy/common';
import {
  IMPORT_FAILURE_CODES,
  IMPORT_RUN_NODE_TRANSITIONS,
  type ImportRunNode,
  type ImportRunView,
  type NeedsInputReason,
  type ImportRunStatus,
} from '../../../../../../../../shared/constants/imports-contract';
import { importReviewProviders } from '../review/review.testing';
import { environment } from '../../../../../../../../../environments/environment';

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Waits for a navigation (a lazy chunk may load the first time). */
const urlBecomes = async (router: Router, url: string): Promise<string> => {
  for (let i = 0; i < 100 && router.url !== url; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  return router.url;
};

const BASE = `${environment.apiUrl}/store/imports`;

/** Paso (1-based, null = sin línea), selector de la pantalla, badge y primaria de §14.3. */
const EXPECTED: Record<string, { step: number | null; pending: boolean; selector: string; badge: string; primary: string | null }> = {
  uploaded: { step: 1, pending: false, selector: 'app-import-upload-step', badge: 'Borrador', primary: 'Analizar {n} archivos' },
  analyzing: { step: 2, pending: false, selector: 'app-import-analyze-step', badge: 'Analizando', primary: null },
  'needs_input:ai_consent': { step: 2, pending: true, selector: 'app-import-analyze-step', badge: 'Esperando tu permiso para usar IA', primary: 'Leer con IA' },
  'needs_input:ai_quota': { step: 2, pending: true, selector: 'app-import-analyze-step', badge: 'IA en pausa', primary: null },
  'needs_input:decisions': { step: 2, pending: false, selector: 'app-import-review-step', badge: 'Requiere tu decisión', primary: 'Cargar {n} registros' },
  ready: { step: 2, pending: false, selector: 'app-import-review-step', badge: 'Lista para cargar', primary: 'Cargar {n} registros' },
  'needs_input:ai_unavailable': { step: 2, pending: true, selector: 'app-import-review-step', badge: 'Sin saldo de IA', primary: 'Cargar {n} registros' },
  'needs_input:subscription_state': { step: 2, pending: true, selector: 'app-import-review-step', badge: 'Suscripción inactiva', primary: 'Cargar {n} registros' },
  queued: { step: 3, pending: false, selector: 'app-import-apply-step', badge: 'Esperando turno', primary: null },
  applying: { step: 3, pending: false, selector: 'app-import-apply-step', badge: 'Cargando', primary: null },
  'needs_input:approval': { step: 3, pending: true, selector: 'app-import-apply-step', badge: 'Esperando aprobación', primary: 'Revisar aprobaciones' },
  completed: { step: 4, pending: false, selector: 'app-import-apply-step', badge: 'Completada', primary: 'Ver historial' },
  partial: { step: 4, pending: true, selector: 'app-import-apply-step', badge: 'Cargada en parte', primary: 'Continuar' },
  reverting: { step: 4, pending: false, selector: 'app-import-apply-step', badge: 'Deshaciendo', primary: null },
  partially_reverted: { step: 4, pending: false, selector: 'app-import-apply-step', badge: 'Deshecha en parte', primary: 'Ver historial' },
  reverted: { step: 4, pending: false, selector: 'app-import-apply-step', badge: 'Deshecha', primary: 'Ver historial' },
  failed: { step: null, pending: false, selector: 'app-empty-state', badge: 'Falló', primary: 'Subir de nuevo' },
  cancelled: { step: null, pending: false, selector: 'app-empty-state', badge: 'Descartada', primary: 'Subir de nuevo' },
  expired: { step: null, pending: false, selector: 'app-empty-state', badge: 'Vencida', primary: 'Subir de nuevo' },
};

/** `app-button` sólidos visibles (sin `variant` = `primary`, el valor por defecto). */
const solidButtons = (scope: ParentNode): HTMLButtonElement[] =>
  Array.from(scope.querySelectorAll('app-button'))
    .filter((host) => {
      const variant = host.getAttribute('variant');
      return variant === null || ['primary', 'danger', 'ai'].includes(variant);
    })
    .map((host) => host.querySelector('button') as HTMLButtonElement);

const positionOf = (node: ImportRunNode): { status: ImportRunStatus; needs_input_reason: NeedsInputReason | null } =>
  node.startsWith('needs_input:')
    ? { status: 'needs_input', needs_input_reason: node.slice('needs_input:'.length) as NeedsInputReason }
    : { status: node as ImportRunStatus, needs_input_reason: null };

describe('RunShell (u5-01, §14.3 · §14.6)', () => {
  let harness: RouterTestingHarness;
  let http: HttpTestingController;
  let router: Router;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/settings/imports', children: IMPORTS_ROUTES }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ImportProgressSse, useValue: { watch: () => NEVER } },
        ...importReviewProviders(),
      ],
    });
    harness = await RouterTestingHarness.create();
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    // La lista del Historial se prueba en su propio spec.
    http.match((req) => req.url.endsWith('/store/imports/history'));
    http.verify({ ignoreCancelled: true });
  });

  const root = (): HTMLElement => harness.fixture.nativeElement;
  const shell = (): HTMLElement => root().querySelector('app-import-run-shell')!;

  const open = async (view: ImportRunView): Promise<void> => {
    await harness.navigateByUrl(`/admin/settings/imports/${view.public_id}`);
    http.expectOne(`${BASE}/${view.public_id}`).flush({ success: true, data: view });
    await settle();
    harness.detectChanges();
  };

  const buttonByText = (text: string, scope: ParentNode = root()): HTMLButtonElement | undefined =>
    Array.from(scope.querySelectorAll('button')).find((button) => button.textContent?.trim().includes(text));

  it('recorre IMPORT_RUN_TRANSITIONS: paso, componente, badge y primaria de 14.3', async () => {
    const nodes = new Set<ImportRunNode>(Object.keys(IMPORT_RUN_NODE_TRANSITIONS) as ImportRunNode[]);
    for (const targets of Object.values(IMPORT_RUN_NODE_TRANSITIONS)) for (const node of targets) nodes.add(node);
    let n = 0;
    for (const node of nodes) {
      const expected = EXPECTED[node];
      expect(expected).withContext(`nodo sin caso: ${node}`).toBeDefined();
      const position = positionOf(node);
      const info = importScreenFor(position);
      expect(info.step === null ? null : info.step + 1).withContext(node).toBe(expected.step);
      expect(info.pending).withContext(node).toBe(expected.pending);
      expect(info.primary).withContext(node).toBe(expected.primary);
      expect(importStatusBadge(position).label).withContext(node).toBe(expected.badge);

      const view = importRunViewFixture({ ...position, public_id: `imp_${++n}`, failure_code: position.status === 'failed' ? 'file_unreadable' : null });
      await open(view);
      expect(shell().querySelector(expected.selector)).withContext(node).not.toBeNull();
      expect(!!shell().querySelector('app-steps-line')).withContext(node).toBe(expected.step !== null);
      expect(root().querySelector('app-sticky-header')!.textContent).withContext(node).toContain(expected.badge);
      const solids = solidButtons(shell());
      expect(solids.length).withContext(`sólidos en ${node}`).toBeLessThanOrEqual(1);
      for (const button of solids) expect(button.disabled).withContext(node).toBeFalse();
    }
  });

  it('a lo sumo un botón sólido por pantalla y nunca deshabilitado por pendientes', async () => {
    await open(importRunViewFixture({ sources: [importSourceFixture({ duplicate_of: { via: 'template', loaded_at: '2026-12-04T15:00:00Z' } })] }));
    const solids = solidButtons(shell());
    expect(solids.length).toBe(1);
    expect(solids[0].textContent).toContain('Analizar 1 archivo');
    expect(solids[0].disabled).toBeFalse();
  });

  it('«Descartar importación» en ready → confirmación, cancel y «Descartaste esta importación» con su h1', async () => {
    const view = importRunViewFixture({ status: 'ready' });
    await open(view);
    buttonByText('Descartar importación', shell())!.click();
    harness.detectChanges();
    expect(root().textContent).toContain('¿Descartar esta importación?');
    expect(root().textContent).toContain('Se borran el borrador y sus archivos. La IA usada no se devuelve.');
    buttonByText('Descartar', root().querySelector('app-confirmation-modal')!)!.click();
    const req = http.expectOne(`${BASE}/${view.public_id}/cancel`);
    expect(req.request.method).toBe('POST');
    req.flush({ success: true, data: { ...view, status: 'cancelled' } });
    await settle();
    harness.detectChanges();
    const h1 = shell().querySelector('h1')!;
    expect(h1.textContent?.trim()).toBe('Descartaste esta importación');
    expect(shell().querySelector('app-empty-state')!.textContent).toContain('Descartaste esta importación');
    expect(buttonByText('Subir de nuevo', shell())).toBeDefined();
  });

  for (const code of IMPORT_FAILURE_CODES) {
    it(`failed con ${code} → su texto y acción de 14.9`, async () => {
      await open(importRunViewFixture({ status: 'failed', failure_code: code, public_id: `imp_${code}` }));
      const empty = shell().querySelector('app-empty-state')!;
      expect(empty.textContent).toContain('No pudimos completar esta importación');
      expect(empty.textContent).toContain(IMPORT_FAILURE_COPY[code].text);
      const action = IMPORT_FAILURE_COPY[code].action === 'history' ? 'Ver historial' : 'Subir de nuevo';
      expect(buttonByText(action, empty)).withContext(code).toBeDefined();
      expect(shell().querySelector('app-steps-line')).toBeNull();
      expect(shell().querySelector('h1')!.classList).toContain('sr-only');
    });
  }

  it('«Subir de nuevo» abre new con el mismo contexto', async () => {
    await open(importRunViewFixture({ status: 'failed', failure_code: 'upload_unverified', context_hint: 'products' }));
    buttonByText('Subir de nuevo', shell())!.click();
    expect(await urlBecomes(router, '/admin/settings/imports/new?context=products')).toBe('/admin/settings/imports/new?context=products');
  });

  it('importación de otra persona sin acciones: «Importación de Ana: …» y ningún botón de carga ni descarte', async () => {
    await open(importRunViewFixture({ status: 'ready', actor: { name: 'Ana', is_me: false }, available_actions: [] }));
    const line = shell().querySelector('[role="status"]')!;
    expect(line.textContent?.trim()).toMatch(/^Importación de Ana: /);
    expect(buttonByText('Descartar importación', shell())).toBeUndefined();
    expect(buttonByText('Cargar', shell())).toBeUndefined();
  });

  it('importación inexistente o de otra tienda → «No encontramos esta importación»', async () => {
    await harness.navigateByUrl('/admin/settings/imports/imp_missing');
    http.expectOne(`${BASE}/imp_missing`).flush({ message: 'x' }, { status: 404, statusText: 'Not Found' });
    await settle();
    harness.detectChanges();
    expect(shell().textContent).toContain('No encontramos esta importación');
    buttonByText('Ir al historial', shell())!.click();
    expect(await urlBecomes(router, '/admin/settings/imports/history')).toBe('/admin/settings/imports/history');
  });

  it('descartar mientras se analiza: vuelve a Subir y su h1 recibe el foco', async () => {
    const view = importRunViewFixture({ status: 'analyzing', public_id: 'imp_focus' });
    await open(view);
    buttonByText('Descartar importación', shell())!.click();
    harness.detectChanges();
    buttonByText('Descartar', root().querySelector('app-confirmation-modal')!)!.click();
    http.expectOne(`${BASE}/${view.public_id}/cancel`).flush({ success: true, data: { ...view, status: 'cancelled' } });
    expect(await urlBecomes(router, '/admin/settings/imports/new')).toBe('/admin/settings/imports/new');
    await settle();
    harness.detectChanges();
    await settle();
    const h1 = shell().querySelector('app-import-upload-step h1');
    expect(h1).not.toBeNull();
    expect(document.activeElement).toBe(h1);
  });
});
