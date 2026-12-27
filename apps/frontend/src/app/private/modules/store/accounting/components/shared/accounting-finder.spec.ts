import {
  buildAccountTree,
  collectParentIds,
  filterAccountTree,
  highlightParts,
  asSentence,
  mappingMatches,
  mappingPlanName,
  mappingProblemLabel,
  mappingRowState,
  mappingRowTone,
  mappingStatusLine,
  UNSAVED_MAPPING_LINE,
  readSessionFilters,
  suspenseNoticeText,
  suspenseDestinationText,
  followsLineText,
  writeSessionFilters,
} from './accounting-finder';
import { MAPPING_GROUP_DEFINITIONS, mappingGroupFor } from './mapping-groups';

/**
 * Buscador y filtros de Contabilidad (PUC y mapeos, tienda y organización):
 * reglas puras que usan las cuatro pantallas.
 */
const PUC = [
  { id: 1, code: '1', name: 'Activo', parent_id: null, nature: 'debit', is_active: true, accepts_entries: false },
  { id: 2, code: '11', name: 'Disponible', parent_id: 1, nature: 'debit', is_active: true, accepts_entries: false },
  { id: 3, code: '1105', name: 'Caja', parent_id: 2, nature: 'debit', is_active: true, accepts_entries: false },
  { id: 4, code: '110505', name: 'Caja general', parent_id: 3, nature: 'debit', is_active: true, accepts_entries: true, has_movements: true },
  { id: 5, code: '110510', name: 'Cajas menores', parent_id: 3, nature: 'debit', is_active: false, accepts_entries: true, has_movements: false },
  { id: 6, code: '4', name: 'Ingresos', parent_id: null, nature: 'credit', is_active: true, accepts_entries: false },
  { id: 7, code: '4135', name: 'Comercio al por mayor y menor', parent_id: 6, nature: 'credit', is_active: true, accepts_entries: false },
  { id: 8, code: '413505', name: 'Venta de mercancías', parent_id: 7, nature: 'credit', is_active: true, accepts_entries: true, has_movements: true },
];

