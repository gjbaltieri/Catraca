# Catraca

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
```

### 3. Banco de dados e Redis
Suba o PostgreSQL (já aplicando o [schema.sql](schema.sql) na inicialização) e o Redis via Docker:

```bash
docker compose up -d
```

### 4. Instale as dependências e inicie API + Worker

```bash
npm install
```

Em dois terminais:

```bash
# Terminal 1 — API HTTP (porta 3000)
npm run dev

# Terminal 2 — Worker de processamento de pedidos
npm run worker
```

---

## Endpoints

### Eventos
- `POST /events` — Cadastra um evento (`name` >= 3 chars, `price` >= 0, `quantity` inteiro >= 1). Retorna `201`.
- `GET /events` — Lista eventos com estoque disponível (`quantity > 0`).
- `GET /events/:id` — Consulta evento por ID (`400` inválido, `404` inexistente).

### Pedidos e Fila
- `POST /orders` — Requer header `Idempotency-Key` e body `{ eventId, email, quantity }`.
  - `202 Accepted`: pedido criado com status `PENDING` e enfileirado.
  - `200 OK`: reenvio com a mesma `Idempotency-Key` (retorna o pedido original sem duplicar job ou cobrança).
  - `400 Bad Request` / `404 Not Found`.
- `GET /orders/:id` — Consulta o status do pedido (`PENDING`, `CONFIRMED` ou `SOLD_OUT`).
- `GET /dlq` — Lista jobs que esgotaram todas as tentativas e foram movidos para a Dead Letter Queue (`orders-dlq`).

---

## Testes

Executa testes unitários e de integração HTTP + Redis/Worker (incluindo testes de concorrência com 50 compradores simultâneos e DLQ):

```bash
npm test
```

Para saída resumida:

```bash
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
- **Consistência pós-worker:** `25 CONFIRMED`, estoque final `0` (**zero overselling**).

> *Nota: Em testes com PostgreSQL remoto (cloud com SSL), o throughput HTTP medido foi de `10.7 req/s` (`p50=5.2 s`) devido à latência de rede no `INSERT PENDING`; com o banco local no Docker, a API atingiu `432.8 req/s`.*
