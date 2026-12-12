#!/usr/bin/env node
// Index per-clip transcripts (LiveCut) into Qdrant with Gemini embeddings.
//
//   node index.js index            # embed + upsert every clip of STREAM_ID
//   node index.js search "query"   # semantic search, prints clip + start/end time
//   node index.js dry              # show what would be embedded, no Gemini/Qdrant calls
//
// A clip's transcript = captions of video.livestream_segments whose start_time falls in
// [clip.start_time, clip.end_time). Each clip gets 1 `meta` point (title/tags/summary) and
// N `transcript` chunk points. Payload carries clip start/end so a hit maps to a time range.
// Point ids are deterministic and unchanged clips are skipped, so re-runs are idempotent.

'use strict';
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');

// Load ./.env (simple KEY=VALUE lines) without overriding real env vars.
try {
  for (const line of fs.readFileSync(require('path').join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

const CFG = {
  streamId: process.env.STREAM_ID || '9269',
  clipTypes: (process.env.CLIP_TYPES || 'story,live_story,headline_reel').split(',').map(s => s.trim()).filter(Boolean),
  db: {
    host: process.env.DB_HOST || 'videograph-prod.ccvbk8emg1wm.ap-south-1.rds.amazonaws.com',
    port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME || 'videograph',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  },
  qdrantUrl: (process.env.QDRANT_URL || 'http://localhost:6333').replace(/\/$/, ''),
  qdrantApiKey: process.env.QDRANT_API_KEY || '',
  collection: process.env.QDRANT_COLLECTION || 'clip_transcripts',
  embedModel: process.env.EMBED_MODEL || 'gemini-embedding-001',
  embedDim: Number(process.env.EMBED_DIM) || 768,
  embedLocation: process.env.EMBED_LOCATION || 'us-central1',
  embedProject: process.env.EMBED_PROJECT || '',
  // Service-account key; set later. Falls back to GOOGLE_APPLICATION_CREDENTIALS if unset.
  embedCredFile: process.env.EMBED_CREDENTIALS_FILE || require('path').join(__dirname, 'videograph-ai-5666b2db80fa.json'),
  indexTaskType: process.env.EMBED_INDEX_TASK_TYPE || 'RETRIEVAL_DOCUMENT',
  queryTaskType: process.env.EMBED_QUERY_TASK_TYPE || 'RETRIEVAL_QUERY',
  concurrency: Number(process.env.EMBED_CONCURRENCY) || 8,
  chunkChars: Number(process.env.CHUNK_CHARS) || 700,
  maxChunks: Number(process.env.MAX_CHUNKS) || 40,
  lookbackHours: process.env.LOOKBACK_HOURS === undefined || process.env.LOOKBACK_HOURS === '' ? 24 : Number(process.env.LOOKBACK_HOURS), // rolling window; 0 = keep everything
  watchMinutes: Number(process.env.WATCH_MINUTES) || 10,
  force: process.env.FORCE === '1',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── helpers ──────────────────────────────────────────────────────────────────

function parseAi(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function metaText(ai) {
  return [ai.title, ai.title_en, Array.isArray(ai.tags) ? ai.tags.join(', ') : '', ai.summary]
    .map(s => (s == null ? '' : String(s)).trim()).filter(Boolean).join('\n');
}

// Group caption segments into ~chunkChars chunks, overlapping by one segment so a
// sentence cut at a boundary appears whole in at least one chunk.
function chunkSegments(texts, maxChars = CFG.chunkChars, maxChunks = CFG.maxChunks) {
  const segs = texts.map(t => String(t || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const chunks = [];
  let cur = [], len = 0;
  for (const s of segs) {
    if (len + s.length > maxChars && cur.length) {
      chunks.push(cur.join(' '));
      cur = cur.length > 1 ? [cur[cur.length - 1]] : [];
      len = cur.reduce((n, x) => n + x.length, 0);
    }
    cur.push(s);
    len += s.length + 1;
  }
  if (cur.length) {
    const tail = cur.join(' ');
    if (!chunks.length || tail !== chunks[chunks.length - 1]) chunks.push(tail);
  }
  if (chunks.length <= maxChunks) return chunks;
  const out = [];
  for (let i = 0; i < maxChunks; i++) out.push(chunks[Math.round(i * (chunks.length - 1) / (maxChunks - 1))]);
  return out;
}

function pointId(clipId, kind, idx) {
  const h = crypto.createHash('md5').update(`${clipId}:${kind}:${idx}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function hashOf(...parts) {
  return crypto.createHash('md5').update(parts.join('|')).digest('hex');
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map(x => x / n);
}

// ── Gemini embeddings (Vertex AI) ────────────────────────────────────────────

let genai = null;
async function getGenai() {
  if (genai) return genai;
  const { GoogleGenAI } = await import('@google/genai');
  const opts = { vertexai: true, location: CFG.embedLocation };
  let project = CFG.embedProject;
  const keyFile = CFG.embedCredFile || process.env.GOOGLE_APPLICATION_CREDENTIALS || '';
  if (keyFile) {
    if (!fs.existsSync(keyFile)) throw new Error(`service account key not found: ${keyFile}`);
    opts.googleAuthOptions = { keyFilename: keyFile };
    if (!project) project = JSON.parse(fs.readFileSync(keyFile, 'utf8')).project_id;
  }
  if (!project) throw new Error('No Gemini project: set EMBED_CREDENTIALS_FILE (service account JSON) or EMBED_PROJECT');
  opts.project = project;
  genai = new GoogleGenAI(opts);
  return genai;
}

// gemini-embedding-001 takes one text per request: fan out with a small worker pool,
// retry 429/5xx/network errors with backoff.
async function embedOne(text, taskType) {
  const client = await getGenai();
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await client.models.embedContent({
        model: CFG.embedModel,
        contents: String(text).slice(0, 6000),
        config: { taskType, outputDimensionality: CFG.embedDim },
      });
      const v = r.embeddings && r.embeddings[0] && r.embeddings[0].values;
      if (!v || !v.length) throw new Error('empty embedding');
      return normalize(v); // required for dims < 3072
    } catch (e) {
      lastErr = e;
      const code = Number(e.status || e.code);
      const transient = !code || code === 429 || code >= 500;
      if (!transient || attempt === 4) break;
      await sleep(500 * 2 ** attempt);
    }
  }
  throw lastErr;
}

async function embedMany(texts, taskType) {
  const out = new Array(texts.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= texts.length) return;
      out[i] = await embedOne(texts[i], taskType);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CFG.concurrency, texts.length) }, worker));
  return out;
}

// ── Qdrant ───────────────────────────────────────────────────────────────────

async function qd(method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (CFG.qdrantApiKey) headers['api-key'] = CFG.qdrantApiKey;
  const res = await fetch(`${CFG.qdrantUrl}${path}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(`qdrant ${method} ${path} ${res.status}: ${text.slice(0, 300)}`);
    e.status = res.status;
    throw e;
  }
  return text ? JSON.parse(text) : {};
}
const col = p => `/collections/${encodeURIComponent(CFG.collection)}${p}`;

async function ensureCollection() {
  try {
    const info = await qd('GET', col(''));
    const size = info.result?.config?.params?.vectors?.size;
    if (size && size !== CFG.embedDim) {
      throw new Error(`collection ${CFG.collection} has ${size}-dim vectors but EMBED_DIM=${CFG.embedDim}; `
        + 'use another QDRANT_COLLECTION or delete this one');
    }
  } catch (e) {
    if (e.status !== 404) throw e;
    await qd('PUT', col(''), { vectors: { size: CFG.embedDim, distance: 'Cosine' } });
  }
  const idx = [['livestream_id', 'keyword'], ['clip_id', 'keyword'], ['kind', 'keyword'], ['clip_type', 'keyword'],
    ['status', 'keyword'], ['chunk_idx', 'integer'], ['start_time', 'float'], ['end_time', 'float']];
  for (const [field_name, field_schema] of idx) {
    await qd('PUT', col('/index?wait=true'), { field_name, field_schema }).catch(() => {});
  }
}

// ── Postgres ─────────────────────────────────────────────────────────────────

function makePool() {
  if (!CFG.db.user || !CFG.db.password) throw new Error('Set DB_USER and DB_PASSWORD');
  return new Pool({ ...CFG.db, max: 3, ssl: process.env.DB_SSL === '0' ? false : { rejectUnauthorized: false } });
}

async function loadClips(pool) {
  const params = [CFG.streamId, CFG.clipTypes];
  let sql = `SELECT id, livestream_id, clip_type, status, start_time, end_time, ai_response
             FROM video.livestream_ai_clips
             WHERE livestream_id = $1 AND clip_type = ANY($2::text[])`;
  if (CFG.lookbackHours > 0) {
    params.push(CFG.lookbackHours * 3600);
    sql += ` AND end_time::numeric >= EXTRACT(EPOCH FROM NOW()) - $3`;
  }
  sql += ' ORDER BY start_time::numeric ASC';
  return (await pool.query(sql, params)).rows;
}

async function loadTranscript(pool, streamId, start, end) {
  const { rows } = await pool.query(
    `SELECT captions FROM video.livestream_segments
     WHERE livestream_id = $1 AND captions IS NOT NULL AND captions <> ''
       AND start_time >= TO_TIMESTAMP($2::double precision) AT TIME ZONE 'UTC'
       AND start_time <  TO_TIMESTAMP($3::double precision) AT TIME ZONE 'UTC'
     ORDER BY start_time ASC`, [streamId, start, end]);
  return rows.map(r => r.captions);
}

// ── commands ─────────────────────────────────────────────────────────────────

async function indexClips({ dry }) {
  const pool = makePool();
  try {
    const clips = await loadClips(pool);
    console.log(`stream ${CFG.streamId}: ${clips.length} clips (${CFG.clipTypes.join(',')})`);
    if (!dry) await ensureCollection();
    let done = 0, skipped = 0, empty = 0, failed = 0;

    for (const row of clips) {
      const start = Number(row.start_time), end = Number(row.end_time);
      const ai = parseAi(row.ai_response);
      const meta = metaText(ai);
      const texts = await loadTranscript(pool, row.livestream_id, start, end);
      const chunks = chunkSegments(texts);
      const chars = texts.reduce((n, t) => n + t.length, 0);
      const hash = hashOf(meta, start, end, row.status || '', texts.length, chars);
      const label = `clip ${row.id} [${new Date(start * 1000).toISOString()} → ${new Date(end * 1000).toISOString()}]`;

      if (!chunks.length && !meta) { empty++; console.log(`${label}: no transcript/metadata, skipped`); continue; }
      if (dry) {
        console.log(`${label}: ${texts.length} segs, ${chunks.length} chunks — ${ai.title || ''}`);
        continue;
      }

      try {
        // Skip if already indexed with the same content.
        if (!CFG.force) {
          const r = await qd('POST', col('/points'), { ids: [pointId(row.id, 'meta', 0)], with_payload: true })
            .catch(() => ({ result: [] }));
          if (r.result?.[0]?.payload?.content_hash === hash) { skipped++; continue; }
        }
        // Captions expire (~24h). If fewer captions than when last indexed, keep the old
        // transcript points and refresh only the metadata point.
        const prev = !CFG.force
          ? (await qd('POST', col('/points'), { ids: [pointId(row.id, 'meta', 0)], with_payload: true })
              .catch(() => ({ result: [] }))).result?.[0]?.payload
          : null;
        const keepOld = !!prev && texts.length < (prev.segment_count || 0);
        const useChunks = keepOld ? [] : chunks;

        const items = [meta || '(untitled)', ...useChunks];
        const vecs = await embedMany(items, CFG.indexTaskType);
        const base = {
          clip_id: String(row.id), livestream_id: String(row.livestream_id), clip_type: row.clip_type,
          status: row.status || 'active', start_time: start, end_time: end, title: ai.title || '', title_en: ai.title_en || '',
        };
        const points = items.map((text, i) => ({
          id: pointId(row.id, i === 0 ? 'meta' : 'transcript', i === 0 ? 0 : i - 1),
          vector: vecs[i],
          payload: i === 0
            ? { ...base, kind: 'meta', chunk_idx: 0, text: text.slice(0, 500), content_hash: keepOld ? prev.content_hash : hash,
                segment_count: keepOld ? prev.segment_count : texts.length, embedded_at: Math.floor(Date.now() / 1000) }
            : { ...base, kind: 'transcript', chunk_idx: i - 1, text },
        }));
        await qd('PUT', col('/points?wait=true'), { points });
        if (!keepOld) {
          // Remove leftover chunks from a longer previous version of this clip.
          await qd('POST', col('/points/delete?wait=true'), { filter: { must: [
            { key: 'clip_id', match: { value: String(row.id) } },
            { key: 'kind', match: { value: 'transcript' } },
            { key: 'chunk_idx', range: { gte: useChunks.length } },
          ] } });
        }
        done++;
        console.log(`${label}: indexed ${items.length} points (${texts.length} segs)`);
      } catch (e) {
        failed++;
        console.error(`${label}: FAILED — ${e.message}`);
      }
    }
    console.log(`done. indexed=${done} unchanged=${skipped} empty=${empty} failed=${failed}`);
    if (failed) process.exitCode = 1;
    if (!dry) await pruneOld();
  } finally {
    await pool.end();
  }
}

// Rolling window: drop every point of clips that ended more than lookbackHours ago.
async function pruneOld() {
  if (!CFG.lookbackHours) return;
  const cutoff = Math.floor(Date.now() / 1000) - CFG.lookbackHours * 3600;
  const filter = { must: [{ key: 'end_time', range: { lt: cutoff } }] };
  const n = (await qd('POST', col('/points/count'), { filter, exact: true })).result?.count || 0;
  if (n) await qd('POST', col('/points/delete?wait=true'), { filter });
  console.log(`pruned ${n} points of clips older than ${CFG.lookbackHours}h`);
}

async function search(query) {
  if (!query) throw new Error('usage: node index.js search "your query" [limit]');
  const limit = Number(process.argv[4]) || 5;
  const [vec] = await embedMany([query], CFG.queryTaskType);
  const r = await qd('POST', col('/points/search'), {
    vector: vec, limit: limit * 3, with_payload: true,
    filter: { must: [{ key: 'livestream_id', match: { value: String(CFG.streamId) } }] },
  });
  // Best hit per clip.
  const seen = new Map();
  for (const h of r.result || []) {
    if (!seen.has(h.payload.clip_id)) seen.set(h.payload.clip_id, h);
  }
  for (const h of [...seen.values()].slice(0, limit)) {
    const p = h.payload;
    const ist = t => new Date(t * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
    console.log(`${h.score.toFixed(3)}  clip ${p.clip_id}  ${ist(p.start_time)} → ${ist(p.end_time)} IST  [${p.kind}]`);
    console.log(`       ${p.title_en || p.title}`);
    console.log(`       ${String(p.text).replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  if (!seen.size) console.log('no results');
}

(async () => {
  const cmd = process.argv[2];
  if (cmd === 'index') await indexClips({ dry: false });
  else if (cmd === 'watch') {
    for (;;) {
      try { await indexClips({ dry: false }); } catch (e) { console.error('run failed:', e.message); }
      process.exitCode = 0;
      await sleep(CFG.watchMinutes * 60000);
    }
  }
  else if (cmd === 'dry') await indexClips({ dry: true });
  else if (cmd === 'search') await search(process.argv[3]);
  else console.log('usage: node index.js index | watch | dry | search "query" [limit]');
})().catch(e => { console.error(e.message); process.exit(1); });