describe('accounting-finder · árbol del PUC', () => {
  it('arma la jerarquía desde la lista plana, ordenada por código', () => {
    const tree = buildAccountTree([...PUC].reverse());
    expect(tree.map((n) => n.code)).toEqual(['1', '4']);
    expect(tree[0].children[0].children[0].children.map((n) => n.code)).toEqual(['110505', '110510']);
  });

  it('una cuenta cuyo padre no llegó en la lista queda como raíz', () => {
    const tree = buildAccountTree([{ id: 9, code: '2408', name: 'IVA', parent_id: 99 }]);
    expect(tree.map((n) => n.code)).toEqual(['2408']);
  });

  it('buscar por nombre deja la coincidencia y abre sus ancestros', () => {
    const result = filterAccountTree(buildAccountTree(PUC), { search: 'caja general' });
    expect(result.match_count).toBe(1);
    expect([...result.expand_ids].sort()).toEqual([1, 2, 3]);
    expect(result.nodes.map((n) => n.code)).toEqual(['1']);
    expect(result.nodes[0].children[0].children[0].children.map((n) => n.code)).toEqual(['110505']);
  });

  it('buscar por código y sin tildes («mercancias») también encuentra', () => {
    expect(filterAccountTree(buildAccountTree(PUC), { search: '4135' }).match_count).toBe(2);
    expect(filterAccountTree(buildAccountTree(PUC), { search: 'mercancias' }).match_count).toBe(1);
  });

  it('solo texto: una cuenta que coincide conserva su rama para explorarla', () => {
    const result = filterAccountTree(buildAccountTree(PUC), { search: 'disponible' });
    const disponible = result.nodes[0].children[0];
    expect(disponible.code).toBe('11');
    expect(disponible.children.map((n) => n.code)).toEqual(['1105']);
  });

  it('los filtros se combinan: clase 1 + inactivas + aceptan movimientos', () => {
    const result = filterAccountTree(buildAccountTree(PUC), {
      class_code: '1',
      status: 'inactive',
      accepts_entries: 'yes',
    });
    expect(result.match_count).toBe(1);
    const leaf = result.nodes[0].children[0].children[0].children;
    expect(leaf.map((n) => n.code)).toEqual(['110510']);
  });

  const CASES: Array<[Parameters<typeof filterAccountTree>[1], string[]]> = [
    [{ group_code: '41' }, ['4135', '413505']],
    [{ nature: 'credit' }, ['4', '4135', '413505']],
    [{ movements: 'with' }, ['110505', '413505']],
    [{ movements: 'without', accepts_entries: 'yes' }, ['110510']],
    [{ accepts_entries: 'no', class_code: '4' }, ['4', '4135']],
  ];
  for (const [criteria, expected] of CASES) {
    it(`filtro ${JSON.stringify(criteria)} → ${expected.join(', ')}`, () => {
      const result = filterAccountTree(buildAccountTree(PUC), criteria);
      const matched: string[] = [];
      const walk = (nodes: Array<{ code: string; children: any[] }>) =>
        nodes.forEach((n) => {
          if (expected.includes(n.code)) matched.push(n.code);
          walk(n.children);
        });
      walk(result.nodes);
      expect(result.match_count).toBe(expected.length);
      expect(matched.sort()).toEqual([...expected].sort());
    });
  }

  it('sin criterios devuelve el árbol completo y no abre nada', () => {
    const tree = buildAccountTree(PUC);
    const result = filterAccountTree(tree, {});
    expect(result.nodes).toBe(tree);
    expect(result.expand_ids.size).toBe(0);
    expect(result.match_count).toBe(PUC.length);
  });

  it('expandir todo abre cada cuenta con hijas', () => {
    expect([...collectParentIds(buildAccountTree(PUC))].sort()).toEqual([1, 2, 3, 6, 7]);
  });

  it('resalta la coincidencia sin importar tildes ni mayúsculas', () => {
    expect(highlightParts('Nómina por pagar', 'nomina')).toEqual([
      { text: 'Nómina', hit: true },
      { text: ' por pagar', hit: false },
    ]);
    expect(highlightParts('Caja', '')).toEqual([{ text: 'Caja', hit: false }]);
  });
});

