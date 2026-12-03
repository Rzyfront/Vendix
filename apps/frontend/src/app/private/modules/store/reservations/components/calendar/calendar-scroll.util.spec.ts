import { CalendarGridAutoScroll, findVerticalScroller } from './calendar-scroll.util';

describe('calendar-scroll.util (QUI-977 criterio 4)', () => {
  let page: HTMLDivElement;
  let scroller: HTMLDivElement;
  let host: HTMLDivElement;
  let header: HTMLDivElement;
  let body: HTMLDivElement;

  /**
   * page (300px, overflow auto, como `<main>`) > .calendar-content (200px,
   * overflow auto) > host > [header 40px sticky, body].
   */
  function buildGrid(bodyHeight = 1000, contentHeight = '200px'): void {
    page = document.createElement('div');
    page.style.cssText = 'height:300px;overflow:auto;';
    scroller = document.createElement('div');
    scroller.className = 'calendar-content';
    scroller.style.cssText = `height:${contentHeight};overflow:auto;`;
    host = document.createElement('div');
    header = document.createElement('div');
    header.className = 'grid-header';
    header.style.cssText = 'height:40px;position:sticky;top:0;background:#fff;';
    body = document.createElement('div');
    body.className = 'grid-body';
    body.style.cssText = `height:${bodyHeight}px;position:relative;`;
    host.append(header, body);
    scroller.append(host);
    page.append(scroller);
    document.body.append(page);
  }

  afterEach(() => page?.remove());

  it('usa el contenedor .calendar-content cuando desborda en vertical', () => {
    buildGrid();
    expect(findVerticalScroller(host)).toBe(scroller);
  });

  it('sin scroll vertical (todo el rango cabe) no hace nada', () => {
    buildGrid(100);
    expect(findVerticalScroller(host)).toBeNull();
    new CalendarGridAutoScroll().apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(0);
  });

  it('si .calendar-content no desborda nunca desplaza la página (main)', () => {
    // El contenedor crece con la grilla: quien desborda es la página.
    buildGrid(1000, 'auto');
    expect(page.scrollHeight).toBeGreaterThan(page.clientHeight);
    expect(findVerticalScroller(host)).toBeNull();
    new CalendarGridAutoScroll().apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(page.scrollTop).toBe(0);
  });

  it('el host de la vista no le roba el scroll a .calendar-content', () => {
    buildGrid();
    // Host con overflow propio y algo absoluto que sobresale del cuerpo.
    host.style.overflowX = 'auto';
    const stack = document.createElement('div');
    stack.style.cssText = 'position:absolute;top:990px;height:60px;width:10px;';
    body.append(stack);
    expect(host.scrollHeight).toBeGreaterThan(host.clientHeight);
    expect(findVerticalScroller(host)).toBe(scroller);
    new CalendarGridAutoScroll().apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    expect(host.scrollTop).toBe(0);
    expect(scroller.scrollTop).toBe(300);
  });

  it('ubica la hora objetivo justo debajo del encabezado fijo, que sigue visible', () => {
    buildGrid();
    new CalendarGridAutoScroll().apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    // bodyTop 40 + 0.3 * 1000 - header 40 = 300
    expect(scroller.scrollTop).toBe(300);
    const scrollerTop = scroller.getBoundingClientRect().top;
    expect(header.getBoundingClientRect().top).toBeCloseTo(scrollerTop, 0);
    const targetRowTop = body.getBoundingClientRect().top + 0.3 * body.offsetHeight;
    expect(targetRowTop).toBeCloseTo(header.getBoundingClientRect().bottom, 0);
  });

  it('no pelea con el scroll del usuario dentro del mismo periodo', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    scroller.scrollTop = 50; // el usuario se desplaza
    auto.apply(host, 'w1', 0.6, '.grid-body', '.grid-header'); // p.ej. llegan citas
    expect(scroller.scrollTop).toBe(50);
  });

  it('reubica si el rango cambia y el usuario no se ha movido', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    auto.apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(500);
  });

  it('si la grilla se encoge, el recorte del navegador no cuenta como scroll del usuario', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(500);
    // Menos filas (p.ej. filtro a un servicio de 60 min): el máximo baja a 240.
    body.style.height = '400px';
    expect(scroller.scrollTop).toBe(240);
    auto.apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(200);
  });

  it('si el anclaje de scroll ya dejó la fila en su sitio, sigue reubicando después', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    // Entran filas arriba (+200px) y el navegador conserva la fila visible:
    // la misma hora pasa a la fracción 700/1200.
    body.style.height = '1200px';
    scroller.scrollTop = 700;
    auto.apply(host, 'w1', 700 / 1200, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(700);
    // Luego cambia el objetivo y el usuario sigue sin moverse: reubica.
    auto.apply(host, 'w1', 0.25, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(300);
  });

  it('al cambiar de semana o día vuelve a ubicarse aunque el usuario se haya movido', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    scroller.scrollTop = 50;
    auto.apply(host, 'w2', 0.2, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(200);
  });
});
