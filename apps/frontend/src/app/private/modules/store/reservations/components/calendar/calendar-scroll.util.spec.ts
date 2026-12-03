import { CalendarGridAutoScroll, findVerticalScroller } from './calendar-scroll.util';

describe('calendar-scroll.util (QUI-977 criterio 4)', () => {
  let scroller: HTMLDivElement;
  let host: HTMLDivElement;
  let body: HTMLDivElement;

  /** scroller (200px, overflow auto) > host > [header 40px sticky, body 1000px]. */
  function buildGrid(bodyHeight = 1000): void {
    scroller = document.createElement('div');
    scroller.style.cssText = 'height:200px;overflow:auto;';
    host = document.createElement('div');
    const header = document.createElement('div');
    header.className = 'grid-header';
    header.style.cssText = 'height:40px;position:sticky;top:0;';
    body = document.createElement('div');
    body.className = 'grid-body';
    body.style.cssText = `height:${bodyHeight}px;`;
    host.append(header, body);
    scroller.append(host);
    document.body.append(scroller);
  }

  afterEach(() => scroller?.remove());

  it('encuentra el contenedor que realmente hace scroll vertical', () => {
    buildGrid();
    expect(findVerticalScroller(host)).toBe(scroller);
  });

  it('sin scroll vertical (todo el rango cabe) no hace nada', () => {
    buildGrid(100);
    expect(findVerticalScroller(host)).toBeNull();
    new CalendarGridAutoScroll().apply(host, 'w1', 0.5, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(0);
  });

  it('ubica la hora objetivo justo debajo del encabezado fijo', () => {
    buildGrid();
    new CalendarGridAutoScroll().apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    // bodyTop 40 + 0.3 * 1000 - header 40 = 300
    expect(scroller.scrollTop).toBe(300);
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

  it('al cambiar de semana o día vuelve a ubicarse aunque el usuario se haya movido', () => {
    buildGrid();
    const auto = new CalendarGridAutoScroll();
    auto.apply(host, 'w1', 0.3, '.grid-body', '.grid-header');
    scroller.scrollTop = 50;
    auto.apply(host, 'w2', 0.2, '.grid-body', '.grid-header');
    expect(scroller.scrollTop).toBe(200);
  });
});
