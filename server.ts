// index.ts — benchmark com I/O + MongoDB (Bun-safe: autocannon via binário)
import Fastify from "fastify";
import express from "express";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { spawn } from "bun";

/** ===== Config ===== */
const PORT_EXPRESS = Number(process.env.PORT_EXPRESS || 3031);
const PORT_FASTIFY = Number(process.env.PORT_FASTIFY || 3032);
const DURATION = Number(process.env.DURATION || 30);
const CONNECTIONS = Number(process.env.CONNECTIONS || 200);
const PIPELINING = Number(process.env.PIPELINING || 1);
const WARMUP = Number(process.env.WARMUP || 5);
const JSON_SIZE = Number(process.env.JSON_SIZE || 0);
const MONGODB_URI = process.env.MONGODB_URI || "mongodb://suissa:VailaAmigao_88345@localhost:27666/bun-benchmark?authSource=admin";
const MONGO_DB = process.env.MONGO_DB || ""; // se vazio, usa da URI
const MONGO_COLL = process.env.MONGO_COLL || "bench_items";
const IO_SAMPLE_FILE = process.env.IO_SAMPLE_FILE || "/tmp/bench-sample.bin";
const IO_SAMPLE_SIZE = Number(process.env.IO_SAMPLE_SIZE || 512 * 1024); // 512KB
// Rotas default: text,json,io-read,io-write,mongo-find,mongo-insert
const PATHS = (process.env.PATHS || "text,json,io-read,io-write,mongo-find,mongo-insert")
  .split(",").map(s => s.trim());

