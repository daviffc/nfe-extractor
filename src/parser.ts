import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { NfeParseError } from './errors.js';
import { InvoiceSchema, type Address, type Invoice, type Item } from './schema.js';

/**
 * Deterministic parser for NF-e XML (layout 4.00).
 *
 * The parser only reads tags defined in the SEFAZ layout; it never guesses.
 * Missing required tags raise an {@link NfeParseError} with the XML path, and
 * the normalized result is always validated against {@link InvoiceSchema}.
 */

type XmlNode = Record<string, unknown>;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  // Keep every value as a string: CNPJ, CEP and NCM have meaningful leading zeros.
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === 'det' || name === 'detPag',
});

function isNode(value: unknown): value is XmlNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Reader {
  constructor(
    private readonly node: XmlNode,
    readonly path: string,
  ) {}

  child(tag: string): Reader {
    const value = this.node[tag];
    if (!isNode(value)) {
      throw new NfeParseError('Missing required XML element', [{ path: `${this.path}.${tag}`, message: 'element not found' }]);
    }
    return new Reader(value, `${this.path}.${tag}`);
  }

  optionalChild(tag: string): Reader | undefined {
    const value = this.node[tag];
    return isNode(value) ? new Reader(value, `${this.path}.${tag}`) : undefined;
  }

  children(tag: string): Reader[] {
    const value = this.node[tag];
    if (!Array.isArray(value)) return [];
    return value.filter(isNode).map((v, i) => new Reader(v, `${this.path}.${tag}[${i}]`));
  }

  /** First child element whose tag starts with `prefix` (e.g. ICMS00, ICMSSN102). */
  group(prefix: string): { tag: string; reader: Reader } {
    for (const [tag, value] of Object.entries(this.node)) {
      if (tag.startsWith(prefix) && isNode(value)) {
        return { tag, reader: new Reader(value, `${this.path}.${tag}`) };
      }
    }
    throw new NfeParseError('Missing tax group', [{ path: `${this.path}.${prefix}*`, message: 'no tax group found' }]);
  }

  text(tag: string): string {
    const value = this.optionalText(tag);
    if (value === undefined) {
      throw new NfeParseError('Missing required XML element', [{ path: `${this.path}.${tag}`, message: 'value not found' }]);
    }
    return value;
  }

  optionalText(tag: string): string | undefined {
    const value = this.node[tag];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number') return String(value);
    if (isNode(value) && typeof value['#text'] === 'string') return value['#text'];
    return undefined;
  }

  attr(name: string): string | undefined {
    const value = this.node[`@_${name}`];
    return typeof value === 'string' ? value : undefined;
  }

  number(tag: string): number {
    return toNumber(this.text(tag), `${this.path}.${tag}`);
  }

  optionalNumber(tag: string, fallback = 0): number {
    const value = this.optionalText(tag);
    return value === undefined ? fallback : toNumber(value, `${this.path}.${tag}`);
  }
}

function toNumber(raw: string, path: string): number {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new NfeParseError('Invalid decimal value', [{ path, message: `"${raw}" is not a decimal number` }]);
  }
  return Number(raw);
}

function mapEnum<T extends string>(raw: string, table: Record<string, T>, path: string): T {
  const value = table[raw];
  if (value === undefined) {
    throw new NfeParseError('Unexpected code', [{ path, message: `unknown code "${raw}"` }]);
  }
  return value;
}

function readAddress(r: Reader): Address {
  return {
    street: r.text('xLgr'),
    number: r.text('nro'),
    complement: r.optionalText('xCpl'),
    district: r.optionalText('xBairro'),
    cityCode: r.text('cMun'),
    city: r.text('xMun'),
    uf: r.text('UF'),
    zipCode: r.optionalText('CEP'),
    countryCode: r.optionalText('cPais'),
  };
}

