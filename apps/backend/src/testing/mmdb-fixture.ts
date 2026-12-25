import { isIPv4 } from 'net';

/**
 * Escribe una base MMDB mínima (IPv6, registros de 24 bits) para pruebas de
 * ubicación por IP, sin depender de una base real ni de direcciones reales.
 * Las redes IPv4 se guardan dentro de `::/96`, como en las bases públicas.
 */
type MmdbValue = string | number | MmdbValue[] | { [key: string]: MmdbValue };

export interface MmdbFixtureNetwork {
  /** `a.b.c.d/n` o `x::/n`. */
  network: string;
  data: { [key: string]: MmdbValue };
}

function control(type: number, size: number): Buffer {
  const bytes: number[] = [];
  let first = type <= 7 ? type << 5 : 0;
  const extra: number[] = [];
  if (size < 29) first |= size;
  else if (size < 285) {
    first |= 29;
    extra.push(size - 29);
  } else {
    first |= 30;
    extra.push(((size - 285) >> 8) & 0xff, (size - 285) & 0xff);
  }
  bytes.push(first);
  if (type > 7) bytes.push(type - 7);
  return Buffer.from([...bytes, ...extra]);
}

function encode(value: MmdbValue): Buffer {
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    return Buffer.concat([control(2, text.length), text]);
  }
  if (typeof value === 'number') {
    const bytes: number[] = [];
    for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) {
      bytes.unshift(rest % 256);
    }
    return Buffer.concat([control(6, bytes.length), Buffer.from(bytes)]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([control(11, value.length), ...value.map(encode)]);
  }
  const entries = Object.entries(value);
  return Buffer.concat([
    control(7, entries.length),
    ...entries.flatMap(([key, item]) => [encode(key), encode(item)]),
  ]);
}

function networkBits(network: string): number[] {
  const [address, prefixText] = network.split('/');
  const prefix = Number(prefixText);
  const bits: number[] = [];
  if (isIPv4(address)) {
    for (let i = 0; i < 96; i++) bits.push(0);
    for (const octet of address.split('.').map(Number)) {
      for (let bit = 7; bit >= 0; bit--) bits.push((octet >> bit) & 1);
    }
    return bits.slice(0, 96 + prefix);
  }
  const [head, tail = ''] = address.split('::');
  const groups = (part: string) => (part ? part.split(':') : []);
  const filled = [
    ...groups(head),
    ...Array(8 - groups(head).length - groups(tail).length).fill('0'),
    ...groups(tail),
  ];
  for (const group of filled.map((g) => parseInt(g, 16))) {
    for (let bit = 15; bit >= 0; bit--) bits.push((group >> bit) & 1);
  }
  return bits.slice(0, prefix);
}

type TreeRecord = { node: number } | { data: number } | null;

export function buildMmdbFixture(networks: MmdbFixtureNetwork[]): Buffer {
  const nodes: Array<[TreeRecord, TreeRecord]> = [[null, null]];
  const chunks: Buffer[] = [];
  let dataSize = 0;

  for (const { network, data } of networks) {
    const encoded = encode(data);
    const offset = dataSize;
    chunks.push(encoded);
    dataSize += encoded.length;

    const bits = networkBits(network);
    let current = 0;
    bits.forEach((bit, depth) => {
      if (depth === bits.length - 1) {
        nodes[current][bit] = { data: offset };
        return;
      }
      const next = nodes[current][bit];
      if (next && 'node' in next) {
        current = next.node;
      } else {
        nodes.push([null, null]);
        nodes[current][bit] = { node: nodes.length - 1 };
        current = nodes.length - 1;
      }
    });
  }

  const nodeCount = nodes.length;
  const value = (record: TreeRecord) =>
    !record
      ? nodeCount
      : 'node' in record
        ? record.node
        : nodeCount + 16 + record.data;
  const tree = Buffer.alloc(nodeCount * 6);
  nodes.forEach(([left, right], index) => {
    tree.writeUIntBE(value(left), index * 6, 3);
    tree.writeUIntBE(value(right), index * 6 + 3, 3);
  });

  const metadata = encode({
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: 1_700_000_000,
    database_type: 'Fixture-City',
    description: { en: 'Test fixture' },
    ip_version: 6,
    languages: ['en', 'es'],
    node_count: nodeCount,
    record_size: 24,
  });

  return Buffer.concat([
    tree,
    Buffer.alloc(16),
    ...chunks,
    Buffer.from('ABCDEF4D61784D696E642E636F6D', 'hex'),
    metadata,
  ]);
}
