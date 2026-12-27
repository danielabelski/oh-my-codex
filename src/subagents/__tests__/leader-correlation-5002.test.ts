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
  it('does not infer leader identity from an unclassified first notification', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omx-5002-unclassified-first-'));
    try {
      await recordSubagentTurnForSession(cwd, {
        sessionId: 'canonical',
        threadId: 'explore-child',
        turnId: 'child-turn-1',
        timestamp: '2026-12-27T00:00:00.000Z',
        mode: 'explore',
        completed: true,
        completionSource: 'notify-fallback-watcher',
      });
      const state = await readSubagentTrackingState(cwd);
      assert.equal(state.sessions.canonical, undefined);
      assert.equal(state.sessions['explore-child'], undefined);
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

  it('registers the parent as partition leader when no canonical session is resolved yet', async () => {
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
      assert.equal(session?.leader_thread_id, 'leader-thread');
      assert.equal(session?.threads['leader-thread']?.kind, 'leader');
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
