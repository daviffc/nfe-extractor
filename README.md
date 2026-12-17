# nfe-extractor

> 🚧 **Work in progress**

Deterministic extractor for Brazilian electronic invoices (NF-e, layout 4.00).
It turns the invoice XML into a normalized JSON document validated with
[Zod](https://zod.dev), and runs configurable consistency checks on it.
No AI is involved in reading XML: the same input always yields the same output.

See [ROADMAP.md](ROADMAP.md) for what is done and what is next.

## Requirements

- Node.js 22+

## Development

```bash
npm ci
npm run lint
npm test
npm run build
```

## License

[MIT](LICENSE)
