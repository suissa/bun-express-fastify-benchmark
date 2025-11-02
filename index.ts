// index.ts — Bun-only (evita ENOENT do timestring chamando o binário local do autocannon)
import Fastify from "fastify";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "bun";

// ===== Parâmetros =====
const PORT_EXPRESS = Number(process.env.PORT_EXPRESS || 3031);
const PORT_FASTIFY = Number(process.env.PORT_FASTIFY || 3032);
const DURATION = Number(process.env.DURATION || 30);      // s
const CONNECTIONS = Number(process.env.CONNECTIONS || 200);
const PIPELINING = Number(process.env.PIPLINING || 1);
const WARMUP = Number(process.env.WARMUP || 5);           // s
const JSON_SIZE = Number(process.env.JSON_SIZE || 0);
const PATHS = (process.env.PATHS || "text,json").split(",").map(s => s.trim());

// ===== Utils =====
function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes === 0) return "0 B";
  const k = 1024, sizes = ["B","KB","MB","GB","TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function toMarkdownTable(rows: any[]) {
  const header = `| Stack | Rota | Req/s (média) | Req/s (máx) | p50 (ms) | p95 (ms) | p99 (ms) | Bytes/s |
|---|---|---:|---:|---:|---:|---:|---:|`;
  const body = rows.map(r =>
    `| ${r.stack} | \`/${r.path}\` | **${r.rpsAvg.toFixed(0)}** | ${r.rpsMax.toFixed(0)} | ${r.p50.toFixed(2)} | ${r?.p95.toFixed(2)} | ${r?.p99.toFixed(2)} | ${formatBytes(r.bytesAvg)}/s |`
  ).join("\n");
  return `${header}\n${body}`;
}

// ===== Autocannon via binário local =====
async function runAutocannon(url: string, opts: { connections: number; duration: number; pipelining?: number; warmup?: number }) {
  const bin = process.platform === "win32"
    ? path.join("node_modules", ".bin", "autocannon.cmd")
    : path.join("node_modules", ".bin", "autocannon");

  // warmup opcional (sem JSON pra simplificar)
  if (opts.warmup && opts.warmup > 0) {
    const warm = spawn({
      cmd: [bin, url, "-c", String(Math.max(1, Math.floor(opts.connections/4))), "-d", String(opts.warmup)],
      stdout: "ignore",
      stderr: "inherit",
    });
    await warm.exited;
  }

  const proc = spawn({
    cmd: [bin, url, "-c", String(opts.connections), "-d", String(opts.duration), "-p", String(opts.pipelining ?? 1), "--json"],
    stdout: "pipe",
    stderr: "inherit",
  });

  const out = await new Response(proc.stdout).text();
  if (!out.trim()) throw new Error("autocannon não retornou JSON");
  return JSON.parse(out);
}

// ===== Servidores =====
async function startExpress() {
  const app = express();
  app.get("/text", (_req, res) => res.type("text/plain").send("ok"));
  app.get("/json", (_req, res) => res.json(JSON_SIZE ? { ok: true, pad: "x".repeat(JSON_SIZE) } : { ok: true }));
  await new Promise<void>(resolve => app.listen(PORT_EXPRESS, resolve));
  // expõe close()
  return {
    close: () => new Promise<void>(resolve => (app as any).close?.(resolve) ?? resolve())
  };
}

async function startFastify() {
  const app = Fastify({ logger: false });
  app.get("/text", async () => "ok");
  app.get("/json", async () => JSON_SIZE ? { ok: true, pad: "x".repeat(JSON_SIZE) } : { ok: true });
  await app.listen({ port: PORT_FASTIFY, host: "0.0.0.0" });
  return {
    close: () => app.close()
  };
}

