import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EngineError } from './schema.mjs';

function gitRaw(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : err?.message;
    throw new EngineError('git_command_failed', `git ${args.join(' ')} failed in ${cwd}: ${stderr}`);
  }
}

function git(cwd, args) {
  return gitRaw(cwd, args).trim();
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function listWorktrees(repoPath) {
  const raw = gitRaw(repoPath, ['worktree', 'list', '--porcelain', '-z']);
  const tokens = raw.split('\0');
  const entries = [];
  let current = null;
  for (const token of tokens) {
    if (token === '') {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (current) entries.push(current);
      const wtPath = token.slice('worktree '.length);
      current = {
        path: existsSync(wtPath) ? safeRealpath(wtPath) : resolve(wtPath),
        missing: !existsSync(wtPath),
        branch: null,
        head: null,
        detached: false,
      };
    } else if (current && token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length);
    } else if (current && token.startsWith('branch ')) {
      current.branch = token.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (current && token === 'detached') {
      current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

export function resolveDefaultBranch(repoPath) {
  const originHead = tryGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead) {
    return originHead.replace(/^origin\//, '');
  }
  for (const candidate of ['main', 'master']) {
    if (tryGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]) !== null) {
      return candidate;
    }
  }
  const worktrees = listWorktrees(repoPath);
  const primary = worktrees[0];
  if (primary && !primary.detached && primary.branch) {
    return primary.branch;
  }
  return null;
}

export function checkWorkspacePlacement({ repo, worktree, requireLinkedWorktree = true }) {
  const absRepo = resolve(repo);
  const absWorktree = resolve(worktree ?? repo);

  if (!existsSync(absRepo)) {
    return { ok: false, issues: [{ code: 'repo_missing', message: `repo path missing: ${absRepo}` }] };
  }
  if (!existsSync(absWorktree)) {
    return { ok: false, issues: [{ code: 'worktree_missing', message: `worktree path missing: ${absWorktree}` }] };
  }

  const repoTop = tryGit(absRepo, ['rev-parse', '--show-toplevel']);
  const wtTop = tryGit(absWorktree, ['rev-parse', '--show-toplevel']);
  if (!repoTop || !wtTop) {
    return { ok: false, issues: [{ code: 'not_a_git_repo', message: 'repo or worktree is not inside a git repository' }] };
  }

  const realWt = realpathSync(absWorktree);
  const realWtTop = realpathSync(wtTop);
  const issues = [];

  if (realWt !== realWtTop) {
    issues.push({
      code: 'worktree_not_toplevel',
      message: `worktree "${realWt}" is not the git top-level "${realWtTop}"`,
    });
  }

  const worktrees = listWorktrees(repoTop);
  const primary = worktrees[0] ?? { path: realpathSync(repoTop), branch: tryGit(repoTop, ['symbolic-ref', '--quiet', '--short', 'HEAD']), detached: false };
  const belongsToRepo = worktrees.some((entry) => !entry.missing && entry.path === realWtTop);
  const defaultBranch = resolveDefaultBranch(primary.path);
  const isLinkedWorktree = belongsToRepo && realWtTop !== primary.path;

  if (!belongsToRepo) {
    issues.push({
      code: 'unrelated_repository',
      message: `worktree "${realWtTop}" does not belong to repository "${primary.path}"`,
    });
  }

  if (realWtTop.includes('/.gemini/antigravity-cli/worktrees/')) {
    issues.push({
      code: 'ephemeral_swarm_worktree',
      message: `worktree "${realWtTop}" is an ephemeral agy Swarm share checkout; use wt / linked worktree instead`,
    });
  }

  if (defaultBranch && primary.branch && primary.branch !== defaultBranch) {
    issues.push({
      code: 'primary_checkout_tangled',
      message: `primary checkout "${primary.path}" is on non-default branch "${primary.branch}" (expected "${defaultBranch}" or detached HEAD)`,
    });
  }
  if (requireLinkedWorktree && belongsToRepo && !isLinkedWorktree) {
    issues.push({
      code: 'not_isolated_worktree',
      message: `worker path "${realWtTop}" is the primary checkout; create an isolated linked worktree`,
    });
  }

  const headSha = tryGit(realWtTop, ['rev-parse', 'HEAD']);
  const branch = tryGit(realWtTop, ['symbolic-ref', '--quiet', '--short', 'HEAD']);

  return {
    ok: issues.length === 0,
    repo: realpathSync(repoTop),
    worktree: realWtTop,
    primary_checkout: primary.path,
    default_branch: defaultBranch,
    is_linked_worktree: isLinkedWorktree,
    head_sha: headSha,
    branch: branch ?? 'HEAD(detached)',
    issues,
  };
}

export function checkTeardownSafety({ worktree, baseRef = null }) {
  const absWt = resolve(worktree);
  const wtTop = tryGit(absWt, ['rev-parse', '--show-toplevel']);
  if (!wtTop) {
    return { safe: false, issues: [{ code: 'not_a_git_repo', message: `not a git worktree: ${absWt}` }] };
  }
  const realWt = realpathSync(wtTop);
  const issues = [];

  const status = git(realWt, ['status', '--porcelain']);
  if (status.length > 0) {
    const dirtyCount = status.split(/\r?\n/).length;
    issues.push({
      code: 'dirty_worktree',
      message: `worktree has ${dirtyCount} uncommitted change(s); unlanded work must not be torn down`,
    });
  }

  const ref = baseRef ?? resolveDefaultBranch(realWt);
  const wtBranch = tryGit(realWt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const primary = listWorktrees(realWt)[0];
  const sameBranchAsNonPrimary = !baseRef && primary && primary.path !== realWt && wtBranch && ref === wtBranch;

  if (!ref || sameBranchAsNonPrimary || tryGit(realWt, ['rev-parse', '--verify', '--quiet', ref]) === null) {
    issues.push({
      code: 'unresolved_base_ref',
      message: `cannot verify whether commits are landed because base ref "${ref ?? 'unknown'}" does not resolve safely`,
    });
  } else {
    const ahead = Number.parseInt(git(realWt, ['rev-list', '--count', `${ref}..HEAD`]), 10);
    if (!Number.isFinite(ahead) || ahead > 0) {
      const cherry = tryGit(realWt, ['cherry', ref, 'HEAD']);
      const landedByRebase =
        cherry !== null && cherry.length > 0 && !cherry.split(/\r?\n/).some((line) => line.startsWith('+'));
      let landedBySquash = false;
      if (!landedByRebase) {
        const mergeBase = tryGit(realWt, ['merge-base', ref, 'HEAD']);
        const tree = tryGit(realWt, ['rev-parse', 'HEAD^{tree}']);
        if (mergeBase && tree) {
          const tempCommit = tryGit(realWt, [
            '-c', 'user.name=factory',
            '-c', 'user.email=factory@local',
            'commit-tree', tree, '-p', mergeBase, '-m', 'teardown-squash-check',
          ]);
          if (tempCommit) {
            const squashCherry = tryGit(realWt, ['cherry', ref, tempCommit]);
            if (squashCherry !== null && squashCherry.split(/\r?\n/).some((line) => line.startsWith('- '))) {
              landedBySquash = true;
            }
          }
        }
      }
      if (!landedByRebase && !landedBySquash) {
        issues.push({
          code: 'unlanded_commits',
          message: `worktree has ${ahead} commit(s) not merged into ${ref}`,
        });
      }
    }
  }

  return {
    safe: issues.length === 0,
    worktree: realWt,
    base_ref: ref,
    issues,
  };
}

export function prepareWorkspace({ repo, branch, baseRef = null, worktree = null }) {
  if (typeof repo !== 'string' || repo.trim() === '') {
    throw new EngineError('usage', 'prepareWorkspace requires a repo path');
  }
  if (typeof branch !== 'string' || branch.trim() === '' || /[\s\u0000]/.test(branch)) {
    throw new EngineError('usage', 'prepareWorkspace requires a valid branch name without whitespace');
  }
  const absRepo = resolve(repo);
  const repoTop = tryGit(absRepo, ['rev-parse', '--show-toplevel']);
  if (!repoTop) {
    throw new EngineError('workspace_prepare_failed', `not a git repository: ${absRepo}`);
  }
  const realRepo = safeRealpath(repoTop);
  const existing = listWorktrees(realRepo).find((entry) => !entry.missing && entry.branch === branch);
  if (existing) {
    const placement = checkWorkspacePlacement({ repo: realRepo, worktree: existing.path, requireLinkedWorktree: true });
    if (!placement.ok) {
      throw new EngineError('workspace_check_failed', placement.issues.map((i) => i.message).join('; '), placement);
    }
    return { ...placement, created: false, tool: 'existing' };
  }

  const branchExists = tryGit(realRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
  const hasWt = worktree == null && spawnSync('wt', ['--version'], { stdio: 'ignore' }).status === 0;
  let tool = 'git';
  let targetPath = worktree ? resolve(worktree) : null;

  if (hasWt) {
    tool = 'wt';
    const args = ['-C', realRepo, '-y', 'switch', '--no-cd', '--format=json'];
    if (!branchExists) {
      args.push('-c');
      if (baseRef) args.push('--base', baseRef);
    }
    args.push(branch);
    const res = spawnSync('wt', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new EngineError('workspace_prepare_failed', `wt switch failed: ${detail}`);
    }
    try {
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}');
      if (typeof parsed.path === 'string' && parsed.path.trim() !== '') targetPath = parsed.path;
    } catch {
      // fall through to listWorktrees lookup
    }
    targetPath ??= listWorktrees(realRepo).find((entry) => !entry.missing && entry.branch === branch)?.path ?? null;
  } else {
    targetPath ??= join(dirname(realRepo), `${basename(realRepo)}-${branch.replace(/[^A-Za-z0-9._-]+/g, '-')}`);
    const args = branchExists
      ? ['worktree', 'add', targetPath, branch]
      : ['worktree', 'add', '-b', branch, targetPath, ...(baseRef ? [baseRef] : [])];
    git(realRepo, args);
  }

  if (!targetPath) {
    throw new EngineError('workspace_prepare_failed', `could not resolve worktree path for branch ${branch}`);
  }
  const placement = checkWorkspacePlacement({ repo: realRepo, worktree: targetPath, requireLinkedWorktree: true });
  if (!placement.ok) {
    throw new EngineError('workspace_check_failed', placement.issues.map((i) => i.message).join('; '), placement);
  }
  return { ...placement, created: true, tool };
}

/**
 * Fail-closed gate shared by the runner (before every graph script) and the
 * runtime launch boundary (before a worker is dispatched).
 *
 * Returns the `checkWorkspacePlacement` result unchanged when the execution
 * path is an isolated linked worktree of `repo`; otherwise throws
 * `EngineError('workspace_not_isolated')` carrying that same result as
 * `err.details`.
 */
export function requireIsolatedWorkspace({ repo, worktree = null, purpose = 'execution' }) {
  if (typeof repo !== 'string' || repo.trim() === '') {
    throw new EngineError('workspace_not_isolated', `${purpose} refused: a repo path is required`);
  }
  const placement = checkWorkspacePlacement({ repo, worktree: worktree ?? repo, requireLinkedWorktree: true });
  if (placement.ok) return placement;

  const detail = placement.issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
  throw new EngineError(
    'workspace_not_isolated',
    `${purpose} refused: ${detail || 'workspace placement could not be verified'}`,
    placement,
  );
}
