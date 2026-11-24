# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**Arken** — corporate management system for **Vale Sol Agronegócio** (a veterinary/agro
retail group: brands **VS** = Vale do Sol and **MM** = Multimundo, 7 stores). Full-stack
Next.js 14 App Router with session authentication. The shared gerencial account can access
all modules; the shared comercial account is read-only and limited to /demanda-cliente.
Every module is
fed by **XLSX reports exported from the client's ERP** — there is no live ERP integration;
the analyst uploads spreadsheets and the app parses, reconciles and analyzes them.

Unauthenticated requests go to `/login`; after login, `/` routes gerencial to `/dre` and comercial to `/demanda-cliente`. Six modules (see `src/components/Shell.tsx` nav):

| Route | Module | Feeds from |
|-------|--------|-----------|
| `/dre` | DRE Gerencial (cash-basis P&L) | CashFlow Analítico XLSX (single source) |
| `/fluxo-de-caixa` | Fluxo de Caixa (cash ledger tree) | CashFlow Analítico XLSX |
| `/controle-compras` | Controle de Compras (purchase budget) | Pedidos manuais + "Pagamentos a Efetuar" XLSX |
| `/risco-cliente` | Risco de Cliente (credit scoring) | "Títulos a Receber" XLSX — see [docs/RISCO_CLIENTE.md](docs/RISCO_CLIENTE.md) |
| `/analise-comercial` | Análise Comercial (margin/ABC/turnover) | Preço, ABC de Estoque, ABC de Vendas XLSX |
| `/demanda-cliente` | Demanda por Cliente (per-client demand) | relatório COMERCIAL XLSX |

## Commands

```bash
npm run dev          # dev server at http://localhost:3000
npm run build        # production build (runs: prisma generate && prisma db push --accept-data-loss && next build)
npm run db:studio    # Prisma Studio (visual DB editor)
git push             # triggers Vercel auto-deploy (branch main)
```

No test suite. Type-check only via `npm run build`. Repo: `github.com/Sav-Coelho/prism-vale-sol-agronegocio`.

## Architecture

Pages and API routes in the same Next.js project. Deployed on Vercel (hobby), DB on Neon
PostgreSQL free tier (`sa-east-1`). Charts via **Recharts**. XLSX parsing via **`xlsx`**
(SheetJS). No UI library.

**Key env vars:**
- `DATABASE_URL` — Neon connection pooling URL (runtime)
- `DIRECT_URL` — Neon direct URL (used by `prisma db push` at build)
- `AUTH_SECRET` — session JWT signing secret (minimum 24 characters)
- `SEED_GERENCIAL_PASSWORD` / `SEED_COMERCIAL_PASSWORD` — initial shared-account passwords, used only while `User` is empty

Schema is managed with `prisma db push` (no migration files). `prisma.ts` is a **plain
PrismaClient singleton — no global seed**. The two shared users are seeded on the first login
when the User table is empty. Reference data is created lazily where needed (e.g.
`/api/compras/config` seeds default buyers/categories on first read).

## Critical TypeScript Constraint

The Vercel build target does **not** support `for...of` on `Map`/`Set` or spread of `Set`.
Always use `Array.from()`:

```typescript
// ❌ breaks on Vercel build
const arr = [...set]
for (const [k, v] of map) { }

// ✅ correct
const arr = Array.from(set)
Array.from(map.entries()).forEach(([k, v]) => { })
```

## Data model (prisma/schema.prisma)

25 models, grouped by module. All numeric money is `Float`. No cross-module FKs except
`Client → Sale → Unit`.

**Credit / Risco de Cliente**
- `Unit` — business unit (`name` unique). `Client` — customer registry, `code` (ERP) unique
  = stable dedup key. `Sale` — one receivable title per row: `externalId`
  (`TITULO::PARCELA::VECTO::FILIAL`; report rows sharing the key are summed into one Sale),
  `amount` (= VLR LÍQUIDO owed), `dueDate`, `paidDate`,
  `paymentStatus` (`PENDING`/`PAID`/`OVERDUE`/`DEFAULTED`), `@@unique([clientId, externalId])`.

**DRE (cash-basis P&L)**
- `DreEntry` — one classified cash event: `unit`, `kind` (`RECEITA`/`DEDUCAO`/`JUROS`/`EXP`),
  `line` (DRE line key: CMV, ADM, PESSOAL, LOG, COM, IMPOSTOS, FIN, INVEST, SOCIO, NAOOP,
  DIFCAIXA, INTRAGRUPO…), `sub` (subaccount), `supplier`, `year`, `month`, `amount`.

