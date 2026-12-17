import { z } from 'zod';

/**
 * Normalized representation of an NF-e (layout 4.00).
 *
 * Field names are in English and decoupled from the SEFAZ tag names, so the
 * rest of the application never needs to know that `vProd` means
 * "gross value of products". Monetary values are plain numbers in BRL.
 */

const digits = (length: number, label: string) =>
  z.string().regex(new RegExp(`^\\d{${length}}$`), `${label} must have exactly ${length} digits`);

export const Money = z.number().finite().nonnegative();
export const Rate = z.number().finite().nonnegative().max(100);

export const UfSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, 'UF must be a two-letter state code');

export const AddressSchema = z.object({
  street: z.string().min(1),
  number: z.string().min(1),
  complement: z.string().optional(),
  district: z.string().optional(),
  cityCode: digits(7, 'IBGE city code'),
  city: z.string().min(1),
  uf: UfSchema,
  zipCode: digits(8, 'CEP').optional(),
  countryCode: z.string().optional(),
});

export const TaxRegimeSchema = z.enum(['simples_nacional', 'simples_nacional_excess', 'normal']);

export const IssuerSchema = z.object({
  cnpj: digits(14, 'CNPJ'),
  name: z.string().min(1),
  tradeName: z.string().optional(),
  stateRegistration: z.string().optional(),
  taxRegime: TaxRegimeSchema,
  address: AddressSchema,
});

export const DocumentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('CNPJ'), number: digits(14, 'CNPJ') }),
  z.object({ type: z.literal('CPF'), number: digits(11, 'CPF') }),
  z.object({ type: z.literal('FOREIGN'), number: z.string() }),
]);

export const RecipientSchema = z.object({
  document: DocumentSchema,
  name: z.string().min(1),
  stateRegistration: z.string().optional(),
  stateRegistrationIndicator: z.enum(['contributor', 'exempt', 'non_contributor']).optional(),
  email: z.string().optional(),
  address: AddressSchema.optional(),
});

export const IcmsSchema = z.object({
  group: z.string().min(1),
  origin: z.string().regex(/^\d$/),
  cst: z.string().regex(/^\d{2}$/).optional(),
  csosn: z.string().regex(/^\d{3}$/).optional(),
  base: Money,
  rate: Rate,
  amount: Money,
});

export const ContributionSchema = z.object({
  group: z.string().min(1),
  cst: z.string().regex(/^\d{2}$/),
  base: Money,
  rate: Rate,
  amount: Money,
});

export const ItemSchema = z.object({
  number: z.number().int().positive(),
  code: z.string().min(1),
  gtin: z.string().optional(),
  description: z.string().min(1),
  ncm: digits(8, 'NCM'),
  cest: digits(7, 'CEST').optional(),
  cfop: digits(4, 'CFOP'),
  unit: z.string().min(1),
  quantity: z.number().finite().positive(),
  unitPrice: Money,
  grossValue: Money,
  freight: Money,
  insurance: Money,
  discount: Money,
  otherCosts: Money,
  taxes: z.object({
    icms: IcmsSchema,
    ipi: Money,
    pis: ContributionSchema,
    cofins: ContributionSchema,
  }),
});

export const TotalsSchema = z.object({
  icmsBase: Money,
  icms: Money,
  icmsExempted: Money,
  icmsStBase: Money,
  icmsSt: Money,
  fcp: Money,
  fcpSt: Money,
  products: Money,
  freight: Money,
  insurance: Money,
  discount: Money,
  importTax: Money,
  ipi: Money,
  ipiReturned: Money,
  pis: Money,
  cofins: Money,
  otherCosts: Money,
  invoice: Money,
});

export const OperationSchema = z.object({
  nature: z.string().min(1),
  type: z.enum(['inbound', 'outbound']),
  destination: z.enum(['internal', 'interstate', 'foreign']),
  purpose: z.enum(['normal', 'complementary', 'adjustment', 'return']),
});

export const ProtocolSchema = z.object({
  number: z.string().min(1),
  status: z.string().min(1),
  reason: z.string().optional(),
  receivedAt: z.string().min(1),
});

export const InvoiceSchema = z.object({
  accessKey: digits(44, 'access key'),
  layoutVersion: z.literal('4.00'),
  model: z.enum(['55', '65']),
  series: z.string().regex(/^\d{1,3}$/),
  number: z.string().regex(/^\d{1,9}$/),
  numericCode: digits(8, 'cNF'),
  issuedAt: z.iso.datetime({ offset: true }),
  environment: z.enum(['production', 'homologation']),
  operation: OperationSchema,
  issuer: IssuerSchema,
  recipient: RecipientSchema,
  items: z.array(ItemSchema).min(1),
  totals: TotalsSchema,
  additionalInfo: z.string().optional(),
  protocol: ProtocolSchema.optional(),
});

export type Address = z.infer<typeof AddressSchema>;
export type Issuer = z.infer<typeof IssuerSchema>;
export type Recipient = z.infer<typeof RecipientSchema>;
export type Item = z.infer<typeof ItemSchema>;
export type Totals = z.infer<typeof TotalsSchema>;
export type Invoice = z.infer<typeof InvoiceSchema>;
