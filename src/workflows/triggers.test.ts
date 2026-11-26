import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { initDatabase, emitEvent } from '../db.js';
import {
  getTriggerRow,
  getRun,
  listRuns,
  listTriggerRows,
  setWorkflowEnabled,
  upsertWorkflowIndex,
} from './db.js';
import { setEngineDeps } from './engine.js';
import { parseDefinition, type WorkflowDefinition } from './schema.js';
import { makeFakeDeps, type FakeDeps } from './testing.js';
import {
  TriggerError,
  checkMissedRuns,
  createTrigger,
  fireTrigger,
  deleteTrigger,
  dispatchEvents,
  findWebhookTrigger,
  nextCronRun,
  runManually,
  scanDueTriggers,
  setTriggerEnabled,
  syncFileTriggers,
} from './triggers.js';

initDatabase(':memory:');

let fake: FakeDeps;

beforeEach(() => {
  fake = makeFakeDeps();
  setEngineDeps(fake);
});

function register(partial: Record<string, unknown>): WorkflowDefinition {
  const def = parseDefinition({
    name: 'Test',
    slug: 'test',
    owner: 'main',
    nodes: { note: { type: 'transform', expr: 'inputs' } },
    edges: [],
    ...partial,
  });
  upsertWorkflowIndex({
    slug: def.slug,
    name: def.name,
    owner: def.owner,
    definition: def,
  });
  return def;
}

test('file-declared triggers are owned by the loader', () => {
  const def = register({
    slug: 'nightly',
    triggers: [
      { id: 'cron', type: 'cron', cron: '0 20 * * *' },
      { id: 'manual', type: 'manual' },
    ],
  });
  syncFileTriggers(def);

  const ids = listTriggerRows('nightly').map((t) => t.id);
  assert.deepEqual(ids.sort(), ['nightly:cron', 'nightly:manual']);
  const cron = getTriggerRow('nightly:cron')!;
  assert.equal(cron.source, 'file');
  assert.ok(cron.next_run_at);

  // A trigger dropped from the file disappears; a runtime trigger survives.
  createTrigger({ slug: 'nightly', type: 'webhook' });
  const trimmed = register({
    slug: 'nightly',
    triggers: [{ id: 'cron', type: 'cron', cron: '0 20 * * *' }],
  });
  syncFileTriggers(trimmed);
  const after = listTriggerRows('nightly');
  assert.equal(after.filter((t) => t.source === 'file').length, 1);
  assert.equal(after.filter((t) => t.source === 'runtime').length, 1);
});

test('a paused file trigger stays paused across reloads', () => {
  const def = register({
    slug: 'pausable',
    triggers: [{ id: 'cron', type: 'cron', cron: '0 9 * * *' }],
  });
  syncFileTriggers(def);
  setTriggerEnabled('pausable:cron', false);
  syncFileTriggers(def);
  assert.equal(getTriggerRow('pausable:cron')?.enabled, false);
});

test('trigger args are validated against the workflow inputs schema', () => {
  register({
    slug: 'typed',
    inputs: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        limit: { type: 'integer', default: 5 },
      },
    },
  });

  const trigger = createTrigger({
    slug: 'typed',
    type: 'manual',
    args: { text: 'hello' },
  });
  assert.deepEqual(trigger.args, { text: 'hello', limit: 5 });

  assert.throws(
    () => createTrigger({ slug: 'typed', type: 'manual', args: {} }),
    /text is required/,
  );
  assert.throws(
    () => createTrigger({ slug: 'missing', type: 'manual' }),
    TriggerError,
  );
  assert.throws(
    () =>
      createTrigger({
        slug: 'typed',
        type: 'cron',
        config: {},
        args: { text: 'x' },
      }),
    /needs a cron field/,
  );
});

test('a due cron trigger fires and advances to the next slot', async () => {
  register({ slug: 'cronny' });
  const trigger = createTrigger({
    slug: 'cronny',
    type: 'cron',
    config: { cron: '0 * * * *', timezone: 'UTC' },
  });
  assert.equal(
    trigger.next_run_at,
    nextCronRun('0 * * * *', fake.clock, 'UTC'),
  );

  fake.clock = new Date('2026-09-02T03:05:00.000Z');
  await scanDueTriggers();

  const runs = listRuns('cronny');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'succeeded');
  assert.equal(runs[0].trigger_id, trigger.id);

  const after = getTriggerRow(trigger.id)!;
  assert.equal(after.last_run_id, runs[0].id);
  assert.ok(after.next_run_at! > fake.clock.toISOString());
});

