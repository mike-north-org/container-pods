/** The proposal reconciler must recover from partial remote operations. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  readFileSync,
  symlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import process from 'node:process';

test('first proposal and retry reconcile a missing pull request', () => {
  const root = mkdtempSync(join(tmpdir(), 'version-proposal-'));
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    git(root, 'init', '--bare', remote);
    git(root, '--git-dir', remote, 'config', 'receive.denyDeleteCurrent', 'ignore');
    git(root, '--git-dir', remote, 'config', 'core.hooksPath', join(remote, 'hooks'));
    mkdirSync(work);
    git(work, 'init', '-b', 'main');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(work, 'CHANGELOG.md'), 'main');
    writeFileSync(join(work, 'package.json'), '{"name":"example","version":"0.0.0"}\n');
    writeFileSync(
      join(work, 'package-lock.json'),
      '{"version":"0.0.0","packages":{"":{"version":"0.0.0"}}}\n',
    );
    mkdirSync(join(work, '.changeset'));
    writeFileSync(join(work, '.changeset/README.md'), 'guidance\n');
    writeFileSync(join(work, '.changeset/NOTES.md'), 'guidance\n');
    writeFileSync(join(work, '.changeset/consumed.md'), 'note\n');
    writeFileSync(join(work, '.changeset/pre.json'), '{}\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'main');
    git(work, 'remote', 'add', 'origin', remote);
    git(work, 'push', 'origin', 'main');
    const base = git(work, 'rev-parse', 'HEAD');
    git(work, 'rm', '.changeset/consumed.md', '.changeset/pre.json');
    writeFileSync(join(work, 'CHANGELOG.md'), 'version');
    mkdirSync(join(work, '.changeset/pre'), { recursive: true });
    writeFileSync(join(work, '.changeset/pre/note.md'), 'archived note\n');
    git(work, 'add', '.');
    const tree = git(work, 'write-tree');
    const patch = git(work, 'diff', '--cached', '--binary');
    git(work, 'reset', '--hard', base);
    git(work, 'clean', '-fd');
    writeFileSync(join(root, 'version.patch'), `${patch}\n`);
    git(work, 'apply', '--index', join(root, 'version.patch'));
    assert.equal(git(work, 'write-tree'), tree);
    const fake = join(root, 'gh');
    writeFileSync(
      fake,
      `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
const statePath = process.env.FAKE_STATE;
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : { pr: false, runs: [] };
const args = process.argv.slice(2);
if (process.env.FAKE_FAIL === args.slice(0, 2).join(' ')) process.exit(7);
if (args[0] === 'pr' && args[1] === 'list') console.log(JSON.stringify(state.pr ? [{ number: 1 }] : []));
else if (args[0] === 'pr' && args[1] === 'create') state.pr = true;
else if (args[0] === 'run' && args[1] === 'list') console.log(JSON.stringify(state.runs));
else if (args[0] === 'workflow' && args[1] === 'run') {
  const head = cp.execFileSync('git', ['ls-remote', 'origin', 'refs/heads/changeset-version-packages'], { encoding: 'utf8' }).split(/\\s+/)[0];
  state.runs.push({ databaseId: state.runs.length + 1, headSha: process.env.FAKE_WRONG_HEAD || head, event: 'workflow_dispatch' });
} else process.exit(2);
fs.writeFileSync(statePath, JSON.stringify(state));
`,
    );
    chmodSync(fake, 0o755);
    const env = {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      FAKE_STATE: join(root, 'state.json'),
    };
    const execute = (proposalBase = base, proposalTree = tree) =>
      spawnSync(
        process.execPath,
        [resolve('scripts/version-proposal.mjs'), proposalBase, proposalTree],
        { cwd: work, env },
      );
    assert.equal(execute(base, git(work, 'rev-parse', `${base}^{tree}`)).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    git(work, 'rm', '.changeset/README.md');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    assert.equal(existsSync(env.FAKE_STATE), false);
    git(work, 'restore', '--staged', '--worktree', '.changeset/README.md');
    git(work, 'rm', '.changeset/NOTES.md');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    git(work, 'restore', '--staged', '--worktree', '.changeset/NOTES.md');
    git(work, 'rm', '-f', 'CHANGELOG.md');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    git(work, 'restore', '--staged', '--worktree', 'CHANGELOG.md');
    writeFileSync(join(work, 'CHANGELOG.md'), 'version');
    git(work, 'add', 'CHANGELOG.md');
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    writeFileSync(join(work, '.github/workflows/unsafe.yml'), 'unexpected\n');
    git(work, 'add', '.');
    const unsafeTree = git(work, 'write-tree');
    assert.notEqual(execute(base, unsafeTree).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    git(work, 'rm', '--cached', '.github/workflows/unsafe.yml');
    rmSync(join(work, '.github'), { recursive: true, force: true });
    writeFileSync(join(work, 'package.json'), '{"name":"changed","version":"0.1.0"}\n');
    git(work, 'add', '.');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages'), '');
    git(work, 'restore', '--staged', '--worktree', 'package.json');
    git(work, 'rm', 'package.json');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    git(work, 'restore', '--staged', '--worktree', 'package.json');
    writeFileSync(
      join(work, 'package-lock.json'),
      '{"version":"0.1.0","packages":{"":{"version":"0.1.0"},"node_modules/evil":{}}}\n',
    );
    git(work, 'add', '.');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    git(work, 'restore', '--staged', '--worktree', 'package-lock.json');
    writeFileSync(join(work, 'package.json'), '{"name":"example","version":"0.1.0"}\n');
    writeFileSync(
      join(work, 'package-lock.json'),
      '{"version":"0.2.0","packages":{"":{"version":"0.2.0"}}}\n',
    );
    git(work, 'add', '.');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    writeFileSync(join(work, 'package.json'), '{"name":"example","version":"0.1.0"}\n');
    writeFileSync(
      join(work, 'package-lock.json'),
      '{"version":"0.1.0","packages":{"":{"version":"0.1.0"}}}\n',
    );
    git(work, 'add', '.');
    const allowedVersionTree = git(work, 'write-tree');
    chmodSync(join(work, 'CHANGELOG.md'), 0o755);
    git(work, 'add', '.');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    chmodSync(join(work, 'CHANGELOG.md'), 0o644);
    git(work, 'add', 'CHANGELOG.md');
    rmSync(join(work, 'CHANGELOG.md'));
    symlinkSync('package.json', join(work, 'CHANGELOG.md'));
    git(work, 'add', 'CHANGELOG.md');
    assert.notEqual(execute(base, git(work, 'write-tree')).status, 0);
    rmSync(join(work, 'CHANGELOG.md'));
    writeFileSync(join(work, 'CHANGELOG.md'), 'version');
    git(work, 'add', 'CHANGELOG.md');
    assert.equal(git(work, 'write-tree'), allowedVersionTree);
    assert.equal(execute(base, allowedVersionTree).status, 0);
    rmSync(env.FAKE_STATE);
    const result = execute();
    assert.equal(result.status, 0, result.stderr?.toString());
    const head = git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages').split(
      /\s+/,
    )[0];
    git(work, 'fetch', 'origin', head);
    assert.equal(git(work, 'rev-parse', `${head}^{tree}`), tree);
    assert.equal(git(work, 'show', `${head}:.changeset/pre/note.md`), 'archived note');
    const hook = join(remote, 'hooks/pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    assert.equal(execute().status, 0);
    rmSync(hook);
    assert.equal(
      git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages').split(/\s+/)[0],
      head,
    );
    assert.equal(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')).runs.length, 1);
    writeFileSync(
      env.FAKE_STATE,
      JSON.stringify({
        pr: true,
        runs: [
          {
            databaseId: 40,
            headSha: head,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'cancelled',
          },
        ],
      }),
    );
    assert.equal(execute().status, 0);
    assert.equal(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')).runs.length, 2);
    writeFileSync(
      env.FAKE_STATE,
      JSON.stringify({
        pr: true,
        runs: [
          {
            databaseId: 41,
            headSha: head,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'failure',
          },
        ],
      }),
    );
    assert.equal(execute().status, 0);
    assert.equal(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')).runs.length, 1);
    const existingState = JSON.parse(readFileSync(env.FAKE_STATE, 'utf8'));
    existingState.pr = false;
    writeFileSync(env.FAKE_STATE, JSON.stringify(existingState));
    assert.equal(execute().status, 0);
    assert.equal(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')).pr, true);
    assert.equal(
      git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages').split(/\s+/)[0],
      head,
    );
    git(work, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    assert.notEqual(execute().status, 0);
    git(work, 'remote', 'set-url', 'origin', remote);
    git(work, 'push', 'origin', ':refs/heads/main');
    assert.notEqual(execute().status, 0);
    git(work, 'push', 'origin', 'main');
    writeFileSync(env.FAKE_STATE, JSON.stringify({ pr: false, runs: [] }));
    env.FAKE_FAIL = 'pr create';
    assert.notEqual(execute().status, 0);
    delete env.FAKE_FAIL;
    assert.equal(execute().status, 0);
    writeFileSync(env.FAKE_STATE, JSON.stringify({ pr: true, runs: [] }));
    env.FAKE_FAIL = 'workflow run';
    assert.notEqual(execute().status, 0);
    delete env.FAKE_FAIL;
    assert.equal(execute().status, 0);
    env.FAKE_FAIL = 'pr list';
    assert.notEqual(execute().status, 0);
    delete env.FAKE_FAIL;
    env.FAKE_FAIL = 'run list';
    assert.notEqual(execute().status, 0);
    delete env.FAKE_FAIL;
    writeFileSync(
      env.FAKE_STATE,
      JSON.stringify({
        pr: true,
        runs: [{ databaseId: 100, headSha: 'other', event: 'workflow_dispatch' }],
      }),
    );
    assert.equal(execute().status, 0);
    assert.equal(JSON.parse(readFileSync(env.FAKE_STATE, 'utf8')).runs.length, 2);
    writeFileSync(env.FAKE_STATE, JSON.stringify({ pr: true, runs: [] }));
    env.FAKE_WRONG_HEAD = 'wrong';
    assert.notEqual(execute().status, 0);
    delete env.FAKE_WRONG_HEAD;
    assert.equal(execute().status, 0);
    writeFileSync(join(work, 'CHANGELOG.md'), 'second version');
    git(work, 'add', '.');
    const secondTree = git(work, 'write-tree');
    const priorState = readFileSync(env.FAKE_STATE, 'utf8');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    assert.notEqual(execute(base, secondTree).status, 0);
    assert.equal(readFileSync(env.FAKE_STATE, 'utf8'), priorState);
    rmSync(hook);
    const postHook = join(remote, 'hooks/post-receive');
    writeFileSync(postHook, '#!/bin/sh\nread old new ref\ngit update-ref refs/heads/main "$new"\n');
    chmodSync(postHook, 0o755);
    assert.equal(execute(base, secondTree).status, 0);
    assert.equal(readFileSync(env.FAKE_STATE, 'utf8'), priorState);
    rmSync(postHook);
    git(root, '--git-dir', remote, 'update-ref', 'refs/heads/main', base);
    assert.equal(execute(base, secondTree).status, 0);
    const secondHead = git(
      work,
      'ls-remote',
      'origin',
      'refs/heads/changeset-version-packages',
    ).split(/\s+/)[0];
    assert.notEqual(secondHead, head);
    git(work, 'reset', '--hard', base);
    writeFileSync(join(work, 'CHANGELOG.md'), 'squashed version');
    git(work, 'commit', '-am', 'squash');
    git(work, 'push', 'origin', 'main');
    const nextBase = git(work, 'rev-parse', 'HEAD');
    assert.equal(execute(base, secondTree).status, 0);
    assert.equal(
      git(work, 'ls-remote', 'origin', 'refs/heads/changeset-version-packages').split(/\s+/)[0],
      secondHead,
    );
    writeFileSync(join(work, 'CHANGELOG.md'), 'next version');
    git(work, 'add', '.');
    const nextTree = git(work, 'write-tree');
    assert.equal(execute(nextBase, nextTree).status, 0);
    const finalHead = git(
      work,
      'ls-remote',
      'origin',
      'refs/heads/changeset-version-packages',
    ).split(/\s+/)[0];
    git(work, 'fetch', 'origin', finalHead);
    assert.equal(git(work, 'rev-parse', `${finalHead}^`), nextBase);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
