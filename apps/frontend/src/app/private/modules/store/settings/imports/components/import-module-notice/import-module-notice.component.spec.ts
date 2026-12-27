import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  answerActive,
  importEntryProviders,
  importNotice,
  runningLine,
  settle,
} from '../../../../../../../shared/testing/import-entry.testing';
import { chooseInBannerModal } from '../../../../../../../shared/testing/banner-dismiss-modal.testing';
import { IMPORT_ENTRY_COPY } from '../../constants/copy/entry';
import { IMPORT_ACTIVE_POLL_MS, ImportModuleNoticeComponent } from './import-module-notice.component';

const LINE = 'Hay una importación en curso: la Carga con plantilla estará disponible cuando termine';
const TITLE = 'Nuevo: trae tu Excel o CSV y Vendix lo ordena por ti';

/**
 * Como encargado de una tienda, en la lista de Productos, quiero enterarme del
 * importador nuevo y saber cuándo hay una importación en curso, para no chocar
 * con ella al usar la carga con plantilla.
 */
describe('Aviso del importador en las listas (u5-08, §14.2)', () => {
  let fixture: ComponentFixture<ImportModuleNoticeComponent>;
  let root: HTMLElement;
  let launches: number;

  async function render(
    permissions: readonly string[] = [IMPORTS_USE, 'store:products:create'],
    inputs: Record<string, unknown> = {},
  ): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ImportModuleNoticeComponent],
      providers: importEntryProviders(permissions),
    });
    await create(inputs);
  }

  async function create(inputs: Record<string, unknown> = {}): Promise<void> {
    fixture = TestBed.createComponent(ImportModuleNoticeComponent);
    root = fixture.nativeElement as HTMLElement;
    const all = { target: 'products', templateType: 'products', canImport: true, ...inputs };
    for (const [name, value] of Object.entries(all)) fixture.componentRef.setInput(name, value);
    launches = 0;
    fixture.componentInstance.launch.subscribe(() => launches++);
    await settle(fixture);
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('muestra título y detalle, y tocar el título pide abrir el importador', async () => {
    await render();
    const title = root.querySelector<HTMLButtonElement>('button.dismissible-banner__text')!;
    expect(title.querySelector('.dismissible-banner__title')!.textContent).toBe(TITLE);
    expect(title.querySelector('.dismissible-banner__summary')!.textContent).toBe(IMPORT_ENTRY_COPY.introDetail());
    expect(title.getAttribute('aria-label')).toBe('Probar el importador');
    title.click();
    expect(launches).toBe(1);
  });

  it('el detalle solo nombra lo que se puede importar en esta fase', () => {
    expect(IMPORT_ENTRY_COPY.introDetail()).toBe('Pruébalo con un Excel o un CSV');
    expect(IMPORT_ENTRY_COPY.introDetail(['xlsx', 'csv', 'pdf'])).toBe('Pruébalo con un Excel o un CSV');
    expect(IMPORT_ENTRY_COPY.introDetail(['xlsx', 'pdf', 'jpg'])).toBe('Pruébalo con un Excel, un PDF o una foto');
  });

  it('el título promete «cualquier archivo» solo cuando lee PDF y fotos (u5-04a)', () => {
    const any = 'Nuevo: importa cualquier archivo y Vendix lo ordena por ti';
    expect(IMPORT_ENTRY_COPY.introTitle()).toBe(TITLE);
    expect(IMPORT_ENTRY_COPY.introTitle(['xlsx', 'csv', 'pdf'])).toBe(TITLE);
    expect(IMPORT_ENTRY_COPY.introTitle(['xlsx', 'csv', 'jpg'])).toBe(TITLE);
    expect(IMPORT_ENTRY_COPY.introTitle(['xlsx', 'pdf', 'jpg'])).toBe(any);
  });

  it('con «No volver a mostrar» no vuelve, tampoco en la lista de otro módulo', async () => {
    await render();
    chooseInBannerModal(() => fixture.detectChanges(), root, { forever: true });
    await settle(fixture);
    expect(importNotice(root)).toBeNull();

    fixture.destroy();
    await create();
    expect(importNotice(root)).toBeNull();
    fixture.destroy();
    await create({ target: 'customers', templateType: 'customers' });
    expect(importNotice(root)).toBeNull();
  });

  it('sin «Importar» en la lista no hay aviso', async () => {
    await render(undefined, { canImport: false });
    expect(importNotice(root)).toBeNull();
  });

  it('con una importación del mismo tipo aparece la línea y «Ver» abre esa importación', async () => {
    await render();
    expect(runningLine(root)).toBeNull();
    answerActive([
      { lock_type: 'customers', status: 'applying', public_id: 'run-otro' },
      { lock_type: 'products', status: 'applying', public_id: 'run-1' },
    ]);
    await settle(fixture);

    const line = runningLine(root)!;
    expect(line.textContent).toContain(LINE);
    expect(line.classList).toContain('text-xs');
    expect(line.classList).toContain('text-text-secondary');
    const see = line.querySelector('a')!;
    expect(see.textContent!.trim()).toBe('Ver');
    expect(see.getAttribute('href')).toBe('/admin/settings/imports/run-1');
  });

  it('si no se puede abrir (es de otra persona), la línea sale sin «Ver»', async () => {
    await render();
    answerActive([{ lock_type: 'products', status: 'reverting' }]);
    await settle(fixture);
    expect(runningLine(root)!.textContent).toContain(LINE);
    expect(runningLine(root)!.querySelector('a')).toBeNull();
  });

  it('una importación de otro tipo no muestra la línea', async () => {
    await render();
    answerActive([{ lock_type: 'customers', status: 'applying', public_id: 'run-2' }]);
    await settle(fixture);
    expect(runningLine(root)).toBeNull();
  });

  it('la línea no depende de «Importar»: basta poder usar la carga con plantilla', async () => {
    await render(['store:products:create'], { canImport: false });
    expect(answerActive([{ lock_type: 'products', status: 'applying' }])).toBe(1);
    await settle(fixture);
    expect(runningLine(root)).not.toBeNull();
  });

  it('sin permiso de cargar el módulo, o sin carga con plantilla, no se pregunta al servidor', async () => {
    await render([IMPORTS_USE]);
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    fixture.destroy();
    TestBed.resetTestingModule();
    await render(undefined, { templateType: null });
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(runningLine(root)).toBeNull();
  });

  describe('mientras dura', () => {
    const advance = (ms: number) => {
      jasmine.clock().tick(ms);
      fixture.detectChanges();
    };

    /** Renders with a stopped clock: nothing here may wait for real time. */
    function renderStopped(): void {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 11, 24));
      TestBed.configureTestingModule({
        imports: [ImportModuleNoticeComponent],
        providers: importEntryProviders([IMPORTS_USE, 'store:products:create']),
      });
      fixture = TestBed.createComponent(ImportModuleNoticeComponent);
      root = fixture.nativeElement as HTMLElement;
      fixture.componentRef.setInput('target', 'products');
      fixture.componentRef.setInput('templateType', 'products');
      fixture.componentRef.setInput('canImport', true);
      advance(0);
    }

    afterEach(() => {
      fixture.destroy();
      jasmine.clock().uninstall();
    });

    it('vuelve a preguntar cada tanto y la línea se quita sola cuando termina', () => {
      renderStopped();
      expect(answerActive([{ lock_type: 'products', status: 'applying' }])).toBe(1);
      advance(0);
      expect(runningLine(root)).not.toBeNull();

      advance(IMPORT_ACTIVE_POLL_MS);
      expect(answerActive([])).toBe(1);
      advance(0);
      expect(runningLine(root)).toBeNull();

      advance(IMPORT_ACTIVE_POLL_MS * 3);
      expect(answerActive([])).withContext('ya no hay nada que esperar').toBe(0);
    });

    describe('al volver a la pestaña (u5-04a)', () => {
      let visibility: jasmine.Spy;
      const turn = (state: DocumentVisibilityState): void => {
        visibility.and.returnValue(state);
        document.dispatchEvent(new Event('visibilitychange'));
        advance(0);
      };
      beforeEach(() => (visibility = spyOnProperty(document, 'visibilityState').and.returnValue('visible')));

      it('con la lista abierta sin importación, empieza una y al volver el foco sale la línea', () => {
        renderStopped();
        expect(answerActive([])).toBe(1);
        advance(IMPORT_ACTIVE_POLL_MS * 3);
        expect(answerActive([])).withContext('sin sondeo permanente').toBe(0);

        turn('hidden');
        expect(answerActive([])).withContext('al irse no pregunta').toBe(0);
        turn('visible');
        expect(answerActive([{ lock_type: 'products', status: 'applying', public_id: 'run-9' }])).toBe(1);
        advance(0);
        expect(runningLine(root)!.textContent).toContain(LINE);
      });

      it('volver varias veces no hace dos consultas a la vez', () => {
        renderStopped();
        turn('hidden');
        turn('visible');
        turn('hidden');
        turn('visible');
        expect(answerActive([{ lock_type: 'products', status: 'applying' }])).withContext('la primera sigue en vuelo').toBe(1);
        advance(0);
        turn('visible');
        expect(answerActive([])).withContext('ya se sigue una importación').toBe(0);
        advance(IMPORT_ACTIVE_POLL_MS);
        expect(answerActive([])).toBe(1);
        advance(0);
        expect(runningLine(root)).toBeNull();
      });
    });

    it('una consulta fallida no quita la línea ni detiene la espera', () => {
      renderStopped();
      answerActive([{ lock_type: 'products', status: 'applying' }]);
      advance(IMPORT_ACTIVE_POLL_MS);
      TestBed.inject(HttpTestingController)
        .expectOne((r) => r.url === IMPORT_HISTORY_URL)
        .flush(null, { status: 503, statusText: 'x' });
      advance(0);
      expect(runningLine(root)).not.toBeNull();

      advance(IMPORT_ACTIVE_POLL_MS);
      expect(answerActive([])).toBe(1);
      advance(0);
      expect(runningLine(root)).toBeNull();
    });

    it('si la primera consulta falla, la lista queda como siempre', () => {
      renderStopped();
      TestBed.inject(HttpTestingController)
        .expectOne((r) => r.url === IMPORT_HISTORY_URL)
        .flush(null, { status: 403, statusText: 'x' });
      advance(IMPORT_ACTIVE_POLL_MS);
      expect(runningLine(root)).toBeNull();
      expect(answerActive([])).toBe(0);
    });
  });
});