**Fluxo de Caixa (independent of DRE)**
- `CashflowEntry` — accounting cash ledger aggregated by `(filial, tipo E/S, c1..c6, month)`.
  `amount` signed (E +, S −). Never touches `DreEntry`.

**Análise Comercial** (all keyed by product `code`)
- `ProductPrice` (retail price), `StockItem` (qty, unitCost, totalValue), `SalesAbcItem`
  (qtySold, totalValue, avgUnit, abcClass A/B/C).

**Controle de Compras**
- `Comprador` (buyer + monthly limit), `PurchaseOrder` (manual order; `datas` JSON = explicit
  installment due-dates), `PurchaseCommit` (ERP boletos to pay — the "real committed" spend;
  wipe-and-replace), `Fornecedor`, `PurchaseCategoria`, `PurchaseSetting` (key/value, e.g.
  `metaCmvPct`).

**Demanda por Cliente**
- `DemandEntry` — `(cliente × produto × month)` aggregate from the COMERCIAL report.

**Access and adjustments**
- `User` — shared accounts with bcrypt password hashes and `gerencial` / `comercial` roles. Session cookie `arken_session` is HTTP-only, valid for 12 hours and renewed during use.
- `DreAjuste` — manual DRE reconciliation adjustments.

**Faturas de cartão** (Fluxo de Caixa › Cartões, since 11/2026)
- `CaixaLancamento` — every SAÍDA line of the CashFlow Analítico realizado, with the DreEntry
  bucket it fell into (unit/kind/line/sub/supplier/month). Written by `POST /api/dre/import`
  together with `DreEntry`, for the same months. `chave` is stable across re-imports.
- `Cartao` (bank + last 4 digits, optional paying `filial`), `CartaoFatura` (one uploaded invoice;
  `hash` = SHA-256 of the PDF, unique), `CartaoItem` (one invoice line; `caminho` = chosen
  account path, null = not classified), `CartaoVinculo` (manual link invoice ↔ cash line),
  `CartaoRegra` (memory: merchant → last account used, offered as suggestion).

**Also present but not central**: `Receivable`, `Payable` (raw ERP title imports; the active
credit flow uses `Sale`, and compras uses `PurchaseCommit`).

## Modules — internals

### DRE Gerencial (`/dre`)
Cash-basis managerial P&L, monthly columns, consolidated + per unit. **Single source** =
CashFlow Analítico XLSX. `POST /api/dre/import` detects the file type and rebuilds:
- **CashFlow Analítico** (`isCashflowAnaliticoFile`) → `buildDreFromCashflow` classifies every
  cash line into a DRE line. By default it replaces only the months in the file; `?escopo=tudo` rebuilds the whole `DreEntry` table. This carries
  the client-specific "depurações" (FCA vehicle financing split principal→INVEST / juros→FIN;
  Multmunde intragroup excluded; inter-store transfers dropped; customer reimbursement netted
  in DEDUCAO, never negative; Orga Log = CMV; interest received on its own JUROS line).
- Legacy paths still handled: classified expense report (`parseExpenseReport`, contador's
  chart of accounts) and raw payment/receipt reports (`parseDre` + `classifyExpense` heuristic).
- `GET /api/dre` builds the structured statement (RECLIQ, MC, LUCROOP, EBITDA, LL) per scope
  with `byMonth` maps and supplier drill-down. Line labels in `src/lib/dre-classifier.ts`.
  At read time it adds `DreAjuste` and the card-invoice swap (`ajustesCartaoDre`, see Fluxo de
  Caixa › Cartões). If the card part fails, the DRE is served without it.

### Fluxo de Caixa (`/fluxo-de-caixa`)
Read-only view of the accounting cash ledger — **separate from the DRE**, never mixed.
`POST /api/cashflow-analitico/import` wipe-and-replaces `CashflowEntry`. `GET
/api/cashflow-analitico` serves a 6-level classification tree (entradas E / saídas S) with
monthly breakdown, per filial + CONSOLIDADO. (Legacy `cash-flow/*` routes exist from an
earlier daily-series design.)

**Cartões tab** (`src/components/CartoesPanel.tsx`, `/api/cartao/*`, gerencial only). Finance
uploads a card invoice PDF, which is read in the browser. Itaú Empresas is read from the PDF
text with pdf.js. Safra Empresas has no usable text (Type3 fonts with obfuscated ToUnicode), so it
goes through OCR with tesseract.js. Both libraries load from the CDN on demand. The pure parsers
live in `lib/cartao-parser.ts`. An invoice is saved only when the sum of its items matches its
total. Each item is then classified into an account of the chart actually used in the CashFlow
(`planoDeContas`).

