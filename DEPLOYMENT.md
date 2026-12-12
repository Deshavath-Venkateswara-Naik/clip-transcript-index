# Clip transcript index: how it works and how to run it in production

Audience: engineers and DevOps who will deploy and operate this next to YuppShorts.

Status of this document: the "How it works" and "Configuration" sections describe the code as it is today. The "Production deployment" section is a **proposal**. The Dockerfile and compose examples in it have **not been built or tested**. Nothing here has been run against the production database yet.

---

## 1. What this service does

It keeps a searchable, semantic index of the clips LiveCut cuts from one live channel (Republic TV, `livestream_id = 9269`), so another system can ask "which recent clip matches this headline?".

```
 LiveCut / Videograph Postgres (RDS)             YuppShorts
   video.livestream_ai_clips   (clip start/end, title)       (headline arrives)
   video.livestream_segments   (captions)                          │ embed title
            │ SQL (read-only)                                      ▼
            ▼                                                  ┌────────┐
   ┌─────────────────────┐   embed    ┌─────────────────┐ search │        │
   │ clip-transcript-    │──────────▶ │ Gemini (Vertex) │        │ Qdrant │
   │ index (this repo)   │            │ embedding-001   │        │        │
   └─────────┬───────────┘            └─────────────────┘        └───▲────┘
             │ upsert vectors                                        │
             └───────────────────────────────────────────────────────┘
```

Qdrant is the only link between this service and YuppShorts. They never call each other.

## 2. How it works

### Every cycle (`node index.js watch`, every `WATCH_MINUTES`, default 10, set to 5 in `.env`)

1. **Select clips:** all clips of the stream in `video.livestream_ai_clips` whose `clip_type` is in `CLIP_TYPES` and that ended within `LOOKBACK_HOURS` (72 in `.env`). `start_time` and `end_time` are epoch seconds.
2. **Get the transcript:** for each clip, the `captions` of `video.livestream_segments` rows of that stream whose `start_time` is in `[clip.start, clip.end)`, in time order.
3. **Skip unchanged clips:** a content hash (title/summary text, start, end, status, caption count, caption length) is compared with the hash stored on the clip's meta point in Qdrant. Same hash means no work and no Gemini call.
4. **Embed new or changed clips:** the transcript is cut into chunks of about 700 characters (overlapping by one segment, at most 40 chunks). Each chunk, plus one "meta" text (title, tags, summary), is embedded with `gemini-embedding-001` through Vertex AI (768 dimensions, task type `RETRIEVAL_DOCUMENT`, vectors normalised).
5. **Upsert into Qdrant:** collection `clip_transcripts`, cosine distance. Point ids are deterministic (md5 of clip id, kind, chunk index), so re-indexing overwrites and never duplicates. Chunks beyond the new chunk count are deleted.
6. **Prune:** points whose `end_time` is older than `LOOKBACK_HOURS` are deleted, so the index is a rolling window.

### What is stored per clip

- 1 point with `kind = meta` and N points with `kind = transcript`.
- Payload: `clip_id`, `livestream_id`, `clip_type`, `status`, `start_time`, `end_time`, `title`, `title_en`, `kind`, `chunk_idx`, `text`, `content_hash`.
- Payload indexes exist on the filtered fields (`livestream_id`, `kind`, `clip_id`, `status`, `chunk_idx`, `start_time`, `end_time`).

### Which clips are indexed

| `clip_type` | Indexed |
|---|---|
| story, live_story, headline_reel, ai_highlight | yes (`CLIP_TYPES` in `.env`) |
| ad_break | no, on purpose |

A clip with no captions and no title/summary is skipped until it has content.

### Why it is cheap

Gemini is called only for new or changed clips. Estimated cost is about ₹10–45 per day for one channel (roughly 1–2 million tokens a day at about $0.15 per million tokens). This is an estimate, not a measurement. Check Vertex AI billing for the project after a day of running.

### How YuppShorts uses the index (separate repo)

1. A new headline is stored, and a `related` job is queued.
2. The worker embeds the title (same model, 768 dimensions, task type `RETRIEVAL_QUERY`) and caches the vector in SQLite.
3. It sends the vector to Qdrant's `/points/search` with the filter `livestream_id = 9269`, takes the 30 best points, keeps the best chunk per clip, drops scores below `SEMANTIC_MIN_SCORE` (0.75) and keeps the top 5. The result is saved in SQLite.
4. In the Stories page, opening **Related clips** shows the saved result and immediately searches Qdrant again, so clips added since appear.
5. **Play clip** plays `<SEMANTIC_PLAYBACK_URL>?start=<sec>&end=<sec>` from the stream's HLS DVR in the browser.

