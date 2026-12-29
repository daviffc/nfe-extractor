# nfe-extractor: system design (pt-BR)

Resumo técnico do projeto, em português. Descreve o código da `main` no commit `09b0ad4`. Os termos
técnicos estão explicados no [glossário](#12-glossário), no fim.

## 1. O problema

Toda empresa que compra ou vende no Brasil recebe NF-e (nota fiscal eletrônica) em XML. Antes de
lançar uma nota no sistema contábil, alguém confere: o CNPJ é válido? A soma dos itens bate com o
total? O CFOP combina com o tipo de operação? Feito à mão, nota por nota, isso é lento e erra.

Este projeto lê o XML da NF-e (layout 4.00) e devolve:

1. um JSON normalizado, com nomes de campo em inglês e independentes das tags da SEFAZ (`vProd` vira
   `grossValue`), validado por um schema Zod;
2. um relatório de conferência com 8 regras configuráveis (dígitos verificadores, somas, fórmula do
   total, CFOP);
3. para uma pasta inteira, um relatório consolidado em Markdown, JSON e CSV, com totais por CFOP, NCM e
   emitente e a lista de inconsistências.

A leitura do XML é **determinística**: não usa IA, não acessa a rede e a mesma entrada sempre gera a
mesma saída. Só a leitura de PDF escaneado (DANFE) usa um modelo de linguagem, num caminho separado e
opcional.

Os 20 XMLs de [`fixtures/`](../fixtures/) são fictícios (empresas inventadas, ambiente de
homologação, texto "DADOS FICTICIOS"). Nenhuma nota real entra no repositório.

## 2. Arquitetura

```mermaid
flowchart LR
  cli[CLI: cli.ts] --> files[files.ts: expandXmlPaths]
  files --> extract
  cli -->|report| report[report.ts: buildBatchReport]
  http[Cliente HTTP] --> server[server.ts]
  server -->|guard| auth[http/auth.ts + http/rate-limit.ts]
  server --> extract[extract.ts: extract]
  extract --> parser[parser.ts: parseNfeXml]
  parser --> schema[schema.ts: InvoiceSchema]
  extract --> rules[validation/: validateInvoice]
  server -->|com DATABASE_URL| store[(storage/: InvoiceStore)]
  store --> pg[(PostgreSQL)]
  server --> obs[observability/: logs + métricas]
  cli -->|pdf| pdf[pdf/extract-pdf.ts]
  pdf --> provider[PdfExtractionProvider: Gemini ou falso]
  pdf --> schema
  pdf --> rules
  provider -.->|só no comando pdf| gemini[(Gemini API)]
```

Um processo só (Node.js). O núcleo (`parser`, `schema`, `validation`, `extract`) é feito de funções
puras, sem entrada e saída; a CLI e o servidor HTTP são duas portas de entrada para ele.

| Arquivo ou pasta | Responsabilidade |
| --- | --- |
| `src/schema.ts` | `InvoiceSchema` (Zod): a forma da nota normalizada. Valores em dinheiro não negativos, documentos só com dígitos, pelo menos um item. |
| `src/parser.ts` | `parseNfeXml()`: XML → objeto. A classe `Reader` lê uma tag e guarda o caminho XML, para que todo erro diga onde está (`$.nfeProc.NFe.infNFe.emit.CNPJ`). |
| `src/validation/` | `rules.ts` (as 8 regras), `documents.ts` (dígitos de CNPJ, CPF e chave de acesso), `index.ts` (`validateInvoice`, que aplica a configuração). |
| `src/extract.ts` | `extract()`: parse + regras. `RulesConfigSchema` valida o arquivo `--rules`. |
| `src/cli.ts`, `src/bin.ts`, `src/files.ts` | Comando `nfe-extract` (`parse`, `check`, `report`, `pdf`), leitura recursiva de pastas e códigos de saída. |
| `src/report.ts` | Relatório de lote: status por arquivo, duplicatas, totais em centavos, CSV e Markdown. |
| `src/server.ts`, `src/serve.ts` | `createExtractorServer()` monta o servidor `node:http`; `serve.ts` lê o ambiente, sobe e trata `SIGINT`/`SIGTERM`. |
| `src/http/` | `ApiKeyAuth` (chave de API) e `FixedWindowRateLimiter` (limite por chave). |
| `src/observability/` | Logger JSON com id da requisição e métricas Prometheus (`ExtractorMetrics`). |
| `src/storage/` | A interface `InvoiceStore` e duas implementações: `PostgresInvoiceStore` e `MemoryInvoiceStore` (testes). |
| `src/pdf/` | Caminho opcional de PDF: interface `PdfExtractionProvider`, `GeminiPdfProvider`, `FakePdfProvider`, prompt e `extractFromPdf` (schema + uma nova tentativa). |

Duas regras organizam o código:

- **O núcleo não sabe de onde vem o XML nem para onde vai o resultado.** CLI, HTTP e testes chamam a
  mesma `extract()`.
- **Nenhum provedor de IA é confiável.** A resposta do modelo passa pelo mesmo `InvoiceSchema` e pelas
  mesmas regras que o XML.

## 3. Fluxo principal: `POST /extract`

1. **Id da requisição** (`resolveRequestId`, `observability/logger.ts`): reaproveita o `X-Request-Id`
   do cliente se for curto e seguro; senão, gera um UUID. Vai no cabeçalho da resposta e em toda linha
   de log.
2. **Guarda** (`guard`, `server.ts`), **antes de ler o corpo**: `ApiKeyAuth.authenticate()` confere a
   chave (`401` com `code` `missing_api_key` ou `invalid_api_key`); depois
   `FixedWindowRateLimiter.take()` conta a requisição (`429` com `Retry-After`). Uma requisição
   recusada não custa parse nem banco.
3. **Leitura do corpo** (`readBody`): soma os bytes enquanto lê e para em 2 MiB
   (`DEFAULT_MAX_BODY_BYTES`) com `413`. Corpo vazio: `400`.
4. **Parse** (`parseNfeXml`):
   - `XMLValidator.validate()` recusa XML malformado, com a linha do erro;
   - `locateRoot()` aceita `nfeProc` (nota autorizada, com protocolo) ou `NFe` sozinha;
   - exige `versao="4.00"`;
   - o `XMLParser` roda com `parseTagValue: false`: todo valor fica como texto, porque CNPJ, CEP e NCM
     têm zeros à esquerda que um número perderia;
   - `Reader.text()`, `number()` e `mapEnum()` leem cada tag e convertem códigos (`tpNF` `1` vira
     `outbound`); tag obrigatória ausente vira `NfeParseError` com o caminho;
   - o objeto montado passa por `InvoiceSchema.safeParse()`. Falhou: `422` com a lista de problemas e
     seus caminhos.
5. **Regras** (`validateInvoice`): para cada regra de `RULES`, a configuração decide se ela roda e com
   qual severidade. `valid` é `false` se houver algum problema com severidade `error`. Com
   `?validate=false`, as regras não rodam.
6. **Métricas**: `recordExtraction()` conta o resultado (`valid`, `invalid`, `unvalidated`) e cada
   regra que falhou.
7. **Gravação, só com banco** (`PostgresInvoiceStore.save`): grava **antes** de responder. Um `200`
   significa que a nota está no banco. Banco fora: `503` com `Retry-After: 5`.
8. **Resposta**: `{ invoice, validation }` e, com banco, `stored: { created, receivedCount }`. No
   evento `close` da resposta, uma linha de log com rota, status, duração e o id da chave.

## 4. Fluxos secundários

**CLI em lote** (`runCli`, `cli.ts`): `expandXmlPaths()` transforma os argumentos em arquivos (pastas
lidas de forma recursiva, só `.xml`, em ordem de caminho). Cada arquivo passa por `extract()`; um erro
num arquivo não para os outros. `parse` imprime o resultado, `check` imprime o veredito por arquivo e
`report` chama `buildBatchReport()`. Códigos de saída: `0` tudo válido, `1` algum inválido ou ilegível,
`2` erro de uso, `3` falha do provedor de IA (só `pdf`).

**Relatório** (`buildBatchReport`, `report.ts`): uma chave de acesso que já apareceu no lote vira
`duplicate` e fica fora dos totais. Os totais por CFOP, NCM e emitente são somados em centavos inteiros
(`CentsAccumulator`). `csvCell()` põe `'` antes de células que começam com `=`, `+`, `-` ou `@`, para
que uma planilha não execute como fórmula um texto vindo do XML.

**PDF escaneado** (`extractFromPdf`, `pdf/extract-pdf.ts`):

1. confere o arquivo: não vazio, até 10 MiB, começa com `%PDF-`;
2. manda o PDF e o prompt ao provedor. O prompt traz um JSON Schema gerado do próprio `InvoiceSchema`
   (`z.toJSONSchema`), então prompt e validação não se separam;
3. a resposta passa por `checkModelOutput()`: JSON válido e `InvoiceSchema`;
4. se falhar, **uma** nova tentativa, com a resposta anterior e a lista de erros;
5. passou no schema: as regras rodam. Elas pegam as leituras erradas típicas, porque chave de acesso e
   CNPJ têm dígito verificador e os itens precisam somar o total;
6. o resultado leva `source: { kind: "llm", provider, attempts }`.

`PdfProviderError` (rede, timeout, 429, 5xx, chave recusada) não é repetido: diz algo sobre o provedor,
não sobre o documento. O CI usa só o `FakePdfProvider`.

## 5. Modelo de dados

Sem banco, nada é guardado. Com `DATABASE_URL`, `migrate()` cria uma tabela na partida
(`SCHEMA_SQL`, `storage/postgres.ts`), dentro de uma transação com `pg_advisory_xact_lock`, para que
duas instâncias subindo juntas não disputem a criação.

| Coluna | Tipo e restrição | Por quê |
| --- | --- | --- |
| `access_key` | `char(44)` `PRIMARY KEY`, `CHECK` de 44 dígitos | A chave de acesso identifica a NF-e no país inteiro. Como chave primária, torna a gravação idempotente. |
| `issuer_cnpj` | `char(14)` | Filtro da listagem. |
| `recipient_document` | `text`, `CPF:...`, `CNPJ:...` ou `FOREIGN:...` | O destinatário pode ter três tipos de documento. |
| `issued_at` | `timestamptz` | Ordenação da listagem. |
| `total_cents` | `bigint`, `CHECK >= 0` | Dinheiro em centavos inteiros, sem erro de ponto flutuante. |
| `valid` | `boolean`, pode ser nulo | Nulo quando a nota foi gravada sem rodar as regras. |
| `invoice`, `validation` | `jsonb` | O documento inteiro e o relatório. O formato já é definido pelo Zod; espelhar em tabelas dobraria o trabalho a cada mudança. |
| `received_count`, `first_received_at`, `last_received_at` | `integer >= 1`, `timestamptz` | Quantas vezes a mesma nota chegou, e quando. |

Índice `(issuer_cnpj, issued_at DESC)` para `GET /invoices?issuer=...`, que lista as mais novas
primeiro.

A gravação é um único comando:

```sql
INSERT INTO nfe_invoices (...) VALUES (...)
ON CONFLICT (access_key) DO UPDATE SET ..., received_count = nfe_invoices.received_count + 1
RETURNING (xmax = 0) AS inserted, received_count
```

`xmax = 0` só é verdadeiro na linha que este comando inseriu; é assim que a API sabe se a nota é nova
(`created: true`) ou um reenvio.

## 6. Tecnologias

| Tecnologia | Uso aqui | Por que esta |
| --- | --- | --- |
| Node.js 22 + TypeScript 6 (strict) | Linguagem e runtime | Tipos checados no CI. O Node 22 roda os scripts `.ts` direto (`scripts/`); o pacote publicado é o JavaScript compilado em `dist/`. |
| `node:http` | Servidor HTTP | Cinco rotas não pedem um framework. O servidor tem 264 linhas e nenhuma dependência para rotear. |
| fast-xml-parser 5 | Leitura do XML | JavaScript puro, sem binário nativo; valida o XML e deixa os valores como texto. |
| Zod 4 | Schema da nota, arquivo de regras, resposta do modelo | Um schema só define o tipo TypeScript, valida em tempo de execução e gera o JSON Schema do prompt. |
| pg (node-postgres) 8 | PostgreSQL opcional | SQL escrito à mão: uma tabela e três consultas. |
| prom-client 15 | Métricas Prometheus | Histogramas e métricas do processo; um registro por servidor, para os testes não se misturarem. |
| Vitest | Testes | Roda TypeScript direto. |
| Docker + Compose | Imagem e ambiente API + PostgreSQL | Build em dois estágios, usuário `node` (sem root), health check. |
| GitHub Actions | CI | Dois jobs: `build` e `docker` (seção 9). |
| Render Blueprint (`render.yaml`) | Demo pública | Configuração pronta; o deploy em si é feito pelo dono do repositório ([deploy.md](deploy.md)). |

## 7. Decisões e alternativas descartadas

As entradas completas estão em [decisions.md](decisions.md). Resumo:

**Parser determinístico em vez de IA para XML.** O XML já é estruturado; um modelo só acrescentaria
custo, latência e a chance de inventar um valor. A IA fica restrita ao PDF escaneado, que não tem
estrutura.

**Somas em centavos inteiros.** `0.1 + 0.2` em ponto flutuante dá `0.30000000000000004`. As regras
(`cents()` em `rules.ts`) e o relatório comparam e somam centavos.

**Regras como uma lista de objetos (`RULES`).** Cada regra tem id, severidade padrão e uma função
`check` pura. Configurar é ligar, desligar ou mudar a severidade por id, sem tocar no código.

**Persistência opcional atrás de uma interface (`InvoiceStore`).** O uso principal é offline (CLI ou
um agente lendo uma pasta). Um banco obrigatório só acrescentaria instalação.

**Upsert pela chave de acesso em vez de "consulta, depois insere".** Duas requisições iguais ao mesmo
tempo veriam "não existe" e inseririam duas vezes. Recusar o reenvio com `409` faria um cliente que
repetiu após um timeout ver erro numa operação que deu certo.

**`503` em vez de responder sem gravar.** O cliente acreditaria que a nota foi registrada. Como gravar
é idempotente, mandar repetir é seguro.

**Chaves de API em vez de contas de usuário.** Os clientes são scripts e agentes, não pessoas num
navegador. Várias chaves ao mesmo tempo permitem trocar uma sem parar o serviço.

**Limite de taxa em janela fixa, em memória, por chave.** Cerca de 40 linhas, sem dependência. Por IP
não serviria: atrás de um proxy todos os clientes têm o mesmo IP. O custo: com N instâncias, o limite
real é N vezes o configurado.

**Logger escrito à mão em vez de pino; sem tracing.** Uma linha por requisição não precisa da
velocidade do pino. Com um processo e uma dependência externa (o banco), o id da requisição e o
histograma por rota já mostram onde o tempo foi gasto.

**Limite de corpo de 2 MiB, parse na thread principal.** Decidido pela medição da seção 10.

## 8. Falhas e concorrência

| Situação | Comportamento | Onde |
| --- | --- | --- |
| XML malformado, outra versão, tag obrigatória ausente | `NfeParseError` com o caminho exato; HTTP `422`, CLI código `1`. | `parseNfeXml`, `Reader` |
| Nota legível, mas com valores incoerentes | `validation.valid: false` e a lista de problemas; HTTP `200`. | `validateInvoice` |
| Um arquivo ruim no meio de uma pasta | Vira `failed` no relatório; os outros são processados. | `runCli`, `buildBatchReport` |
| A mesma nota duas vezes no lote | `duplicate`, fora dos totais, aviso `duplicate-access-key`. | `buildBatchReport` |
| A mesma nota enviada de novo (retry do cliente) | Uma linha só; `receivedCount` sobe. | `PostgresInvoiceStore.save` |
| 20 envios iguais ao mesmo tempo | A chave primária serializa: um insere, os outros atualizam. Coberto por teste. | `test/storage.test.ts` |
| Banco fora do ar | `503` com `Retry-After: 5`, `/health` em `503`, métrica `unavailable`. Uma conexão ociosa que cai não derruba o processo (`pool.on('error')`). | `StoreUnavailableError`, `server.ts` |
| Tabela não pode ser criada na partida | O processo sai com código `1`. | `serve.ts` |
| Duas instâncias sobem juntas | `pg_advisory_xact_lock` serializa a criação da tabela. | `migrate` |
| Modelo devolve JSON inválido ou fora do schema | Uma nova tentativa com a lista de erros; falhou de novo, código `1`. | `extractFromPdf` |
| Gemini fora, lento, 429 ou 5xx | `PdfProviderError`, código `3`, mensagem diz se tentar depois pode resolver. Timeout de 60 s. | `GeminiPdfProvider` |
| Erro inesperado | `500` com o `requestId`; a pilha vai para o log com o mesmo id. | `server.ts` |
| Desligamento | `SIGINT`/`SIGTERM` fecham o servidor e o pool antes de sair. | `serve.ts` |

## 9. Segurança, testes e CI

**Segurança.**

- Toda rota exceto `/health` exige chave (`Authorization: Bearer` ou `X-API-Key`). O servidor não sobe
  sem `API_KEYS`, e cada chave precisa de pelo menos 16 caracteres (`MIN_API_KEY_LENGTH`).
- As chaves ficam só como SHA-256 e são comparadas com `timingSafeEqual`, contra todas as chaves, para
  que o tempo de resposta não revele quanto de um palpite estava certo.
- Log e limite usam um id de 12 caracteres derivado do hash (`apiKeyId`), nunca a chave. Corpo de
  requisição (CNPJs, valores) e caminho bruto (que contém a chave de acesso) não vão para o log.
- Limites: corpo de 2 MiB, PDF de 10 MiB, `limit` de até 100 na listagem, parâmetros validados por
  expressão regular.
- `/metrics` pode exigir um token próprio (`METRICS_TOKEN`). Os rótulos das métricas têm valores
  limitados (padrão de rota, lista fixa de métodos), para que URLs estranhas não criem séries sem fim.
- A chave do Gemini vai no cabeçalho, nunca na URL. `.env`, `private/` e `*.real.xml` estão no
  `.gitignore`.
- O contêiner roda como o usuário `node`.

**Testes**: 13 arquivos, 197 testes (`npx vitest run` em 29/12/2026: 189 passaram e 8 foram pulados,
porque precisam de `DATABASE_URL`; no CI eles rodam contra PostgreSQL real). Cobrem o parser, as
regras, os dígitos verificadores, as 20 fixtures (o JSON esperado vem de um gerador independente de
`src/`, `scripts/generate-fixtures.ts`), CLI, relatório, PDF com o provedor falso, Gemini com `fetch`
falso, autenticação e limite (incluindo acesso negado), observabilidade, servidor e o contrato do
`InvoiceStore`, executado contra a memória e contra o PostgreSQL.

**CI** ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)), em todo push:

