// Local mock of Tenon's POST /api/service/activity-events used by slice-2
// emitter tests. Captures requests and lets a test flip failures on/off.
import http from 'node:http';

export async function startMockIngest() {
  const state = { fail: false, events: [], requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* ignore */ }
      state.requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        parsed,
      });
      if (state.fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'ingest_down' }));
        return;
      }
      if (parsed && parsed.event) state.events.push(parsed.event);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: parsed && parsed.event ? 1 : 0 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    url: `${base}/api/service/activity-events`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function waitFor(predicate, { timeoutMs = 1500, intervalMs = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return Boolean(await predicate());
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
