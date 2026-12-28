/**
 * QUI-1461 — la única lista de bancos y billeteras de Colombia. La usan el
 * backend y, por el alias `@colombian-banks`, el frontend. Sin dependencias.
 */
export interface ColombianBank {
  /** Clave estable. Las seis primeras también son claves de avisos y extractos. */
  code: string;
  /** Nombre que se guarda en `bank_accounts.bank_name`. */
  name: string;
  /** Color del distintivo en la lista. */
  color: string;
}

interface BankEntry extends ColombianBank {
  /** Frases que lo identifican dentro de cualquier texto (también un extracto). */
  phrases: readonly string[];
  /** Solo si es TODO el texto: palabras comunes, apellidos o ciudades. */
  exact?: readonly string[];
}

/** `bank_code` de una cuenta cuyo banco se escribió a mano con «Otro». */
export const OTHER_BANK_CODE = 'otro';

/**
 * El orden importa al buscar: DaviPlata nombra a Davivienda, y Nequi a
 * Bancolombia. Los demás van después para no cambiar lo que ya se reconocía.
 */
const BANKS: readonly BankEntry[] = [
  { code: 'nequi', name: 'Nequi', color: '#200020', phrases: ['nequi'] },
  { code: 'daviplata', name: 'DaviPlata', color: '#ed1c27', phrases: ['daviplata'] },
  { code: 'davivienda', name: 'Davivienda', color: '#ed1c27', phrases: ['davivienda'] },
  { code: 'bancolombia', name: 'Bancolombia', color: '#fdda24', phrases: ['bancolombia'] },
  { code: 'bbva', name: 'BBVA', color: '#072146', phrases: ['bbva'] },
  { code: 'banco_bogota', name: 'Banco de Bogotá', color: '#0043a9', phrases: ['banco de bogota', 'banco bogota'], exact: ['bogota'] },
  { code: 'nu', name: 'Nu', color: '#820ad1', phrases: ['nubank', 'nu bank', 'nu colombia', 'nu financiera', 'banco nu'], exact: ['nu'] },
  { code: 'alianza', name: 'Banco Alianza', color: '#1d3c6e', phrases: ['banco alianza'] },
  { code: 'av_villas', name: 'Banco AV Villas', color: '#d71920', phrases: ['av villas'] },
  { code: 'ban100', name: 'Ban100', color: '#5b2d8e', phrases: ['ban100', 'credifinanciera'] },
  { code: 'agrario', name: 'Banco Agrario', color: '#2e7d32', phrases: ['banco agrario'], exact: ['agrario'] },
  { code: 'bancamia', name: 'Bancamía', color: '#e37222', phrases: ['bancamia'] },
  { code: 'bancoldex', name: 'Bancóldex', color: '#00518f', phrases: ['bancoldex'] },
  { code: 'bancoomeva', name: 'Bancoomeva', color: '#00733b', phrases: ['bancoomeva'] },
  { code: 'btg_pactual', name: 'BTG Pactual', color: '#0b2859', phrases: ['btg pactual'] },
  { code: 'caja_social', name: 'Banco Caja Social', color: '#0067b1', phrases: ['banco caja social'], exact: ['caja social', 'bcsc'] },
  { code: 'citibank', name: 'Citibank', color: '#056dae', phrases: ['citibank'], exact: ['citi'] },
  { code: 'coopcentral', name: 'Coopcentral', color: '#00843d', phrases: ['coopcentral'] },
  { code: 'falabella', name: 'Banco Falabella', color: '#007a33', phrases: ['banco falabella'], exact: ['falabella'] },
  { code: 'finandina', name: 'Banco Finandina', color: '#e4002b', phrases: ['finandina'] },
  { code: 'gnb_sudameris', name: 'Banco GNB Sudameris', color: '#00693c', phrases: ['gnb sudameris', 'banco gnb', 'sudameris'], exact: ['gnb'] },
  { code: 'itau', name: 'Itaú', color: '#ec7000', phrases: ['itau'] },
  { code: 'jp_morgan', name: 'J.P. Morgan', color: '#4a3c31', phrases: ['jp morgan', 'j p morgan', 'jpmorgan'] },
  { code: 'lulo', name: 'Lulo Bank', color: '#4f7d00', phrases: ['lulo bank', 'lulobank', 'banco lulo'], exact: ['lulo'] },
  { code: 'mibanco', name: 'Mibanco', color: '#00713d', phrases: ['mibanco'], exact: ['mi banco'] },
  { code: 'mundo_mujer', name: 'Banco Mundo Mujer', color: '#a4123f', phrases: ['mundo mujer'] },
  { code: 'occidente', name: 'Banco de Occidente', color: '#0072ce', phrases: ['banco de occidente', 'banco occidente'], exact: ['occidente'] },
  { code: 'pichincha', name: 'Banco Pichincha', color: '#ffdd00', phrases: ['banco pichincha'], exact: ['pichincha'] },
  { code: 'popular', name: 'Banco Popular', color: '#00953a', phrases: ['banco popular'], exact: ['popular'] },
  { code: 'santander', name: 'Banco Santander', color: '#ec0000', phrases: ['banco santander'], exact: ['santander'] },
  { code: 'scotiabank_colpatria', name: 'Scotiabank Colpatria', color: '#ec111a', phrases: ['scotiabank', 'colpatria'] },
  { code: 'serfinanza', name: 'Banco Serfinanza', color: '#003da5', phrases: ['serfinanza'] },
  { code: 'banco_union', name: 'Banco Unión', color: '#f58220', phrases: ['banco union'] },
  { code: 'banco_w', name: 'Banco W', color: '#0033a0', phrases: ['banco w'] },
  { code: 'bold', name: 'Bold', color: '#121e6c', phrases: ['bold cf', 'bold financiera'], exact: ['bold'] },
  { code: 'cfa', name: 'CFA Cooperativa Financiera', color: '#00604e', phrases: ['cfa cooperativa', 'cooperativa financiera de antioquia'], exact: ['cfa'] },
  { code: 'coltefinanciera', name: 'Coltefinanciera', color: '#003b71', phrases: ['coltefinanciera'] },
  { code: 'confiar', name: 'Confiar Cooperativa Financiera', color: '#00843d', phrases: ['confiar cooperativa'], exact: ['confiar'] },
  { code: 'cotrafa', name: 'Cotrafa', color: '#0055a5', phrases: ['cotrafa'] },
  { code: 'dale', name: 'dale!', color: '#ff4f00', phrases: ['dale aval'], exact: ['dale'] },
  { code: 'global66', name: 'Global66', color: '#2746ff', phrases: ['global66', 'global 66'] },
  { code: 'iris', name: 'Iris CF', color: '#1c1c4c', phrases: ['iris bank', 'iris cf', 'banco iris'] },
  { code: 'jfk', name: 'JFK Cooperativa Financiera', color: '#004b8d', phrases: ['jfk cooperativa'], exact: ['jfk'] },
  { code: 'mercado_pago', name: 'Mercado Pago', color: '#00a8e8', phrases: ['mercado pago', 'mercadopago'] },
  { code: 'movii', name: 'MOVii', color: '#e6007e', phrases: ['movii'] },
  { code: 'powwi', name: 'Powwi', color: '#6a1b9a', phrases: ['powwi'] },
  { code: 'rappipay', name: 'RappiPay', color: '#ff441f', phrases: ['rappipay', 'rappi pay'] },
  { code: 'uala', name: 'Ualá', color: '#3a4ddb', phrases: ['uala'] },
];

const publicBank = ({ code, name, color }: BankEntry): ColombianBank => ({ code, name, color });

/** Todos los bancos, sin las reglas de búsqueda. */
export const COLOMBIAN_BANKS: readonly ColombianBank[] = BANKS.map(publicBank);

/** Minúsculas, sin tildes, y un espacio en vez de cada signo. */
const plain = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** El banco que nombra un texto, o `null` si no se reconoce ninguno. */
export function findColombianBank(text: string | null | undefined): ColombianBank | null {
  const value = plain(text ?? '');
  if (!value) return null;
  const padded = ` ${value} `;
  const found = BANKS.find(
    (bank) =>
      bank.exact?.includes(value) || bank.phrases.some((phrase) => padded.includes(` ${phrase} `)),
  );
  return found ? publicBank(found) : null;
}

/** `true` si hay que invitar a elegir el banco: no se reconoce y no se eligió «Otro». */
export function needsBankChoice(account: {
  bank_name?: string | null;
  bank_code?: string | null;
}): boolean {
  return account.bank_code !== OTHER_BANK_CODE && !findColombianBank(account.bank_name);
}
