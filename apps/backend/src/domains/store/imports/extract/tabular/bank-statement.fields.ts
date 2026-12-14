import type { FieldSpec } from '../../contracts/imports-contract';

/**
 * Fields of the `bank_statement` target (u3-14, §5.3.1 «Extractos»), pure
 * data with no I/O. They live here, apart from the handler, because the
 * statement extractor (`bank-statement.extractor.ts`, same folder) names its
 * columns with these labels and runs in the analysis workers: its import
 * graph must not reach the handler, `revert/` or any domain writer
 * (`architecture.spec.ts`, u2-03 · S20). The handler re-exports them.
 */

/**
 * Start of the description the extractor gives a line its parser could not
 * read. The handler rejects a description that still starts with it, so a
 * person who fixes date and amount in Revisar must also write the real
 * description: the parser's message never lands in Bancos as a movement.
 */
export const BANK_STATEMENT_UNREADABLE_PREFIX = 'No se pudo leer esta línea del extracto:';

/** Column limits of `bank_transactions` (schema.prisma). */
export const BANK_STATEMENT_MAX_DESCRIPTION = 500;
export const BANK_STATEMENT_MAX_TEXT = 255;

export const BANK_STATEMENT_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'transaction_date',
    label: 'Fecha',
    type: 'date',
    required: true,
    synonyms: ['fecha', 'fecha movimiento', 'fecha transaccion', 'fecha transacción', 'fecha de la transaccion', 'fecha operacion', 'fecha operación', 'date', 'posted date'],
    examples: ['2026-12-01', '01/12/2026'],
    description: 'Día del movimiento en el banco.',
  },
  {
    key: 'description',
    label: 'Descripción',
    type: 'text',
    required: true,
    max_length: BANK_STATEMENT_MAX_DESCRIPTION,
    synonyms: ['descripcion', 'descripción', 'concepto', 'detalle', 'detalle movimiento', 'transaccion', 'transacción', 'movimiento', 'description', 'memo'],
    examples: ['Pago proveedor', 'Consignación sucursal'],
    description: 'Texto del movimiento como lo muestra el banco.',
  },
  {
    key: 'debit',
    label: 'Débito',
    type: 'money',
    required: false,
    synonyms: ['debito', 'débito', 'debitos', 'débitos', 'debe', 'cargo', 'cargos', 'retiro', 'retiros', 'egreso', 'egresos', 'salida', 'debit', 'valor debito', 'valor débito'],
    examples: ['150000'],
    description: 'Dinero que salió de la cuenta.',
  },
  {
    key: 'credit',
    label: 'Crédito',
    type: 'money',
    required: false,
    synonyms: ['credito', 'crédito', 'creditos', 'créditos', 'haber', 'abono', 'abonos', 'deposito', 'depósito', 'depositos', 'depósitos', 'ingreso', 'ingresos', 'entrada', 'credit', 'valor credito', 'valor crédito'],
    examples: ['2500000'],
    description: 'Dinero que entró a la cuenta.',
  },
  {
    key: 'amount',
    label: 'Valor',
    type: 'money',
    required: false,
    synonyms: ['valor', 'monto', 'importe', 'amount', 'valor movimiento', 'valor transaccion', 'valor transacción'],
    examples: ['-150000', '2500000'],
    description: 'Valor del movimiento cuando no viene en Débito y Crédito: negativo sale, positivo entra (o indica el Tipo).',
  },
  {
    key: 'type',
    label: 'Tipo',
    type: 'string',
    required: false,
    max_length: 20,
    synonyms: ['tipo', 'naturaleza', 'tipo movimiento', 'tipo de movimiento', 'd/c', 'db/cr', 'debito/credito', 'débito/crédito'],
    examples: ['Débito', 'Crédito'],
    description: 'Débito (sale) o Crédito (entra) cuando el Valor viene sin signo.',
  },
  {
    key: 'reference',
    label: 'Referencia',
    type: 'string',
    required: false,
    max_length: BANK_STATEMENT_MAX_TEXT,
    synonyms: ['referencia', 'ref', 'numero documento', 'número documento', 'no documento', 'documento', 'cheque', 'numero cheque', 'número de cheque', 'reference'],
    examples: ['CH-1020'],
    description: 'Número de cheque o referencia del banco.',
  },
  {
    key: 'external_id',
    label: 'ID de transacción',
    type: 'string',
    required: false,
    max_length: BANK_STATEMENT_MAX_TEXT,
    synonyms: ['id transaccion', 'id transacción', 'id de transaccion', 'id movimiento', 'id del movimiento', 'codigo transaccion', 'código transacción', 'numero de transaccion', 'número de transacción', 'fitid', 'transaction id'],
    examples: ['20261201001'],
    description: 'Identificador único del movimiento en el banco; evita cargarlo dos veces.',
  },
  {
    key: 'value_date',
    label: 'Fecha valor',
    type: 'date',
    required: false,
    synonyms: ['fecha valor', 'fecha de valor', 'fecha aplicacion', 'fecha aplicación', 'value date'],
    examples: ['2026-12-02'],
  },
  {
    key: 'counterparty',
    label: 'Contraparte',
    type: 'string',
    required: false,
    max_length: BANK_STATEMENT_MAX_TEXT,
    synonyms: ['contraparte', 'beneficiario', 'ordenante', 'originador', 'pagador', 'counterparty', 'payee'],
    examples: ['Distribuidora El Sol'],
  },
  {
    key: 'balance',
    label: 'Saldo',
    type: 'money',
    required: false,
    synonyms: ['saldo', 'saldo final', 'saldo disponible', 'nuevo saldo', 'balance'],
    examples: ['3200000'],
    description: 'Saldo que muestra el banco; solo se lee, Vendix recalcula el saldo de la cuenta.',
  },
  {
    key: 'bank_account',
    label: 'Cuenta bancaria',
    type: 'reference',
    required: false,
    max_length: 100,
    synonyms: ['cuenta bancaria', 'numero de cuenta', 'número de cuenta', 'no cuenta', 'nro cuenta', 'numero cuenta', 'número cuenta', 'account number'],
    examples: ['123-456789-01'],
    description: 'Número o nombre de la cuenta de la tienda; si falta, se usa la cuenta elegida en la tabla.',
  },
  {
    key: 'statement_account',
    label: 'Cuenta del extracto',
    type: 'reference',
    required: false,
    max_length: 100,
    synonyms: ['cuenta del extracto'],
    examples: ['123456789'],
    description:
      'Número de cuenta que trae el propio extracto (OFX, MT940). Si coincide con una sola cuenta de la tienda se usa cuando la tabla no tiene cuenta elegida; si no, se ignora.',
  },
];