describe('accounting-finder · mapeos', () => {
  it('estado de la fila: sin cuenta, inválida o correcta', () => {
    // r3 H10: a missing system code posts to the suspense account: red, not amber.
    expect(mappingRowState({ mapping_key: 'k', account_id: null, account_status: 'missing' })).toBe('invalid');
    expect(mappingRowTone({ mapping_key: 'k', account_id: null, account_status: 'missing' })).toBe('error');
    // A row without decision is «unassigned», never green.
    expect(mappingRowState({ mapping_key: 'k', account_id: null })).toBe('unassigned');
    expect(mappingRowState({ mapping_key: 'k', account_id: 3, account_status: 'inactive' })).toBe('invalid');
    expect(mappingRowState({ mapping_key: 'k', account_id: 3, account_status: 'not_postable' })).toBe('invalid');
    expect(mappingRowState({ mapping_key: 'k', account_id: 3, account_status: 'ok' })).toBe('ok');
    // A row with an account but without backend decision fails closed (neutral).
    expect(mappingRowState({ mapping_key: 'k', account_id: 3 })).toBe('unassigned');
  });

  const SUFFIX = 'Mientras no elijas una, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.';

  it('el motivo se explica en palabras y dice a dónde van los asientos', () => {
    const grouping = mappingProblemLabel({ mapping_key: 'k', account_id: 3, account_status: 'not_postable' })!;
    expect(grouping).toContain('cuenta de agrupación');
    expect(grouping).toContain('subcuenta auxiliar que acepte movimientos');
    // B12: the engine now posts it to the suspense account, it is not «no recibe asientos».
    expect(grouping).not.toContain('no recibe asientos');
    expect(grouping.endsWith(SUFFIX)).toBeTrue();
    expect(mappingProblemLabel({ mapping_key: 'k', account_id: 3, account_status: 'inactive' })).toBe(
      `La cuenta está inactiva. ${SUFFIX}`,
    );
    expect(mappingProblemLabel({ mapping_key: 'k', account_id: null })).toBe('Sin cuenta en el plan de cuentas');
  });

  /**
   * r1 H5 — Como contador, la fila roja dice la transitoria que el motor usa en
   * MI plan (la que resolvió el backend) o que el asiento queda pendiente.
   */
  it('r1 H5: la consecuencia usa la transitoria resuelta por el backend', () => {
    const row = { mapping_key: 'k', account_id: 3, account_status: 'not_postable' as const };
    expect(
      mappingProblemLabel({ ...row, suspense_account_code: '289580', suspense_account_name: 'Partidas por Clasificar' })!.endsWith(
        'Mientras no elijas una, los asientos de este concepto van a Partidas por Clasificar (289580).',
      ),
    ).toBeTrue();
    expect(
      mappingProblemLabel({ ...row, suspense_account_code: '289505', suspense_account_name: 'Partidas por clasificar' })!.endsWith(
        'van a Partidas por clasificar (289505).',
      ),
    ).toBeTrue();
    const none = mappingProblemLabel({ ...row, suspense_account_code: null })!;
    expect(none).toContain('quedan pendientes en Contabilidad');
    expect(none).not.toContain('289590');
    expect(mappingProblemLabel(row)!).not.toContain('289590');
  });

  it('meaning_mismatch: rojo, con el texto del motor y la consecuencia', () => {
    const mismatch = {
      mapping_key: 'payroll.approved.health_employer',
      account_code: '510568',
      account_id: 5,
      account_status: 'meaning_mismatch' as const,
      plan_account_name: 'Aportes ARP',
      reason_text: 'en tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto',
    };
    expect(mappingRowState(mismatch)).toBe('invalid');
    expect(mappingRowTone(mismatch)).toBe('error');
    expect(mappingStatusLine(mismatch)).toEqual({
      tone: 'error',
      text: `En tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto. ${SUFFIX}`,
    });
    // Without the account row (code null in the resolver) it is still invalid, not «unassigned».
    expect(mappingRowState({ ...mismatch, account_id: null })).toBe('invalid');
    expect(mappingRowTone({ mapping_key: 'k', account_id: 3, account_status: 'not_postable' })).toBe('error');
    expect(mappingRowTone({ mapping_key: 'k', account_id: null })).toBe('warning');
  });

  it('solo lectura: dice qué pasa sin pedir elegir; el texto editable no cambia', () => {
    const row = {
      mapping_key: 'payroll.approved.health_employer',
      account_code: '510568',
      account_id: 5,
      account_status: 'meaning_mismatch' as const,
      reason_text: 'en tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto',
    };
    expect(mappingStatusLine(row, undefined, { readOnly: true })).toEqual({
      tone: 'error',
      text: 'En tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto. Mientras no tenga una cuenta válida, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.',
    });
    expect(mappingStatusLine({ ...row, suspense_account_code: '289590', suspense_account_name: 'Partidas por Clasificar' }, undefined, { readOnly: true })?.text)
      .toContain('Mientras no tenga una cuenta válida, los asientos de este concepto van a Partidas por Clasificar (289590).');
    expect(mappingStatusLine({ ...row, suspense_account_code: null }, undefined, { readOnly: true })?.text)
      .toContain('mientras no tenga una cuenta válida, los asientos de este concepto quedan pendientes en Contabilidad.');
    // Default (editable) mode keeps the exact text.
    expect(mappingStatusLine(row)?.text).toBe(
      `En tu plan, 510568 es «Aportes ARP»: no corresponde a este concepto. ${SUFFIX}`,
    );
    expect(mappingStatusLine({ ...row, suspense_account_code: '289590', suspense_account_name: 'Partidas por Clasificar' })?.text)
      .toContain('Mientras no elijas una, los asientos de este concepto van a Partidas por Clasificar (289590).');
  });

  // r8 H7 — the backend sends `meaningMismatchText` as a lower-case clause
  // without a final stop (exact output of the backend for a grouping code).
  it('r8 H7: el motivo real del backend se muestra como frase antes de la consecuencia', () => {
    const backend = 'la cuenta 5195 es de agrupación (no recibe movimientos); se necesita una subcuenta auxiliar';
    const text = mappingProblemLabel({
      mapping_key: 'expense.approved.expense',
      account_code: '5195',
      account_id: 9,
      account_status: 'not_postable',
      reason_text: backend,
    })!;
    expect(text.startsWith('La cuenta 5195 es de agrupación')).toBe(true);
    expect(text).toContain('subcuenta auxiliar. ');
    expect(text).not.toMatch(/auxiliar [A-ZÁÉÍÓÚ]/);
    expect(asSentence('ya termina.')).toBe('Ya termina.');
  });

  it('r5 H7: cuenta elegida en pantalla y sin guardar → «Cambio sin guardar», no el veredicto viejo', () => {
    const red = { mapping_key: 'k', account_code: '5195', account_id: 9, account_status: 'not_postable' as const };
    expect(mappingStatusLine(red, 12)).toEqual(UNSAVED_MAPPING_LINE);
    expect(UNSAVED_MAPPING_LINE.text).toBe('Cambio sin guardar: se aplicará al guardar');
    // r9 H8: marked pending so every screen draws the clock, never «resolved».
    expect(mappingStatusLine(red, 12)?.pending).toBeTrue();
    expect(mappingStatusLine(red)?.pending).toBeUndefined();
    // Same account as saved, or nothing picked: the server's line stays.
    expect(mappingStatusLine(red, 9)).toEqual(mappingStatusLine(red));
    expect(mappingStatusLine(red, null)?.tone).toBe('error');
  });

  it('ok: «Cuenta del sistema» o «Elegida por ti» según el origen', () => {
    const ok = { mapping_key: 'k', account_code: '110505', account_id: 3, account_status: 'ok' as const };
    expect(mappingRowTone(ok)).toBeNull();
    expect(mappingStatusLine({ ...ok, origin: 'system' })).toEqual({ tone: 'success', text: 'Cuenta del sistema' });
    expect(mappingStatusLine({ ...ok, origin: 'user' })).toEqual({ tone: 'success', text: 'Elegida por ti' });
  });

  it('equivalent: azul, usable, con la cuenta que usa el motor', () => {
    const equivalent = {
      mapping_key: 'k',
      account_code: '510569',
      account_id: 9,
      account_status: 'equivalent' as const,
      effective_account_code: '510570',
      effective_account_name: 'Aportes a EPS',
    };
    expect(mappingRowState(equivalent)).toBe('ok');
    expect(mappingRowTone(equivalent)).toBeNull();
    expect(mappingStatusLine(equivalent)).toEqual({
      tone: 'info',
      text: 'Usamos 510570 «Aportes a EPS», equivalente a la cuenta del sistema',
    });
  });

  /**
   * r3 H1 — Como contador con un plan importado sin 510569, la fila cuyo código
   * del sistema falta pero que el motor contabiliza en una equivalente única
   * sale azul y usable, nunca «Sin cuenta en el plan de cuentas».
   */
  it('r3 H1: equivalente cuyo código del sistema falta en el plan', () => {
    const equivalent = {
      mapping_key: 'k',
      account_code: '510569',
      account_id: undefined,
      account_status: 'equivalent' as const,
      effective_account_code: '510570',
      effective_account_name: 'Aportes a EPS',
    };
    expect(mappingRowState(equivalent)).toBe('ok');
    expect(mappingRowTone(equivalent)).toBeNull();
    expect(mappingProblemLabel(equivalent)).toBeNull();
    expect(mappingStatusLine(equivalent)).toEqual({
      tone: 'info',
      text: 'Usamos 510570 «Aportes a EPS», equivalente a la cuenta del sistema',
    });
    expect(mappingMatches(equivalent, { state: 'unassigned' }, { concept: '', group_label: '', group_key: '' })).toBeFalse();
    expect(suspenseNoticeText([equivalent])).toBeNull();
  });

  it('r3 H1: missing sin cuenta dice que no existe y a dónde van los asientos', () => {
    const missing = { mapping_key: 'k', account_code: '510569', account_id: undefined, account_status: 'missing' as const };
    expect(mappingProblemLabel(missing)).toBe(`La cuenta no existe en el plan de cuentas. ${SUFFIX}`);
    expect(mappingStatusLine(missing)?.tone).toBe('error');
  });

  const row = { mapping_key: 'invoice.validated.revenue', account_code: '413505', account_id: 8, description: 'Venta de mercancías', account_status: 'ok' as const };
  const texts = { concept: 'Factura validada · Ingresos', group_label: 'Facturación', group_key: 'invoicing' };

  it('busca por concepto, flujo, código o nombre de la cuenta', () => {
    for (const search of ['factura validada', 'facturacion', '4135', 'mercancias']) {
      expect(mappingMatches(row, { search }, texts)).withContext(search).toBeTrue();
    }
    expect(mappingMatches(row, { search: 'nómina' }, texts)).toBeFalse();
  });

  it('r15 H8: busca por lo que muestra la fila y filtra la clase por el código mostrado', () => {
    const eq = {
      mapping_key: 'k',
      account_code: '510569',
      account_status: 'equivalent' as const,
      effective_account_code: '237006',
      effective_account_name: 'Aportes a EPS',
      plan_account_name: 'Salud por pagar',
    };
    for (const search of ['237006', 'aportes a eps', 'salud por pagar']) {
      expect(mappingMatches(eq, { search }, texts)).withContext(search).toBeTrue();
    }
    expect(mappingMatches(eq, { class_code: '2' }, texts)).toBeTrue();
    expect(mappingMatches(eq, { class_code: '5' }, texts)).toBeFalse();
  });

  it('combina flujo, estado y clase PUC', () => {
    expect(mappingMatches(row, { group: 'invoicing', state: 'ok', class_code: '4' }, texts)).toBeTrue();
    expect(mappingMatches(row, { group: 'payroll' }, texts)).toBeFalse();
    expect(mappingMatches(row, { state: 'invalid' }, texts)).toBeFalse();
    expect(mappingMatches(row, { class_code: '1' }, texts)).toBeFalse();
  });

  it('cada concepto real cae en su flujo (también IVA y carga inicial)', () => {
    expect(mappingGroupFor('vat.declaration.settled.vat_payable')?.label).toBe('Liquidación de IVA');
    expect(mappingGroupFor('inventory.initial_load.equity')?.key).toBe('inventory');
    expect(mappingGroupFor('withholding.late_absorbed.expense')?.key).toBe('withholding');
    expect(mappingGroupFor('opening_balance.equity')?.label).toBe('Saldos y cartera de apertura');
    expect(mappingGroupFor('order_item.prepared_waste.shrinkage.extra')).toBeNull();
    expect(new Set(MAPPING_GROUP_DEFINITIONS.map((d) => d.key)).size).toBe(MAPPING_GROUP_DEFINITIONS.length);
  });
});