The DRE swap lives in `lib/cartao-conciliacao.ts` and is pure and tested by
`auditoria/cartao-conciliacao-teste.ts`. **Hard rule: never count twice.** A classified item enters
the DRE only by removing the same amount from a `CaixaLancamento` line that paid the invoice, in
the same month and unit, so the swap sums to zero in every invoice. The payment is found in this
order:
1. a manual link;
2. 1–4 lines summing exactly to the invoice total, from 3 days before to 7 days after the due date;
3. item-by-item exact-value matches at the card's filial, with the remainder optionally covered by
   another exact sum.

Items without a found payment stay out of the DRE. The swap applies only from 2026-11
(`CARTAO_DESDE`), so closed months never change.

### Controle de Compras (`/controle-compras`)
Purchase budget vs. committed spend. `GET /api/compras/analytics` projects, per month ×
category, the ERP boletos (`PurchaseCommit`, imobilizado excluded) plus manual order
installments (`installments()` in `src/lib/compras.ts` — explicit `datas` preferred, else
`primeiraDias`/`intervaloDias`). **Monthly limit = metaCmvPct × net revenue** pulled from the
DRE (avg of prior 3 months if available, else prior month, else latest — flagged). CRUD:
`/api/compras/pedidos`, `/api/compras/config`, import via `/api/compras/import-pagamentos`.
`/api/compras/reposicao` suggests restock qty by turnover (curve-A ruptures first).

### Risco de Cliente (`/risco-cliente`)
Bayesian default scoring, `Beta(2,2)` prior; `score = α/(α+β)`; open-balance clients capped
at grade B (▼). Full deep-dive: **[docs/RISCO_CLIENTE.md](docs/RISCO_CLIENTE.md)**.
`GET /api/credit`, `GET /api/credit/aggregate-risk`, `POST /api/credit/import`,
`POST /api/credit/reset`.

### Análise Comercial (`/analise-comercial`)
Cross-joins price × stock × sales by product `code`. `GET /api/commercial/analytics` returns
margin rows (`(price−cost)/price`), ABC with cumulative share, turnover (`qtySold/qtyStock`,
months-coverage over a 6-month period, status stockout/rupture/low/healthy/excess), and a
master table joining all three. Imports: `/api/commercial/{prices,stock,sales-abc}` (each
wipe-and-replace). Uploader UI in `src/components/CommercialUploader.tsx`.

### Demanda por Cliente (`/demanda-cliente`)
Per-client demand from the COMERCIAL report (only leaf rows with a DATA are real sales).
`GET /api/demanda` supports `?vendedor=&years=&months=` (1 year = simple view, 2 = YoY),
ranks clients (ABC, status Novo/Sumiu/Em queda/Crescendo, real margin via stock cost) and
sellers. `?cliente=CODE` = per-client detail. `POST /api/demanda/import` replaces **only the
(year, month) present in the payload**; accepts multipart (small) or JSON batches (large
files parsed client-side).

## XLSX import conventions

- Parsers detect the report by header (never by filename): e.g. `VECTO+EMISSÃO` = receivable,
  `VENCTO+ENTRADA` = payable, `FILIAL+TIPO+CLASSIF_CONTABIL` = cashflow analítico.
- Header matching is accent/case-insensitive (`normalize('NFD')…toUpperCase()`), resilient to
  column reordering (indexed by name).
- Brazilian number format `1.234,56` and Excel date serials are handled in each parser.
- Most imports are **wipe-and-replace** per scope; credit import is **incremental
  cross-snapshot reconciliation**; demanda is **replace-by-period**.
- Long imports set `export const maxDuration = 60` and insert in chunks (2000–3000 rows) to
  fit Vercel's serverless limits.

## UI patterns

No UI library — inline styles + classes from `globals.css` (`.card`, `.btn`, `.btn-primary`,
`.btn-danger`, `.btn-sm`, `.badge`, `.form-input`, `.form-select`, `.table-wrap`, `.toast`,
`.page-header`, `.page-title`, `.page-eyebrow`, `.empty-state`, `.metric-card`, `.grid-2`,
`.grid-3`, `.card-accent-yellow`). `Shell.tsx` = collapsible sidebar (state in localStorage)
+ topbar. Fonts: **Inter** (`--font-sans`) + **DM Serif Display** (`--font-serif`, used for
big metric numbers). App title: "Arken · Vale Sol Agronegócio". Favicon: `src/app/icon.svg`.
Many pages keep a local color palette `C` (navy/yellow/gold/green/red/amber) inline.
