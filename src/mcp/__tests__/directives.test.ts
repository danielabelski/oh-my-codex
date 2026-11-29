import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateOverlay } from '../../hooks/agents-overlay.js';
import { dispatchCodexNativeHook } from '../../scripts/codex-native-hook.js';
import { createTask, initTeamState, listDispatchRequests, readTeamConfig, transitionDispatchRequest, saveTeamConfig } from '../../team/state.js';
import { assignTask } from '../../team/runtime.js';
import { activeDirectives } from '../../utils/directives.js';

process.env.OMX_MEMORY_SERVER_DISABLE_AUTO_START = '1'; // keep the stdio server from holding the process open
const { handleMemoryToolCall } = await import('../memory-server.js');

const call = async (cwd: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await handleMemoryToolCall({ params: { name: `project_memory_${name}`, arguments: { workingDirectory: cwd, ...args } } });
  return { isError: 'isError' in r && r.isError === true, body: JSON.parse(r.content[0].text) };
};
const withTmp = async (fn: (cwd: string) => Promise<void>) => {
  const cwd = await mkdtemp(join(tmpdir(), 'omx-directives-'));
  try { await fn(cwd); } finally { await rm(cwd, { recursive: true, force: true }); }
};
const memFile = (cwd: string) => join(cwd, '.omx', 'project-memory.json');

