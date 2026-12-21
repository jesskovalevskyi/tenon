// Emulator seed/clear helpers for tests/firestore-emulator.test.mjs (spec §7 Phase 0).
// These only run when FIRESTORE_EMULATOR_HOST is set and use the real Admin SDK.

async function deleteQuery(db, ref, batchSize = 200) {
  let removed = 0;
  for (;;) {
    const snap = await ref.limit(batchSize).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      // Recurse into subcollections before deleting the parent document.
      if (typeof doc.ref.listCollections === 'function') {
        const subs = await doc.ref.listCollections();
        for (const sub of subs) removed += await deleteQuery(db, sub);
      }
      batch.delete(doc.ref);
      removed += 1;
    }
    await batch.commit();
  }
  return removed;
}

export async function clearEmulator(db) {
  if (!db || typeof db.listCollections !== 'function') {
    throw new Error('clearEmulator requires a real Firestore Admin SDK instance');
  }
  let removed = 0;
  const collections = await db.listCollections();
  for (const col of collections) removed += await deleteQuery(db, col);
  return removed;
}

export async function clearWorkspace(db, wid) {
  if (!db || typeof db.collection !== 'function') return 0;
  const refs = [
    `workspaces/${wid}`,
  ];
  let removed = 0;
  for (const base of refs) {
    const docRef = db.doc(base);
    if (typeof docRef.listCollections === 'function') {
      const subs = await docRef.listCollections();
      for (const sub of subs) removed += await deleteQuery(db, sub);
    }
    if ((await docRef.get()).exists) {
      await docRef.delete();
      removed += 1;
    }
  }
  const slug = `slugs/${wid}`;
  const slugDoc = db.doc(slug);
  if ((await slugDoc.get()).exists) {
    await slugDoc.delete();
    removed += 1;
  }
  return removed;
}

export async function seedEmulatorWorkspace(store, {
  id = `ws_emu_${Date.now().toString(16)}`,
  slug = `emu-${Date.now().toString(16)}`,
  now = new Date().toISOString(),
} = {}) {
  const createdWorkspace = await store.createWorkspace({
    id, name: `Workspace ${id}`, slug, ownerEmail: `owner-${id}@example.com`, now,
  });
  const ws = store.forWorkspace(id);
  await ws.createGoal({
    id: `${id}_goal`, title: 'Seed goal', outcome: 'Seeded outcome', status_note: null,
    next_steps: null, state: 'active', owner_agent: 'agent-a', target_date: '2026-12-31',
    actor: 'seed', now,
  });
  await ws.createTask({
    id: `${id}_task`,
    fields: {
      title: 'Seed task', outcome: 'Outcome', acceptance: 'Acceptance', state: 'scheduled',
      project: 'seed', goal_id: `${id}_goal`, owner_agent: 'agent-a', next_check_at: now,
      condition: null, timeout_at: null, needs_by: null, links: '[]', last_checked_at: null,
      created_by: 'seed',
    },
    actor: 'seed', now,
  });
  const created = await ws.createActionItem(`${id}_task`, {
    id: `${id}_item`, headline: 'Seed decision', question: 'Which?', context: null,
    options: JSON.stringify([{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]),
    kind: 'decision', recommendation: null, needs_by: null, if_missed: null, amount: null,
    links: '[]', dedupeKey: `${id}_dk`, queue_task_id: null, source: 'seed', actor: 'seed', now,
  });
  await ws.postHeartbeat({
    ranAt: now, tasks_checked: 1, transitions: 0, items_created: 1, errors: 0,
    detail: null, note: 'seed', source: 'emulator',
  });
  return {
    id, slug, ws, goalId: `${id}_goal`, taskId: `${id}_task`, itemId: created.action_item.id,
    invite: createdWorkspace.invite,
  };
}
