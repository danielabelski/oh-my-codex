import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hitUsageLimit, parseArgs, skipReason, type Pr } from '../supervision-codex-review.js';

const pr = (over: Partial<Pr> = {}): Pr => ({
  number: 1, isDraft: false, headRefOid: 'h1',
  commits: [{ committedDate: '2026-01-01T00:00:00Z' }], reviews: [], comments: [], ...over,
});
const c = (login: string, body: string, createdAt: string) => ({ author: { login }, body, createdAt });
const CODEX = 'chatgpt-codex-connector';

describe('supervision codex-review-loop', () => {
  it('dry run is the default; --post and --watch N are parsed', () => {
    assert.deepEqual(parseArgs([]), { repo: '', post: false, watch: 0 });
    assert.deepEqual(parseArgs(['--post', '--watch', '60', '--repo', 'a/b']), { repo: 'a/b', post: true, watch: 60 });
    assert.throws(() => parseArgs(['--watch', 'x']));
  });
  it('needs a trigger when the head has no review and no pending trigger', () => {
    assert.equal(skipReason(pr()), null);
  });
  it('skips a PR with a Codex review on its head, but not one on an older head', () => {
    assert.ok(skipReason(pr({ reviews: [{ author: { login: CODEX }, commit: { oid: 'h1' } }] })));
    assert.equal(skipReason(pr({ reviews: [{ author: { login: CODEX }, commit: { oid: 'old' } }] })), null);
  });
  it('skips a PR with an @codex trigger since the head, not one before it', () => {
    assert.ok(skipReason(pr({ comments: [c('me', '@codex review', '2026-01-02T00:00:00Z')] })));
    assert.equal(skipReason(pr({ comments: [c('me', '@codex review', '2025-12-31T00:00:00Z')] })), null);
  });
  it('stops on a usage-limit reply to our own trigger only', () => {
    const now = Date.parse('2026-01-02T01:00:00Z');
    const reply = c(`${CODEX}[bot]`, 'You have reached your Codex usage limits', '2026-01-02T00:30:00Z');
    const mine = pr({ comments: [c('me', '@codex review', '2026-01-02T00:00:00Z'), reply] });
    const theirs = pr({ comments: [c('other', '@codex review', '2026-01-02T00:00:00Z'), reply] });
    assert.equal(hitUsageLimit([mine], 'me', now), true);
    assert.equal(hitUsageLimit([theirs], 'me', now), false);
    assert.equal(hitUsageLimit([mine], 'me', now + 25 * 3600_000), false);
  });
});