describe('accounting-finder · memoria de la sesión', () => {
  afterEach(() => sessionStorage.removeItem('vendix:accounting-finder:test'));

  it('guarda y recupera los filtros de la pantalla', () => {
    writeSessionFilters('test', { search: 'caja', class_code: '1' });
    expect(readSessionFilters('test', {})).toEqual({ search: 'caja', class_code: '1' });
  });

  it('sin nada guardado o con basura devuelve el valor por defecto', () => {
    expect(readSessionFilters('test', { search: '' })).toEqual({ search: '' });
    sessionStorage.setItem('vendix:accounting-finder:test', '{no-json');
    expect(readSessionFilters('test', { search: '' })).toEqual({ search: '' });
  });
});

/**
 * r2 H6 — Como contador, quiero que el aviso de una línea de Contabilidad diga
 * lo que de verdad pasa con mis asientos: si van a Partidas por Clasificar o
 * si quedan pendientes porque mi plan no tiene dónde crearla, y que no aparezca
 * cuando todavía no tengo plan de cuentas (eso lo dice el aviso de
 * configuración).
 */
describe('suspenseNoticeText (r2 H6)', () => {
  const ok = { mapping_key: 'a', account_id: 1, account_status: 'ok' as const };
  const blocked = (suspense: string | null | undefined, key = 'b') => ({
    mapping_key: key,
    account_status: 'missing' as const,
    ...(suspense !== undefined && { suspense_account_code: suspense }),
    ...(suspense && { suspense_account_name: 'Partidas por Clasificar' }),
  });

  it('con la transitoria disponible cuenta los conceptos que la usan', () => {
    expect(suspenseNoticeText([ok, blocked('289590')])).toBe(
      '1 concepto usa Partidas por Clasificar: elige su cuenta en Mapeos',
    );
    expect(suspenseNoticeText([ok, blocked('289590'), blocked('289590', 'c')])).toBe(
      '2 conceptos usan Partidas por Clasificar: elige sus cuentas en Mapeos',
    );
  });

  it('sin dónde crear la transitoria dice que los asientos quedan pendientes', () => {
    expect(suspenseNoticeText([ok, blocked(null), blocked(null, 'c')])).toBe(
      '2 conceptos sin cuenta válida dejan sus asientos pendientes: elige sus cuentas en Mapeos',
    );
  });

  it('r15 H10: un plan de otra numeración con todas las filas missing muestra el aviso', () => {
    const text = suspenseNoticeText([blocked(null), blocked(null, 'c')]);
    expect(text).toContain('2 conceptos');
  });

  it('sin bloqueos no hay aviso', () => {
    expect(suspenseNoticeText([ok])).toBeNull();
    expect(suspenseNoticeText([])).toBeNull();
  });
});