// ===== Execução de um teste =====
async function runOnce({ stack, baseUrl, path }: { stack: "Express"|"Fastify"; baseUrl: string; path: string }) {
  const url = `${baseUrl}/${path}`;

  // Warmup curto
  await runAutocannon(url, {
    connections: Math.max(1, Math.floor(CONNECTIONS / 4)),
    duration: WARMUP,
    pipelining: PIPELINING,
  });

  // Teste principal
  const result = await runAutocannon(url, {
    connections: CONNECTIONS,
    duration: DURATION,
    pipelining: PIPELINING,
  });

  // Helper pra pegar percentil com fallback
  const getP = (obj: any, key: string, alts: string[] = []) => {
    const v = obj?.[key];
    if (Number.isFinite(v)) return Number(v);
    for (const k of alts) {
      const a = obj?.[k];
      if (Number.isFinite(a)) return Number(a);
    }
    return null; // mantém null se não houver nenhum
  };

  const p50 = getP(result.latency, "p50");
  // p95 pode não vir: tentamos p97.5, p90, p75 como fallback
  const p95 = getP(result.latency, "p95", ["p97.5", "p97_5", "p90", "p75"]);
  const p99 = getP(result.latency, "p99");

  return {
    stack,
    path,
    url,
    rpsAvg: Number(result.requests.average),
    rpsMax: Number(result.requests.max),
    p50,
    p95,
    p99,
    bytesAvg: Number(result.throughput.average),
  };
}

function fmtNum(n: number | null | undefined, digits = 2) {
  return Number.isFinite(Number(n)) ? Number(n).toFixed(digits) : "—";
}

function toComparisonTables(rows: any[]) {
  // agrupa por rota
  const byPath: Record<string, { express?: any; fastify?: any }> = {};
  for (const r of rows) {
    if (!byPath[r.path]) byPath[r.path] = {};
    if (r.stack === "Express") byPath[r.path].express = r;
    if (r.stack === "Fastify") byPath[r.path].fastify = r;
  }

  let md = "";
  for (const path of Object.keys(byPath).sort()) {
    const E = byPath[path].express;
    const F = byPath[path].fastify;
    if (!E || !F) continue; // só mostra rotas com ambos

    const delta = E.rpsAvg > 0 ? ((F.rpsAvg - E.rpsAvg) / E.rpsAvg) * 100 : 0;

    md += [
      `### Rota \`/${path}\``,
      ``,
      `| Métrica | Express | Fastify | Δ Fastify vs Express |`,
      `|---|---:|---:|---:|`,
      `| **Req/s (média)** | ${fmtNum(E.rpsAvg,0)} | ${fmtNum(F.rpsAvg,0)} | **${fmtNum(delta,1)}%** |`,
      `| Req/s (máx) | ${fmtNum(E.rpsMax,0)} | ${fmtNum(F.rpsMax,0)} | — |`,
      `| Latência p50 (ms) | ${fmtNum(E.p50)} | ${fmtNum(F.p50)} | — |`,
      `| Latência p95 (ms) | ${fmtNum(E.p95)} | ${fmtNum(F.p95)} | — |`,
      `| Latência p99 (ms) | ${fmtNum(E.p99)} | ${fmtNum(F.p99)} | — |`,
      `| Throughput (Bytes/s) | ${formatBytes(E.bytesAvg)}/s | ${formatBytes(F.bytesAvg)}/s | — |`,
      ``,
    ].join("\n");
  }
  return md || "_Sem pares Express/Fastify suficientes para comparar._";
}



// ===== Main =====
(async () => {
  const expressSrv = await startExpress();
  const fastifySrv = await startFastify();

  const baseExpress = `http://127.0.0.1:${PORT_EXPRESS}`;
  const baseFastify = `http://127.0.0.1:${PORT_FASTIFY}`;

  const tasks: Promise<any>[] = [];
  for (const p of PATHS) {
    tasks.push(runOnce({ stack: "Express", baseUrl: baseExpress, path: p }));
    tasks.push(runOnce({ stack: "Fastify", baseUrl: baseFastify, path: p }));
  }

  const results = await Promise.all(tasks);
  results.sort((a, b) => (a.stack + a.path).localeCompare(b.stack + b.path));
  console.log("results: ", results);
  const md = [
    `# Benchmark Express vs Fastify (Bun)`,
    ``,
    `**Parâmetros:** \`${CONNECTIONS} conns\`, \`${DURATION}s\` (warmup ${WARMUP}s), pipelining \`${PIPELINING}\`, JSON_SIZE \`${JSON_SIZE}B\`.`,
    ``,
    toComparisonTables(results),
    ``,
    `> Observações: este é um hello-world (sem DB/I/O). Adicione validação/logging/Redis/Postgres para refletir seu cenário real.`,
  ].join("\n");

  console.log("\n" + md + "\n");
  fs.writeFileSync("benchmark-report.md", md, "utf8");

  await expressSrv.close();
  await fastifySrv.close();
  process.exit(0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
