/**
 * Thin, async wrappers around the `git` CLI.
 *
 * The plugin never links a git library: the repositories it watches already have
 * a working `git` on the PATH (the host runs on the developer's machine), and a
 * library would have to be kept in step with whatever git version the user has.
 * Every call goes through `execFile` with an explicit `cwd` — no shell, so a path
 * with spaces or a `$(...)` in a filename cannot turn into a command.
 *
 * Nothing here decides anything. Decisions live in `lib/autocommit.js`, which
 * takes this module as an injected adapter so the policy can be tested against a
 * fake without spawning a process.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** How long one git invocation may take before we call it hung. */
const GIT_TIMEOUT_MS = 60_000;
/** Diff output can be large; the default 1 MB buffer truncates silently. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Run one git command and return its stdout.
 *
 * Rejects with the stderr text, because "git said something" is the only useful
 * part of a failure here — `fatal: not a git repository` and `index.lock exists`
 * need different answers from the caller.
 */
export function runGit(root, args, { input, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', root, ...args], {
      cwd: root,
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr ?? '').trim() || String(error.message ?? error);
        reject(Object.assign(new Error(detail), { code: 'GIT_FAILED', args }));
        return;
      }
      resolve(stdout);
    });
    if (input !== undefined) {
      child.stdin?.end(String(input));
    } else {
      child.stdin?.end();
    }
  });
}

