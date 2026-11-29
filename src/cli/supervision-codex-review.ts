/**
 * `omx supervision codex-review-loop`: scan open PRs and post `@codex review` on heads that have
 * no Codex review and no pending trigger. Dry run unless `--post`. Posts with the caller's own gh auth.
 */
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export const CODEX_REVIEW_LOOP_USAGE = 'omx supervision codex-review-loop [--repo owner/name] [--post] [--watch <seconds>]';
const LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface Pr {
  number: number;
  isDraft: boolean;
  headRefOid: string;
  commits: { committedDate: string }[];
  reviews: { author: { login: string }; commit: { oid: string } | null }[];
  comments: { author: { login: string }; body: string; createdAt: string }[];
}

const isCodex = (login: string) => login.startsWith('chatgpt-codex-connector');
const isTrigger = (c: Pr['comments'][number]) => !isCodex(c.author.login) && /^\s*@codex\b/im.test(c.body);

/** True when Codex answered one of `me`'s own triggers with a usage-limit reply in the last 24h. */
export function hitUsageLimit(prs: Pr[], me: string, now: number): boolean {
  return prs.some((pr) => {
    let mine = false;
    for (const c of [...pr.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (isTrigger(c)) mine = c.author.login === me;
      else if (mine && isCodex(c.author.login) && /usage limits/i.test(c.body)) {
        if (now - Date.parse(c.createdAt) < LIMIT_WINDOW_MS) return true;
        mine = false;
      }
    }
    return false;
  });
}

/** Returns why the PR is skipped, or null when it needs a trigger. */
export function skipReason(pr: Pr): string | null {
  if (pr.reviews.some((r) => isCodex(r.author.login) && r.commit?.oid === pr.headRefOid)) return 'Codex review on head';
  const headAt = pr.commits.at(-1)?.committedDate ?? '';
  if (pr.comments.some((c) => isTrigger(c) && c.createdAt > headAt)) return 'trigger pending since head';
  return null;
}

const gh = (args: string[], input?: string) => execFileSync('gh', args, { encoding: 'utf8', input });

export async function runPass(repo: string, post: boolean, log = console.log): Promise<void> {
  const prs: Pr[] = JSON.parse(gh(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '200',
    '--json', 'number,isDraft,headRefOid,commits,reviews,comments']));
  const me = gh(['api', 'user', '--jq', '.login']).trim();
  if (hitUsageLimit(prs, me, Date.now())) {
    log('codex-review-loop: Codex usage limit hit on our own trigger within 24h; stopping this pass.');
    return;
  }
  for (const pr of prs) {
    const why = skipReason(pr);
    if (why) { log(`#${pr.number} skip: ${why}`); continue; }
    if (!post) { log(`#${pr.number} would post @codex review (dry run; use --post)`); continue; }
    gh(['api', `repos/${repo}/issues/${pr.number}/comments`, '-F', 'body=@-'], '@codex review');
    log(`#${pr.number} posted @codex review`);
  }
}

export function parseArgs(args: string[]): { repo: string; post: boolean; watch: number } {
  const o = { repo: '', post: false, watch: 0 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--post') o.post = true;
    else if (args[i] === '--repo') o.repo = args[++i] ?? '';
    else if (args[i] === '--watch') o.watch = Number(args[++i]);
    else throw new Error(`unknown argument ${args[i]}\nUsage: ${CODEX_REVIEW_LOOP_USAGE}`);
  }
  if (!Number.isFinite(o.watch) || o.watch < 0) throw new Error('--watch needs a number of seconds');
  return o;
}

export async function codexReviewLoopCommand(args: string[]): Promise<void> {
  const o = parseArgs(args);
  const repo = o.repo || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  do {
    await runPass(repo, o.post);
    if (o.watch) await sleep(o.watch * 1000);
  } while (o.watch);
}