1. `build`, com o serviço `postgres:16-alpine`: `npm ci`, lint, typecheck, testes, build, smoke da CLI
   (código `1` para fixture inválida, relatório escrito, `pdf` sem chave sai com `2`), benchmark curto
   no resumo do job e a prova de que o servidor não sobe sem `API_KEYS`.
2. `docker`: constrói a imagem; confere `401` sem chave, extração válida, `X-Request-Id` devolvido,
   métrica e linha de log; roda `scripts/smoke.ts` contra a imagem configurada como a demo; sobe o
   Compose, envia a mesma nota duas vezes, reinicia a API e confere que a nota continua lá.

## 10. Desempenho

`npm run build && npm run bench` (`scripts/bench-extract.ts`) mede o código de `dist/` com notas
sintéticas fictícias. Resultado de [benchmark.md](benchmark.md), de 28/12/2026 (Node 22.24.0, 2 vCPU):

| Medição | Resultado |
| --- | --- |
| `extract()` com 990 itens (705,6 KiB, o máximo legal de itens) | p50 de 89,1 ms |
| `POST /extract`, nota de 2 itens, 8 clientes | 999 req/s |
| `POST /extract`, nota de 990 itens, 32 clientes | 10 req/s, p95 de 13,5 s |
| `report` sobre 2.000 arquivos | 1,63 s, 38 MiB a mais de memória |