test('catch-up skip collapses missed slots into one firing', async () => {
  register({ slug: 'missed' });
  const trigger = createTrigger({
    slug: 'missed',
    type: 'cron',
    config: { cron: '0 * * * *', timezone: 'UTC', catchup: 'skip' },
  });

  // Six hours of downtime.
  fake.clock = new Date('2026-09-02T09:05:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('missed').length, 0);
  assert.ok(getTriggerRow(trigger.id)!.next_run_at! > fake.clock.toISOString());
});

test('catch-up all replays every missed slot', async () => {
  register({ slug: 'replay' });
  createTrigger({
    slug: 'replay',
    type: 'cron',
    config: { cron: '0 * * * *', timezone: 'UTC', catchup: 'all' },
  });
  fake.clock = new Date('2026-09-02T05:05:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('replay').length, 3);
});

test('a quiet window suppresses the slots inside it', async () => {
  register({ slug: 'quiet' });
  createTrigger({
    slug: 'quiet',
    type: 'cron',
    config: {
      cron: '0 * * * *',
      timezone: 'UTC',
      catchup: 'all',
      quiet: { start: '02:00', end: '05:00' },
    },
  });
  fake.clock = new Date('2026-09-02T06:05:00.000Z');
  await scanDueTriggers();
  // Slots at 03:00 and 04:00 fall inside the window and are dropped.
  const fired = listRuns('quiet').map(
    (r) => (r.trigger_payload as { fired_at: string }).fired_at,
  );
  assert.deepEqual(fired.sort(), [
    '2026-09-02T05:00:00.000Z',
    '2026-09-02T06:00:00.000Z',
  ]);
});

test('an at trigger fires once and disables itself', async () => {
  register({ slug: 'oneshot' });
  const trigger = createTrigger({
    slug: 'oneshot',
    type: 'at',
    config: { at: '2026-09-02T02:30:00.000Z' },
  });

  fake.clock = new Date('2026-09-02T02:31:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('oneshot').length, 1);

  const after = getTriggerRow(trigger.id)!;
  assert.equal(after.enabled, false);
  assert.equal(after.next_run_at, null);

  fake.clock = new Date('2026-09-02T03:31:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('oneshot').length, 1);
});

test('an at trigger with a UTC offset fires at that instant, not early', async () => {
  register({ slug: 'offset' });
  const trigger = createTrigger({
    slug: 'offset',
    type: 'at',
    config: { at: '2026-09-02T08:30:00-05:00' },
  });
  assert.equal(
    getTriggerRow(trigger.id)!.next_run_at,
    '2026-09-02T13:30:00.000Z',
  );

  fake.clock = new Date('2026-09-02T08:31:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('offset').length, 0);

  fake.clock = new Date('2026-09-02T13:31:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('offset').length, 1);
});

test('a declared at trigger with a UTC offset is stored as UTC', () => {
  const def = register({
    slug: 'declared-offset',
    triggers: [{ id: 'once', type: 'at', at: '2026-09-02T08:30:00+02:00' }],
  });
  syncFileTriggers(def);
  assert.equal(
    getTriggerRow('declared-offset:once')!.next_run_at,
    '2026-09-02T06:30:00.000Z',
  );
});

test('event triggers match on filter and map the payload into inputs', async () => {
  register({
    slug: 'listener',
    inputs: {
      type: 'object',
      properties: { batch: { type: 'string' } },
    },
  });
  createTrigger({
    slug: 'listener',
    type: 'event',
    config: {
      event: 'newsletter_queue_empty',
      filter: { queue: 'main' },
      map: { batch: 'batch_id' },
    },
  });

  emitEvent('newsletter_queue_empty', { queue: 'other', batch_id: 'b1' });
  emitEvent('newsletter_queue_empty', { queue: 'main', batch_id: 'b2' });
  emitEvent('unrelated', { queue: 'main' });
  await dispatchEvents();

  const runs = listRuns('listener');
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].inputs, { batch: 'b2' });

  // Events are marked processed, so a second pass does not refire.
  await dispatchEvents();
  assert.equal(listRuns('listener').length, 1);
});

test('a webhook trigger is found by its token, and the token is shown once', () => {
  register({ slug: 'hooked' });
  const trigger = createTrigger({ slug: 'hooked', type: 'webhook' });
  const token = trigger.config.token as string;
  assert.ok(token);
  assert.equal(findWebhookTrigger(token)?.id, trigger.id);
  assert.equal(findWebhookTrigger('wrong-token'), undefined);
  assert.equal(getTriggerRow(trigger.id)?.config.token, undefined);
});

test('a file-declared trigger cannot be deleted through the API', () => {
  const def = register({
    slug: 'filebound',
    triggers: [{ id: 'cron', type: 'cron', cron: '0 8 * * *' }],
  });
  syncFileTriggers(def);
  assert.throws(
    () => deleteTrigger('filebound:cron'),
    /declared by the workflow/,
  );

  const runtime = createTrigger({ slug: 'filebound', type: 'manual' });
  deleteTrigger(runtime.id);
  assert.equal(getTriggerRow(runtime.id), undefined);
});

test('a disabled workflow does not fire', async () => {
  register({ slug: 'off' });
  setWorkflowEnabled('off', false);
  createTrigger({
    slug: 'off',
    type: 'at',
    config: { at: '2026-09-02T02:10:00.000Z' },
  });
  fake.clock = new Date('2026-09-02T02:20:00.000Z');
  await scanDueTriggers();
  assert.equal(listRuns('off').length, 0);
});

test('a disabled workflow cannot be run manually without a manual trigger', async () => {
  register({ slug: 'off-manual' });
  setWorkflowEnabled('off-manual', false);
  assert.deepEqual(await runManually('off-manual'), {
    runId: null,
    status: 'skipped',
  });
  assert.equal(listRuns('off-manual').length, 0);
});

test('a run records the trigger that fired it', async () => {
  register({ slug: 'attributed' });
  const trigger = createTrigger({
    slug: 'attributed',
    type: 'at',
    config: { at: '2026-09-02T02:05:00.000Z' },
    args: {},
  });
  fake.clock = new Date('2026-09-02T02:06:00.000Z');
  await scanDueTriggers();
  const run = getRun(listRuns('attributed')[0].id)!;
  assert.equal(run.trigger_id, trigger.id);
  assert.equal(run.context.__trigger_type as string, 'at');
});

test('a deleted workflow takes its triggers with it', async () => {
  const def = register({
    slug: 'doomed',
    triggers: [{ id: 'cron', type: 'cron', cron: '0 * * * *' }],
  });
  syncFileTriggers(def);
  createTrigger({ slug: 'doomed', type: 'manual' });
  assert.equal(listTriggerRows('doomed').length, 2);

  const { deleteWorkflowRow, deleteTriggersForSlug } = await import('./db.js');
  deleteTriggersForSlug('doomed');
  deleteWorkflowRow('doomed');
  assert.equal(listTriggerRows('doomed').length, 0);
});

test('an orphaned trigger disables itself instead of breaking the scan', async () => {
  register({ slug: 'orphan' });
  const trigger = createTrigger({
    slug: 'orphan',
    type: 'at',
    config: { at: '2026-09-02T02:05:00.000Z' },
  });
  const { deleteWorkflowRow } = await import('./db.js');
  deleteWorkflowRow('orphan');

  fake.clock = new Date('2026-09-02T02:10:00.000Z');
  // Must not throw, and must not leave the row armed.
  await scanDueTriggers();
  const after = getTriggerRow(trigger.id)!;
  assert.equal(after.enabled, false);
  assert.equal(after.next_run_at, null);
});

test('one bad trigger does not stop the others in the same scan', async () => {
  register({ slug: 'healthy' });
  const good = createTrigger({
    slug: 'healthy',
    type: 'at',
    config: { at: '2026-09-02T02:05:00.000Z' },
  });
  const bad = createTrigger({
    slug: 'healthy',
    type: 'at',
    config: { at: '2026-09-02T02:04:00.000Z' },
  });
  const { updateTriggerRow } = await import('./db.js');
  // A row the scan cannot make sense of.
  updateTriggerRow(bad.id, { config: {} as Record<string, unknown> });

  fake.clock = new Date('2026-09-02T02:10:00.000Z');
  await scanDueTriggers();
  assert.equal(getTriggerRow(good.id)!.enabled, false);
  assert.ok(listRuns('healthy').length >= 1);
});

test('on_missed alerts a stuck run but not one waiting on a person', async () => {
  const withPolicy = (slug: string, node: Record<string, unknown>) =>
    register({
      slug,
      policies: {
        alerts: {
          on_failure: 'owner',
          on_missed: { trigger: 'schedule', expected_within: '1h' },
        },
      },
      triggers: [{ id: 'schedule', type: 'cron', cron: '0 0 1 1 *' }],
      nodes: { step: node },
    });

  // A run parked on a human step: no alert, however long it sits.
  const waiting = withPolicy('waits-forever', {
    type: 'human',
    kind: 'input',
    prompt: 'reply by number',
    notify: false,
    expires: '7d',
  });
  syncFileTriggers(waiting);
  await fireTrigger(getTriggerRow('waits-forever:schedule')!);

  // Run rows carry real wall-clock timestamps, so move the fake clock
  // relative to now rather than to a fictional date.
  const wellPast = () => new Date(Date.now() + 3 * 3_600_000);
  fake.clock = wellPast();
  await checkMissedRuns();
  assert.equal(fake.sends.length, 0);

  // A run still going after the window: alert.
  fake.clock = new Date();
  const stuck = withPolicy('stuck', { type: 'transform', expr: '1' });
  syncFileTriggers(stuck);
  await fireTrigger(getTriggerRow('stuck:schedule')!);
  const { updateRun } = await import('./db.js');
  updateRun(listRuns('stuck')[0].id, { status: 'running' });

  fake.clock = wellPast();
  await checkMissedRuns();
  assert.equal(fake.sends.length, 1);
  assert.match(fake.sends[0].text, /still running/);
  await checkMissedRuns();
  assert.equal(fake.sends.length, 1);
});

test('on_missed does not alert again after a run has failed', async () => {
  fake.clock = new Date();
  fake.shellImpl = () => ({ code: 1, stdout: '', stderr: 'boom' });
  const definition = register({
    slug: 'failed-schedule',
    policies: {
      alerts: {
        on_failure: 'owner',
        on_missed: { trigger: 'schedule', expected_within: '1h' },
      },
    },
    triggers: [{ id: 'schedule', type: 'cron', cron: '0 0 1 1 *' }],
    nodes: { step: { type: 'shell', cmd: 'exit 1' } },
  });
  syncFileTriggers(definition);
  await fireTrigger(getTriggerRow('failed-schedule:schedule')!);
  assert.equal(listRuns('failed-schedule')[0].status, 'failed');
  assert.equal(fake.sends.length, 1);

  fake.clock = new Date(Date.now() + 2 * 3_600_000);
  await checkMissedRuns();
  assert.equal(fake.sends.length, 1);
});

test('on_missed does not repeat an alert recorded on the run', async () => {
  fake.clock = new Date();
  const definition = register({
    slug: 'already-alerted',
    policies: {
      alerts: { on_missed: { trigger: 'schedule', expected_within: '1h' } },
    },
    triggers: [{ id: 'schedule', type: 'cron', cron: '0 0 1 1 *' }],
  });
  syncFileTriggers(definition);
  await fireTrigger(getTriggerRow('already-alerted:schedule')!);
  const run = listRuns('already-alerted')[0];
  const { appendRunEvent, updateRun } = await import('./db.js');
  updateRun(run.id, { status: 'running' });
  appendRunEvent(run.id, 'run.missed_alert', null);

  fake.clock = new Date(Date.now() + 2 * 3_600_000);
  await checkMissedRuns();
  assert.equal(fake.sends.length, 0);
});

test('on_missed does not replay a stale active run after a newer slot', async () => {
  fake.clock = new Date();
  const definition = register({
    slug: 'stale',
    policies: {
      alerts: { on_missed: { trigger: 'schedule', expected_within: '1h' } },
    },
    triggers: [{ id: 'schedule', type: 'cron', cron: '0 * * * *' }],
  });
  syncFileTriggers(definition);
  await fireTrigger(getTriggerRow('stale:schedule')!);
  const { updateRun } = await import('./db.js');
  updateRun(listRuns('stale')[0].id, { status: 'running' });

  fake.clock = new Date(Date.now() + 3 * 3_600_000);
  await checkMissedRuns();

  assert.equal(fake.sends.length, 0);
});