**Contract between the two repos.** These must match or search returns nothing or garbage: collection name, embedding model, dimension (768), the `livestream_id` payload field and the stream id, and the `start_time`/`end_time` payload fields (epoch seconds).

---

## 3. Configuration

### This service (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `DB_HOST`, `DB_USER`, `DB_PASSWORD` | none | Videograph Postgres (database `videograph`, SSL on) |
| `STREAM_ID` | 9269 | Channel to index |
| `CLIP_TYPES` | story,live_story,headline_reel,ai_highlight | Clip types to index |
| `LOOKBACK_HOURS` | 72 in `.env` (code default 24) | Rolling window; `0` keeps everything |
| `WATCH_MINUTES` | 5 in `.env` (code default 10) | Polling interval for `watch` |
| `QDRANT_URL`, `QDRANT_API_KEY` | `http://localhost:6333`, none | Qdrant endpoint and optional key |
| `QDRANT_COLLECTION` | clip_transcripts | Collection name |
| `EMBED_CREDENTIALS_FILE` | `./videograph-ai-5666b2db80fa.json` | Google service-account key |
| `EMBED_PROJECT`, `EMBED_LOCATION`, `EMBED_MODEL`, `EMBED_DIM` | key's project, us-central1, gemini-embedding-001, 768 | Embedding settings |
| `EMBED_CONCURRENCY`, `CHUNK_CHARS`, `MAX_CHUNKS`, `FORCE` | 8, 700, 40, off | Tuning; `FORCE=1` re-embeds everything |

### YuppShorts (`.env.local`)

`QDRANT_URL`, `QDRANT_API_KEY`, `SEMANTIC_COLLECTION`, `SEMANTIC_STREAM_ID` (9269), `SEMANTIC_MIN_SCORE` (0.75), `SEMANTIC_TOP_K` (5), `EMBED_CREDENTIALS_FILE`, `EMBED_MODEL`, `EMBED_DIM`, `EMBED_LOCATION`, `SEMANTIC_PLAYBACK_URL`, `NEWS_MODE=live`. `SEMANTIC_ENABLED=0` turns the feature off.

### Commands

```
npm run watch          # production loop: index + prune every WATCH_MINUTES
npm run index          # one pass
node index.js dry      # show what would be indexed; no Gemini, no Qdrant writes
node index.js search "query" [limit]   # test a search from the terminal
```

---

## 4. Production deployment (proposal)

### 4.1 Target shape

Three independently deployed pieces, each with one job:

| Component | Runs as | State |
|---|---|---|
| **Qdrant** | One container or managed instance | Persistent disk |
| **Clip indexer** (this repo) | One container running `node index.js watch` | None (state lives in Qdrant) |
| **YuppShorts** web and worker | Existing deployment | SQLite file on persistent disk |

Run exactly **one** indexer instance per stream. Two instances would only waste Gemini calls (writes are idempotent), but there is no reason to run more.

### 4.2 What you need

- **A host** with Docker. The workload is small. Qdrant holds only a few hundred clips of 768-number vectors (a few MB), so 1 vCPU, 2 GB RAM and a 10 GB disk are plenty for one channel.
- **Network access from the indexer to the Videograph RDS** on port 5432. This is not available from the developer machine used so far (the connection timed out). You will need the right security group, VPC peering or VPN.
- **Outbound HTTPS from the indexer and YuppShorts** to `us-central1-aiplatform.googleapis.com` and Google's token endpoint.
- **A Google service account** with Vertex AI user access on the `videograph-ai` project (the key file currently at `videograph-ai-5666b2db80fa.json`). Move it to a secret manager, not the repo folder.
- **A read-only Postgres user** for the indexer, with `SELECT` on `video.livestream_ai_clips` and `video.livestream_segments` only. Today it uses the `postgres` superuser from another project. Replace that before production.
- **Network path from YuppShorts to Qdrant.** Keep Qdrant on a private network. Do not expose port 6333 publicly.
- **Browser access from users to the DVR CDN** (`SEMANTIC_PLAYBACK_URL`). It must allow CORS, which it did when tested.
- **A process supervisor.** `watch` is a plain loop. Docker `restart: unless-stopped` or systemd is enough.

### 4.3 Qdrant