O tempo cresce de forma linear com o número de itens, e o parse bloqueia o processo. **Decisão:** o
limite de corpo caiu de 5 MiB para 2 MiB, quase três vezes o tamanho medido da maior nota legal. O
parse continua na thread principal: notas reais são quase sempre pequenas, e escalar é mais um
contêiner.

## 11. Limites conhecidos

- **Só layout 4.00 e modelos 55/65.** Outras versões são recusadas com erro claro.
- **As regras conferem coerência, não a legislação.** Não há cálculo de alíquota por estado nem
  consulta à SEFAZ; uma nota coerente pode ter imposto errado.
- **Assinatura digital não é verificada.** O protocolo de autorização é lido, não conferido.
- **Parse síncrono.** Uma nota grande atrasa as outras requisições do mesmo processo.
- **Limite de taxa por instância e chaves sem escopo.** Toda chave lê e grava; trocar chaves exige
  reiniciar.
- **Sem limite para requisições sem chave.** Numa demo pública, um proxy ou o firewall da plataforma
  deve limitar.
- **PDF sem número de acurácia.** Não há um conjunto rotulado de DANFEs escaneados no repositório, e a
  extração com o Gemini não foi medida.
- **Relatórios por NCM ou CFOP só no lote da CLI.** Os dados gravados no banco ficam em `jsonb`, sem
  tabela de itens.

