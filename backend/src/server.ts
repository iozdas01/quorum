import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { appendFile, readFile, writeFile, mkdir, unlink, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// server.ts is at backend/src/server.ts → repo root is two levels up
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
import { logger, narrate, getRecentNarrations, subscribeNarrations } from './utils.js';
import type { SessionStore, BreakoutConfig, TranscriptChunk, SessionState } from './state.js';
import { validateTranscriptChunk, validateClosingUtterance } from './state.js';
import type { DemoScenarioRegistry } from './demo-scenarios.js';
import type { NudgeScheduler } from './nudge.js';
import { createChunker, createContextProcessor } from './pipeline.js';
import { runFinalSynthesis, synthesizeCombined3FromFinals } from './agents.js';
import type { Combined3, Combined3Item, FinalOutput, Persona, PlenaryInput } from './agents.js';
import { validateCombined3 } from './state.js';
import { categoriseCombined3s } from './categoriser.js';
import {
  createRoomNegotiatorRealtimeSession,
  createPlenaryPresenterRealtimeSession,
} from './realtime.js';
import { WhisperTranscriptSource } from './transcription.js';

// ---------------------------------------------------------------------------
// Security helpers
// ---------------------------------------------------------------------------

function assertSafeSessionId(id: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(id);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSessionDir(dataDir: string, sessionId: string): string {
  return join(dataDir, 'sessions', sessionId);
}

// These path helpers are closures over dataDir (resolved at createServer call time)

async function loadJsonlLines<T>(path: string): Promise<T[]> {
  try {
    const raw = await readFile(path, 'utf-8');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// createServer
// ---------------------------------------------------------------------------

export interface ServerOptions {
  store: SessionStore;
  nudges: NudgeScheduler;
  breakouts: Map<string, BreakoutConfig>;
  demoScenarios: DemoScenarioRegistry;
  speedMultiplier?: number;
  dataDir?: string;
}

export function createServer(options: ServerOptions) {
  const { store, nudges, breakouts, demoScenarios } = options;
  const dataDir = options.dataDir ?? process.env['DATA_DIR'] ?? './data';
  const chunkModel = process.env['CHUNK_MODEL'] ?? 'anthropic/claude-sonnet-4-6';

  function sessionDir(sessionId: string): string {
    return makeSessionDir(dataDir, sessionId);
  }
  function transcriptRawPath(sessionId: string): string {
    return join(sessionDir(sessionId), 'transcript_raw.jsonl');
  }

  // Same-origin prod deploy: frontend ships `/api/*` and `/ws/*` so the Vite
  // dev proxy can target a separate backend. In prod the frontend is served
  // from this server, so strip the prefixes before routing — backend routes
  // are mounted at the root. `rewriteUrl` is the only Fastify hook that runs
  // before route matching; `onRequest` is too late.
  const app = Fastify({
    logger: false,
    rewriteUrl(req) {
      const url = req.url ?? '/';
      if (url === '/api' || url.startsWith('/api/')) return url.slice(4) || '/';
      if (url === '/ws' || url.startsWith('/ws/')) return url.slice(3) || '/';
      return url;
    },
  });

  // Error handler — never leak stack traces
  app.setErrorHandler((err, _req, reply) => {
    logger.error('unhandled server error', { error: err.message, stack: err.stack });
    reply.status(500).send({ error: 'internal error' });
  });

  // CORS for Vite dev
  void app.register(cors, {
    origin: ['http://localhost:5173', 'http://localhost:3000'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });

  // WebSocket support
  void app.register(websocket);

  // Serve the built SPA in prod. If `frontend/dist` is missing (local dev),
  // skip — Vite serves the UI on :5173 and the `/` landing below kicks in.
  const FRONTEND_DIST = join(REPO_ROOT, 'frontend/dist');
  const SERVE_SPA = existsSync(join(FRONTEND_DIST, 'index.html'));
  if (SERVE_SPA) {
    void app.register(fastifyStatic, {
      root: FRONTEND_DIST,
      prefix: '/',
      decorateReply: false,
    });
  }

  // ---------------------------------------------------------------------------
  // GET /  — friendly landing for users who hit the backend port by mistake
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // GET /debug  — live "what is happening" terminal view.
  // GET /debug/stream — SSE stream of narration events.
  // ---------------------------------------------------------------------------

  app.get('/debug', async (_req, reply) => {
    reply.type('text/html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Reflection Layer · live trace</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: #050708; color: #7be38b;
    font-family: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace;
    font-size: 13px; line-height: 1.55; overflow: hidden; }
  body { position: relative; }
  body::before { content: ""; position: fixed; inset: 0; pointer-events: none;
    background: repeating-linear-gradient(0deg, rgba(123, 227, 139, 0.025) 0px,
      rgba(123, 227, 139, 0.025) 1px, transparent 2px, transparent 3px); z-index: 1; }
  body::after { content: ""; position: fixed; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse at center, transparent 60%, rgba(0, 0, 0, 0.6) 100%);
    z-index: 1; }
  .header { position: sticky; top: 0; padding: 14px 24px; background: #050708;
    border-bottom: 1px solid #14201a; z-index: 2; display: flex;
    justify-content: space-between; align-items: center; }
  .header-title { font-weight: 600; color: #b4f5c2; letter-spacing: 0.04em; }
  .header-status { font-size: 11px; color: #4a8f5e; letter-spacing: 0.16em; text-transform: uppercase; }
  .header-status .pulse { display: inline-block; width: 7px; height: 7px; margin-right: 8px;
    border-radius: 50%; background: #7be38b; box-shadow: 0 0 8px rgba(123, 227, 139, 0.7);
    animation: pulse 1.4s ease-in-out infinite; vertical-align: middle; }
  @keyframes pulse { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
  .feed { position: relative; z-index: 2; height: calc(100% - 50px); overflow-y: auto;
    padding: 16px 24px 80px; }
  .feed::-webkit-scrollbar { width: 8px; }
  .feed::-webkit-scrollbar-track { background: transparent; }
  .feed::-webkit-scrollbar-thumb { background: #14201a; border-radius: 4px; }
  .line { display: grid; grid-template-columns: 90px 60px 1fr; gap: 12px;
    margin-bottom: 4px; opacity: 0; animation: line-in 200ms ease-out forwards; }
  @keyframes line-in {
    from { opacity: 0; transform: translateY(2px); }
    to   { opacity: 1; transform: translateY(0);   }
  }
  .ts { color: #2f5f3d; font-size: 11px; padding-top: 1px; }
  .lvl { font-size: 11px; padding-top: 1px; letter-spacing: 0.1em; text-transform: uppercase; }
  .lvl-info  { color: #4a8f5e; }
  .lvl-event { color: #b4f5c2; }
  .lvl-warn  { color: #d4a04a; }
  .lvl-error { color: #d97a6c; }
  .msg { color: #b4f5c2; word-break: break-word; }
  .lvl-info  + .msg { color: #7be38b; }
  .lvl-event + .msg { color: #c5fbd1; font-weight: 500; }
  .lvl-warn  + .msg { color: #f0c47a; }
  .lvl-error + .msg { color: #f59c8e; }
  .meta { display: block; color: #2f5f3d; font-size: 11px; margin-top: 1px; }
  .empty { color: #2f5f3d; text-align: center; padding: 60px 24px;
    font-style: italic; letter-spacing: 0.04em; }
  .cursor { display: inline-block; width: 8px; height: 14px; background: #7be38b;
    vertical-align: -2px; animation: blink 1.0s steps(2, end) infinite; }
  @keyframes blink { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }
</style></head>
<body>
  <div class="header">
    <div class="header-title">reflection-layer · live trace<span class="cursor"></span></div>
    <div class="header-status"><span class="pulse"></span><span id="status">connecting</span></div>
  </div>
  <div id="feed" class="feed"><p class="empty">awaiting first signal…</p></div>
  <script>
    const feed = document.getElementById('feed');
    const status = document.getElementById('status');
    let firstLine = true;
    const fmtTs = (iso) => {
      try { return new Date(iso).toISOString().slice(11, 19); } catch { return iso; }
    };
    const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const append = (entry) => {
      if (firstLine) { feed.innerHTML = ''; firstLine = false; }
      const line = document.createElement('div');
      line.className = 'line';
      const metaText = entry.meta && Object.keys(entry.meta).length
        ? '<span class="meta">' + escapeHtml(JSON.stringify(entry.meta)) + '</span>' : '';
      line.innerHTML =
        '<span class="ts">' + escapeHtml(fmtTs(entry.ts)) + '</span>' +
        '<span class="lvl lvl-' + escapeHtml(entry.level) + '">' + escapeHtml(entry.level) + '</span>' +
        '<span class="msg">' + escapeHtml(entry.msg) + metaText + '</span>';
      feed.appendChild(line);
      feed.scrollTop = feed.scrollHeight;
    };
    const es = new EventSource('/debug/stream');
    es.onopen = () => { status.textContent = 'live'; };
    es.onerror = () => { status.textContent = 'reconnecting'; };
    es.onmessage = (e) => {
      try { append(JSON.parse(e.data)); } catch { /* ignore */ }
    };
  </script>
</body></html>`);
  });

  app.get('/debug/stream', async (req, reply) => {
    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.flushHeaders?.();

    // Backfill with the recent ring buffer
    for (const entry of getRecentNarrations()) {
      reply.raw.write(`data: ${JSON.stringify(entry)}\n\n`);
    }

    const unsub = subscribeNarrations((entry) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(entry)}\n\n`);
      } catch {
        unsub();
      }
    });

    const heartbeat = setInterval(() => {
      try { reply.raw.write(`: ping\n\n`); } catch { /* socket gone */ }
    }, 15000);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsub();
    });
  });

  // ---------------------------------------------------------------------------
  // GET /debug/pair  — side-by-side two-room trace.
  // Subscribes to the same SSE stream as /debug, but splits entries into
  // Room A / Room B columns by meta.sessionId. Entries without a sessionId
  // (boot, capability checks, etc.) render in a dim global strip on top.
  //
  // URL:
  //   /debug/pair                         auto-picks the two most recent
  //                                       sessions in the same breakout.
  //   /debug/pair?a=<id>&b=<id>           explicit pinning.
  //
  // Designed for a second laptop sitting next to the facilitator — opens once,
  // shows everything firing in both rooms in real time, no auth, no setup.
  // ---------------------------------------------------------------------------

  app.get('/debug/pair', async (req, reply) => {
    const q = req.query as { a?: string; b?: string } | undefined;
    let aId = q?.a?.trim() || '';
    let bId = q?.b?.trim() || '';

    if (!aId || !bId) {
      // Auto-pick: most recent two sessions in the same breakout. Sort by
      // started_at descending, group by breakout, take the first pair.
      const sessions = await store.list();
      const byBreakout = new Map<string, typeof sessions>();
      for (const s of sessions) {
        if (!byBreakout.has(s.breakout_id)) byBreakout.set(s.breakout_id, []);
        byBreakout.get(s.breakout_id)!.push(s);
      }
      let bestPair: [string, string] | null = null;
      let bestStart = '';
      for (const list of byBreakout.values()) {
        if (list.length < 2) continue;
        const sorted = [...list].sort((x, y) => y.started_at.localeCompare(x.started_at));
        const pairStart = sorted[1]!.started_at; // older of the pair
        if (pairStart > bestStart) {
          bestStart = pairStart;
          // Canonical A/B = lexical sort of session_id (matches the rest of the app).
          const [a, b] = [sorted[0]!.session_id, sorted[1]!.session_id].sort();
          bestPair = [a!, b!];
        }
      }
      if (bestPair) {
        aId = aId || bestPair[0];
        bId = bId || bestPair[1];
      }
    }

    const aLabel = aId || '(no Room A — pass ?a=<sessionId>)';
    const bLabel = bId || '(no Room B — pass ?b=<sessionId>)';
    const aJson = JSON.stringify(aId);
    const bJson = JSON.stringify(bId);
    const esc = (s: string): string =>
      s.replace(/[&<>"']/g, (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

    reply.type('text/html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Reflection Layer · pair trace</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: #050708; color: #7be38b;
    font-family: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace;
    font-size: 12.5px; line-height: 1.5; overflow: hidden; }
  body { position: relative; }
  body::before { content: ""; position: fixed; inset: 0; pointer-events: none;
    background: repeating-linear-gradient(0deg, rgba(123, 227, 139, 0.025) 0px,
      rgba(123, 227, 139, 0.025) 1px, transparent 2px, transparent 3px); z-index: 1; }
  body::after { content: ""; position: fixed; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse at center, transparent 60%, rgba(0, 0, 0, 0.6) 100%);
    z-index: 1; }
  .header { position: sticky; top: 0; padding: 12px 22px; background: #050708;
    border-bottom: 1px solid #14201a; z-index: 3; display: flex;
    justify-content: space-between; align-items: center; }
  .header-title { font-weight: 600; color: #b4f5c2; letter-spacing: 0.04em; font-size: 13px; }
  .header-status { font-size: 11px; color: #4a8f5e; letter-spacing: 0.16em; text-transform: uppercase; }
  .header-status .pulse { display: inline-block; width: 7px; height: 7px; margin-right: 8px;
    border-radius: 50%; background: #7be38b; box-shadow: 0 0 8px rgba(123, 227, 139, 0.7);
    animation: pulse 1.4s ease-in-out infinite; vertical-align: middle; }
  @keyframes pulse { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
  .global-strip { position: relative; z-index: 2; max-height: 70px; overflow-y: auto;
    padding: 6px 22px; border-bottom: 1px solid #14201a; background: #06090a;
    color: #4a8f5e; font-size: 11px; }
  .global-strip:empty { display: none; }
  .grid { position: relative; z-index: 2; display: grid; grid-template-columns: 1fr 1fr;
    height: calc(100% - 50px); }
  .col { display: flex; flex-direction: column; min-height: 0; }
  .col + .col { border-left: 1px solid #14201a; }
  .col-head { padding: 10px 18px; border-bottom: 1px solid #14201a; background: #050708;
    position: sticky; top: 0; }
  .col-head-label { font-size: 10px; color: #2f5f3d; letter-spacing: 0.18em; text-transform: uppercase; }
  .col-head-id { font-size: 13px; color: #b4f5c2; font-weight: 600; margin-top: 2px;
    word-break: break-all; }
  .feed { flex: 1; overflow-y: auto; padding: 12px 18px 80px; }
  .feed::-webkit-scrollbar { width: 7px; }
  .feed::-webkit-scrollbar-track { background: transparent; }
  .feed::-webkit-scrollbar-thumb { background: #14201a; border-radius: 4px; }
  .line { display: grid; grid-template-columns: 70px 56px 1fr; gap: 10px;
    margin-bottom: 3px; opacity: 0; animation: line-in 200ms ease-out forwards; }
  @keyframes line-in {
    from { opacity: 0; transform: translateY(2px); }
    to   { opacity: 1; transform: translateY(0);   }
  }
  .ts { color: #2f5f3d; font-size: 11px; padding-top: 1px; }
  .lvl { font-size: 10px; padding-top: 2px; letter-spacing: 0.1em; text-transform: uppercase; }
  .lvl-info  { color: #4a8f5e; }
  .lvl-event { color: #b4f5c2; }
  .lvl-warn  { color: #d4a04a; }
  .lvl-error { color: #d97a6c; }
  .msg { color: #7be38b; word-break: break-word; }
  .lvl-event + .msg { color: #c5fbd1; font-weight: 500; }
  .lvl-warn  + .msg { color: #f0c47a; }
  .lvl-error + .msg { color: #f59c8e; }
  .meta { display: block; color: #2f5f3d; font-size: 10.5px; margin-top: 1px; }
  .empty { color: #2f5f3d; text-align: center; padding: 60px 18px;
    font-style: italic; letter-spacing: 0.04em; font-size: 11.5px; }
  .global-line { display: grid; grid-template-columns: 70px 56px 1fr; gap: 10px;
    margin-bottom: 2px; opacity: 0.7; }
  .global-line .msg { color: #4a8f5e; }
  .cursor { display: inline-block; width: 7px; height: 12px; background: #7be38b;
    vertical-align: -1px; animation: blink 1.0s steps(2, end) infinite; }
  @keyframes blink { 0%, 50% { opacity: 1; } 51%, 100% { opacity: 0; } }
</style></head>
<body>
  <div class="header">
    <div class="header-title">reflection-layer · pair trace<span class="cursor"></span></div>
    <div class="header-status"><span class="pulse"></span><span id="status">connecting</span></div>
  </div>
  <div id="global" class="global-strip"></div>
  <div class="grid">
    <div class="col">
      <div class="col-head">
        <div class="col-head-label">Room A</div>
        <div class="col-head-id">${esc(aLabel)}</div>
      </div>
      <div id="feed-a" class="feed"><p class="empty">awaiting Room A signal…</p></div>
    </div>
    <div class="col">
      <div class="col-head">
        <div class="col-head-label">Room B</div>
        <div class="col-head-id">${esc(bLabel)}</div>
      </div>
      <div id="feed-b" class="feed"><p class="empty">awaiting Room B signal…</p></div>
    </div>
  </div>
  <script>
    const A_ID = ${aJson};
    const B_ID = ${bJson};
    const feedA = document.getElementById('feed-a');
    const feedB = document.getElementById('feed-b');
    const globalStrip = document.getElementById('global');
    const status = document.getElementById('status');
    let firstA = true, firstB = true;
    const fmtTs = (iso) => {
      try { return new Date(iso).toISOString().slice(11, 19); } catch { return iso; }
    };
    const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const renderLine = (entry, extraClass) => {
      const metaText = entry.meta && Object.keys(entry.meta).length
        ? '<span class="meta">' + escapeHtml(JSON.stringify(entry.meta)) + '</span>' : '';
      return '<div class="line ' + (extraClass || '') + '">' +
        '<span class="ts">' + escapeHtml(fmtTs(entry.ts)) + '</span>' +
        '<span class="lvl lvl-' + escapeHtml(entry.level) + '">' + escapeHtml(entry.level) + '</span>' +
        '<span class="msg">' + escapeHtml(entry.msg) + metaText + '</span>' +
        '</div>';
    };
    const append = (entry) => {
      const sid = entry.meta && entry.meta.sessionId;
      if (sid && sid === A_ID) {
        if (firstA) { feedA.innerHTML = ''; firstA = false; }
        feedA.insertAdjacentHTML('beforeend', renderLine(entry));
        feedA.scrollTop = feedA.scrollHeight;
      } else if (sid && sid === B_ID) {
        if (firstB) { feedB.innerHTML = ''; firstB = false; }
        feedB.insertAdjacentHTML('beforeend', renderLine(entry));
        feedB.scrollTop = feedB.scrollHeight;
      } else if (!sid) {
        // Global event — boot, capability checks, anything without a session.
        // Keep it dim in the strip above the columns so it doesn't compete.
        globalStrip.insertAdjacentHTML('beforeend',
          '<div class="global-line">' +
          '<span class="ts">' + escapeHtml(fmtTs(entry.ts)) + '</span>' +
          '<span class="lvl lvl-' + escapeHtml(entry.level) + '">' + escapeHtml(entry.level) + '</span>' +
          '<span class="msg">' + escapeHtml(entry.msg) + '</span></div>');
        globalStrip.scrollTop = globalStrip.scrollHeight;
      }
      // Any third-room or unknown sessionId is intentionally dropped — this is
      // a pair view. Open /debug for the full mixed stream.
    };
    const es = new EventSource('/debug/stream');
    es.onopen = () => { status.textContent = 'live'; };
    es.onerror = () => { status.textContent = 'reconnecting'; };
    es.onmessage = (e) => {
      try { append(JSON.parse(e.data)); } catch { /* ignore */ }
    };
  </script>
</body></html>`);
  });

  if (!SERVE_SPA) app.get('/', async (_req, reply) => {
    reply.type('text/html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Executive Reflection Layer — backend</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
         background: #0f1115; color: #e6e5df; margin: 0;
         display: flex; align-items: center; justify-content: center; min-height: 100vh;
         line-height: 1.6; }
  .card { max-width: 480px; padding: 32px; }
  h1 { margin: 0 0 8px; font-weight: 500; font-size: 22px; }
  p { color: #9a9990; margin: 8px 0; font-size: 14px; }
  a { color: #b08d57; text-decoration: none; font-size: 16px; }
  code { background: #1a1c20; padding: 2px 6px; border-radius: 3px;
         font-family: ui-monospace, SF Mono, monospace; font-size: 13px; }
</style></head>
<body><div class="card">
  <h1>Backend running</h1>
  <p>This is the API server (port 4000). Open the user interface here:</p>
  <p><a href="http://localhost:5173">→ http://localhost:5173</a></p>
  <p>Live trace (single feed): <a href="/debug">/debug</a></p>
  <p>Pair trace (Room A · Room B side-by-side): <a href="/debug/pair">/debug/pair</a></p>
  <p>Status: <code>GET /capabilities</code> · <code>GET /session/:id</code> · etc.</p>
</div></body></html>`);
  });

  // ---------------------------------------------------------------------------
  // GET /capabilities
  // ---------------------------------------------------------------------------
  // Lets the frontend know which optional features are wired. Read at request
  // time so adding OPENAI_API_KEY and restarting the backend flips features on
  // without a rebuild.

  app.get('/capabilities', async () => {
    const tts = Boolean(process.env['OPENAI_API_KEY']);
    const whisper = Boolean(process.env['OPENAI_API_KEY']);
    const realtime = Boolean(process.env['OPENAI_API_KEY']);
    return { tts, whisper, realtime };
  });

  // ---------------------------------------------------------------------------
  // GET /sessions — list all sessions on disk
  // ---------------------------------------------------------------------------
  // Powers the plenary partner picker. Returns summaries; client filters.

  app.get('/sessions', async () => {
    return { sessions: await store.list() };
  });

  // ---------------------------------------------------------------------------
  // GET /sessions/resumable — testing mode helper
  // ---------------------------------------------------------------------------
  // Lists every session that has a recorded transcript_raw.jsonl, with flags
  // for whether final/combined-3 already exist. Powers the testing-mode
  // dropdown on the landing page. Read-only — does not mutate state.

  app.get('/sessions/resumable', async () => {
    const summaries = await store.list();
    const enriched = await Promise.all(
      summaries.map(async (s) => {
        try {
          await stat(transcriptRawPath(s.session_id));
        } catch {
          return null; // no transcript — not resumable
        }
        const hasFinal = await stat(join(sessionDir(s.session_id), 'final_output.json'))
          .then(() => true).catch(() => false);
        const hasCombined3 = await stat(join(sessionDir(s.session_id), 'combined_3.json'))
          .then(() => true).catch(() => false);
        return { ...s, has_transcript: true, has_final: hasFinal, has_combined_3: hasCombined3 };
      }),
    );
    return { sessions: enriched.filter((s) => s != null) };
  });

  // ---------------------------------------------------------------------------
  // POST /testing/reset-pair — rewinds a session pair to pre-end-breakout
  // ---------------------------------------------------------------------------
  // Body: { session_a_id, session_b_id }. For each session: delete the closing
  // artefacts (final_output.json, combined_3.json, closing_dialogue.jsonl);
  // rewrite session_state.json with status='paused' and ended_at cleared.
  // Also delete the paired plenary-inputs file. Keeps session_state.json's
  // four-panel content, patches.jsonl, and transcript_raw.jsonl intact so the
  // facilitator UI lands on a fully-populated 4-panel grid, ready for a fresh
  // End-breakout click. Testing mode only — the live flow never calls this.

  app.post<{ Body: { session_a_id?: string; session_b_id?: string } }>(
    '/testing/reset-pair',
    async (req, reply) => {
      const { session_a_id, session_b_id } = req.body ?? {};
      if (!session_a_id || !session_b_id) {
        return reply.code(400).send({ error: 'session_a_id and session_b_id required' });
      }
      if (!assertSafeSessionId(session_a_id) || !assertSafeSessionId(session_b_id)) {
        return reply.code(400).send({ error: 'invalid session ids' });
      }
      if (session_a_id === session_b_id) {
        return reply.code(400).send({ error: 'session_a_id and session_b_id must differ' });
      }

      // Hard error if either session lacks a transcript — testing mode is
      // resume-only.
      for (const id of [session_a_id, session_b_id]) {
        try {
          await stat(transcriptRawPath(id));
        } catch {
          return reply.code(404).send({
            error: `session '${id}' has no transcript_raw.jsonl — not resumable`,
          });
        }
      }

      async function rewindOne(sessionId: string): Promise<void> {
        const dir = sessionDir(sessionId);
        // Best-effort deletes — missing files are fine.
        for (const file of ['final_output.json', 'combined_3.json', 'closing_dialogue.jsonl']) {
          await unlink(join(dir, file)).catch(() => undefined);
        }
        // Rewind status. Direct file write — patches don't model reactivation,
        // and this is a testing-only utility outside the normal lifecycle.
        const state = await store.get(sessionId);
        const rewound: SessionState = { ...state, status: 'paused' };
        delete rewound.ended_at;
        await writeFile(
          join(dir, 'session_state.json'),
          JSON.stringify(rewound, null, 2),
          'utf-8',
        );
      }

      await Promise.all([rewindOne(session_a_id), rewindOne(session_b_id)]);

      // Clear the paired plenary-input if any. Canonical name uses sorted ids.
      const [aId, bId] = [session_a_id, session_b_id].sort();
      await unlink(join(dataDir, 'plenary-inputs', `${aId}__${bId}.json`)).catch(() => undefined);

      // Also clear the in-memory propose cache for both sessions so a stale
      // soft-commit from a prior run doesn't leak into the fresh exchange.
      proposeCache.delete(session_a_id);
      proposeCache.delete(session_b_id);

      narrate('event', `Testing mode: rewound pair ${session_a_id} ↔ ${session_b_id} to paused`, {
        sessionId: session_a_id,
      });

      return { ok: true };
    },
  );

  // ---------------------------------------------------------------------------
  // POST /session
  // ---------------------------------------------------------------------------

  app.post('/session', async (req, reply) => {
    const body = req.body as { breakout?: string; sessionId?: string; demo_scenario?: string };
    const breakoutId = body?.breakout;
    const desiredSessionId = body?.sessionId?.trim() || undefined;
    const demoScenarioRaw = body?.demo_scenario?.trim();

    if (!breakoutId || !breakouts.has(breakoutId)) {
      return reply.status(404).send({ error: `Breakout '${breakoutId}' not found` });
    }

    // demo_scenario (optional) — must exist in the registry and match this
    // session's breakout. Validated here once, then persisted on the session.
    // Downstream agents read state.demo_scenario_id and resolve via the
    // registry, never via this body field.
    let demoScenarioId: string | undefined;
    if (demoScenarioRaw) {
      const scenario = demoScenarios.byId(demoScenarioRaw);
      if (!scenario) {
        return reply.status(404).send({ error: `demo scenario '${demoScenarioRaw}' not found` });
      }
      if (scenario.breakout_id !== breakoutId) {
        return reply.status(409).send({
          error: `demo scenario '${demoScenarioRaw}' is for breakout '${scenario.breakout_id}', not '${breakoutId}'`,
        });
      }
      demoScenarioId = scenario.id;
    }

    const config = breakouts.get(breakoutId)!;
    let state;
    try {
      state = await store.create(breakoutId, config, desiredSessionId, demoScenarioId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Friendly 409 when the user typed an id that already exists; same shape
      // as the validation rejection so the frontend can show one error message.
      if (msg.includes('already exists')) {
        return reply.status(409).send({ error: msg });
      }
      if (msg.includes('Invalid sessionId')) {
        return reply.status(400).send({ error: msg });
      }
      throw err;
    }

    // Start the 5-minute nudge timer
    nudges.start(state.session_id);

    return { sessionId: state.session_id };
  });

  // ---------------------------------------------------------------------------
  // GET /demo-scenarios — list all configured demo scenarios
  // ---------------------------------------------------------------------------
  // Frontend reads this to populate scenario pickers — never hardcodes ids.

  app.get('/demo-scenarios', async () => {
    return { scenarios: demoScenarios.all() };
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/session/:id', async (req, reply) => {
    if (!assertSafeSessionId(req.params.id)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      const state = await store.get(req.params.id);
      return state;
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/ingest
  // ---------------------------------------------------------------------------

  const chunkers = new Map<string, ReturnType<typeof createChunker>>();
  const processors = new Map<string, ReturnType<typeof createContextProcessor>>();
  // Wall-clock force-flush timers per session. The chunker's own add()-based
  // flush only fires when a NEW chunk pushes accumulated duration past 60s.
  // If the room goes silent for a while, no add() call happens, no flush —
  // and the panels look frozen. This timer flushes whatever's in the buffer
  // every 60s regardless of whether new chunks have arrived, so the pipeline
  // ticks reliably while the mic is on.
  const flushTimers = new Map<string, NodeJS.Timeout>();
  // Set of session ids whose demo-feed loop has been asked to abort. Loop
  // checks at the top of each iter and clears the flag on natural completion.
  const demoAborts = new Set<string>();

  function getChunker(sessionId: string): ReturnType<typeof createChunker> {
    let c = chunkers.get(sessionId);
    if (!c) {
      // 60s windowMs — matches the wall-clock force-flush timer below so both
      // trigger paths emit patches at the same cadence. The intended live-MVP
      // cadence is one patch per minute (see CLAUDE.md / memory).
      c = createChunker(60000);
      chunkers.set(sessionId, c);
    }
    return c;
  }

  // Shared post-flush pipeline: run the context processor on the window.
  // Used both by the add()-triggered flush in ingestChunk and the wall-clock
  // force-flush timer.
  async function processAndPreWarm(sessionId: string, window: ReturnType<ReturnType<typeof createChunker>['add']>): Promise<void> {
    if (!window) return;
    const state = await store.get(sessionId).catch(() => null);
    if (!state) return;
    const breakout = breakouts.get(state.breakout_id);
    if (!breakout) return;

    let processor = processors.get(sessionId);
    if (!processor) {
      processor = createContextProcessor({ store, breakout, model: chunkModel });
      processors.set(sessionId, processor);
    }

    narrate('event', '60s window full — extracting discussion points, ideas, open questions, action items', { sessionId });
    const result = await processor.processWindow(sessionId, window);
    if (!result.ok) {
      narrate('warn', 'Context processor returned no patch (likely thin signal)', { sessionId });
      return;
    }
    const fresh = await store.get(sessionId);
    narrate('info', `State updated — ${fresh.discussion_points.length} discussion points, ${fresh.ideas.length} ideas, ${fresh.open_questions.length} open questions`, {
      sessionId,
      discussion_points: fresh.discussion_points.length,
      ideas: fresh.ideas.length,
      open_questions: fresh.open_questions.length,
      action_items: fresh.action_items.length,
    });
  }

  // Per-session 60-second wall-clock timer. Ensures the pipeline ticks even
  // when the room goes silent and no new chunks arrive to push the chunker
  // past its duration threshold. Matches the chunker windowMs so partial
  // windows aren't emitted on brief silences. Idempotent — calling ensure
  // twice is a no-op.
  function ensureFlushTimer(sessionId: string): void {
    if (flushTimers.has(sessionId)) return;
    const timer = setInterval(() => {
      const chunker = chunkers.get(sessionId);
      if (!chunker) return;
      const window = chunker.flush();
      if (!window) return;
      narrate('event', 'Periodic 60s flush — pipeline tick while mic is live', { sessionId });
      processAndPreWarm(sessionId, window).catch((err) => {
        logger.warn('flushTimer: processAndPreWarm error', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, 60000);
    flushTimers.set(sessionId, timer);
    narrate('info', 'Pipeline timer started — flushing every 60s', { sessionId });
  }

  function stopFlushTimer(sessionId: string): void {
    const timer = flushTimers.get(sessionId);
    if (timer) {
      clearInterval(timer);
      flushTimers.delete(sessionId);
      narrate('info', 'Pipeline timer stopped', { sessionId });
    }
  }

  async function ingestChunk(sessionId: string, chunk: TranscriptChunk): Promise<void> {
    // Append raw
    await store.appendRaw(sessionId, chunk);
    narrate('info', `Heard transcript chunk (${chunk.text.length} chars from ${chunk.source})`, {
      sessionId,
      preview: chunk.text.slice(0, 80),
    });
    // First chunk for this session → ensure the wall-clock flush timer is on
    ensureFlushTimer(sessionId);

    // Get session's breakout config
    let state;
    try {
      state = await store.get(sessionId);
    } catch {
      return;
    }

    const breakout = breakouts.get(state.breakout_id);
    if (!breakout) return;

    // Ensure processor uses the right breakout (lazy-init mirrored in
    // processAndPreWarm so the timer path can run independently).
    if (!processors.get(sessionId)) {
      processors.set(sessionId, createContextProcessor({ store, breakout, model: chunkModel }));
    }

    const chunker = getChunker(sessionId);
    const window = chunker.add(chunk);
    if (window) {
      // Fire and forget — chunker hit its 60s content-duration threshold from
      // this chunk. Both the add()-flush and the wall-clock timer flush funnel
      // through processAndPreWarm so the behaviour is identical.
      processAndPreWarm(sessionId, window).catch((err) => {
        logger.warn('ingestChunk: processAndPreWarm error', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  app.post<{ Params: { id: string } }>('/session/:id/ingest', async (req, reply) => {
    const sessionId = req.params.id;

    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }

    const body = req.body as unknown;

    // Validate the incoming chunk
    const validation = validateTranscriptChunk(body);
    if (!validation.ok) {
      return reply.status(400).send({ error: `Invalid chunk: ${validation.errors}` });
    }

    const chunk = body as TranscriptChunk;

    try {
      await store.get(sessionId); // verify session exists
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    await ingestChunk(sessionId, chunk);
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // WS /session/:id/mic — browser mic audio → Whisper → ingest path
  // ---------------------------------------------------------------------------

  app.register(async (fastify) => {
    fastify.get<{ Params: { id: string } }>(
      '/session/:id/mic',
      { websocket: true },
      (socket, req) => {
        const sessionId = req.params.id;
        const whisper = new WhisperTranscriptSource();

        whisper.onChunk((chunk) => {
          ingestChunk(sessionId, chunk).catch((err) => {
            logger.warn('WS mic: ingestChunk error', {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        });

        whisper.start(sessionId).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn('WS mic: Whisper start failed', { sessionId, error: msg });
          socket.close(1011, msg);
        });

        // Periodic flush every 3 seconds
        const flushInterval = setInterval(() => {
          whisper.flush().catch((err) => {
            logger.warn('WS mic: flush error', {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }, 3000);

        socket.on('message', (data: Buffer) => {
          whisper.pushAudio(data);
        });

        socket.on('close', () => {
          clearInterval(flushInterval);
          // Final flush before stopping
          whisper.flush().finally(() => {
            whisper.stop().catch(() => undefined);
          });
        });

        socket.on('error', (err: unknown) => {
          logger.warn('WS mic: socket error', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      },
    );
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id/nudges — drains the pending queue
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/session/:id/nudges', async (req, reply) => {
    if (!assertSafeSessionId(req.params.id)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      await store.get(req.params.id); // verify exists
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }
    return nudges.drain(req.params.id);
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/pause — pauses nudge timer only (known simplification)
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/pause', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }
    nudges.stop(sessionId);
    stopFlushTimer(sessionId);
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/flush — force a context-processor pass on the current
  // partial window. Fire-and-forget; returns 202 immediately so the UI doesn't
  // block on the ~3-10s LLM call. Used by the facilitator's "Mic off" button
  // so the panels catch up to the moment of the click instead of waiting for
  // the next 60s window boundary.
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/flush', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    void (async () => {
      try {
        const chunker = getChunker(sessionId);
        const partial = chunker.flush();
        if (!partial) return;
        const processor = processors.get(sessionId);
        if (!processor) return;
        await processor.processWindow(sessionId, partial);
      } catch (err) {
        logger.warn('flush: processWindow failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return reply.status(202).send({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/resume
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/resume', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }
    nudges.start(sessionId);
    // Don't auto-restart the flush timer here — it'll come back on the first
    // chunk after resume, which is the natural trigger and avoids ticking on
    // an empty buffer for paused sessions that never resume mic input.
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/end
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/end', async (req, reply) => {
    const sessionId = req.params.id;

    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }

    let state;
    try {
      state = await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    const breakout = breakouts.get(state.breakout_id);
    if (!breakout) {
      return reply.status(404).send({ error: 'breakout config not found' });
    }

    // Stop the live timers first so the room visibly halts before the LLM
    // work begins. These are cheap; they run synchronously.
    nudges.stop(sessionId);
    stopFlushTimer(sessionId);
    demoAborts.add(sessionId);

    // Apply end_session patch immediately so the UI flips to "ended" within
    // the next state poll (~2.5s) instead of waiting on final synthesis.
    // PlenaryPanel separately gates on final_output.json existence, so the
    // status flip and the closing CTA are decoupled.
    await store.end(sessionId);

    // Everything else runs in the background. The browser gets a 202 inside
    // ~50ms; the closing CTA in PlenaryPanel will enable as soon as
    // final_output.json lands on disk (poll-driven). On failure we leave the
    // file absent so the UI keeps showing "synthesising" and a retry path
    // exists via /session/:id/synthesize. Logged loudly either way.
    void (async () => {
      try {
        // Flush remaining chunks. Context processor on the partial is short
        // (sonnet, ~3-10s) compared to reasoning synthesis below, but we
        // still don't want to block the response on it.
        const chunker = getChunker(sessionId);
        const partial = chunker.flush();
        if (partial) {
          const processor = processors.get(sessionId);
          if (processor) {
            await processor.processWindow(sessionId, partial).catch((err) => {
              logger.warn('end: partial processWindow failed', {
                sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }

        const fullTranscript = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(sessionId));
        const finalState = await store.get(sessionId);

        narrate('event', 'Final synthesis running — Room is locked, generating final_output.json', { sessionId });

        const result = await runFinalSynthesis({
          state: finalState,
          fullTranscript,
          breakout,
        });

        if (!result.ok) {
          logger.error('end: runFinalSynthesis failed', { sessionId, error: result.error });
          narrate('warn', `Final synthesis failed: ${result.error}`, { sessionId });
          return;
        }

        await writeFile(
          join(sessionDir(sessionId), 'final_output.json'),
          JSON.stringify(result.output, null, 2),
          'utf-8',
        );
        narrate('event', 'final_output.json written — closing CTA can enable once partner room also lands', { sessionId });
      } catch (err) {
        logger.error('end: background pipeline crashed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return reply.status(202).send({
      status: 'ended',
      synthesis: 'running',
      session_id: sessionId,
    });
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/closing/utterance — append one agent or room turn to
  // closing_dialogue.jsonl. Called by the frontend as turns land in the live
  // Realtime conversation. Fire-and-forget on the frontend side; the server
  // validates the payload and appends.
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/closing/utterance', async (req, reply) => {
    const sessionId = req.params.id;

    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }

    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    const validation = validateClosingUtterance(req.body);
    if (!validation.ok) {
      return reply.status(400).send({ error: `Invalid utterance: ${validation.errors}` });
    }

    const path = join(sessionDir(sessionId), 'closing_dialogue.jsonl');
    await appendFile(path, JSON.stringify(req.body) + '\n', 'utf-8');

    const body = req.body as { kind: string; turn_id: string };
    logger.info('closing/utterance: appended', { sessionId, kind: body.kind, turn_id: body.turn_id });

    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id/closing/transcript — export the closing dialogue for
  // smoke-testing iterations. Default format is markdown (readable) with phase
  // headers; ?format=jsonl returns the raw passthrough for replay.
  // Sets Content-Disposition so a browser fetch triggers a download.
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { format?: string } }>(
    '/session/:id/closing/transcript',
    async (req, reply) => {
      const sessionId = req.params.id;

      if (!assertSafeSessionId(sessionId)) {
        return reply.status(404).send({ error: 'session not found' });
      }

      try {
        await store.get(sessionId);
      } catch {
        return reply.status(404).send({ error: 'session not found' });
      }

      const format = (req.query.format ?? 'md').toLowerCase();
      const path = join(sessionDir(sessionId), 'closing_dialogue.jsonl');

      let raw: string;
      try {
        raw = await readFile(path, 'utf-8');
      } catch {
        return reply.status(404).send({ error: 'no closing dialogue recorded for this session' });
      }

      if (format === 'jsonl') {
        reply
          .header('Content-Type', 'application/x-ndjson; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="closing-${sessionId}.jsonl"`);
        return raw;
      }

      type Utt = { kind: 'agent' | 'room'; text: string; timestamp: string; turn_id: string };
      const utterances: Utt[] = raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as Utt;
          } catch {
            return null;
          }
        })
        .filter((u): u is Utt => u !== null);

      const lines: string[] = [];
      lines.push(`# Closing transcript — ${sessionId}`);
      lines.push('');
      lines.push(`Exported: ${new Date().toISOString()}`);
      lines.push(`Turns: ${utterances.length}`);
      lines.push('');

      for (const u of utterances) {
        const speaker = u.kind === 'agent' ? '**Agent**' : '**Room**';
        const ts = u.timestamp.slice(11, 19);
        lines.push(`- ${ts} · ${speaker}: ${u.text.replace(/\s+/g, ' ').trim()}`);
      }

      const md = lines.join('\n') + '\n';
      reply
        .header('Content-Type', 'text/markdown; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="closing-${sessionId}.md"`);
      return md;
    }
  );

  // ---------------------------------------------------------------------------
  // POST /session/:id/demo-feed — stream the breakout's demo transcript into
  // this session at real-time pacing as if a mic were running. Same effect as
  // `npm run feed` but driven from the facilitator UI button.
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string }; Body: { speed?: number } | null }>(
    '/session/:id/demo-feed',
    async (req, reply) => {
    const sessionId = req.params.id;

    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }

    let state;
    try {
      state = await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    // Resolve the transcript via the demo-scenarios registry. The session
    // pinned its scenario id at creation; this endpoint just resolves the path.
    // No string concatenation, no fallbacks — if the session has no scenario,
    // the call is rejected with a clear message.
    if (!state.demo_scenario_id) {
      return reply.status(409).send({
        error: `session '${sessionId}' has no demo_scenario_id — create the session with { demo_scenario: '<id>' } to drive a demo`,
      });
    }
    const scenario = demoScenarios.byId(state.demo_scenario_id);
    if (!scenario) {
      // Should be impossible — POST /session validated against the registry
      // and the registry can only shrink across restarts (boot-time validation
      // would catch missing transcripts). Treat as 500 so it's loud.
      return reply.status(500).send({
        error: `session references unknown demo scenario '${state.demo_scenario_id}' — registry drift`,
      });
    }

    const demoPath = demoScenarios.resolveTranscript(scenario.id);
    let demo: { lines: { t_ms: number; speaker: string; text: string }[] };
    try {
      const raw = await readFile(demoPath, 'utf-8');
      demo = JSON.parse(raw) as { lines: { t_ms: number; speaker: string; text: string }[] };
    } catch (err) {
      return reply.status(500).send({ error: `demo transcript not readable at ${demoPath}` });
    }

    // Speed multiplier: divides the inter-line delay. speed=1 = real-time,
    // speed=10 = 10x faster (default for demo). Clamped 1..50.
    const rawSpeed = (req.body?.speed ?? 10);
    const speed = Math.min(50, Math.max(1, Number(rawSpeed) || 10));

    logger.info('demo-feed: starting', { sessionId, lines: demo.lines.length, speed, scenarioId: scenario.id, demoPath });

    // Reset any prior abort flag — same session can re-stream after a stop.
    demoAborts.delete(sessionId);

    // Fire-and-forget streamer. Each line scheduled at its own t_ms relative
    // to start, divided by the speed multiplier. ingestChunk handles append
    // + chunker push + pre-warm pipeline. Loop checks demoAborts each iter
    // so POST /demo-stop can interrupt cleanly between lines.
    void (async () => {
      const startedAt = Date.now();
      for (let i = 0; i < demo.lines.length; i++) {
        if (demoAborts.has(sessionId)) {
          logger.info('demo-feed: aborted', { sessionId, lineReached: i });
          break;
        }
        const line = demo.lines[i]!;
        const delay = line.t_ms / speed - (Date.now() - startedAt);
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        if (demoAborts.has(sessionId)) {
          logger.info('demo-feed: aborted', { sessionId, lineReached: i });
          break;
        }
        const nowIso = new Date().toISOString();
        const chunk: TranscriptChunk = {
          id: `demo-${Date.now()}-${i.toString().padStart(3, '0')}`,
          session_id: sessionId,
          start_ms: line.t_ms,
          end_ms: line.t_ms + 4000,
          text: line.text,
          source: 'mock',
          created_at: nowIso,
        };
        try {
          await ingestChunk(sessionId, chunk);
        } catch (err) {
          logger.warn('demo-feed: ingest error', {
            sessionId,
            line: i,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      demoAborts.delete(sessionId);
      logger.info('demo-feed: complete', { sessionId, lines: demo.lines.length, speed });
    })();

    return { ok: true, lines: demo.lines.length, speed };
  });

  // ---------------------------------------------------------------------------
  // POST /session/:id/demo-stop — flag the in-flight demo-feed loop to abort
  // between lines. The loop checks demoAborts at the top of each iter and
  // before each ingest. Idempotent.
  // ---------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/session/:id/demo-stop', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    demoAborts.add(sessionId);
    logger.info('demo-stop: requested', { sessionId });
    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id/closing/ready — single-room closing flow removed.
  // Endpoint kept as a stub for now; always returns not-ready.
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/session/:id/closing/ready', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }
    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }
    return {
      ready: false,
      cached: false,
      onDisk: false,
      inFlight: false,
    };
  });

  // ---------------------------------------------------------------------------
  // Closing flow — three-agent (Soren / Astrid in rooms, Mira in plenary)
  // ---------------------------------------------------------------------------
  //
  // Flow:
  //   1. Both rooms finish breakouts → final_output.json each.
  //   2. Sync gate: each room's "Begin room closing" enables only when the
  //      partner room's final_output.json exists.
  //   3. Per-room negotiator (Soren or Astrid) holds 6 → 3 negotiation. Calls
  //      propose_combined_3 (multiple) then finalize_combined_3 (once).
  //   4. Or facilitator hits "Skip closing exchange" → deterministic auto-synth.
  //   5. Once both combined_3.json exist, plenary presenter (Mira) starts with
  //      a deterministically-categorised plenary_input.json.
  // ---------------------------------------------------------------------------

  // Per-session in-memory store of the last propose_combined_3 payload. Soft
  // commit; not persisted until finalize. Map keyed by session_id.
  const proposeCache = new Map<string, Combined3Item[]>();

  function combined3Path(sessionId: string): string {
    return join(sessionDir(sessionId), 'combined_3.json');
  }

  function plenaryInputPath(sessionAId: string, sessionBId: string): string {
    const [aId, bId] = [sessionAId, sessionBId].sort();
    return join(dataDir, 'plenary-inputs', `${aId}__${bId}.json`);
  }

  async function fileExists(path: string): Promise<boolean> {
    try {
      await readFile(path, 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  async function loadFinalOutput(sessionId: string): Promise<FinalOutput | null> {
    try {
      const raw = await readFile(join(dataDir, 'sessions', sessionId, 'final_output.json'), 'utf-8');
      return JSON.parse(raw) as FinalOutput;
    } catch {
      return null;
    }
  }

  async function loadCombined3(sessionId: string): Promise<Combined3 | null> {
    try {
      const raw = await readFile(combined3Path(sessionId), 'utf-8');
      return JSON.parse(raw) as Combined3;
    } catch {
      return null;
    }
  }

  // Resolve the partner session id by reading the session's `pair` if set.
  // For now the flow stores the partner via the existing pair-creation
  // mechanism (POST /session with a pair body). Sessions don't currently carry
  // a partner field on disk, so the client must pass partner_session_id.
  // We accept it as a body parameter on /closing/room/start.

  // -------------------------------------------------------------------------
  // POST /closing/room/start
  // Body: { session_id, persona: "soren" | "astrid", partner_session_id }
  // Sync-gated on the partner's final_output.json existing.
  // -------------------------------------------------------------------------
  app.post<{
    Body: { session_id?: string; persona?: Persona; partner_session_id?: string };
  }>('/closing/room/start', async (req, reply) => {
    const { session_id, persona, partner_session_id } = req.body ?? {};
    if (!session_id || !persona || !partner_session_id) {
      return reply.code(400).send({
        error: 'session_id, persona ("soren" | "astrid"), and partner_session_id required',
      });
    }
    if (persona !== 'soren' && persona !== 'astrid') {
      return reply.code(400).send({ error: "persona must be 'soren' or 'astrid' for room closing" });
    }
    if (!assertSafeSessionId(session_id) || !assertSafeSessionId(partner_session_id)) {
      return reply.code(400).send({ error: 'invalid session ids' });
    }
    if (session_id === partner_session_id) {
      return reply.code(400).send({ error: 'session_id and partner_session_id must differ' });
    }
    if (!process.env['OPENAI_API_KEY']) {
      return reply.code(503).send({ error: 'closing unavailable: OPENAI_API_KEY not set' });
    }

    // Sync gate: both rooms' final_output.json must exist before either
    // negotiator can start. The negotiator's job inputs are both frozen.
    const finalA = await loadFinalOutput(session_id);
    if (!finalA) {
      return reply.code(409).send({
        error: `final_output.json missing for session '${session_id}' — run synthesize first`,
      });
    }
    const finalB = await loadFinalOutput(partner_session_id);
    if (!finalB) {
      return reply.code(409).send({
        error: `final_output.json missing for partner room '${partner_session_id}' — both rooms must end before either room's closing can start`,
      });
    }

    // Idempotency: if combined_3.json already exists, refuse to start a fresh
    // negotiator session (prevents accidental re-finalize racing the first).
    if (await fileExists(combined3Path(session_id))) {
      return reply.code(409).send({
        error: `combined_3.json already exists for session '${session_id}' — closing exchange has already been finalized`,
      });
    }

    // Soren plays the position-A room, Astrid the position-B room.
    // Negotiator prompt always takes finalA + finalB as the two breakout artefacts.
    // Room labels are just the session IDs of each positional room.
    const ownTranscript = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(session_id));
    const partnerTranscript = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(partner_session_id));
    const orderedFinalA = persona === 'soren' ? finalA : finalB;
    const orderedFinalB = persona === 'soren' ? finalB : finalA;
    const roomALabel = persona === 'soren' ? session_id : partner_session_id;
    const roomBLabel = persona === 'soren' ? partner_session_id : session_id;

    narrate('event', `Facilitator hit "Begin room closing" — minting ${persona} Realtime key`, {
      sessionId: session_id,
    });

    const result = await createRoomNegotiatorRealtimeSession({
      persona,
      finalA: orderedFinalA,
      finalB: orderedFinalB,
      ownTranscript,
      partnerTranscript,
      sessionId: session_id,
      roomALabel,
      roomBLabel,
    });

    if (!result.ok) {
      return reply.code(502).send({ error: result.error });
    }

    return {
      ephemeral_key: result.session.client_secret,
      expires_at: result.session.expires_at,
      model: result.session.model,
      voice: result.session.voice,
    };
  });

  // -------------------------------------------------------------------------
  // POST /closing/room/propose
  // Body: { session_id, items: Combined3Item[] }
  // Soft-commit; in-memory only. Server keeps last value per session.
  // -------------------------------------------------------------------------
  app.post<{ Body: { session_id?: string; items?: Combined3Item[] } }>(
    '/closing/room/propose',
    async (req, reply) => {
      const { session_id, items } = req.body ?? {};
      if (!session_id || !items) {
        return reply.code(400).send({ error: 'session_id and items required' });
      }
      if (!assertSafeSessionId(session_id)) {
        return reply.code(400).send({ error: 'invalid session id' });
      }
      if (!Array.isArray(items) || items.length < 1 || items.length > 3) {
        return reply.code(400).send({ error: 'items must be array of length 1-3' });
      }
      proposeCache.set(session_id, items);
      narrate('info', `Soft-commit propose_combined_3: ${items.length} item(s)`, {
        sessionId: session_id,
      });
      return { ok: true };
    },
  );

  // -------------------------------------------------------------------------
  // POST /closing/room/finalize
  // Body: { session_id }
  // Reads last propose payload from in-memory, validates, writes
  // combined_3.json with endorsement_source: "room_exchange". Idempotent.
  // -------------------------------------------------------------------------
  app.post<{ Body: { session_id?: string } }>('/closing/room/finalize', async (req, reply) => {
    const { session_id } = req.body ?? {};
    if (!session_id) {
      return reply.code(400).send({ error: 'session_id required' });
    }
    if (!assertSafeSessionId(session_id)) {
      return reply.code(400).send({ error: 'invalid session id' });
    }

    if (await fileExists(combined3Path(session_id))) {
      return reply.code(409).send({
        error: `combined_3.json already finalized for session '${session_id}'`,
      });
    }

    const items = proposeCache.get(session_id);
    if (!items || items.length === 0) {
      return reply.code(409).send({
        error: `no propose_combined_3 payload received for session '${session_id}' — agent must call propose_combined_3 before finalize_combined_3`,
      });
    }

    let state: SessionState;
    try {
      state = await store.get(session_id);
    } catch {
      return reply.code(404).send({ error: `session '${session_id}' not found` });
    }

    // Determine room from persona context. Server doesn't know which persona
    // is finalizing, but it can infer A vs B from session pairing if available.
    // Simplest: derive from pair flow. The session is one of the two rooms; we
    // accept either A or B and the categoriser will sort canonical pairing.
    // For now, assume Soren if items have any source_room A; Astrid if B.
    // This is a heuristic — the persona is also in the agent's instructions
    // so it shouldn't conflict.
    const room: 'A' | 'B' = items.some((it) => it.source_room === 'B') && !items.some((it) => it.source_room === 'A') ? 'B' : 'A';

    const combined: Combined3 = {
      session_id,
      breakout_id: state.breakout_id,
      room,
      endorsement_source: 'room_exchange',
      items,
      generated_at: new Date().toISOString(),
    };

    const validation = validateCombined3(combined);
    if (!validation.ok) {
      return reply.code(400).send({ error: `combined_3 validation failed: ${validation.errors}` });
    }

    await mkdir(sessionDir(session_id), { recursive: true });
    await writeFile(combined3Path(session_id), JSON.stringify(combined, null, 2), 'utf-8');
    proposeCache.delete(session_id);

    narrate('event', `combined_3.json finalized (room_exchange, ${items.length} items)`, {
      sessionId: session_id,
    });

    return { ok: true, combined_3: combined };
  });

  // -------------------------------------------------------------------------
  // POST /closing/room/skip
  // Body: { session_id, partner_session_id, room: "A" | "B" }
  // Synthesises combined_3.json deterministically from both final_outputs.
  // Marks endorsement_source: "auto_synth". Idempotent.
  // -------------------------------------------------------------------------
  app.post<{
    Body: { session_id?: string; partner_session_id?: string; room?: 'A' | 'B' };
  }>('/closing/room/skip', async (req, reply) => {
    const { session_id, partner_session_id, room } = req.body ?? {};
    if (!session_id || !partner_session_id || !room) {
      return reply.code(400).send({
        error: 'session_id, partner_session_id, and room ("A" | "B") required',
      });
    }
    if (room !== 'A' && room !== 'B') {
      return reply.code(400).send({ error: 'room must be "A" or "B"' });
    }
    if (!assertSafeSessionId(session_id) || !assertSafeSessionId(partner_session_id)) {
      return reply.code(400).send({ error: 'invalid session ids' });
    }

    if (await fileExists(combined3Path(session_id))) {
      return reply.code(409).send({
        error: `combined_3.json already exists for session '${session_id}'`,
      });
    }

    const finalThis = await loadFinalOutput(session_id);
    if (!finalThis) {
      return reply.code(409).send({
        error: `final_output.json missing for session '${session_id}'`,
      });
    }
    const finalPartner = await loadFinalOutput(partner_session_id);
    if (!finalPartner) {
      return reply.code(409).send({
        error: `final_output.json missing for partner '${partner_session_id}'`,
      });
    }

    const finalA = room === 'A' ? finalThis : finalPartner;
    const finalB = room === 'A' ? finalPartner : finalThis;
    const combined = synthesizeCombined3FromFinals({ finalA, finalB, room });

    const validation = validateCombined3(combined);
    if (!validation.ok) {
      return reply.code(500).send({ error: `auto-synth validation failed: ${validation.errors}` });
    }

    await mkdir(sessionDir(session_id), { recursive: true });
    await writeFile(combined3Path(session_id), JSON.stringify(combined, null, 2), 'utf-8');

    narrate('event', `combined_3.json auto-synthesised (skip flow, ${combined.items.length} items)`, {
      sessionId: session_id,
    });

    return { ok: true, combined_3: combined };
  });

  // -------------------------------------------------------------------------
  // POST /closing/plenary/start
  // Body: { session_a_id, session_b_id }
  // Requires both combined_3.json. Runs deterministic categoriser, writes
  // plenary_input.json, mints Mira's Realtime key. Idempotent.
  // -------------------------------------------------------------------------
  app.post<{
    Body: { session_a_id?: string; session_b_id?: string };
  }>('/closing/plenary/start', async (req, reply) => {
    const { session_a_id, session_b_id } = req.body ?? {};
    if (!session_a_id || !session_b_id) {
      return reply.code(400).send({ error: 'session_a_id and session_b_id required' });
    }
    if (!assertSafeSessionId(session_a_id) || !assertSafeSessionId(session_b_id)) {
      return reply.code(400).send({ error: 'invalid session ids' });
    }
    if (session_a_id === session_b_id) {
      return reply.code(400).send({ error: 'session_a_id and session_b_id must differ' });
    }
    if (!process.env['OPENAI_API_KEY']) {
      return reply.code(503).send({ error: 'plenary unavailable: OPENAI_API_KEY not set' });
    }

    const combinedA = await loadCombined3(session_a_id);
    if (!combinedA) {
      return reply.code(409).send({
        error: `combined_3.json missing for session_a '${session_a_id}' — run room closing or skip first`,
      });
    }
    const combinedB = await loadCombined3(session_b_id);
    if (!combinedB) {
      return reply.code(409).send({
        error: `combined_3.json missing for session_b '${session_b_id}' — run room closing or skip first`,
      });
    }

    if (combinedA.breakout_id !== combinedB.breakout_id) {
      return reply.code(409).send({
        error: `breakout mismatch — A is '${combinedA.breakout_id}', B is '${combinedB.breakout_id}'`,
      });
    }

    // Ensure the categoriser sees room A as A and room B as B.
    const orderedA = combinedA.room === 'A' ? combinedA : combinedB;
    const orderedB = combinedA.room === 'A' ? combinedB : combinedA;

    let plenaryInput: PlenaryInput;
    const plenaryPath = plenaryInputPath(session_a_id, session_b_id);
    if (await fileExists(plenaryPath)) {
      // Idempotency: reuse existing plenary_input.json. Spec'd as 200, not 409,
      // because the facilitator may legitimately retry mounting the realtime
      // session if a network blip dropped the previous ephemeral key.
      const raw = await readFile(plenaryPath, 'utf-8');
      plenaryInput = JSON.parse(raw) as PlenaryInput;
    } else {
      plenaryInput = categoriseCombined3s(orderedA, orderedB);
      await mkdir(join(dataDir, 'plenary-inputs'), { recursive: true });
      await writeFile(plenaryPath, JSON.stringify(plenaryInput, null, 2), 'utf-8');
      narrate('event', `plenary_input.json written (agreed: ${plenaryInput.agreed.length}, A-only: ${plenaryInput.room_a_only.length}, B-only: ${plenaryInput.room_b_only.length})`, {
        sessionId: session_a_id,
      });
    }

    const transcriptA = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(orderedA.session_id));
    const transcriptB = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(orderedB.session_id));

    const finalA = await loadFinalOutput(orderedA.session_id);
    if (!finalA) {
      return reply.code(409).send({
        error: `final_output.json missing for position-A session '${orderedA.session_id}' — both rooms must end before plenary closing can start`,
      });
    }
    const finalB = await loadFinalOutput(orderedB.session_id);
    if (!finalB) {
      return reply.code(409).send({
        error: `final_output.json missing for position-B session '${orderedB.session_id}' — both rooms must end before plenary closing can start`,
      });
    }

    narrate('event', 'Facilitator hit "Begin plenary closing" — minting Mira Realtime key', {
      sessionId: session_a_id,
    });

    const result = await createPlenaryPresenterRealtimeSession({
      plenaryInput,
      finalA,
      finalB,
      combined3A: orderedA,
      combined3B: orderedB,
      transcriptA,
      transcriptB,
      sessionAId: orderedA.session_id,
      sessionBId: orderedB.session_id,
      roomALabel: orderedA.session_id,
      roomBLabel: orderedB.session_id,
    });

    if (!result.ok) {
      return reply.code(502).send({ error: result.error });
    }

    return {
      ephemeral_key: result.session.client_secret,
      expires_at: result.session.expires_at,
      model: result.session.model,
      voice: result.session.voice,
      plenary_input: plenaryInput,
    };
  });

  // -------------------------------------------------------------------------
  // GET /session/:id/combined-3 — read the per-room combined_3.json artefact.
  // 404 if not yet written. Powers the PlenaryPanel readiness check.
  // -------------------------------------------------------------------------
  app.get<{ Params: { id: string } }>('/session/:id/combined-3', async (req, reply) => {
    const sessionId = req.params.id;
    if (!assertSafeSessionId(sessionId)) {
      return reply.code(404).send({ error: 'session not found' });
    }
    const combined = await loadCombined3(sessionId);
    if (!combined) {
      return reply.code(404).send({ error: 'combined_3.json not yet written' });
    }
    return combined;
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id/transcript?limit=N  (default 10, max 50)
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/session/:id/transcript',
    async (req, reply) => {
      const sessionId = req.params.id;

      if (!assertSafeSessionId(sessionId)) {
        return reply.status(404).send({ error: 'session not found' });
      }

      try {
        await store.get(sessionId);
      } catch {
        return reply.status(404).send({ error: 'session not found' });
      }

      const rawLimit = parseInt(req.query.limit ?? '10', 10);
      const limit = Math.min(isNaN(rawLimit) || rawLimit < 1 ? 10 : rawLimit, 50);

      const all = await loadJsonlLines<TranscriptChunk>(transcriptRawPath(sessionId));
      const chunks = all.slice(-limit);

      return { chunks };
    },
  );

  // ---------------------------------------------------------------------------
  // GET /plenary-input — read plenary_input.json for a session pair.
  // Query: ?a=<sessionAId>&b=<sessionBId>. Read-only; 404 if not yet written.
  // Powers the plenary-display mode.
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { a?: string; b?: string } }>('/plenary-input', async (req, reply) => {
    const { a, b } = req.query;
    if (!a || !b) {
      return reply.status(400).send({ error: 'a and b query params required' });
    }
    if (!assertSafeSessionId(a) || !assertSafeSessionId(b)) {
      return reply.status(400).send({ error: 'invalid session ids' });
    }
    const path = plenaryInputPath(a, b);
    try {
      const raw = await readFile(path, 'utf-8');
      return JSON.parse(raw) as unknown;
    } catch {
      return reply.status(404).send({ error: 'plenary_input.json not yet written for this pair' });
    }
  });

  // ---------------------------------------------------------------------------
  // GET /session/:id/final
  // ---------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>('/session/:id/final', async (req, reply) => {
    const sessionId = req.params.id;

    if (!assertSafeSessionId(sessionId)) {
      return reply.status(404).send({ error: 'session not found' });
    }

    try {
      await store.get(sessionId);
    } catch {
      return reply.status(404).send({ error: 'session not found' });
    }

    try {
      const raw = await readFile(
        join(sessionDir(sessionId), 'final_output.json'),
        'utf-8',
      );
      return JSON.parse(raw) as unknown;
    } catch {
      return reply.status(404).send({ error: 'final output not yet generated' });
    }
  });

  return app;
}