/** ===== Helpers ===== */
function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes === 0) return "0 B";
  const k = 1024, sizes = ["B","KB","MB","GB","TB"]; const i = Math.floor(Math.log(bytes)/Math.log(k));
  return `${(bytes/Math.pow(k,i)).toFixed(2)} ${sizes[i]}`;
}
function fmtNum(n: number | null | undefined, d = 2) {
  return Number.isFinite(Number(n)) ? Number(n).toFixed(d) : "—";
}
function toComparisonTables(rows: any[]) {
  const byPath: Record<string, { express?: any; fastify?: any }> = {};
  for (const r of rows) { 
    const stack = r.stack.toLowerCase() as 'express' | 'fastify';
    (byPath[r.path] ||= {} as any)[stack] = r; 
  }
  let md = "";
  for (const p of Object.keys(byPath).sort()) {
    const E = byPath[p].express, F = byPath[p].fastify;
    if (!E || !F) continue;
    const delta = E.rpsAvg > 0 ? ((F.rpsAvg - E.rpsAvg)/E.rpsAvg)*100 : 0;
    md += [
      `### Rota \`/${p}\``,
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

/** ===== Autocannon via bin local (robusto contra cache global) ===== */
function resolveAutocannonBin(): string {
  try {
    const pkgPath = require.resolve("autocannon/package.json");
    const pkgDir = path.dirname(pkgPath);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const binRel = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.autocannon ?? null);
    if (binRel) {
      const abs = path.join(pkgDir, binRel);
      if (fs.existsSync(abs)) return abs;
    }
  } catch {}
  const fallback = process.platform === "win32"
    ? path.join("node_modules",".bin","autocannon.cmd")
    : path.join("node_modules",".bin","autocannon");
  if (fs.existsSync(fallback)) return fallback;
  throw new Error("autocannon não encontrado. Rode: `bun add -D autocannon@^7`");
}
async function runAutocannon(url: string, opts: { connections: number; duration: number; pipelining?: number; warmup?: number }) {
  const bin = resolveAutocannonBin();
  if (opts.warmup && opts.warmup > 0) {
    const warm = spawn({ cmd: [bin, url, "-c", String(Math.max(1, Math.floor(opts.connections/4))), "-d", String(opts.warmup)],
      stdout: "ignore", stderr: "inherit" });
    await warm.exited;
  }
  const proc = spawn({ cmd: [bin, url, "-c", String(opts.connections), "-d", String(opts.duration), "-p", String(opts.pipelining ?? 1), "--json"],
    stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  if (!out.trim()) throw new Error("autocannon não retornou JSON");
  return JSON.parse(out);
}
function getP(obj: any, key: string, alts: string[] = []) {
  const v = obj?.[key]; if (Number.isFinite(v)) return Number(v);
  for (const k of alts) { const a = obj?.[k]; if (Number.isFinite(a)) return Number(a); }
  return null;
}
async function runOnce({ stack, baseUrl, path }: { stack: "Express"|"Fastify"; baseUrl: string; path: string }) {
  const url = `${baseUrl}/${path}`;
  await runAutocannon(url, { connections: Math.max(1, Math.floor(CONNECTIONS/4)), duration: WARMUP, pipelining: PIPELINING });
  const result = await runAutocannon(url, { connections: CONNECTIONS, duration: DURATION, pipelining: PIPELINING });

  return {
    stack, path, url,
    rpsAvg: Number(result.requests.average),
    rpsMax: Number(result.requests.max),
    p50: getP(result.latency, "p50"),
    p95: getP(result.latency, "p95", ["p97.5","p97_5","p90","p75"]),
    p99: getP(result.latency, "p99"),
    bytesAvg: Number(result.throughput.average),
  };
}

/** ===== MongoDB client ===== */
let mongoClient: MongoClient | null = null;
let collection: import("mongodb").Collection | null = null;

async function initMongo() {
  if (mongoClient) return;
  mongoClient = new MongoClient(MONGODB_URI, {
    maxPoolSize: 100, minPoolSize: 0, // ajuste conforme teu cenário
    retryWrites: true,
  });
  await mongoClient.connect();
  const dbName = MONGO_DB || (new URL(MONGODB_URI).pathname.replace(/^\//,"") || "test");
  const db = mongoClient.db(dbName);
  collection = db.collection(MONGO_COLL);

  // Index leve para find por _id e timestamp
  await collection.createIndex({ _id: 1 });
  await collection.createIndex({ ts: -1 });

  // semente inicial (evita cache trivial só com um doc)
  const bulk = collection.initializeUnorderedBulkOp();
  for (let i = 0; i < 1000; i++) {
    bulk.insert({
      _id: new ObjectId(),
      kind: "seed",
      ts: new Date(),
      pad: "x".repeat(Math.min(JSON_SIZE, 2048)),
    });
  }
  try { await bulk.execute(); } catch { /* ignora duplicatas se já rodou */ }
}

/** ===== I/O helpers ===== */
let cachedSample: Buffer | null = null;
async function ensureSampleFile() {
  try { await fsp.access(IO_SAMPLE_FILE); }
  catch {
    const buf = crypto.randomBytes(IO_SAMPLE_SIZE);
    await fsp.writeFile(IO_SAMPLE_FILE, buf);
  }
  if (!cachedSample) {
    cachedSample = await fsp.readFile(IO_SAMPLE_FILE);
  }
}

/** ===== Servidores ===== */
async function startExpress() {
  await initMongo();
  await ensureSampleFile();
  const app = express();

  app.get("/text", (_req: any, res: { type: (arg0: string) => { (): any; new(): any; send: { (arg0: string): any; new(): any; }; }; }) => res.type("text/plain").send("ok"));
  app.get("/json", (_req: any, res: { json: (arg0: { ok: boolean; pad: string; } | { ok: boolean; pad?: undefined; }) => any; }) => res.json(JSON_SIZE ? { ok: true, pad: "x".repeat(JSON_SIZE) } : { ok: true }));

  app.get("/io/read", async (_req: any, res: { type: (arg0: string) => { (): any; new(): any; send: { (arg0: Buffer<ArrayBufferLike> | null): void; new(): any; }; }; }) => {
    // lê de cache em memória (simula hot path com I/O inicial)
    res.type("application/octet-stream").send(cachedSample);
  });

  app.get("/io/write", async (_req: any, res: { json: (arg0: { ok: boolean; }) => void; }) => {
    const tmp = path.join("/tmp", `bench-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
    const buf = crypto.randomBytes(64 * 1024);
    await fsp.writeFile(tmp, buf);
    await fsp.unlink(tmp);
    res.json({ ok: true });
  });

  app.get("/mongo/find", async (_req: any, res: { json: (arg0: { ok: boolean; hit: boolean; }) => void; }) => {
    const id = new ObjectId(); // rotaciona: 50% hit/50% miss é ok para teste
    const doc = await collection!.findOne({ _id: id }) || null;
    res.json({ ok: true, hit: !!doc });
  });

  app.get("/mongo/insert", async (_req: any, res: { json: (arg0: { ok: boolean; insertedId: any; }) => void; }) => {
    const doc = { kind: "req", ts: new Date(), pad: "x".repeat(Math.min(JSON_SIZE, 2048)) };
    const r = await collection!.insertOne(doc);
    res.json({ ok: true, insertedId: r.insertedId });
  });

  await new Promise<void>(resolve => app.listen(PORT_EXPRESS, resolve));
  return { close: () => new Promise<void>(resolve => (app as any).close?.(resolve) ?? resolve()) };
}

async function startFastify() {
  await initMongo();
  await ensureSampleFile();
  const app = Fastify({ logger: false });

  app.get("/text", async () => "ok");
  app.get("/json", async () => JSON_SIZE ? { ok: true, pad: "x".repeat(JSON_SIZE) } : { ok: true });

  app.get("/io/read", async () => cachedSample);
  app.get("/io/write", async () => {
    const tmp = path.join("/tmp", `bench-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
    const buf = crypto.randomBytes(64 * 1024);
    await fsp.writeFile(tmp, buf);
    await fsp.unlink(tmp);
    return { ok: true };
  });

  app.get("/mongo/find", async () => {
    const id = new ObjectId();
    const doc = await collection!.findOne({ _id: id }) || null;
    return { ok: true, hit: !!doc };
  });

  app.get("/mongo/insert", async () => {
    const doc = { kind: "req", ts: new Date(), pad: "x".repeat(Math.min(JSON_SIZE, 2048)) };
    const r = await collection!.insertOne(doc);
    return { ok: true, insertedId: r.insertedId };
  });

  await app.listen({ port: PORT_FASTIFY, host: "0.0.0.0" });
  return { close: () => app.close() };
}

/** ===== Main ===== */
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

  const md = [
    `# Benchmark Express vs Fastify (I/O + MongoDB)`,
    ``,
    `**Parâmetros:** \`${CONNECTIONS} conns\`, \`${DURATION}s\` (warmup ${WARMUP}s), pipelining \`${PIPELINING}\`, JSON_SIZE \`${JSON_SIZE}B\`.`,
    `**Mongo:** \`${MONGODB_URI}\` — db=\`${MONGO_DB || "(da URI)"}\`, coll=\`${MONGO_COLL}\`.`,
    ``,
    toComparisonTables(results),
    ``,
    `> Observações:`,
    `> - \`/io/read\` usa arquivo amostrado e cacheado em memória para simular hot path.`,
    `> - \`/mongo/find\` usa _id rotativo (muitos misses): adicione índices/queries reais para refletir seu caso.`,
    `> - Para aquecer cache do Mongo, rode a rota \`/mongo/find\` previamente com ids válidos.`,
  ].join("\n");

  console.log("\n" + md + "\n");
  fs.writeFileSync("benchmark-report.md", md, "utf8");

  await expressSrv.close();
  await fastifySrv.close();
  if (mongoClient) await mongoClient.close();
  process.exit(0);
})().catch(async (err) => {
  console.error(err);
  if (mongoClient) await mongoClient.close().catch(() => {});
  process.exit(1);
});
