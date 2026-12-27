import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  createSubagentTrackingState,
  readSubagentTrackingState,
  recordNativeSubagentAuthorityObservation,
  recordSubagentTurn,
  recordSubagentTurnForSession,
  repairPersistedRootIdentity,
  subagentTrackingPath,
} from '../tracker.js';

describe('#5002 leader/child correlation', () => {
  it('records an unclassified first notification as event-time unknown ownership and resolves it when metadata appears', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-unclassified-first-'));
    try {
      const finalOutputRef = {
        thread_id: 'explore-child',
        turn_id: 'child-turn-1',
        item_id: 'item-1',
        rollout_path: '/rollout/explore-child.jsonl',
        bytes: 42,
        sha256: 'a'.repeat(64),
      };
      await recordSubagentTurnForSession(cwd, {
        sessionId: 'canonical',
        threadId: 'explore-child',
        turnId: 'child-turn-1',
        timestamp: '2026-12-27T00:00:00.000Z',
        mode: 'explore',
        completed: true,
        completionSource: 'notify-fallback-watcher',
        finalOutputRef,
      });
      const state = await readSubagentTrackingState(cwd);
      assert.equal(state.sessions.canonical, undefined);
      assert.equal(state.sessions['explore-child'], undefined);
      assert.equal(state.unclassified_turns?.length, 1);
      assert.equal(state.unclassified_turns?.[0]?.ownership, 'unknown');
      assert.equal(state.unclassified_turns?.[0]?.session_id, 'canonical');
      assert.equal(state.unclassified_turns?.[0]?.thread_id, 'explore-child');
      assert.equal(state.unclassified_turns?.[0]?.turn_id, 'child-turn-1');
      assert.equal(state.unclassified_turns?.[0]?.timestamp, '2026-12-27T00:00:00.000Z');
      assert.equal(state.unclassified_turns?.[0]?.mode, 'explore');
      assert.equal(state.unclassified_turns?.[0]?.completed, true);
      assert.equal(state.unclassified_turns?.[0]?.completion_source, 'notify-fallback-watcher');
      assert.equal(state.unclassified_turns?.[0]?.final_output_ref?.sha256, finalOutputRef.sha256);

      recordNativeSubagentAuthorityObservation(cwd, {
        sessionIds: ['canonical'],
        childThreadId: 'explore-child',
        parentThreadId: 'root',
        rootNativeSessionId: 'root',
        authorityEvidence: 'valid',
        timestamp: '2026-12-27T00:01:00.000Z',
      });
      const resolved = await readSubagentTrackingState(cwd);
      assert.equal(resolved.unclassified_turns, undefined);
      const session = resolved.sessions.canonical;
      assert.equal(session?.leader_thread_id, 'root');
      assert.equal(session?.threads.root?.kind, 'leader');
      const child = session?.threads['explore-child'];
      assert.equal(child?.kind, 'subagent');
      assert.equal(child?.mode, 'explore');
      assert.equal(child?.first_seen_at, '2026-12-27T00:00:00.000Z');
      assert.equal(child?.completed_at, '2026-12-27T00:00:00.000Z');
      assert.equal(child?.last_completed_turn_id, 'child-turn-1');
      assert.equal(child?.completion_source, 'notify-fallback-watcher');
      assert.equal(child?.status, 'closed');
      assert.equal(child?.final_output_refs?.['child-turn-1']?.sha256, finalOutputRef.sha256);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('retains a known child classification and root leader on unclassified notifications', () => {
    let state = recordSubagentTurn(createSubagentTrackingState(), {
      sessionId: 'canonical',
      threadId: 'root',
      timestamp: '2026-12-27T00:00:00.000Z',
      kind: 'leader',
    });
    state = recordSubagentTurn(state, {
      sessionId: 'canonical',
      threadId: 'reviewer-child',
      timestamp: '2026-12-27T00:00:01.000Z',
      mode: 'explore',
      kind: 'subagent',
    });
    state = recordSubagentTurn(state, {
      sessionId: 'canonical',
      threadId: 'reviewer-child',
      turnId: 'child-turn-1',
      timestamp: '2026-12-27T00:00:02.000Z',
      completed: true,
      completionSource: 'notify-fallback-watcher',
    });

    const session = state.sessions.canonical;
    assert.equal(session?.leader_thread_id, 'root');
    assert.equal(session?.threads.root?.kind, 'leader');
    assert.equal(session?.threads['reviewer-child']?.kind, 'subagent');
    assert.equal(session?.threads['reviewer-child']?.completion_source, 'notify-fallback-watcher');
  });

  it('keeps parent ownership unknown when no canonical root proof exists', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-parent-only-partition-'));
    try {
      recordNativeSubagentAuthorityObservation(cwd, {
        sessionIds: ['leader-thread'],
        childThreadId: 'child-thread',
        parentThreadId: 'leader-thread',
        authorityEvidence: 'absent',
      });
      const state = await readSubagentTrackingState(cwd);
      const session = state.sessions['leader-thread'];
      assert.equal(session?.leader_thread_id, undefined);
      assert.equal(session?.threads['leader-thread'], undefined);
      assert.equal(session?.threads['child-thread']?.kind, 'subagent');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('promotes the parent to leader only with exact verified root parent proof', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-verified-root-parent-'));
    try {
      recordNativeSubagentAuthorityObservation(cwd, {
        sessionIds: ['canonical'],
        childThreadId: 'child-thread',
        parentThreadId: 'root-thread',
        rootNativeSessionId: 'root-thread',
        authorityEvidence: 'valid',
      });
      const state = await readSubagentTrackingState(cwd);
      const session = state.sessions.canonical;
      assert.equal(session?.leader_thread_id, 'root-thread');
      assert.equal(session?.threads['root-thread']?.kind, 'leader');
      assert.equal(session?.threads['child-thread']?.kind, 'subagent');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not promote an unverified or nested parent observation to leader', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-nested-parent-'));
    try {
      recordNativeSubagentAuthorityObservation(cwd, {
        sessionIds: ['canonical'],
        childThreadId: 'grandchild',
        parentThreadId: 'nested-parent',
        rootNativeSessionId: 'root',
        authorityEvidence: 'valid',
      });
      const state = await readSubagentTrackingState(cwd);
      const session = state.sessions.canonical;
      assert.notEqual(session?.threads['nested-parent']?.kind, 'leader');
      assert.equal(session?.leader_thread_id, undefined);
      assert.equal(session?.threads.grandchild?.kind, 'subagent');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('repairs a false child leader when the verified root has no thread entry yet', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-repair-missing-root-'));
    try {
      const path = subagentTrackingPath(cwd);
      mkdirSync(join(cwd, '.omx', 'state'), { recursive: true });
      writeFileSync(path, JSON.stringify({
        schemaVersion: 1,
        sessions: {
          canonical: {
            session_id: 'canonical',
            leader_thread_id: 'explore-child',
            updated_at: '2026-12-27T00:00:05.000Z',
            threads: {
              'explore-child': {
                thread_id: 'explore-child',
                kind: 'leader',
                first_seen_at: '2026-12-27T00:00:00.000Z',
                last_seen_at: '2026-12-27T00:00:00.000Z',
                completion_source: 'notify-fallback-watcher',
                turn_count: 1,
              },
            },
          },
        },
      }));

      assert.equal(repairPersistedRootIdentity(cwd, { sessionId: 'canonical', rootNativeSessionId: 'root' }), true);
      const persisted = JSON.parse(readFileSync(path, 'utf8')) as {
        sessions: {
          canonical: {
            leader_thread_id?: string;
            threads: Record<string, { kind: string }>;
          };
        };
      };
      assert.equal(persisted.sessions.canonical.leader_thread_id, 'root');
      assert.equal(persisted.sessions.canonical.threads.root?.kind, 'leader');
      assert.equal(persisted.sessions.canonical.threads['explore-child']?.kind, 'subagent');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