describe('project-memory directives (#4231)', () => {
  it('add/list/remove round-trip; unknown id fails', async () => withTmp(async (cwd) => {
    const added = await call(cwd, 'add_directive', { directive: 'keep diffs small', priority: 'high' });
    assert.match(added.body.id, /^dir-[0-9a-f]{8}$/);
    const listed = await call(cwd, 'list_directives');
    assert.deepEqual(listed.body.map((d: { id: string }) => d.id), [added.body.id]);
    assert.equal((await call(cwd, 'remove_directive', { id: 'dir-00000000' })).isError, true);
    assert.equal((await call(cwd, 'remove_directive', { id: added.body.id })).isError, false);
    assert.deepEqual((await call(cwd, 'list_directives')).body, []);
  }));

  it('ttl: listed before expiry, hidden after, pruned on next write', async () => withTmp(async (cwd) => {
    await call(cwd, 'add_directive', { directive: 'temp', ttl: '1s' });
    assert.equal((await call(cwd, 'list_directives')).body.length, 1);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await call(cwd, 'list_directives')).body.length, 0);
    await call(cwd, 'add_directive', { directive: 'next' });
    assert.doesNotMatch(await readFile(memFile(cwd), 'utf-8'), /"temp"/);
  }));

  it('overlay and native SessionStart inject the same active high directives', async () => withTmp(async (cwd) => {
    await call(cwd, 'add_directive', { directive: 'OLD_HIGH', priority: 'high' });
    await call(cwd, 'add_directive', { directive: 'NEW_HIGH', priority: 'high' });
    await call(cwd, 'add_directive', { directive: 'NORMAL_ONE' });
    await call(cwd, 'add_directive', { directive: 'EXPIRED', priority: 'high', expires_at: new Date(Date.now() - 1000).toISOString() });
    const ids = (await call(cwd, 'list_directives')).body
      .filter((d: { priority: string }) => d.priority === 'high').map((d: { id: string }) => d.id);
    const overlay = await generateOverlay(cwd, 'sess-dir');
    const result = await dispatchCodexNativeHook({ hook_event_name: 'SessionStart', cwd, session_id: 'sess-dir' }, { cwd, sessionOwnerPid: 43210 });
    const native = String((result.outputJson as { hookSpecificOutput?: { additionalContext?: string } })?.hookSpecificOutput?.additionalContext ?? '');
    for (const text of [overlay, native]) {
      for (const id of ids) assert.ok(text.includes(`[${id}]`));
      assert.match(text, /NEW_HIGH/);
      assert.match(text, /OLD_HIGH/);
      assert.ok(text.indexOf('NEW_HIGH') < text.indexOf('OLD_HIGH'));
      assert.doesNotMatch(text, /NORMAL_ONE|EXPIRED/);
    }
  }));

  it('refuses over-long directives and the 51st active directive', async () => withTmp(async (cwd) => {
    const long = await call(cwd, 'add_directive', { directive: 'x'.repeat(2001) });
    assert.match(long.body.error, /directive_limit/);
    await mkdir(join(cwd, '.omx'), { recursive: true });
    const ts = new Date().toISOString();
    await writeFile(memFile(cwd), JSON.stringify({ directives: Array.from({ length: 50 }, (_, i) => ({ directive: `d${i}`, priority: 'normal', timestamp: ts })) }));
    const full = await call(cwd, 'add_directive', { directive: 'one more' });
    assert.equal(full.isError, true);
    assert.match(full.body.error, /remove one first/);
  }));

  it('orders by timestamp, not array order, and counts the line prefix in the char budget', () => {
    const at = (iso: string, directive: string) => ({ directive, priority: 'high', timestamp: iso });
    const ordered = activeDirectives({ directives: [at('2026-02-01T00:00:00Z', 'NEWER'), at('2026-01-01T00:00:00Z', 'OLDER')] });
    assert.deepEqual(ordered.map((d) => d.directive), ['NEWER', 'OLDER']);
    const tied = activeDirectives({ directives: [at('2026-01-01T00:00:00Z', 'FIRST'), at('2026-01-01T00:00:00Z', 'SECOND')] });
    assert.deepEqual(tied.map((d) => d.directive), ['SECOND', 'FIRST']);
    // 2 x 745 chars fit 1500 by text alone, but not once each "- Directive [dir-xxxxxxxx]: " prefix is counted.
    const capped = activeDirectives({ directives: [at('2026-01-01T00:00:00Z', 'a'.repeat(745)), at('2026-02-01T00:00:00Z', 'b'.repeat(745))] });
    assert.deepEqual(capped.map((d) => d.directive[0]), ['b']);
  });

  it('overlay reads directives from the repository-root project-memory.json', async () => withTmp(async (cwd) => {
    await writeFile(join(cwd, 'project-memory.json'), JSON.stringify({ directives: [{ directive: 'ROOT_FILE_DIRECTIVE', priority: 'high' }] }));
    assert.match(await generateOverlay(cwd, 'sess-root-file'), /ROOT_FILE_DIRECTIVE/);
  }));

  for (const source of ['mcp', 'root-file'] as const) it(`a directive added mid-run appears in the active worker's next assignment (${source})`, async () => withTmp(async (cwd) => {
    const team = 'team-directive';
    await initTeamState(team, 'directive delivery', 'executor', 1, cwd);
    const config = await readTeamConfig(team, cwd);
    assert.ok(config);
    config.worker_launch_mode = 'prompt';
    await saveTeamConfig(config, cwd);
    const task = await createTask(team, { subject: 'work', description: 'do work', status: 'pending' }, cwd);
    if (source === 'mcp') await call(cwd, 'add_directive', { directive: 'MIDRUN_DIRECTIVE', priority: 'high' });
    else await writeFile(join(cwd, 'project-memory.json'), JSON.stringify({ directives: [{ directive: 'MIDRUN_DIRECTIVE', priority: 'high' }] }));
    const assignment = assignTask(team, 'worker-1', task.id, cwd);
    const deadline = Date.now() + 2_000;
    let delivered = false;
    while (Date.now() < deadline && !delivered) {
      const requests = await listDispatchRequests(team, cwd, { kind: 'inbox', to_worker: 'worker-1' });
      if (requests.some((r) => r.status === 'pending')) {
        for (const [from, to] of [['pending', 'notified'], ['notified', 'delivered']] as const) {
          for (const r of requests) await transitionDispatchRequest(team, r.request_id, from, to, { last_reason: 'test_delivered_receipt' }, cwd).catch(() => null);
        }
        delivered = true;
      } else await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(delivered, 'expected directive dispatch to be delivered');
    await assignment;
    const inbox = await readFile(join(cwd, '.omx', 'state', 'team', team, 'workers', 'worker-1', 'inbox.md'), 'utf-8');
    assert.match(inbox, /Standing project directives[\s\S]*MIDRUN_DIRECTIVE/);
  }));
});
