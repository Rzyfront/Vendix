import { ErrorCodes } from '../../../../../common/errors';
import {
  MONTHLY_ROWS,
  monthlyStatementPages,
  SYNTHETIC_ACCOUNT,
  SYNTHETIC_ROWS,
  syntheticPdf,
  syntheticWorkbook,
  syntheticZip,
  walletStatementPages,
} from '../../../../../testing/bank-statement.fixture';
import { CsvStatementParser } from './csv-statement.parser';
import { Mt940StatementParser } from './mt940-statement.parser';
import { OfxStatementParser } from './ofx-statement.parser';
import { compareAccountNumbers, findBank, findBankInBody } from './statement-bank.util';
import { parseStatementDate } from './statement-date.util';
import { StatementParserFactory } from './statement-parser.factory';
import {
  StatementNotRecognizedError,
  StatementReaderService,
} from './statement-reader.service';
import {
  decimalSeparator,
  findAccountNumbers,
  findPeriod,
} from './statement-table.util';

/** QUI-1330 · T6 — extractos sintéticos, con datos inventados. */
describe('Lector de extractos', () => {
  const reader = new StatementReaderService(
    new StatementParserFactory(
      new CsvStatementParser(),
      new OfxStatementParser(),
      new Mt940StatementParser(),
    ),
  );
  const read = async (
    buffer: Buffer,
    filename: string,
    options: Parameters<StatementReaderService['read']>[1] = {},
  ) => reader.read(await reader.open(buffer, filename), options);
  const day = (date: Date) =>
    [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');
  const summary = (reading: Awaited<ReturnType<typeof read>>) =>
    reading.result.transactions.map((tx) => [
      day(tx.date),
      tx.type === 'debit' ? -tx.amount : tx.amount,
    ]);
  const EXPECTED = [
    ['2026-11-3', 500],
    ['2026-11-10', -300],
    ['2026-11-28', 20000],
  ];
  const message = (text: string | RegExp) => ({
    message: expect.stringMatching(text),
  });

  describe('PDF', () => {
    it('lee movimientos, saldos, cuenta, banco y periodo', async () => {
      const reading = await read(
        await syntheticPdf(walletStatementPages()),
        'extracto.pdf',
      );
      expect(summary(reading)).toEqual(EXPECTED);
      expect(reading.result).toMatchObject({
        opening_balance: 1000,
        closing_balance: 21200,
        account_number: SYNTHETIC_ACCOUNT,
        errors: [],
      });
      expect(reading.bank).toMatchObject({ code: 'nequi', tested: true });
      expect(reading.period_source).toBe('header');
      expect([day(reading.period.start), day(reading.period.end)]).toEqual([
        '2026-11-1',
        '2026-11-30',
      ]);
      expect(reading.break_at).toBeUndefined();
      // El segundo renglón es de ese movimiento; el pie de página, de ninguno.
      expect(
        reading.result.transactions.map((tx) => tx.description),
      ).toEqual([
        'De PERSONA INVENTADA',
        'Pago en COMERCIO DE PRUEBA: SEDE FICTICIA',
        'Recarga de ejemplo',
      ]);
    });

    it('con clave: la pide, avisa si no abre y lee con la correcta', async () => {
      const pdf = await syntheticPdf(walletStatementPages(), 'clave-de-prueba');
      await expect(read(pdf, 'e.pdf')).rejects.toMatchObject({
        errorCode: ErrorCodes.BANK_STATEMENT_PASSWORD_REQUIRED.code,
      });
      await expect(
        read(pdf, 'e.pdf', { password: 'otra' }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.BANK_STATEMENT_PASSWORD_INCORRECT.code,
      });
      expect(
        summary(await read(pdf, 'e.pdf', { password: 'clave-de-prueba' })),
      ).toEqual(EXPECTED);
    });

    it('sin resumen, los saldos salen del saldo de cada movimiento', async () => {
      const reading = await read(
        await syntheticPdf(
          walletStatementPages(SYNTHETIC_ROWS, { summary: false }),
        ),
        'e.pdf',
      );
      expect(reading.result).toMatchObject({
        opening_balance: 1000,
        closing_balance: 21200,
      });
    });

    it('si falta un movimiento, dice en qué día se rompe el saldo', async () => {
      const [first, , last] = SYNTHETIC_ROWS;
      const reading = await read(
        await syntheticPdf(walletStatementPages([first, last])),
        'e.pdf',
      );
      expect(reading.break_at && day(reading.break_at)).toBe('2026-11-28');
    });

    it('sin tabla que reconocer, entrega el texto para la IA', async () => {
      const pdf = await syntheticPdf([
        [{ text: 'Documento sintético sin tabla', x: 50, y: 50 }],
      ]);
      const error = await read(pdf, 'e.pdf').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StatementNotRecognizedError);
      expect((error as StatementNotRecognizedError).pages).toEqual([
        'Documento sintético sin tabla',
      ]);
    });

    it('una foto (sin texto) no se reconoce y llega sin texto', async () => {
      const error = await read(await syntheticPdf([[]]), 'e.pdf').catch(
        (e: unknown) => e,
      );
      expect((error as StatementNotRecognizedError).pages).toEqual(['']);
    });

    it('un archivo que no es PDF se rechaza', async () => {
      await expect(
        read(Buffer.from('hola'), 'e.pdf'),
      ).rejects.toMatchObject(message('no es un PDF'));
    });
  });

  describe('Excel', () => {
    const table = [
      ['EXTRACTO SINTÉTICO'],
      ['Cuenta', '****0001'],
      [],
      ['Fecha', 'Concepto', 'Débito', 'Crédito', 'Saldo'],
      ['03/11/2026', 'Ingreso', null, 500, 1500],
      ['10/11/2026', 'Compra', 300, null, 1200],
      ['28/11/2026', 'Recarga', 0, 20000, 21200],
      ['TOTAL', null, 300, 20500],
    ];

    it.each(['xlsx', 'xls'] as const)(
      '.%s con encabezado, débito y crédito aparte y total al pie',
      async (type) => {
        const reading = await read(
          syntheticWorkbook(table, type),
          `extracto.${type}`,
        );
        expect(summary(reading)).toEqual(EXPECTED);
        expect(reading.result).toMatchObject({
          opening_balance: 1000,
          closing_balance: 21200,
          errors: [],
        });
      },
    );

    it('una fecha de Excel con formato corto conserva su año', async () => {
      const cell = (iso: string) => new Date(`${iso}T12:00:00`);
      const reading = await read(
        syntheticWorkbook([
          ['Fecha', 'Concepto', 'Valor', 'Saldo'],
          [cell('2026-11-03'), 'Ingreso', 500, 1500],
          [cell('2026-11-10'), 'Compra', -300, 1200],
        ]),
        'e.xlsx',
      );
      expect(summary(reading)).toEqual(EXPECTED.slice(0, 2));
    });

    it('un .xls que por dentro es HTML', async () => {
      const html = `<html><table><tr><td>Fecha</td><td>Concepto</td><td>Valor</td></tr>
        <tr><td>03/11/2026</td><td>Ingreso</td><td>1.500,50</td></tr>
        <tr><td>10/11/2026</td><td>Compra</td><td>-300,00</td></tr></table></html>`;
      expect(summary(await read(Buffer.from(html), 'e.xls'))).toEqual([
        ['2026-11-3', 1500.5],
        ['2026-11-10', -300],
      ]);
    });

    it('movimientos en dos hojas: pide dejar una', async () => {
      const book = syntheticWorkbook(table, 'xlsx', [table]);
      await expect(read(book, 'e.xlsx')).rejects.toMatchObject(
        message('varias hojas'),
      );
    });

    it('del más nuevo al más viejo también cuadra', async () => {
      const [title, account, blank, header, ...rows] = table.slice(0, 7);
      const reading = await read(
        syntheticWorkbook([title, account, blank, header, ...rows.reverse()]),
        'e.xlsx',
      );
      expect(reading.result).toMatchObject({
        opening_balance: 1000,
        closing_balance: 21200,
      });
      expect(reading.break_at).toBeUndefined();
    });

    it('sin signos: el saldo dice qué salió; si no puede, no adivina', async () => {
      const rows = (first: unknown[][]) =>
        syntheticWorkbook([
          ...first,
          ['Fecha', 'Concepto', 'Valor', 'Saldo'],
          ['03/11/2026', 'Ingreso', 500, 1500],
          ['10/11/2026', 'Compra', 300, 1200],
        ]);
      expect(
        summary(await read(rows([['Saldo anterior', 1000]]), 'e.xlsx')),
      ).toEqual(EXPECTED.slice(0, 2));
      await expect(read(rows([]), 'e.xlsx')).rejects.toThrow(
        'cuáles movimientos salieron',
      );
    });
  });

  describe('extracto mensual con día y mes, signo aparte y título centrado', () => {
    const monthly = async (
      ...args: Parameters<typeof monthlyStatementPages>
    ) => read(await syntheticPdf(monthlyStatementPages(...args)), 'e.pdf');

    it('toma el año del mes impreso, el signo y la descripción', async () => {
      const reading = await monthly();
      expect(reading.result.errors).toEqual([]);
      expect(summary(reading)).toEqual(EXPECTED);
      expect(
        reading.result.transactions.map((tx) => [tx.reference, tx.description]),
      ).toEqual(MONTHLY_ROWS.map((row) => [row.doc, row.description]));
      expect(reading.result).toMatchObject({
        opening_balance: 1000,
        closing_balance: 21200,
        account_number: SYNTHETIC_ACCOUNT,
      });
      expect(reading.bank?.code).toBe('davivienda');
      expect(reading.period_source).toBe('header');
    });

    it('todas las salidas con «-» aparte siguen siendo salidas', async () => {
      const rows = MONTHLY_ROWS.map((row) => ({ ...row, sign: '-' }));
      expect(
        (await monthly(rows)).result.transactions.map((tx) => tx.type),
      ).toEqual(['debit', 'debit', 'debit']);
    });

    it('de diciembre a enero, cada mes toma su año', async () => {
      const [first, second, third] = MONTHLY_ROWS;
      const reading = await monthly(
        [
          { ...first, day: '20', month: '12' },
          { ...second, day: '02', month: '01' },
          { ...third, day: '10', month: '01' },
        ],
        { title: 'DESDE: 2026/12/15 HASTA: 2027/01/14' },
      );
      expect(summary(reading).map(([date]) => date)).toEqual([
        '2026-12-20',
        '2027-1-2',
        '2027-1-10',
      ]);
    });

    it.each([
      ['INFORME DE MOVIMIENTOS', 'año con cuatro cifras'],
      ['Extracto generado en noviembre de 2026', 'año con cuatro cifras'],
      ['INFORME DEL MES: DICIEMBRE /2026', 'no cae en el periodo'],
    ])('«%s» no alcanza para poner el año', async (title, why) => {
      await expect(monthly(MONTHLY_ROWS, { title })).rejects.toMatchObject(
        message(why),
      );
    });

    it('una cédula con puntos no cambia los decimales', async () => {
      expect(
        summary(await monthly(MONTHLY_ROWS, { extra: 'Titular 1.000.000.001' })),
      ).toEqual(EXPECTED);
      const reading = await read(
        syntheticWorkbook([
          ['Titular', '1.000.000.001'],
          ['Fecha', 'Concepto', 'Valor'],
          ['10/11/2026', 'Compra', '-20,000.00'],
        ]),
        'e.xlsx',
      );
      expect(summary(reading)).toEqual([['2026-11-10', -20000]]);
    });
  });

  describe('valores iguales y sin signo', () => {
    const equal = (dates: string[], balances: number[], first: unknown[][] = []) =>
      read(
        syntheticWorkbook([
          ...first,
          ['Fecha', 'Concepto', 'Valor', 'Saldo'],
          ...dates.map((date, i) => [date, `Cuota ${i}`, 15000, balances[i]]),
        ]),
        'e.xlsx',
      );
    const days = ['03/11/2026', '04/11/2026', '05/11/2026'];
    const same_day = ['03/11/2026', '03/11/2026', '03/11/2026'];

    it('las fechas dicen el orden: tres retiros no entran como ingresos', async () => {
      await expect(equal(days, [85000, 70000, 55000])).rejects.toThrow(
        'cuáles movimientos salieron',
      );
      const reading = await equal(days, [85000, 70000, 55000], [
        ['Saldo anterior', 100000],
      ]);
      expect(summary(reading).map(([, value]) => value)).toEqual([
        -15000, -15000, -15000,
      ]);
    });

    it.each([
      ['el mismo día', same_day, [85000, 70000, 55000]],
      ['el primero no tiene con qué compararse', days, [85000, 100000, 115000]],
    ])('%s: los saldos los escribe la persona', async (_, dates, balances) => {
      const { result } = await equal(dates, balances);
      expect(result.opening_balance).toBeUndefined();
      expect(result.closing_balance).toBeUndefined();
    });
  });

  describe('número de cuenta', () => {
    const OWN = '1234567890';
    const verdict = (...texts: string[]) => {
      const found = findAccountNumbers(texts);
      if (
        found.some(({ number }) => compareAccountNumbers(number, OWN) === 'match')
      ) {
        return 'match';
      }
      return found.some((item) => item.clear) ? 'mismatch' : 'unknown';
    };

    it.each([
      'Estado de cuenta abril 2026',
      'Extracto de cuenta de ahorros Abril de 2026',
      'Estado de cuenta 01-04-2026 al 30-04-2026',
      'Estado de cuenta 2026-04-01 a 2026-04-30',
      'Estado de cuenta 2026 04 01 a 2026 04 30',
      'Estado de cuenta 20260401 - 20260430',
      'Estado de cuenta del 01/04/2026 al 30/04/2026',
      'Extracto de cuenta 2026',
      'Estado de cuenta PERSONA INVENTADA C.C. 1000000001',
      'Estado de cuenta oficina 1200',
    ])('«%s» no trae la cuenta', (title) => {
      expect(verdict(title)).toBe('unknown');
      expect(verdict(title, `Cuenta de ahorros No. ${OWN}`)).toBe('match');
      expect(verdict(title, 'Cuenta de ahorros No. 9876543210')).toBe(
        'mismatch',
      );
    });

    it.each([
      ['Extracto de cuenta de ahorros No. 1234567890', 'match'],
      ['Cuenta 123-456-7890', 'match'],
      ['Cuenta 1234567890 900000001', 'match'],
      ['Cuenta de ahorros ****7890', 'match'],
      ['Cuenta de ahorros ****0001', 'mismatch'],
      ['Cuenta terminada en 0001', 'mismatch'],
      ['Cuenta Corriente Bancolombia 9876543210', 'mismatch'],
    ])('«%s»: %s', (text, expected) => {
      expect(verdict(text)).toBe(expected);
    });
  });

  it.each([
    ['DESDE: 01/04/2026 HASTA: 30/04/2026', '2026-4-1', '2026-4-30'],
    ['Extracto diciembre 2026 a enero 2027', '2026-12-1', '2027-1-31'],
    ['Extracto diciembre a enero de 2027', '2026-12-1', '2027-1-31'],
    ['Periodo: febrero de 2028', '2028-2-1', '2028-2-29'],
  ])('periodo de «%s»', (text, start, end) => {
    const period = findPeriod([text]);
    expect(period && [day(period.start), day(period.end)]).toEqual([start, end]);
  });

  it('un mes del título que no es el de los movimientos no es el periodo', async () => {
    const reading = await read(
      syntheticWorkbook([
        ['Extracto mayo 2026'],
        ['Fecha', 'Concepto', 'Valor'],
        ['05/03/2026', 'Compra', -100],
      ]),
      'e.xlsx',
    );
    expect(reading.period_source).toBe('movements');
    expect(summary(reading)).toEqual([['2026-3-5', -100]]);
  });

  describe('ZIP', () => {
    it('abre el único extracto que trae', async () => {
      const zip = syntheticZip({
        'noviembre/extracto.pdf': await syntheticPdf(walletStatementPages()),
        '__MACOSX/._extracto.pdf': Buffer.from('x'),
        'leeme.md': Buffer.from('x'),
      });
      expect(summary(await read(zip, 'e.zip'))).toEqual(EXPECTED);
    });

    it.each([
      [{ 'a.csv': Buffer.from('1'), 'b.csv': Buffer.from('2') }, 'varios'],
      [{ 'a.md': Buffer.from('1') }, 'no trae un extracto'],
    ])('con otra cantidad de extractos se rechaza', async (files, text) => {
      await expect(
        read(syntheticZip(files as Record<string, Buffer>), 'e.zip'),
      ).rejects.toMatchObject(message(text));
    });
  });

  it('un CSV con columna de saldo no necesita que los escriban', async () => {
    const csv = Buffer.from(
      '\ufeffFecha;Concepto;Valor;Saldo\n03/11/2026;Ingreso;500;1500\n10/11/2026;Compra;-300;1200',
    );
    const reading = await read(csv, 'e.csv', {
      column_mapping: {
        date_column: 'Fecha',
        description_column: 'Concepto',
        amount_column: 'Valor',
        date_format: 'DD/MM/YYYY',
      },
    });
    expect(reading.result).toMatchObject({
      opening_balance: 1000,
      closing_balance: 1200,
    });
  });

  // ─── MINOR 5 ───────────────────────────────────────────────────────

  describe('fechas sin año o con año corto', () => {
    const csv = (date: string, date_format = 'DD/MM/YYYY') =>
      new CsvStatementParser().parse(
        Buffer.from(`Fecha,Concepto,Valor\n${date},Pago,100`),
        {
          date_column: 'Fecha',
          description_column: 'Concepto',
          amount_column: 'Valor',
          date_format,
        },
      );

    it.each([
      ['05/11/26', 'DD/MM/YYYY', 'año con cuatro cifras'],
      ['05/11/26', 'YYYY-MM-DD', 'año con cuatro cifras'],
      ['05/11', 'DD/MM/YYYY', 'año con cuatro cifras'],
      ['05 nov', 'DD/MM/YYYY', 'año con cuatro cifras'],
      ['31/02/2026', 'DD/MM/YYYY', 'no existe'],
      ['05/11/2026', 'YYYY-MM-DD', 'orden'],
    ])('CSV «%s» (%s) se rechaza con el motivo', async (date, format, why) => {
      const result = await csv(date, format);
      expect(result.transactions).toEqual([]);
      expect(result.errors).toEqual([expect.stringContaining(why)]);
    });

    it.each([
      ['05/11/2026', 'DD/MM/YYYY'],
      ['05/11/2026 10:30', 'DD/MM/YYYY'],
      ['11/05/2026', 'MM/DD/YYYY'],
      ['2026-11-05', 'YYYY-MM-DD'],
      ['5 nov 2026', 'DD/MM/YYYY'],
    ])('CSV «%s» (%s) se lee', async (date, format) => {
      const { transactions } = await csv(date, format);
      expect(transactions.map((tx) => day(tx.date))).toEqual(['2026-11-5']);
    });

    it.each([
      ['05/11/26', 'año con cuatro cifras'],
      ['05/12', 'no cae en el periodo'],
    ])(
      'Excel y PDF «%s»: no carga y dice por qué',
      async (date, why) => {
        const rows = [{ ...SYNTHETIC_ROWS[0], date }, SYNTHETIC_ROWS[1]];
        const pdf = await read(
          await syntheticPdf(walletStatementPages(rows)),
          'e.pdf',
        );
        expect(pdf.result.transactions).toHaveLength(1);
        expect(pdf.result.errors).toEqual([expect.stringContaining(why)]);
        // El Excel no imprime el periodo: tampoco hay de dónde tomar el año.
        await expect(
          read(
            syntheticWorkbook([
              ['Fecha', 'Concepto', 'Valor'],
              [date, 'Pago', -100],
            ]),
            'e.xlsx',
          ),
        ).rejects.toMatchObject(message('año con cuatro cifras'));
      },
    );

    it('OFX con un día que no existe se rechaza', async () => {
      const ofx = (date: string) =>
        new OfxStatementParser().parse(
          Buffer.from(
            `<STMTTRN><DTPOSTED>${date}<TRNAMT>10<NAME>x</STMTTRN>`.replace(
              /</g,
              '\n<',
            ),
          ),
        );
      expect((await ofx('20261105')).transactions).toHaveLength(1);
      expect((await ofx('20261332')).transactions).toHaveLength(0);
    });

    it('MT940: el día de registro toma el año más cercano a la fecha valor', async () => {
      const { transactions } = await new Mt940StatementParser().parse(
        Buffer.from(':20:X\n:25:1\n:61:2612310102C100,00NTRFREF\n:86:Pago'),
      );
      expect(transactions).toHaveLength(1);
      expect(day(transactions[0].value_date as Date)).toBe('2027-1-2');
    });

    it('«1 de noviembre de 2026» no depende del orden', () => {
      expect(day(parseStatementDate('1 de noviembre de 2026', 'YMD'))).toBe(
        '2026-11-1',
      );
    });
  });

  it.each([
    [['1.500', '2.000,50'], ','],
    [['1,500.00', '20'], '.'],
    [['1.500', '2.300'], ','],
    [['1.500,00', '1,500.00'], null],
  ])('separador decimal de %j: %s', (values, expected) => {
    expect(decimalSeparator(values)).toBe(expected);
  });

  it.each([
    ['****0001', '3000000001', 'match'],
    ['300-000-0001', '3000000001', 'match'],
    ['0003000000001', '3000000001', 'match'],
    ['3000000002', '3000000001', 'mismatch'],
    ['12', '3000000001', 'unknown'],
    [undefined, '3000000001', 'unknown'],
  ])('cuenta impresa %s contra %s: %s', (printed, own, expected) => {
    expect(compareAccountNumbers(printed, own)).toBe(expected);
  });

  it('DaviPlata no se confunde con Davivienda, y solo Nequi está probado', () => {
    expect(findBank('DaviPlata de Banco Davivienda')).toMatchObject({
      code: 'daviplata',
      tested: false,
    });
    expect(findBank('Otro banco')).toBeNull();
  });

  it('un pago a otra billetera entre los movimientos no dice de qué banco es el extracto', () => {
    expect(findBank('Banco de Occidente')).toMatchObject({ code: 'occidente', tested: false });
    expect(findBankInBody('COMPRA MERCADO PAGO')).toBeNull();
    expect(findBankInBody('COMPRA MERCADO PAGO Bancolombia')).toMatchObject({ code: 'bancolombia' });
  });
});
