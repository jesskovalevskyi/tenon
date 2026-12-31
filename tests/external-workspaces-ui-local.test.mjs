// Local (auth-off) UI: the external workspaces card is for signed-in main members only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-external-workspaces-local-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_DEV_INSECURE = '1';
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.K_SERVICE;
delete process.env.NODE_ENV;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  delete store.getExternalWorkspacesMetric;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('local dashboard and goal page do not show the external workspaces card or line', async () => {
  store.getExternalWorkspacesMetric = async () => ({
    count: 3,
    live_workspaces: 4,
    computed_at: new Date().toISOString(),
    missing_owner: 0,
    internal_excluded: 2,
  });
  const ws = store.forWorkspace();
  await ws.createGoal({
    id: 'goal_1255969faada', title: 'Reach 1,000 active users', outcome: 'Grow Tenon usage',
    status_note: null, next_steps: null, state: 'active', owner_agent: 'agent', target_date: null,
    actor: 'seed', now: new Date().toISOString(),
  });

  const dashboard = await fetch(`${base}/`);
  assert.equal(dashboard.status, 200);
  const html = await dashboard.text();
  assert.match(html, /Active goals/);
  assert.doesNotMatch(html, /id="external-workspaces-card"|External workspaces:/);

  const goal = await fetch(`${base}/goals/goal_1255969faada`);
  assert.equal(goal.status, 200);
  const goalHtml = await goal.text();
  assert.match(goalHtml, /Reach 1,000 active users/);
  assert.doesNotMatch(goalHtml, /class="external-goal-line"|External workspaces:/);
});