## 12. Glossário

- **NF-e**: nota fiscal eletrônica, um XML assinado e autorizado pela SEFAZ (secretaria da fazenda do
  estado).
- **DANFE**: a versão impressa (ou em PDF) da NF-e.
- **Chave de acesso**: 44 dígitos que identificam a nota; carregam estado, ano e mês, CNPJ, modelo,
  série, número, código numérico e um dígito verificador.
- **Dígito verificador**: dígito calculado a partir dos outros (aqui, por módulo 11) para detectar erro
  de digitação ou de leitura.
- **CFOP**: código da operação fiscal. O primeiro dígito diz se é entrada (1, 2, 3) ou saída (5, 6, 7)
  e se é dentro do estado, entre estados ou com o exterior.
- **NCM**: código de classificação do produto.
- **ICMS, IPI, PIS, COFINS**: impostos que aparecem por item e no total da nota.
- **Homologação**: ambiente de testes da SEFAZ; notas nele não têm valor fiscal.
- **Schema**: descrição da forma que um dado precisa ter; aqui, escrita com Zod.
- **Determinístico**: a mesma entrada sempre gera a mesma saída.
- **Idempotente**: repetir a operação não muda o resultado; reenviar a mesma nota não duplica a linha.
- **Upsert**: inserir, ou atualizar se a chave já existe, num comando só.
- **Advisory lock**: trava do PostgreSQL identificada por um número, usada para coordenar processos.
- **Janela fixa (rate limit)**: contador que zera a cada minuto; passou do limite, a requisição é
  recusada até a janela virar.
- **Comparação em tempo constante**: comparar segredos sem parar no primeiro caractere diferente, para
  não vazar informação pelo tempo.
- **Prometheus**: formato e ferramenta de métricas; `/metrics` expõe contadores e histogramas em texto.
- **Histograma**: métrica que conta valores em faixas (por exemplo, quantas requisições levaram menos de
  10 ms), o que permite calcular percentis.
- **p50, p95**: percentis; p95 de 100 ms quer dizer que 95% das medições levaram até 100 ms.
- **Fixture**: arquivo de exemplo usado nos testes, com a saída esperada ao lado.
- **Provedor falso**: implementação da interface do modelo que devolve respostas programadas, sem rede.