- Run `qdrant/qdrant` (v1.12.4 was used) with a **named volume or mounted disk** for `/qdrant/storage`. Deleting that volume deletes the index, although the indexer can rebuild the last 24 hours of transcripts only (older captions are gone from the DB).
- Set an **API key** (`QDRANT__SERVICE__API_KEY`) and pass it as `QDRANT_API_KEY` to both the indexer and YuppShorts.
- Bind it to a private interface, or put it behind a firewall rule that allows only the indexer and YuppShorts hosts.
- **Back up** the storage volume (snapshots through the Qdrant API, or disk snapshots). Daily is enough.

### 4.4 Indexer container (example, untested)

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY index.js ./
USER node
CMD ["node", "index.js", "watch"]
```

```yaml
# docker-compose.prod.yml (example)
services:
  qdrant:
    image: qdrant/qdrant:v1.12.4
    restart: unless-stopped
    environment:
      QDRANT__SERVICE__API_KEY: ${QDRANT_API_KEY}
    volumes:
      - qdrant_data:/qdrant/storage
    networks: [internal]

  clip-indexer:
    build: .
    restart: unless-stopped
    depends_on: [qdrant]
    env_file: .env          # DB_*, STREAM_ID, CLIP_TYPES, LOOKBACK_HOURS, WATCH_MINUTES, ...
    environment:
      QDRANT_URL: http://qdrant:6333
      EMBED_CREDENTIALS_FILE: /run/secrets/google_sa
    secrets: [google_sa]
    networks: [internal]

secrets:
  google_sa:
    file: ./secrets/videograph-ai.json

volumes:
  qdrant_data:
networks:
  internal:
```

Notes:
- Do not bake `.env` or the key file into the image. Inject them at run time.
- If YuppShorts runs on another host, publish Qdrant through a private address or a reverse proxy with TLS, not `0.0.0.0`.

### 4.5 YuppShorts

- Set the variables in section 3. Use the **same Qdrant URL and API key**, and the same collection, model, dimension and stream id as the indexer.
- Run it with Node 22 (its `better-sqlite3` build needs that version).
- Keep `data/app.db` on persistent disk and back it up (`npm run backup` exists).
- Consider a separate queue or worker for `related` jobs, so a Qdrant outage cannot delay the match jobs. Today they share one queue.

### 4.6 Rollout order

1. Create the read-only DB user and confirm the indexer host can reach the RDS (`node index.js dry` must print the clip list).
2. Start Qdrant with the volume and API key.
3. Start the indexer. Watch the first run (it indexes up to 72 hours, so it takes longer than later runs).
4. Check the result (section 6).
5. Point YuppShorts at the same Qdrant and restart it.
6. Open a headline's **Related clips** and check results and playback.

### 4.7 Operating it

- **Logs:** each cycle prints `stream 9269: N clips`, per-clip `indexed` or `skipped` lines, `done. indexed=… unchanged=… empty=… failed=…` and `pruned N points…`. Ship container stdout to your log system.
- **Failures:** a failed clip is logged and retried next cycle. A failed cycle is logged and the loop continues.
- **Stream changes:** to index another channel, run another indexer instance with a different `STREAM_ID` and the same collection (ids and the `livestream_id` payload keep streams apart). YuppShorts searches one stream only (`SEMANTIC_STREAM_ID`).
- **Changing the model or dimension:** the collection must be recreated and everything re-embedded, and YuppShorts must be changed to match at the same time.
- **Rebuilding the index:** stop the indexer, delete the collection, start the indexer. Only clips whose captions are still in the DB (about 24 hours) get transcript text.

---

## 5. Verification checklist

- [ ] `node index.js dry` on the server lists clips from the DB.
- [ ] After the first `watch` cycle: `GET <qdrant>/collections/clip_transcripts` shows `points_count` greater than 0 and `status: green`.
- [ ] `node index.js search "<a headline>"` returns plausible clips with scores.
- [ ] A second cycle logs `unchanged=` for finished clips and does not re-embed them.
- [ ] After a clip older than `LOOKBACK_HOURS` exists, the log shows `pruned N points`.
- [ ] A new live clip appears in Qdrant within `WATCH_MINUTES` of its creation.
- [ ] In YuppShorts, opening **Related clips** on a fresh headline lists clips, and **Play clip** plays.
- [ ] Stopping Qdrant produces a clear error in YuppShorts and does not stop the match jobs.
- [ ] The indexer restarts by itself after `docker kill`.
