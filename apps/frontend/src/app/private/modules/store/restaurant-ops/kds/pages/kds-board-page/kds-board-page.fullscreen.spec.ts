import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  provideRouter,
} from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type { KitchenTicket } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KdsDisplayService } from '../../services/kds-display.service';
import { KdsBoardPageComponent } from './kds-board-page.component';

/**
 * Pantalla completa del KDS — contrato de scroll (tablero general y por columna).
 *
 * En pantalla completa `.kds-board` tiene alto definido (100% en el top layer
 * real, `inset: 0` en el respaldo `fixed`). El bug original: la cinta
 * `.kds-board__columns` (con `overflow-x: auto`, que deja el eje Y en `auto`)
 * se encogía al alto de la pantalla, las columnas se estiraban a esa altura y
 * su `overflow: hidden` recortaba las tarjetas; nadie tenía algo que scrollear.
 *
 * Aquí se monta el tablero real (hijos reducidos a elementos desconocidos para
 * no arrastrar media app) y se mide el CSS aplicado + el scroll efectivo.
 */
describe('KdsBoardPageComponent · pantalla completa y scroll', () => {
  const tickets = signal<KitchenTicket[]>([]);
  const selectedStationId = signal<number | null>(1);
  let voice: {
    available: () => boolean;
    enter: jasmine.Spy;
    observe: jasmine.Spy;
    leave: jasmine.Spy;
  };

  beforeEach(() => {
    tickets.set([]);
    selectedStationId.set(1);
    voice = {
      available: signal(true),
      enter: jasmine.createSpy('enter'),
      observe: jasmine.createSpy('observe'),
      leave: jasmine.createSpy('leave'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({}) } },
        },
        {
          provide: KdsSseService,
          useValue: {
            tickets,
            closed: signal(new Map()),
            confirmStatusChange: signal(null),
            deliverableTypes: signal(null),
            snapshotVersion: signal(1),
            connectionState: signal('open'),
            lastReconnect: signal(null),
            lastError: signal(null),
            autoDelivered: signal(new Set<number>()),
            mode: signal('live'),
            consecutiveFailures: signal(0),
            hasSnapshot: signal(true),
            refreshSnapshot: () => Promise.resolve(),
            connect: () => undefined,
            disconnect: () => undefined,
            reset: () => undefined,
          },
        },
        {
          provide: KdsStationsService,
          useValue: {
            selectedStationId,
            openSession: signal(null),
            sessionOpenedByMe: signal(false),
            sessionHeldByOther: signal(false),
            canForceTakeCurrentStation: signal(false),
            canManageTickets: signal(true),
            needsStationChoice: () => false,
            activeStations: () => [],
            selectedStation: () => null,
            loadStations: () => of([]),
            refreshOpenSession: () => of(null),
            heartbeat: () => of(null),
            clearStation: () => undefined,
          },
        },
        { provide: KdsVoiceService, useValue: voice },
        { provide: KitchenTicketsService, useValue: {} },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined },
        },
        { provide: DialogService, useValue: {} },
        { provide: RecipesService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: () => false, printOnPreparation: () => {}, printTickets: () => {} },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        KdsDisplayService,
      ],
    });
    // Hijos fuera: solo importan las cajas .kds-column / .kds-column__body y
    // sus estilos, que son del propio tablero.
    TestBed.overrideComponent(KdsBoardPageComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
  });

  afterEach(() => {
    document.body.classList.remove('kds-fullscreen');
    localStorage.removeItem('vendix:kds-display/v1');
  });

  const render = () => {
    const fixture = TestBed.createComponent(KdsBoardPageComponent);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    return { fixture, root };
  };

  /** Pide pantalla completa con la API rechazada → camino de respaldo `fixed`. */
  const enterFallbackFullscreen = async (
    fixture: ReturnType<typeof TestBed.createComponent>,
  ) => {
    const board = fixture.nativeElement.querySelector(
      '.kds-board',
    ) as HTMLElement;
    board.requestFullscreen = jasmine
      .createSpy('requestFullscreen')
      .and.returnValue(Promise.reject(new Error('denegado')));
    await (
      fixture.componentInstance as unknown as {
        toggleFullscreen(): Promise<void>;
      }
    ).toggleFullscreen();
    fixture.detectChanges();
    await fixture.whenStable();
    return board;
  };

  /** Llena cada columna con tarjetas de prueba para que sobre contenido. */
  const fillColumns = (root: HTMLElement, px = 2000) => {
    root.querySelectorAll<HTMLElement>('.kds-column__body').forEach((body) => {
      const filler = document.createElement('div');
      filler.style.height = `${px}px`;
      // sin flex-shrink el ítem (vacío) se encoge a 0 dentro de la columna flex
      filler.style.flexShrink = '0';
      body.appendChild(filler);
    });
  };

  it('en modo embebido la cinta de columnas no es un scroller vertical y el cuerpo fluye', () => {
    const { fixture, root } = render();
    const cols = root.querySelector('.kds-board__columns') as HTMLElement;
    const body = root.querySelector('.kds-column__body') as HTMLElement;
    const board = root.querySelector('.kds-board') as HTMLElement;

    // `overflow-x: auto` + `overflow-y: visible` se computaba a `auto`: la cinta
    // nacía scroller vertical y en pantalla completa se comía el alto. Ahora es
    // explícitamente `hidden`; el eje Y no se desplaza ahí.
    expect(getComputedStyle(cols).overflowY).toBe('hidden');
    expect(getComputedStyle(body).overflowY).toBe('visible');
    expect(getComputedStyle(board).overflowY).toBe('visible');
    fixture.destroy();
  });

  it('en respaldo de pantalla completa el tablero scrollea y cada columna tiene su propio scroll sin recortar', async () => {
    const { fixture, root } = render();
    const board = await enterFallbackFullscreen(fixture);
    const cols = root.querySelector('.kds-board__columns') as HTMLElement;
    const column = root.querySelector('.kds-column') as HTMLElement;
    const body = root.querySelector('.kds-column__body') as HTMLElement;

    expect(fixture.componentInstance.isFullscreen()).toBeTrue();
    expect(fixture.componentInstance.fixedFallback()).toBeTrue();
    expect(board.classList.contains('is-fullscreen')).toBeTrue();
    expect(document.body.classList.contains('kds-fullscreen')).toBeTrue();

    // Contrato CSS del arreglo.
    const boardStyle = getComputedStyle(board);
    expect(boardStyle.overflowY).toBe('auto');
    expect(boardStyle.height).toBe(`${window.innerHeight}px`); // inset: 0 → alto del viewport
    const colsStyle = getComputedStyle(cols);
    expect(colsStyle.overflowY).toBe('hidden'); // el scroll vertical NO vive en la cinta
    expect(colsStyle.flexGrow).toBe('1');
    expect(colsStyle.minHeight).toBe('256px'); // 16rem
    expect(getComputedStyle(column).minHeight).toBe('0px');
    const bodyStyle = getComputedStyle(body);
    expect(bodyStyle.overflowY).toBe('auto');
    expect(bodyStyle.minHeight).toBe('0px');

    // Funcional: con tarjetas que sobran, el cuerpo de la columna scrollea, la
    // cinta no recorta y la cabecera de la columna queda fija arriba.
    fillColumns(root, 2000);
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(cols.scrollHeight).toBeLessThanOrEqual(cols.clientHeight + 1);
    expect(column.scrollHeight).toBeLessThanOrEqual(column.clientHeight + 1);

    const headerTopBefore = (
      column.querySelector('.kds-column__header') as HTMLElement
    ).getBoundingClientRect().top;
    body.scrollTop = 300;
    expect(body.scrollTop).toBeGreaterThan(0);
    const headerTopAfter = (
      column.querySelector('.kds-column__header') as HTMLElement
    ).getBoundingClientRect().top;
    expect(headerTopAfter).toBe(headerTopBefore);

    fixture.destroy();
    expect(document.body.classList.contains('kds-fullscreen')).toBeFalse();
  });

  it('en pantalla corta el tablero completo también scrollea (nivel general)', async () => {
    const { fixture, root } = render();
    const board = await enterFallbackFullscreen(fixture);
    const cols = root.querySelector('.kds-board__columns') as HTMLElement;

    // Simula una pantalla más baja que el mínimo de la cinta (16rem).
    cols.style.minHeight = '2000px';
    expect(board.scrollHeight).toBeGreaterThan(board.clientHeight);
    board.scrollTop = 120;
    expect(board.scrollTop).toBeGreaterThan(0);

    fixture.destroy();
  });

  it('sale del respaldo de pantalla completa y devuelve el modo embebido', async () => {
    const { fixture, root } = render();
    const board = await enterFallbackFullscreen(fixture);
    const cols = root.querySelector('.kds-board__columns') as HTMLElement;

    fixture.componentInstance.exitFullscreen();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.componentInstance.isFullscreen()).toBeFalse();
    expect(fixture.componentInstance.fixedFallback()).toBeFalse();
    expect(board.classList.contains('is-fullscreen')).toBeFalse();
    expect(document.body.classList.contains('kds-fullscreen')).toBeFalse();
    expect(getComputedStyle(cols).overflowY).toBe('hidden');
    fixture.destroy();
  });
});