/**
 * r3 H10.5 — Como comercio en el asistente, el aviso dice a dónde van los
 * asientos de un concepto sin cuenta usable en MI plan: la transitoria que
 * resolvió el backend o, si no hay dónde crearla, que quedan pendientes.
 */
describe('suspenseDestinationText (r3 H10.5)', () => {
  it('usa la transitoria resuelta, o dice que quedan pendientes si no hay', () => {
    expect(
      suspenseDestinationText([
        { mapping_key: 'a', account_status: 'ok' },
        { mapping_key: 'b', account_status: 'missing', suspense_account_code: '289590', suspense_account_name: 'Partidas por Clasificar' },
      ]),
    ).toBe('van a Partidas por Clasificar (289590)');
    const none = suspenseDestinationText([{ mapping_key: 'b', account_status: 'missing', suspense_account_code: null }]);
    expect(none).toContain('quedan pendientes en Contabilidad');
    expect(suspenseDestinationText([{ mapping_key: 'a', account_status: 'ok' }])).toBe(
      'van a la cuenta transitoria Partidas por Clasificar de tu plan',
    );
  });
});

describe('followsLineText (r13 H2: CxC/CxP con una sola cuenta)', () => {
  it('null en una llave que no sigue a otra', () => {
    expect(followsLineText({ follows_key: null })).toBeNull();
  });

  it('nota de solo lectura con el nombre de la llave canónica', () => {
    expect(
      followsLineText({
        follows_key: 'payment.received.accounts_receivable',
        follows_label: 'Pago recibido · Cuentas por Cobrar',
      }),
    ).toBe('Usa la misma cuenta que «Pago recibido · Cuentas por Cobrar»; cámbiala allí.');
  });

  it('si el comercio tenía otra cuenta en esa llave, muestra el aviso del backend', () => {
    const notice =
      'Tenías otra cuenta aquí (130510); las cuentas por cobrar se crean y se cobran con la cuenta de «Pago recibido · Cuentas por Cobrar», cámbiala allí.';
    expect(
      followsLineText({
        follows_key: 'payment.received.accounts_receivable',
        follows_label: 'Pago recibido · Cuentas por Cobrar',
        follows_notice: notice,
      }),
    ).toBe(notice);
  });
});

