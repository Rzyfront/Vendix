import { floorIdentityOf, floorLabelOf } from './floor-map-label.util';

describe('floor-map-label.util (T98)', () => {
  const read = (name: string) => {
    const { text, name: full } = floorLabelOf(name);
    return [text, full];
  };

  it('«Mesa 12» es el 12; si el nombre dice algo más, también va completo', () => {
    expect(read('Mesa 12')).toEqual(['12', null]);
    expect(read('Mesa 112')).toEqual(['112', null]);
    expect(read('Terraza 4')).toEqual(['4', 'Terraza 4']);
    expect(read('PW-Mesa 2')).toEqual(['2', 'PW-Mesa 2']);
    expect(read('test1')).toEqual(['1', 'test1']);
    for (const name of ['12', ' mesa  12 ', 'MESA 12', 'Mesa #12', 'Mesa N° 12', 'Mesa No. 12', 'Mesa-12', 'mesa12']) {
      expect(read(name)).withContext(name).toEqual(['12', null]);
    }
    expect(read('Mesanine 4')).toEqual(['4', 'Mesanine 4']);
  });

  it('sin número va el nombre si cabe; si no, sus iniciales y el nombre completo', () => {
    expect(read('Barra')).toEqual(['Barra', null]);
    expect(read('VIP')).toEqual(['VIP', null]);
    expect(read('Mesa 12B')).toEqual(['12B', null]);
    expect(read('Terraza')).toEqual(['T', 'Terraza']);
    expect(read('Terraza cubierta piso dos')).toEqual(['TCP', 'Terraza cubierta piso dos']);
    expect(read('Sala de la Ñapa')).toEqual(['SÑ', 'Sala de la Ñapa']);
    expect(read('Mesa Norte del patio')).toEqual(['NP', 'Mesa Norte del patio']);
    expect(read('Mesa')).toEqual(['Mesa', null]);
  });

  it('un número larguísimo no se lee en la franja: el nombre también va aparte', () => {
    expect(read('Mesa 30012345678')).toEqual(['30012345678', 'Mesa 30012345678']);
  });

  it('«Mesa 4», «mesa 4» y «4» son el mismo nombre; «Terraza 4», otro', () => {
    expect(new Set(['Mesa 4', 'mesa 4', '4'].map(floorIdentityOf)).size).toBe(1);
    expect(floorIdentityOf('Terraza 4')).toBe('Terraza 4');
  });
});
