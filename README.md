# Catraca

[![CI](https://github.com/gjbaltieri/catraca/actions/workflows/ci.yml/badge.svg)](https://github.com/gjbaltieri/catraca/actions/workflows/ci.yml)

API de venda e reserva de ingressos projetada para **alta concorrência**, **idempotência** e **zero overselling**, utilizando **Node.js + TypeScript**, **Express**, **PostgreSQL** e **BullMQ + Redis**.

---

## Arquitetura

O fluxo de compra é desacoplado para absorver picos de requisições sem sobrecarregar as transações do banco de dados:

```text
Cliente
  │
  ▼ POST /orders (Idempotency-Key)
API Express
  ├─► PostgreSQL: grava pedido como PENDING (ou retorna existente se chave repetida)
  ├─► Redis (BullMQ): enfileira job com jobId = order-<id>
  └─◄ Responde 202 Accepted imediatamente (ou 200 OK na idempotência)

Worker (src/workers/ordersWorker.ts)
  ├─► Consome fila "orders" (concorrência: 5)
  ├─► PostgreSQL (transação com SELECT ... FOR UPDATE no pedido e no evento)
  │     ├─ saldo suficiente ──► debita estoque e atualiza pedido para CONFIRMED
  │     └─ saldo insuficiente ─► atualiza pedido para SOLD_OUT
  └─► Falha transitória de infra ──► Retry com backoff exponencial (3x) ──► orders-dlq
```

---

## Stack

- **Runtime / Linguagem:** Node.js + TypeScript (`tsx`)
- **HTTP:** Express 5 + Zod
- **Banco de Dados:** PostgreSQL (`pg`) com constraints e transações `FOR UPDATE`
- **Fila / Cache:** Redis + BullMQ (`orders` e `orders-dlq`)
- **Testes:** `node:test` (`tsx --test`)

---

## Como rodar localmente

### 1. Pré-requisitos
- Node.js 20+
- Docker (sobe PostgreSQL 16 + Redis 7 via `docker-compose.yml`)

### 2. Variáveis de ambiente
Crie um arquivo `.env` na raiz com base no [.env.example](.env.example):

```env
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/catraca
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
# Alternativa para Redis em nuvem (ex.: Upstash / Render — suporta redis:// e rediss:// com TLS):
# REDIS_URL=rediss://default:senha@host:6379

PORT=3000
# Opcional (deploy single-process, ex.: Render Free): sobe o Worker junto no processo da API
# EMBED_WORKER=true
```

| Variável | Padrão | Descrição |
|---|---|---|
| `DATABASE_URL` | — | String de conexão PostgreSQL (SSL desativado automaticamente em `localhost`/`127.0.0.1` e ativado em hosts remotos como Neon) |
| `REDIS_HOST` / `REDIS_PORT` | `127.0.0.1` / `6379` | Host e porta do Redis local (usados quando `REDIS_URL` não está definida) |
| `REDIS_URL` | — | URL completa do Redis gerenciado (`redis://` ou `rediss://` com TLS e autenticação) |
| `PORT` | `3000` | Porta HTTP da API Express |
| `EMBED_WORKER` | `false` | Quando `"true"`, inicia o Worker BullMQ dentro do mesmo processo da API (útil em planos gratuitos como Render Free, onde *background workers* separados são pagos) |

### 3. Banco de dados e Redis
Suba o PostgreSQL (já aplicando o [schema.sql](schema.sql) na inicialização) e o Redis via Docker:

```bash
docker compose up -d
```

### 4. Instale as dependências e inicie API + Worker

```bash
npm install
```

Em dois terminais (desenvolvimento com *hot reload*):

```bash
# Terminal 1 — API HTTP + Painel Web em http://localhost:3000
npm run dev

# Terminal 2 — Worker de processamento de pedidos
npm run worker
```

Em produção (sem `watch`):

```bash
# Processos separados (recomendado)
npm start
npm run start:worker

# Ou em processo único (ex.: Render Free, definindo EMBED_WORKER=true no ambiente)
npm start
```

---

## Endpoints

- `GET /` — Painel técnico web interativo ([public/index.html](public/index.html)) para simular rajadas concorrentes, testar idempotência e inspecionar eventos/pedidos.

### Eventos
- `POST /events` — Cadastra um evento com body `{ name, price, quantity }` (`name` >= 3 chars, `price` >= 0, `quantity` inteiro >= 1). Retorna `201` com o registro criado (`id`, `eventname`, `price`, `quantity`, `created_at`).
- `GET /events` — Lista apenas eventos com estoque disponível (`quantity > 0`), ordenados por `created_at ASC`.
- `GET /events/:id` — Consulta evento por ID, inclusive quando já esgotado (`quantity = 0`). Retorna `200`, `400` (ID inválido) ou `404` (inexistente).

### Pedidos e Fila
- `POST /orders` — Requer header `Idempotency-Key` e body `{ eventId, email, quantity }`.
  - `202 Accepted`: pedido criado com status `PENDING` e enfileirado.
  - `200 OK`: reenvio com a mesma `Idempotency-Key` (retorna o pedido original sem duplicar job ou cobrança).
  - `400 Bad Request` / `404 Not Found`.
- `GET /orders/:id` — Consulta o status do pedido (`PENDING`, `CONFIRMED` ou `SOLD_OUT`).
- `GET /dlq` — Lista jobs que esgotaram todas as tentativas e foram movidos para a Dead Letter Queue (`orders-dlq`).

### Saúde e Observabilidade
- `GET /health` — Verifica conectividade ativa com o PostgreSQL (`SELECT 1`) e com o Redis/BullMQ (ambos com timeout de `2s` via `withTimeout`).
  - `200 OK`: `{ status: "ok", postgres: "up", redis: "up", timestamp }`.
  - `503 Service Unavailable`: `{ status: "degraded", postgres: "up" | "down", redis: "up" | "down", timestamp }` quando alguma dependência está indisponível ou excede o timeout.

---

## Testes

A suíte conta com **50 testes em 13 suítes** (**26 unitários** em 6 suítes + **24 de integração E2E** em 7 suítes).

### Testes unitários (sem Docker / banco / Redis)
Executam [src/main.test.ts](src/main.test.ts) e [src/repository/eventsRepository.test.ts](src/repository/eventsRepository.test.ts) com mocks em memória (`~300 ms`), sem depender de infraestrutura externa:

```bash
npm test
# ou com saída resumida:
npm run test:unit
```

### Testes de integração E2E e suíte completa (requer PostgreSQL + Redis ativos)
Os testes em [src/routes.test.ts](src/routes.test.ts) sobem processos reais da API e do Worker contra PostgreSQL e Redis reais para validar comportamentos que mocks não conseguem provar: lock pessimista (`SELECT ... FOR UPDATE`), constraints de banco (`23505` de idempotência e `23503` de chave estrangeira), disputa simultânea de 50 compradores no BullMQ, encaminhamento para a `orders-dlq` e degradação/timeout de `GET /health`.

Garanta que `docker compose up -d` (ou suas instâncias locais/cloud) esteja em execução antes de rodar:

```bash
# Somente integração E2E (24 testes)
npm run test:e2e

# Suíte completa: unitários + E2E (50 testes)
npm run test:all

# Suíte completa com saída resumida
npm run test:short
```

---

## Benchmark

O script [scripts/benchmark.ts](scripts/benchmark.ts) cria um evento, dispara um lote simultâneo de `POST /orders` com `Idempotency-Key` únicas e aguarda o Worker processar para validar a consistência do estoque.

Com a API e o Worker rodando:

```bash
npm run benchmark
```

Parâmetros opcionais via variáveis de ambiente:
- `BASE_URL` (padrão: `http://127.0.0.1:3000`)
- `BENCH_REQUESTS` (padrão: `200`)
- `BENCH_CONCURRENCY` (padrão: `50`)
- `BENCH_TICKETS` (padrão: `25`)

### Resultado observado (200 requisições, concorrência 50, 25 ingressos — PostgreSQL + Redis locais via Docker)

- **Status HTTP:** `200x 202 Accepted` (0 erros 500)
- **Tempo total (recepção HTTP):** `462.1 ms`
- **Throughput:** `432.8 req/s`
- **Latência HTTP:** `min=56.6 ms | avg=100.8 ms | p50=84.4 ms | p95=185.0 ms | p99=198.1 ms | max=204.8 ms`
- **Consistência pós-worker:** `25 CONFIRMED` e `175 SOLD_OUT` (`200/200` pedidos liquidados), estoque final `0` (**zero overselling**).

> *Nota: Em testes com PostgreSQL remoto (cloud com SSL), o throughput HTTP medido foi de `10.7 req/s` (`p50=5.2 s`) devido à latência de rede no `INSERT PENDING`; com o banco local no Docker, a API atingiu `432.8 req/s`.*

---

## Modelo de dados

Definido em [schema.sql](schema.sql):

| Tabela | Colunas principais e garantias de integridade |
|---|---|
| `events` | `id` (PK), `eventName`, `price` (`CHECK (price >= 0)`), `quantity` (`CHECK (quantity >= 0)` — impede estoque negativo no banco), `created_at`, `updated_at`, `published_at` |
| `orders` | `id` (PK), `event_id` (FK → `events.id`), `customer_email`, `quantity` (`CHECK (quantity > 0)`), `status` (`PENDING` \| `CONFIRMED` \| `SOLD_OUT`), `idempotency_key` (`UNIQUE` — impede pedidos duplicados), `created_at` |

---

## Estrutura do projeto

```text
catraca/
├── .github/
│   └── workflows/
│       └── ci.yml                             # CI no GitHub Actions (tsc, unitários e E2E com Postgres + Redis)
├── docker-compose.yml                         # PostgreSQL 16 (aplica schema.sql) + Redis 7
├── schema.sql                                 # Tabelas events e orders com constraints e índices
├── .env.example                               # Exemplo de variáveis de ambiente
├── package.json
├── tsconfig.json
├── public/
│   └── index.html                             # Painel técnico interativo de concorrência
├── scripts/
│   ├── benchmark.ts                           # Teste de carga concorrente + verificação de estoque
│   └── compact-reporter.mjs                   # Reporter compacto e colorido para node:test
└── src/
    ├── main.ts                                # API Express, Zod, /health, EMBED_WORKER e shutdown gracioso
    ├── main.test.ts                           # Testes unitários dos repositórios de pedidos e withTimeout (21 testes)
    ├── routes.test.ts                         # Testes E2E HTTP + Worker + Concorrência + DLQ + /health (24 testes)
    ├── database/
    │   └── connection.ts                      # Pool PostgreSQL com detecção automática de SSL
    ├── helper/
    │   └── timeOut.ts                         # Utilitário de timeout para healthchecks de Postgres e Redis
    ├── queue/
    │   └── ordersQueue.ts                     # Filas BullMQ (REDIS_URL/TLS ou host/port, retry exponencial e orders-dlq)
    ├── repository/
    │   ├── eventsRepository.ts                # Criação e consulta de eventos
    │   ├── eventsRepository.test.ts           # Testes unitários de eventos (5 testes)
    │   └── ordersRepository.ts                # Pedido PENDING idempotente e processamento FOR UPDATE
    └── workers/
        └── ordersWorker.ts                    # createOrdersWorker (standalone ou embutido), DLQ e shutdown gracioso
```
