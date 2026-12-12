// Does the handoff snapshot see an edit, whatever Git state the edited file was in before the run?
// One row per starting state: set it up, take a snapshot, let the "provider" act, take another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync,
  writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changed, snapshot } from '../dist/handoff.js';

const root = mkdtempSync(join(tmpdir(), 'switchboard-matrix-'));
process.env.HOME = root; // keep this machine's global Git config out of the fixtures and the snapshot
test.after(() => rmSync(root, { recursive: true, force: true }));

const identity = {
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...process.env, ...identity }, stdio: 'pipe' });
const write = (cwd, path, content) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), content);
};
const relink = (cwd, path, target) => { rmSync(join(cwd, path), { force: true }); symlinkSync(target, join(cwd, path)); };
const stage = (cwd, path, content) => { write(cwd, path, content); git(cwd, 'add', path); };
function repo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const path of ['a.txt', 'b.txt', 'dir/c.txt']) write(dir, path, 'base\n');
  writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
  symlinkSync('a.txt', join(dir, 'link'));
  write(dir, '.gitignore', 'ignored.txt\nignored-dir/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}
const worktree = cwd => join(cwd, '..', 'linked');
const addWorktree = cwd => git(cwd, 'worktree', 'add', '-q', '-b', 'linked', worktree(cwd));
function addSubmodule(cwd) {
  repo(join(cwd, '..', 'lib'));
  git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', join(cwd, '..', 'lib'), 'sub');
  git(cwd, 'commit', '-qm', 'submodule');
}
function conflict(cwd) {
  git(cwd, 'checkout', '-qb', 'other'); write(cwd, 'b.txt', 'theirs\n'); git(cwd, 'commit', '-qam', 'theirs');
  git(cwd, 'checkout', '-q', 'main'); write(cwd, 'b.txt', 'ours\n'); git(cwd, 'commit', '-qam', 'ours');
  assert.throws(() => git(cwd, 'merge', 'other'));
}
function patch(cwd, path, text) {
  const fd = openSync(join(cwd, path), 'r+');
  writeSync(fd, text, 1000);
  closeSync(fd);
}

const PRIOR = 'prior edit!\n';
const EDIT = 'agy partial\n'; // the same length as PRIOR
const big = () => Buffer.alloc(65 * 1024 * 1024, 1); // more than handoff.ts hashes per repo (64 MiB)
// setup: the state before the run. act: what the provider does. expect: is that a change (default true).
// at / edit: where the run starts and where the provider writes, when that is not the repo root.
const rows = [
  // Tracked files.
  { name: 'tracked, clean -> edit', act: c => write(c, 'b.txt', EDIT) },
  { name: 'tracked, modified -> edit again', setup: c => write(c, 'b.txt', PRIOR), act: c => write(c, 'b.txt', EDIT) },
  { name: 'tracked, modified -> rewrite the same bytes', expect: false,
    setup: c => write(c, 'b.txt', EDIT), act: c => write(c, 'b.txt', EDIT) },
  { name: 'tracked, modified -> back to the committed content',
    setup: c => write(c, 'b.txt', PRIOR), act: c => write(c, 'b.txt', 'base\n') },
  { name: 'tracked, staged -> edit the worktree copy', setup: c => stage(c, 'b.txt', PRIOR), act: c => write(c, 'b.txt', EDIT) },
  { name: 'tracked, staged -> stage other content', setup: c => stage(c, 'b.txt', PRIOR), act: c => stage(c, 'b.txt', EDIT) },
  { name: 'tracked, staged and modified -> edit the worktree copy',
    setup: c => { stage(c, 'b.txt', 'staged\n'); write(c, 'b.txt', PRIOR); }, act: c => write(c, 'b.txt', EDIT) },
  { name: 'new file, staged -> edit', setup: c => stage(c, 'n.txt', PRIOR), act: c => write(c, 'n.txt', EDIT) },
  { name: 'new file, staged and modified -> edit again',
    setup: c => { stage(c, 'n.txt', 'staged\n'); write(c, 'n.txt', PRIOR); }, act: c => write(c, 'n.txt', EDIT) },
  { name: 'new file, intent-to-add -> edit',
    setup: c => { write(c, 'n.txt', PRIOR); git(c, 'add', '-N', 'n.txt'); }, act: c => write(c, 'n.txt', EDIT) },
  { name: 'tracked, modified -> chmod only',
    setup: c => write(c, 'b.txt', PRIOR), act: c => chmodSync(join(c, 'b.txt'), 0o755) },
  { name: 'tracked binary, modified -> other bytes of the same size',
    setup: c => writeFileSync(join(c, 'bin.dat'), Buffer.from([9, 9, 0, 9, 9, 9])),
    act: c => writeFileSync(join(c, 'bin.dat'), Buffer.from([7, 7, 0, 7, 7, 7])) },
  { name: 'tracked symlink, retargeted -> retarget again',
    setup: c => relink(c, 'link', 'b.txt'), act: c => relink(c, 'link', 'dir/c.txt') },
  { name: 'tracked, deleted -> recreate with other content',
    setup: c => unlinkSync(join(c, 'b.txt')), act: c => write(c, 'b.txt', EDIT) },
  { name: 'staged rename -> edit the renamed file', setup: c => git(c, 'mv', 'b.txt', 'r.txt'), act: c => write(c, 'r.txt', EDIT) },
  { name: 'merge conflict -> edit the conflicted file', setup: conflict, act: c => write(c, 'b.txt', EDIT) },
  { name: 'clean -> commit', act: c => { write(c, 'b.txt', EDIT); git(c, 'commit', '-qam', 'provider'); } },
  { name: 'status output over the 1 MiB buffer, tracked and modified -> edit again',
    setup: c => {
      for (let i = 0; i < 2400; i++) write(c, `L${'x'.repeat(230)}/${i}-${'y'.repeat(230)}.txt`, 'x');
      git(c, 'config', 'status.showUntrackedFiles', 'all');
      write(c, 'b.txt', PRIOR);
    },
    act: c => write(c, 'b.txt', EDIT) },
  // Untracked files that are not ignored.
  { name: 'nothing untracked -> new untracked file', act: c => write(c, 'u.txt', EDIT) },
  { name: 'untracked -> edit', setup: c => write(c, 'u.txt', PRIOR), act: c => write(c, 'u.txt', EDIT) },
  { name: 'untracked -> rewrite the same bytes', expect: false,
    setup: c => write(c, 'u.txt', EDIT), act: c => write(c, 'u.txt', EDIT) },
  { name: 'untracked -> edit, same size, mtime put back',
    setup: c => write(c, 'u.txt', PRIOR),
    act: c => {
      const { atime, mtime } = statSync(join(c, 'u.txt'));
      write(c, 'u.txt', EDIT);
      utimesSync(join(c, 'u.txt'), atime, mtime);
    } },
  { name: 'untracked -> chmod only', setup: c => write(c, 'u.txt', PRIOR), act: c => chmodSync(join(c, 'u.txt'), 0o755) },
  { name: 'untracked symlink -> retarget',
    setup: c => symlinkSync('a.txt', join(c, 'ulink')), act: c => relink(c, 'ulink', 'b.txt') },
  { name: 'untracked directory -> edit a file in it',
    setup: c => write(c, 'd/x.txt', PRIOR), act: c => write(c, 'd/x.txt', EDIT) },
  { name: 'untracked directory -> add a file to it',
    setup: c => write(c, 'd/x.txt', PRIOR), act: c => write(c, 'd/y.txt', EDIT) },
  { name: 'untracked directory -> delete a file in it',
    setup: c => { write(c, 'd/x.txt', PRIOR); write(c, 'd/y.txt', PRIOR); }, act: c => unlinkSync(join(c, 'd/y.txt')) },
  { name: 'mixed untracked files -> identical rewrite keeps a stable snapshot', expect: false,
    setup: c => {
      for (let i = 0; i < 35; i++) write(c, 'd/' + i, 'x'.repeat(i * 257));
      symlinkSync('1', join(c, 'd/link'));
    },
    act: c => write(c, 'd/17', 'x'.repeat(17 * 257)) },
  { name: 'many untracked files -> same-size edit in the last file of a directory',
    setup: c => { for (let i = 0; i < 35; i++) write(c, 'd/' + i, PRIOR); },
    act: c => write(c, 'd/9', EDIT) },
  { name: 'status.showUntrackedFiles=no -> new untracked file',
    setup: c => git(c, 'config', 'status.showUntrackedFiles', 'no'), act: c => write(c, 'u.txt', EDIT) },
  { name: 'untracked, a space and a newline in the name -> edit',
    setup: c => write(c, 'we ird\nname.txt', PRIOR), act: c => write(c, 'we ird\nname.txt', EDIT) },
  { name: 'untracked, a decomposed Unicode name -> edit',
    setup: c => write(c, 'café.txt', PRIOR), act: c => write(c, 'café.txt', EDIT) },
  { name: 'untracked, past the hash budget -> edit in place, same size',
    setup: c => write(c, 'big.bin', big()), act: c => patch(c, 'big.bin', 'edit') },
  { name: 'untracked, oversized file before a small one -> identical small rewrite', expect: false,
    setup: c => { write(c, 'big.bin', big()); write(c, 'small.txt', PRIOR); },
    act: c => write(c, 'small.txt', PRIOR) },
  // Other places a repo can be.
  { name: 'run started in a subdirectory, untracked file elsewhere -> edit',
    at: c => join(c, 'dir'), setup: c => write(c, 'u.txt', PRIOR), act: c => write(c, 'u.txt', EDIT) },
  { name: 'repo with no commits, untracked -> edit',
    unborn: true, setup: c => write(c, 'u.txt', PRIOR), act: c => write(c, 'u.txt', EDIT) },
  { name: 'repo one level down, tracked and modified -> edit',
    setup: c => { repo(join(c, 'sub')); write(c, 'sub/b.txt', PRIOR); }, act: c => write(c, 'sub/b.txt', EDIT) },
  { name: 'repo one level down, untracked -> edit',
    setup: c => { repo(join(c, 'sub')); write(c, 'sub/u.txt', PRIOR); }, act: c => write(c, 'sub/u.txt', EDIT) },
  { name: 'submodule, tracked and modified -> edit',
    setup: c => { addSubmodule(c); write(c, 'sub/b.txt', PRIOR); }, act: c => write(c, 'sub/b.txt', EDIT) },
  { name: 'submodule, untracked -> edit',
    setup: c => { addSubmodule(c); write(c, 'sub/u.txt', PRIOR); }, act: c => write(c, 'sub/u.txt', EDIT) },
  { name: 'linked worktree, tracked and modified -> edit', at: worktree, edit: worktree,
    setup: c => { addWorktree(c); write(worktree(c), 'b.txt', PRIOR); }, act: c => write(c, 'b.txt', EDIT) },
  { name: 'linked worktree, untracked -> edit', at: worktree, edit: worktree,
    setup: c => { addWorktree(c); write(worktree(c), 'u.txt', PRIOR); }, act: c => write(c, 'u.txt', EDIT) },
  // Outside what the snapshot covers: Git does not show these. Pinned so that moving the line is a decision.
  { name: 'outside: ignored file -> edit', expect: false,
    setup: c => write(c, 'ignored.txt', PRIOR), act: c => write(c, 'ignored.txt', EDIT) },
  { name: 'outside: ignored directory -> new file in it', expect: false,
    setup: c => write(c, 'ignored-dir/x.txt', PRIOR), act: c => write(c, 'ignored-dir/y.txt', EDIT) },
  { name: 'outside: repo three levels down, tracked and modified -> edit', expect: false,
    setup: c => { repo(join(c, 'p/q/deep')); write(c, 'p/q/deep/b.txt', PRIOR); }, act: c => write(c, 'p/q/deep/b.txt', EDIT) },
  { name: 'outside: tracked, marked assume-unchanged -> edit', expect: false,
    setup: c => git(c, 'update-index', '--assume-unchanged', 'a.txt'), act: c => write(c, 'a.txt', EDIT) },
  { name: 'outside: tracked, marked skip-worktree -> edit', expect: false,
    setup: c => git(c, 'update-index', '--skip-worktree', 'a.txt'), act: c => write(c, 'a.txt', EDIT) },
];

for (const [index, row] of rows.entries()) {
  test(`handoff snapshot: ${row.name}`, async () => {
    const cwd = join(root, String(index), 'work');
    if (row.unborn) { mkdirSync(cwd, { recursive: true }); git(cwd, 'init', '-q', '-b', 'main'); } else repo(cwd);
    row.setup?.(cwd);
    const at = row.at?.(cwd) ?? cwd;
    const before = await snapshot(at);
    row.act(row.edit?.(cwd) ?? cwd);
    assert.equal(changed(before, await snapshot(at)), row.expect ?? true);
    rmSync(join(root, String(index)), { recursive: true, force: true });
  });
}