/**
 * r14 H12/H8/H7/H4 — Como comercio, las cifras del aviso y de los filtros son
 * las mismas en todas las pantallas (sin contar las llaves que siguen a su
 * canónica), el aviso no me pide elegir donde solo puedo consultar, y la fila
 * equivalente no aparece como «cambio sin guardar».
 */
describe('accounting-finder r14', () => {
  const blocked = (key: string, extra: Record<string, unknown> = {}) => ({
    mapping_key: key,
    account_id: 1,
    account_status: 'missing' as const,
    suspense_account_code: '289590',
    suspense_account_name: 'Partidas por Clasificar',
    ...extra,
  });

  it('H12: el aviso no cuenta las llaves que siguen a la canónica', () => {
    const rows = [blocked('a'), blocked('b', { follows_key: 'a' }), blocked('c', { follows_key: 'a' })];
    expect(suspenseNoticeText(rows)).toBe('1 concepto usa Partidas por Clasificar: elige su cuenta en Mapeos');
  });

  it('H12: si solo bloquean seguidoras no hay aviso', () => {
    expect(suspenseNoticeText([{ mapping_key: 'a', account_id: 1, account_status: 'ok' }, blocked('b', { follows_key: 'a' })])).toBeNull();
  });

  it('H12: el filtro de estado «inválidas» deja fuera a las seguidoras (igual que el conteo)', () => {
    const texts = { concept: 'x', group_label: 'g', group_key: 'g' };
    expect(mappingMatches(blocked('a'), { state: 'invalid' }, texts)).toBeTrue();
    expect(mappingMatches(blocked('b', { follows_key: 'a' }), { state: 'invalid' }, texts)).toBeFalse();
    expect(mappingMatches(blocked('b', { follows_key: 'a' }), {}, texts)).toBeTrue();
  });

  it('H8: en solo lectura el aviso no pide elegir en Mapeos sino cambiarlo en el asistente de la organización', () => {
    const one = suspenseNoticeText([blocked('a')], { readOnly: true });
    expect(one).toBe('1 concepto usa Partidas por Clasificar: se cambia en el asistente fiscal de la organización');
    const two = suspenseNoticeText([blocked('a'), blocked('b')], { readOnly: true });
    expect(two).toBe('2 conceptos usan Partidas por Clasificar: se cambian en el asistente fiscal de la organización');
    const pending = suspenseNoticeText([blocked('a', { suspense_account_code: null })], { readOnly: true });
    expect(pending).toBe('1 concepto sin cuenta válida deja sus asientos pendientes: se cambia en el asistente fiscal de la organización');
  });

  it('H4: una fila equivalente con su cuenta efectiva elegida no es «cambio sin guardar»', () => {
    const row = {
      mapping_key: 'k',
      account_id: 2,
      account_status: 'equivalent' as const,
      effective_account_id: 9,
      effective_account_code: '237006',
      effective_account_name: 'Aportes a EPS',
    };
    expect(mappingStatusLine(row, 9)?.text).toContain('Usamos 237006');
    expect(mappingStatusLine(row, 5)?.text).toBe('Cambio sin guardar: se aplicará al guardar');
  });

  it('H7: el nombre mostrado es el del plan cuando la cuenta existe', () => {
    expect(mappingPlanName({ plan_account_name: 'Embargos', description: 'Nombre Vendix' })).toBe('Embargos');
    expect(mappingPlanName({ plan_account_name: null, description: 'Nombre Vendix' })).toBe('Nombre Vendix');
    expect(mappingPlanName({})).toBe('');
  });
});