function readItem(det: Reader): Item {
  const prod = det.child('prod');
  const imposto = det.child('imposto');

  const icmsGroup = imposto.child('ICMS').group('ICMS');
  const icms = icmsGroup.reader;
  const pisGroup = imposto.child('PIS').group('PIS');
  const cofinsGroup = imposto.child('COFINS').group('COFINS');
  const ipi = imposto.optionalChild('IPI')?.optionalChild('IPITrib');

  const gtin = prod.optionalText('cEAN');
  const nItem = det.attr('nItem');

  return {
    number: toNumber(nItem ?? '', `${det.path}.@nItem`),
    code: prod.text('cProd'),
    gtin: gtin && gtin !== 'SEM GTIN' ? gtin : undefined,
    description: prod.text('xProd'),
    ncm: prod.text('NCM'),
    cest: prod.optionalText('CEST'),
    cfop: prod.text('CFOP'),
    unit: prod.text('uCom'),
    quantity: prod.number('qCom'),
    unitPrice: prod.number('vUnCom'),
    grossValue: prod.number('vProd'),
    freight: prod.optionalNumber('vFrete'),
    insurance: prod.optionalNumber('vSeg'),
    discount: prod.optionalNumber('vDesc'),
    otherCosts: prod.optionalNumber('vOutro'),
    taxes: {
      icms: {
        group: icmsGroup.tag,
        origin: icms.text('orig'),
        cst: icms.optionalText('CST'),
        csosn: icms.optionalText('CSOSN'),
        base: icms.optionalNumber('vBC'),
        rate: icms.optionalNumber('pICMS'),
        amount: icms.optionalNumber('vICMS'),
      },
      ipi: ipi?.optionalNumber('vIPI') ?? 0,
      pis: {
        group: pisGroup.tag,
        cst: pisGroup.reader.text('CST'),
        base: pisGroup.reader.optionalNumber('vBC'),
        rate: pisGroup.reader.optionalNumber('pPIS'),
        amount: pisGroup.reader.optionalNumber('vPIS'),
      },
      cofins: {
        group: cofinsGroup.tag,
        cst: cofinsGroup.reader.text('CST'),
        base: cofinsGroup.reader.optionalNumber('vBC'),
        rate: cofinsGroup.reader.optionalNumber('pCOFINS'),
        amount: cofinsGroup.reader.optionalNumber('vCOFINS'),
      },
    },
  };
}

function readRecipient(dest: Reader): Invoice['recipient'] {
  const cnpj = dest.optionalText('CNPJ');
  const cpf = dest.optionalText('CPF');
  const foreign = dest.optionalText('idEstrangeiro');
  let document: Invoice['recipient']['document'];
  if (cnpj !== undefined) document = { type: 'CNPJ', number: cnpj };
  else if (cpf !== undefined) document = { type: 'CPF', number: cpf };
  else if (foreign !== undefined) document = { type: 'FOREIGN', number: foreign };
  else {
    throw new NfeParseError('Missing recipient document', [{ path: `${dest.path}.CNPJ|CPF|idEstrangeiro`, message: 'value not found' }]);
  }

  const indIEDest = dest.optionalText('indIEDest');
  const ender = dest.optionalChild('enderDest');
  return {
    document,
    name: dest.text('xNome'),
    stateRegistration: dest.optionalText('IE'),
    stateRegistrationIndicator:
      indIEDest === undefined
        ? undefined
        : mapEnum(indIEDest, { '1': 'contributor', '2': 'exempt', '9': 'non_contributor' } as const, `${dest.path}.indIEDest`),
    email: dest.optionalText('email'),
    address: ender ? readAddress(ender) : undefined,
  };
}

/** Locate `infNFe` whether the document root is `nfeProc` (authorized) or a bare `NFe`. */
function locateRoot(doc: XmlNode): { infNFe: Reader; protocol?: Reader } {
  const root = new Reader(doc, '$');
  const proc = root.optionalChild('nfeProc');
  const nfe = proc ? proc.child('NFe') : root.optionalChild('NFe');
  if (!nfe) {
    throw new NfeParseError('Not an NF-e document', [{ path: '$', message: 'expected <nfeProc> or <NFe> root element' }]);
  }
  return { infNFe: nfe.child('infNFe'), protocol: proc?.optionalChild('protNFe')?.optionalChild('infProt') };
}

function dropUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Parse NF-e XML (layout 4.00) into a normalized, schema-validated invoice. */
export function parseNfeXml(xml: string): Invoice {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) {
    throw new NfeParseError('Malformed XML', [{ path: `line ${valid.err.line}`, message: valid.err.msg }]);
  }

  const { infNFe, protocol } = locateRoot(xmlParser.parse(xml) as XmlNode);

  const version = infNFe.attr('versao');
  if (version !== '4.00') {
    throw new NfeParseError('Unsupported layout version', [{ path: `${infNFe.path}.@versao`, message: `expected 4.00, got ${version ?? 'none'}` }]);
  }

  const id = infNFe.attr('Id') ?? '';
  const ide = infNFe.child('ide');
  const emit = infNFe.child('emit');
  const tot = infNFe.child('total').child('ICMSTot');

  const candidate = {
    accessKey: id.replace(/^NFe/, ''),
    layoutVersion: version,
    model: ide.text('mod'),
    series: ide.text('serie'),
    number: ide.text('nNF'),
    numericCode: ide.text('cNF'),
    issuedAt: ide.text('dhEmi'),
    environment: mapEnum(ide.text('tpAmb'), { '1': 'production', '2': 'homologation' } as const, `${ide.path}.tpAmb`),
    operation: {
      nature: ide.text('natOp'),
      type: mapEnum(ide.text('tpNF'), { '0': 'inbound', '1': 'outbound' } as const, `${ide.path}.tpNF`),
      destination: mapEnum(ide.text('idDest'), { '1': 'internal', '2': 'interstate', '3': 'foreign' } as const, `${ide.path}.idDest`),
      purpose: mapEnum(
        ide.text('finNFe'),
        { '1': 'normal', '2': 'complementary', '3': 'adjustment', '4': 'return' } as const,
        `${ide.path}.finNFe`,
      ),
    },
    issuer: {
      cnpj: emit.text('CNPJ'),
      name: emit.text('xNome'),
      tradeName: emit.optionalText('xFant'),
      stateRegistration: emit.optionalText('IE'),
      taxRegime: mapEnum(
        emit.text('CRT'),
        { '1': 'simples_nacional', '2': 'simples_nacional_excess', '3': 'normal' } as const,
        `${emit.path}.CRT`,
      ),
      address: readAddress(emit.child('enderEmit')),
    },
    recipient: readRecipient(infNFe.child('dest')),
    items: infNFe.children('det').map(readItem),
    totals: {
      icmsBase: tot.number('vBC'),
      icms: tot.number('vICMS'),
      icmsExempted: tot.optionalNumber('vICMSDeson'),
      icmsStBase: tot.optionalNumber('vBCST'),
      icmsSt: tot.optionalNumber('vST'),
      fcp: tot.optionalNumber('vFCP'),
      fcpSt: tot.optionalNumber('vFCPST'),
      products: tot.number('vProd'),
      freight: tot.optionalNumber('vFrete'),
      insurance: tot.optionalNumber('vSeg'),
      discount: tot.optionalNumber('vDesc'),
      importTax: tot.optionalNumber('vII'),
      ipi: tot.optionalNumber('vIPI'),
      ipiReturned: tot.optionalNumber('vIPIDevol'),
      pis: tot.optionalNumber('vPIS'),
      cofins: tot.optionalNumber('vCOFINS'),
      otherCosts: tot.optionalNumber('vOutro'),
      invoice: tot.number('vNF'),
    },
    additionalInfo: infNFe.optionalChild('infAdic')?.optionalText('infCpl'),
    protocol: protocol
      ? {
          number: protocol.text('nProt'),
          status: protocol.text('cStat'),
          reason: protocol.optionalText('xMotivo'),
          receivedAt: protocol.text('dhRecbto'),
        }
      : undefined,
  };

  const result = InvoiceSchema.safeParse(dropUndefined(candidate));
  if (!result.success) {
    throw new NfeParseError(
      'Invoice failed schema validation',
      result.error.issues.map((issue) => ({ path: issue.path.join('.') || '$', message: issue.message })),
    );
  }
  return result.data;
}
