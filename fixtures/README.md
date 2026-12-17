# Fixtures

**All data in this folder is fictitious.** Companies, CNPJs, CPFs, addresses,
products and values were invented for tests. The documents use `tpAmb=2`
(homologation) and carry `DADOS FICTICIOS - DOCUMENTO SEM VALOR FISCAL`.
No real invoice is, or will ever be, stored in this repository.

Each `NN-name.xml` has a matching `NN-name.expected.json` with:

- `invoice`: the normalized JSON the parser must produce;
- `validation`: whether the invoice should pass, and which rules must fail.

Fixtures 01-14 are consistent documents covering internal, interstate and
export sales, inbound purchases, returns, Simples Nacional, IPI, freight,
discounts, GTIN/CEST and a bare `<NFe>` without protocol. Fixtures 15-20 are
deliberately broken, one rule each.

Regenerate them with:

```bash
node scripts/generate-fixtures.ts
```

The generator does not import the parser, so the expected JSON is an
independent source of truth.
