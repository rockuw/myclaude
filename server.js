// myclaude — web UI for Claude Code (LAN accessible, PC + mobile)
const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const { Manager, listSettings } = require('./manager');
const history = require('./history');

const PORT = process.env.PORT || 7801;
const BUILD = String(Date.now()); // lets long-lived tabs detect a server/code restart
const app = express();
const server = http.createServer(app);
const manager = new Manager();

app.use('/doc', require('./doc')); // before static: /doc/<name>.md is a viewer, not a raw file
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/api/settings', (req, res) => res.json(listSettings()));

app.get('/api/info', (req, res) => res.json({ hostname: os.hostname() }));

app.get('/api/codex-profiles', (req, res) => res.json(require('./codex').listProfiles()));

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/sessions', (req, res) => {
  const active = manager.activeInfos();
  const activeIds = new Set(active.map(s => s.id));
  // a live codex session uses a myclaude uuid while its rollout is keyed by
  // thread id — hide the history duplicate of the same conversation
  const threadIds = new Set(active.map(s => s.codexThreadId).filter(Boolean));
  const hist = history.listSessions()
    .filter(h => !threadIds.has(h.id))
    .map(h => ({ ...h, active: activeIds.has(h.id) }));
  res.json({ active, history: hist });
});

app.get('/api/sessions/:id/messages', (req, res) => {
  const live = manager.sessions.get(req.params.id);
  // A live codex buffer is the source of truth for its session: rollout history
  // uses persistent msg ids while live events use per-turn namespaced item ids,
  // so rendering both would duplicate every row. (claude uuids match across
  // history and live, so its dedup-by-uuid replay still works.)
  if (live && live.engine === 'codex' && live.events.length) {
    return res.json({ id: live.id, engine: 'codex', title: live.title || '', cwd: live.cwd, model: live.model || '', permMode: live.permissionMode, events: [] });
  }
  const data = history.getMessages(req.params.id);
  if (data) return res.json(data);
  const meta = manager.meta[req.params.id];
  if (meta && meta.codexThreadId) {
    const byThread = history.getMessages(meta.codexThreadId);
    if (byThread) return res.json({ ...byThread, id: req.params.id });
  }
  // Freshly created sessions have no transcript file yet (the CLI writes it
  // after the first turn): serve empty history, the live attach replay covers it.
  const s = manager.sessions.get(req.params.id);
  if (s) return res.json({ id: s.id, engine: s.engine || 'claude', title: s.title || '', cwd: s.cwd, model: s.model || '', permMode: s.permissionMode, events: [] });
  res.status(404).json({ error: 'session not found' });
});

app.get('/api/dirs', (req, res) => {
  const dirs = new Set([os.homedir()]);
  const freeman = path.join(os.homedir(), 'freeman');
  try {
    for (const d of fs.readdirSync(freeman)) {
      const full = path.join(freeman, d);
      try { if (fs.statSync(full).isDirectory()) dirs.add(full); } catch {}
    }
  } catch {}
  for (const h of history.listSessions(200)) if (h.cwd) dirs.add(h.cwd);
  res.json([...dirs].sort());
});

const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: { threshold: 1024 } });
wss.on('connection', ws => {
  manager.addClient(ws);
  ws.send(JSON.stringify({ t: 'hello', active: manager.activeInfos(), build: BUILD }));
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    try {
      switch (msg.t) {
        case 'create': {
          const s = manager.create({ settings: msg.settings, cwd: msg.cwd || os.homedir(), mode: msg.mode || 'bypassPermissions', engine: msg.engine });
          s.subscribers.add(ws);
          ws.send(JSON.stringify({ t: 'created', session: manager.info(s) }));
          break;
        }
        case 'resume': {
          const s = manager.resume({ id: msg.id, settings: msg.settings, mode: msg.mode, cwd: msg.cwd, force: msg.force });
          s.subscribers.add(ws);
          ws.send(JSON.stringify({ t: 'created', session: manager.info(s) }));
          break;
        }
        case 'attach': {
          const s = manager.attach(ws, msg.id);
          if (!s) ws.send(JSON.stringify({ t: 'detached', id: msg.id }));
          break;
        }
        case 'older': {
          const r = manager.older(msg.id, msg.beforeSeq, msg.count);
          ws.send(JSON.stringify({ t: 'older', id: msg.id, ...r }));
          break;
        }
        case 'toolout': {
          const content = manager.toolOutput(msg.id, msg.uuid, msg.toolId);
          ws.send(JSON.stringify({ t: 'toolout', id: msg.id, uuid: msg.uuid, toolId: msg.toolId, content }));
          break;
        }
        case 'detach':
          manager.detach(ws, msg.id);
          break;
        case 'send':
          manager.send(msg.id, String(msg.text || ''));
          break;
        case 'interrupt':
          manager.interrupt(msg.id);
          break;
        case 'mode':
          manager.setMode(msg.id, msg.mode);
          break;
        case 'perm':
          manager.permission(msg.id, msg.requestId, !!msg.allow, msg.updatedInput);
          break;
        case 'exit':
          manager.exit(msg.id);
          break;
        default:
          break;
      }
    } catch (err) {
      ws.send(JSON.stringify({ t: 'error', id: msg.id, message: err.message }));
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`myclaude listening on:`);
  console.log(`  http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  http://${ip}:${PORT}`);
});

process.on('SIGTERM', () => { for (const s of manager.sessions.values()) manager.exit(s.id); setTimeout(() => process.exit(0), 500); });
process.on('SIGINT', () => { for (const s of manager.sessions.values()) manager.exit(s.id); setTimeout(() => process.exit(0), 500); });
