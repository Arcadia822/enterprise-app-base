import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);

function escapeSqlPath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/'/g, "''");
}

function normalizeJsonValue(value) {
  if (typeof value === 'bigint') {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : Number(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }
  return value;
}

function extractPlainRows(table) {
  const columns = table?.schema?.fields?.map((f) => f.name) ?? null;
  const rawRows = typeof table?.toArray === 'function' ? table.toArray() : [];
  const out = [];

  for (const rawRow of rawRows) {
    const jsonRow =
      rawRow !== null &&
      typeof rawRow === 'object' &&
      'toJSON' in rawRow &&
      typeof rawRow.toJSON === 'function'
        ? rawRow.toJSON()
        : rawRow;

    const row = {};
    const keys = columns ?? Object.keys(jsonRow ?? {});
    for (const key of keys) {
      row[key] = normalizeJsonValue(jsonRow?.[key]);
    }
    out.push(row);
  }

  return {
    columns: columns ?? (out[0] ? Object.keys(out[0]) : []),
    rows: out,
  };
}

function readSingleNumericCount(table) {
  const { rows } = extractPlainRows(table);
  if (rows.length === 0) return 0;
  const val = Object.values(rows[0])[0];
  return typeof val === 'number' && Number.isFinite(val) ? val : Number(val ?? 0);
}

let backendPromise = null;
let opSeq = 0;

/**
 * Initializes DuckDB inside this dedicated Worker Thread.
 * Probes optional native `@duckdb/node-api` first (when installed by the host
 * runtime and `preferNative !== false`), otherwise falls back cleanly to
 * `@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs` isolated off the main event loop.
 */
async function getBackend() {
  if (backendPromise) {
    return backendPromise;
  }

  backendPromise = (async () => {
    const distDir = workerData?.distDir ? path.resolve(String(workerData.distDir)) : undefined;
    const preferNative = workerData?.preferNative !== false;

    if (preferNative && !distDir) {
      try {
        const nativePkgName = '@duckdb/node-api';
        const nativeMod = await import(nativePkgName);
        if (nativeMod?.DuckDBInstance && typeof nativeMod.DuckDBInstance.create === 'function') {
          const instance = await nativeMod.DuckDBInstance.create(':memory:');
          return { kind: 'native', instance };
        }
      } catch {
        // Optional native addon not installed; fall back to bundled DuckDB-WASM inside worker.
      }
    }

    const blockingEntry = distDir
      ? path.join(distDir, 'duckdb-node-blocking.cjs')
      : require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
    const duckdbDistDir = distDir ?? path.dirname(blockingEntry);
    const rawLoaded = require(blockingEntry);
    const duckdbNode =
      rawLoaded && typeof rawLoaded.createDuckDB === 'function'
        ? rawLoaded
        : rawLoaded?.default && typeof rawLoaded.default.createDuckDB === 'function'
          ? rawLoaded.default
          : null;
    if (!duckdbNode) {
      throw new Error(`Failed to load DuckDB node-blocking module from ${blockingEntry}`);
    }

    const nodeBundles = {
      mvp: {
        mainModule: path.join(duckdbDistDir, 'duckdb-mvp.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-mvp.worker.cjs'),
      },
      eh: {
        mainModule: path.join(duckdbDistDir, 'duckdb-eh.wasm'),
        mainWorker: path.join(duckdbDistDir, 'duckdb-node-eh.worker.cjs'),
      },
    };

    const db = await duckdbNode.createDuckDB(
      nodeBundles,
      new duckdbNode.VoidLogger(),
      duckdbNode.NODE_RUNTIME,
    );
    await db.instantiate();
    db.open({ query: { castBigIntToDouble: true } });

    let initConn = null;
    try {
      initConn = db.connect();
      initConn.query(`SET temp_directory='${escapeSqlPath(tmpdir())}'`);
    } catch {
    } finally {
      try {
        initConn?.close();
      } catch {}
    }

    return { kind: 'wasm', db };
  })().catch((err) => {
    backendPromise = null;
    throw err;
  });

  return backendPromise;
}

function execBlockingSql(conn, sql, params) {
  if (!params || params.length === 0) {
    return conn.query(sql);
  }
  const stmt = conn.prepare(sql);
  try {
    return stmt.query(...params);
  } finally {
    stmt.close();
  }
}

async function execNativeSql(conn, sql, params) {
  const reader =
    params && params.length > 0
      ? await conn.runAndReadAll(sql, params)
      : await conn.runAndReadAll(sql);
  const columns = reader.columnNames();
  const rowObjects = reader.getRowObjects();
  const rows = rowObjects.map((raw) => {
    const out = {};
    for (const col of columns) {
      out[col] = normalizeJsonValue(raw[col]);
    }
    return out;
  });
  return { columns, rows };
}

async function handleMessage(msg) {
  const backend = await getBackend();
  const opId = `${++opSeq}_${randomUUID().replace(/-/g, '')}`;

  if (msg.op === 'ping') {
    return { backendKind: backend.kind };
  }

  const rawBytes =
    msg.bytes instanceof Uint8Array
      ? msg.bytes
      : new Uint8Array(msg.bytes.buffer ?? msg.bytes, msg.bytes.byteOffset ?? 0, msg.bytes.byteLength);

  if (backend.kind === 'native') {
    const tempBase = workerData?.tempRootDir ? path.resolve(String(workerData.tempRootDir)) : tmpdir();
    const opTempDir = mkdtempSync(path.join(tempBase, 'data-core-native-'));
    const inPath = path.join(opTempDir, `in_${opId}.parquet`);
    const escapedIn = escapeSqlPath(inPath);
    const fsMod = require('node:fs');
    fsMod.writeFileSync(inPath, rawBytes);
    const conn = await backend.instance.connect();
    try {
      const rewriteSql = (s) => s.replaceAll(`'${msg.inFileName}'`, `'${escapedIn}'`);
      if (msg.op === 'inspect') {
        const res = await execNativeSql(conn, `DESCRIBE SELECT * FROM read_parquet('${escapedIn}')`, []);
        return {
          backendKind: 'native',
          columns: res.rows
            .map((r) => (typeof r.column_name === 'string' ? r.column_name : null))
            .filter(Boolean),
        };
      }
      if (msg.op === 'prune') {
        if (msg.passthroughCountSql) {
          const cntRes = await execNativeSql(conn, rewriteSql(msg.passthroughCountSql), []);
          const count = cntRes.rows[0] ? Number(Object.values(cntRes.rows[0])[0] ?? 0) : 0;
          return { backendKind: 'native', bytes: new Uint8Array(rawBytes), rowCount: count };
        }
        await execNativeSql(conn, rewriteSql(msg.createTempSql), msg.createTempParams ?? []);
        const cntRes = await execNativeSql(conn, `SELECT COUNT(*)::DOUBLE AS row_count FROM ${msg.tempTableName}`, []);
        const rowCount = cntRes.rows[0] ? Number(Object.values(cntRes.rows[0])[0] ?? 0) : 0;
        const outPath = path.join(opTempDir, `out_${opId}.parquet`);
        await execNativeSql(conn, `COPY ${msg.tempTableName} TO '${escapeSqlPath(outPath)}' (FORMAT PARQUET)`, []);
        const outBytes = new Uint8Array(readFileSync(outPath));
        return { backendKind: 'native', bytes: outBytes, rowCount };
      }
      if (msg.op === 'query') {
        await execNativeSql(conn, rewriteSql(msg.createTempSql), msg.createTempParams ?? []);
        let totalCount = 0;
        if (msg.countSql) {
          const cntRes = await execNativeSql(conn, msg.countSql, msg.countParams ?? []);
          totalCount = cntRes.rows[0] ? Number(Object.values(cntRes.rows[0])[0] ?? 0) : 0;
        }
        const dataRes = await execNativeSql(conn, msg.dataSql, msg.dataParams ?? []);
        if (!msg.countSql) {
          totalCount = dataRes.rows.length;
        }
        return {
          backendKind: 'native',
          rows: dataRes.rows,
          columns: dataRes.columns,
          totalCount,
        };
      }
      throw new Error(`Unsupported worker op "${String(msg.op)}"`);
    } finally {
      try {
        if (msg.tempTableName) {
          await conn.run(`DROP TABLE IF EXISTS ${msg.tempTableName}`);
        }
      } catch {}
      try {
        conn.closeSync?.();
      } catch {}
      try {
        rmSync(opTempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  // WASM backend isolated inside Worker Thread
  const db = backend.db;
  const inFileName = msg.inFileName || `worker_in_${opId}.parquet`;
  let registered = false;
  let conn = null;
  let tempCreated = false;
  let opTempDir = null;
  let duckDbOutPath = null;

  try {
    db.registerFileBuffer(inFileName, rawBytes);
    registered = true;
    conn = db.connect();

    if (msg.op === 'inspect') {
      const table = conn.query(`DESCRIBE SELECT * FROM read_parquet('${inFileName}')`);
      const { rows } = extractPlainRows(table);
      return {
        backendKind: 'wasm',
        columns: rows
          .map((r) => (typeof r.column_name === 'string' ? r.column_name : null))
          .filter(Boolean),
      };
    }

    if (msg.op === 'prune') {
      if (msg.passthroughCountSql) {
        const countTable = conn.query(msg.passthroughCountSql);
        const rowCount = readSingleNumericCount(countTable);
        return { backendKind: 'wasm', bytes: new Uint8Array(rawBytes), rowCount };
      }
      execBlockingSql(conn, msg.createTempSql, msg.createTempParams ?? []);
      tempCreated = true;
      const countTable = conn.query(`SELECT COUNT(*)::DOUBLE AS row_count FROM ${msg.tempTableName}`);
      const rowCount = readSingleNumericCount(countTable);

      const tempBase = workerData?.tempRootDir ? path.resolve(String(workerData.tempRootDir)) : tmpdir();
      opTempDir = mkdtempSync(path.join(tempBase, 'slice-prune-'));
      const outPath = path.join(opTempDir, `prune_out_${opId}.parquet`);
      duckDbOutPath = outPath.replace(/\\/g, '/');
      conn.query(`COPY ${msg.tempTableName} TO '${escapeSqlPath(outPath)}' (FORMAT PARQUET)`);
      const outBytes = new Uint8Array(readFileSync(outPath));
      return { backendKind: 'wasm', bytes: outBytes, rowCount };
    }

    if (msg.op === 'query') {
      execBlockingSql(conn, msg.createTempSql, msg.createTempParams ?? []);
      tempCreated = true;
      let totalCount = 0;
      if (msg.countSql) {
        const countTable = execBlockingSql(conn, msg.countSql, msg.countParams ?? []);
        totalCount = readSingleNumericCount(countTable);
      }
      const dataTable = execBlockingSql(conn, msg.dataSql, msg.dataParams ?? []);
      const extracted = extractPlainRows(dataTable);
      if (!msg.countSql) {
        totalCount = extracted.rows.length;
      }
      return {
        backendKind: 'wasm',
        rows: extracted.rows,
        columns: extracted.columns,
        totalCount,
      };
    }

    throw new Error(`Unsupported worker op "${String(msg.op)}"`);
  } catch (err) {
    const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (/out of bounds memory access|wasm|unreachable/i.test(errMsg)) {
      backendPromise = null;
    }
    throw err;
  } finally {
    if (conn !== null) {
      if (tempCreated && msg.tempTableName) {
        try {
          conn.query(`DROP TABLE IF EXISTS ${msg.tempTableName}`);
        } catch {}
      }
      try {
        conn.close();
      } catch {}
    }
    if (registered) {
      try {
        db.dropFile(inFileName);
      } catch {}
    }
    if (duckDbOutPath !== null) {
      try {
        db.dropFile(duckDbOutPath);
      } catch {}
    }
    if (opTempDir !== null) {
      try {
        rmSync(opTempDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    const id = msg?.id;
    try {
      const result = await handleMessage(msg);
      parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: {
          name: err instanceof Error ? err.name : 'Error',
          message: err instanceof Error ? err.message : String(err),
          code: err && typeof err === 'object' && 'code' in err ? err.code : undefined,
        },
      });
    }
  });
}
