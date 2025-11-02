# Benchmark Express vs Fastify (Bun)

**Parâmetros:** `400 conns`, `45s` (warmup 5s), pipelining `1`, JSON_SIZE `0B`.

### Rota `/json`

| Métrica | Express | Fastify | Δ Fastify vs Express |
|---|---:|---:|---:|
| **Req/s (média)** | 5905 | 5656 | **-4.2%** |
| Req/s (máx) | 17299 | 8474 | — |
| Latência p50 (ms) | 69.00 | 70.00 | — |
| Latência p95 (ms) | 97.00 | 96.00 | — |
| Latência p99 (ms) | 107.00 | 105.00 | — |
| Throughput (Bytes/s) | 1.11 MB/s | 740.02 KB/s | — |
### Rota `/text`

| Métrica | Express | Fastify | Δ Fastify vs Express |
|---|---:|---:|---:|
| **Req/s (média)** | 5660 | 5671 | **0.2%** |
| Req/s (máx) | 8699 | 11018 | — |
| Latência p50 (ms) | 70.00 | 70.00 | — |
| Latência p95 (ms) | 96.00 | 96.00 | — |
| Latência p99 (ms) | 106.00 | 108.00 | — |
| Throughput (Bytes/s) | 1005.97 KB/s | 653.40 KB/s | — |


> Observações: este é um hello-world (sem DB/I/O). Adicione validação/logging/Redis/Postgres para refletir seu cenário real.