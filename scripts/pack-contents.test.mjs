/** The release archive must contain declarations and exclude development material. */
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContents } from './pack-contents.mjs';

const valid = [
  'examples/docker/devcontainer.json',
  'examples/docker.mjs',
  'package.json',
  'LICENSE',
  'README.md',
  'dist/index.d.ts',
  'dist/index.js',
  'dist/lxd/bootstrap-worker.cjs',
];
const expected = ['dist/index.d.ts', 'dist/index.js'];

test('accepts a release archive with declarations', () => {
  assert.doesNotThrow(() => validateContents(valid, expected));
});

test('rejects missing required files and development artifacts', () => {
  for (const file of [
    'examples/docker/devcontainer.json',
    'examples/docker.mjs',
    'package.json',
    'LICENSE',
    'README.md',
    'dist/index.d.ts',
    'dist/lxd/bootstrap-worker.cjs',
  ]) {
    assert.throws(() =>
      validateContents(
        valid.filter((entry) => entry !== file),
        expected,
      ),
    );
  }
  for (const file of [
    'test/unit.test.js',
    'dist/foo.test.js',
    'src/fixtures/input.json',
    'collector/src/main.rs',
    'dist/build.tsbuildinfo',
    'dist/__fixtures__/host.json',
    'dist/__fixtures__/host.js',
    'dist/index.js.map',
    'dist/host.fixture.js',
  ]) {
    assert.throws(() => validateContents([...valid, file], expected));
  }
});
/** Exercise the tutorial with a deterministic package self-reference. */
test('a failed creation observation preserves both failures in order', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tutorial-'));
  try {
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ name: 'container-pods', exports: './stub.mjs' }),
    );
    writeFileSync(join(cwd, 'example.mjs'), readFileSync('examples/docker.mjs'));
    writeFileSync(join(cwd, 'devcontainer.json'), '{}');
    writeFileSync(
      join(cwd, 'stub.mjs'),
      `
 export const createLocalExec=()=>null,parseDockerTemplate=()=>({ok:true,value:{source:{kind:'image'}}});
 export const createDockerDriver=()=>({createTemplate:async()=>{throw Error('lost reply')}});
 export async function resolveCreation(){throw Error('failed observation')}
 `,
    );
    const result = spawnSync(process.execPath, ['example.mjs', '--run-exclusive'], {
      cwd,
      encoding: 'utf8',
      env: {
        POD_ENGINE: 'id',
        POD_SOCKET: 'socket',
        POD_DOCKERD: 'daemon',
        POD_STATE: 'state',
        POD_PYTHON: 'python',
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: lost reply[\s\S]*Error: failed observation/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