/** The adapter `lib/autocommit.js` expects. One method per decision it makes. */
export function createGit(root) {
  const git = (args, options) => runGit(root, args, options);

  return {
    root,

    /** Is this directory the top level of a work tree? */
    async isRepo() {
      try {
        const out = await git(['rev-parse', '--is-inside-work-tree']);
        return out.trim() === 'true';
      } catch {
        return false;
      }
    },

    /** Full SHA of HEAD, or null on an unborn branch. */
    async head() {
      try {
        return (await git(['rev-parse', 'HEAD'])).trim() || null;
      } catch {
        return null;
      }
    },

    /** Current branch name; detached HEAD reports an empty string. */
    async branch() {
      try {
        return (await git(['branch', '--show-current'])).trim();
      } catch {
        return '';
      }
    },

    /**
     * Which in-progress operation would make rewriting history dangerous?
     *
     * Merging, rebasing and cherry-picking all leave a marker file in the git
     * directory. Committing on top of one of them is how a snapshot tool eats a
     * half-finished merge, so the caller pauses instead.
     */
    async operation() {
      let dir;
      try {
        dir = join(root, (await git(['rev-parse', '--absolute-git-dir'])).trim());
      } catch {
        return null;
      }
      const markers = [
        ['MERGE_HEAD', 'merge'],
        ['rebase-merge', 'rebase'],
        ['rebase-apply', 'rebase'],
        ['CHERRY_PICK_HEAD', 'cherry-pick'],
        ['REVERT_HEAD', 'revert'],
      ];
      for (const [name, label] of markers) {
        if (existsSync(join(dir, name))) return label;
      }
      return null;
    },

    /** Paths with staged changes; a user mid-commit must not be raced. */
    async stagedPaths() {
      try {
        const out = await git(['diff', '--cached', '--name-only', '-z']);
        return out.split('\u0000').filter((entry) => entry !== '');
      } catch {
        return [];
      }
    },

    /**
     * Changed files with line counts, relative to HEAD.
     *
     * `--ignore-cr-at-eol` keeps a Windows checkout from reporting every line of
     * a file as changed when only the line endings moved. Untracked files are
     * counted separately: `git diff` cannot see them, and a snapshot that skips
     * new files is not a snapshot.
     */
    async changes() {
      const files = [];
      try {
        const tracked = await git(['diff', '--numstat', '-z', '--ignore-cr-at-eol', 'HEAD']);
        for (const entry of tracked.split('\u0000')) {
          if (entry === '') continue;
          const [added, removed, ...rest] = entry.split('\t');
          const path = rest.join('\t');
          if (path === '') continue;
          const binary = added === '-' || removed === '-';
          files.push({
            path,
            inserted: binary ? 0 : Number(added) || 0,
            deleted: binary ? 0 : Number(removed) || 0,
            binary,
            untracked: false,
          });
        }
      } catch {
        /* an unborn HEAD has nothing to diff against; untracked still counts */
      }
      try {
        const others = await git(['ls-files', '--others', '--exclude-standard', '-z']);
        for (const path of others.split('\u0000')) {
          if (path === '') continue;
          const lines = await countLines(join(root, path));
          files.push({ path, inserted: lines.count, deleted: 0, binary: lines.binary, untracked: true });
        }
      } catch {
        /* ignore: nothing untracked */
      }
      const inserted = files.reduce((sum, file) => sum + file.inserted, 0);
      const deleted = files.reduce((sum, file) => sum + file.deleted, 0);
      return {
        files,
        inserted,
        deleted,
        total: inserted + deleted,
        untracked: files.filter((file) => file.untracked).length,
        binary: files.filter((file) => file.binary).length,
      };
    },

    /**
     * `git diff --stat` plus hunk headers, for writing the message.
     *
     * Only the shape of the change is needed: which symbols moved where. The full
     * patch would cost more tokens than the commit is worth.
     */
    async diffSummary({ hunkLimit = 60 } = {}) {
      let stat = '';
      try {
        stat = await git(['diff', '--stat', '--ignore-cr-at-eol', 'HEAD']);
      } catch {
        stat = '';
      }
      let hunks = [];
      try {
        const patch = await git(['diff', '--unified=0', '--ignore-cr-at-eol', 'HEAD']);
        hunks = patch
          .split('\n')
          .filter((line) => line.startsWith('@@') || line.startsWith('+++ b/'))
          .slice(0, hunkLimit);
      } catch {
        hunks = [];
      }
      return { stat: stat.trim(), hunks };
    },

    /** Full commit message of HEAD (subject and body). */
    async headMessage() {
      try {
        return (await git(['log', '-1', '--pretty=%B'])).trimEnd();
      } catch {
        return '';
      }
    },

    /** Stage everything, including new files. */
    async addAll() {
      await git(['add', '-A']);
    },

    /** Write a commit; the message goes in on stdin so quoting is not our problem. */
    async commit(message) {
      await git(['commit', '--no-gpg-sign', '--allow-empty-message', '-F', '-'], { input: message });
      return (await git(['rev-parse', 'HEAD'])).trim();
    },

    /** Rewrite HEAD with an extended message (the squash path). */
    async amend(message) {
      await git(['commit', '--amend', '--no-gpg-sign', '-F', '-'], { input: message });
      return (await git(['rev-parse', 'HEAD'])).trim();
    },

    /**
     * Make a repository here, for a session that started in a plain directory.
     *
     * `-b main` only names the initial branch of an empty repository, so this
     * cannot rename anything in a repository that already exists. The caller
     * still checks `isRepo()` first, and this refuses to run inside one.
     */
    async init() {
      try {
        const inside = (await git(['rev-parse', '--is-inside-work-tree'])).trim();
        if (inside === 'true') return { created: false, branch: await this.branch() };
      } catch {
        /* not a repository yet — which is the point of calling this */
      }
      await git(['init', '-b', 'main']);
      return { created: true, branch: await this.branch() };
    },

    /** Newest modification time among the changed files, in ms (`0` if none). */
    async newestMtime(files) {
      let newest = 0;
      for (const file of files) {
        try {
          const info = await stat(join(root, file.path));
          if (info.mtimeMs > newest) newest = info.mtimeMs;
        } catch {
          /* a deleted file is settled by definition */
        }
      }
      return newest;
    },
  };
}

/** Line count of a file, treating anything with a NUL byte as binary. */
async function countLines(path) {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return { count: 0, binary: true };
    const buffer = await readFile(path);
    if (buffer.includes(0)) return { count: 0, binary: true };
    const text = buffer.toString('utf8');
    if (text === '') return { count: 0, binary: false };
    return { count: text.split('\n').length, binary: false };
  } catch {
    return { count: 0, binary: false };
  }
}
