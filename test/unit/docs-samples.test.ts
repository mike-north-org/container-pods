/** Documentation snippets are isolated consumers of the package exports. */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  checkSamples,
  extractTypeScript,
  lycheeResult,
  rejectLineAnchors,
  rejectUnsafeDocLinks,
  checkReadmeRecipes,
  checkReleasePins,
  stableRelease,
  checkQuickstart,
} from '../../tools/docs-samples.js';
import { markdownFiles, validateMarkdownPaths } from '../../scripts/markdown-list.mjs';
import { hasRelease } from '../../scripts/check-changelog.mjs';

describe('documentation sample checks', () => {
  it('installs the exact version passed to the release verification script', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'release-recipe-'));
    try {
      mkdirSync(resolve(root, 'checkout/scripts'), { recursive: true });
      writeFileSync(
        resolve(root, 'checkout/scripts/verify-release.sh'),
        readFileSync('scripts/verify-release.sh'),
      );
      writeFileSync(
        resolve(root, 'npm'),
        `#!/bin/sh\nprintf '<%s>' "$@" >> "${root}/calls"\nprintf '\\n' >> "${root}/calls"\n`,
        {
          mode: 0o755,
        },
      );
      const result = spawnSync(
        '/bin/bash',
        [resolve(root, 'checkout/scripts/verify-release.sh'), '8.7.6-rc.2'],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH ?? ''}`,
            PYTHON: '/usr/bin/true',
            TMPDIR: root,
          },
        },
      );
      expect(result.status).toBe(0);
      expect(readFileSync(resolve(root, 'calls'), 'utf8')).toBe(
        '<init><-y>\n<install><container-pods@8.7.6-rc.2>\n',
      );
      const second = spawnSync(
        '/bin/bash',
        [resolve(root, 'checkout/scripts/verify-release.sh'), '8.7.6-rc.2'],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH ?? ''}`,
            PYTHON: '/usr/bin/true',
            TMPDIR: root,
          },
        },
      );
      expect(second.status).toBe(0);
      expect(second.stdout.toString()).not.toBe(result.stdout.toString());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('ignores hidden changelog headings and rejects whole-tag mismatches', () => {
    expect(stableRelease('<!--\n## 9.9.9\n-->\n## 0.1.0\n- release\n')).toBe('0.1.0');
    const changelog = '## 9.9.9 ##\n- notes\n## 0.1.0\n- notes\n';
    expect(hasRelease(changelog, '9.9.9')).toBe(false);
    expect(hasRelease(changelog, '0.1.0')).toBe(true);
    expect(stableRelease(changelog)).toBe('0.1.0');
    expect(stableRelease(changelog + '## 9.9.9\n- later notes\n')).toBe('0.1.0');
  });
  it('rejects rendered HTML code blocks', () => {
    for (const text of [
      '![alt <code>sample</code>](image.png)',
      '- item <code>sample</code>',
      '> quote <code>sample</code>',
      '| heading |\n| --- |\n| <code>sample</code> |',
    ]) {
      expect(() => {
        extractTypeScript(text, 'README.md');
      }).toThrow();
    }
    expect(() =>
      extractTypeScript('<!-- <pre><code>hidden</code></pre> -->', 'README.md'),
    ).toThrow();
    expect(() => {
      extractTypeScript('<!-- start\n--!> <pre>echo unchecked</pre><!-- end -->', 'README.md');
    }).toThrow();
    expect(() => {
      extractTypeScript('<!-- start\n--> <pre>echo unchecked</pre><!-- end -->', 'README.md');
    }).toThrow();
    expect(() => {
      extractTypeScript('<pre><code>echo unchecked</code></pre>\n', 'README.md');
    }).toThrow();
    expect(() => {
      extractTypeScript('Inline <code>echo unchecked</code>.', 'README.md');
    }).toThrow();
  });
  it('rejects a second checkout even when the recipe and script match', () => {
    const source = readFileSync('examples/bare/quickstart.sh', 'utf8');
    const altered = source.replace(
      'cd container-pods\n',
      'cd container-pods\ngit checkout --detach HEAD~1\n',
    );
    expect(() => {
      checkQuickstart(source, 'bare', '0.1.0');
    }).not.toThrow();
    expect(() => {
      checkQuickstart(altered, 'bare', '0.1.0');
    }).toThrow();
  });
  it('requires each exact recipe even when a fence is removed or relabelled', () => {
    const readme = readFileSync('README.md', 'utf8');
    for (const kind of ['bare', 'lxd']) {
      const fence = `\`\`\`sh examples/${kind}/quickstart.sh`;
      expect(() => {
        checkReadmeRecipes(readme.replace(fence, '```text'));
      }).toThrow();
      expect(() => {
        checkReadmeRecipes(readme.replace(fence, '```sh reference'));
      }).toThrow();
      expect(() => {
        checkReadmeRecipes(readme.replace(fence, ''));
      }).toThrow();
    }
    expect(() => {
      extractTypeScript(
        readme + '\n```bash examples/lxd/quickstart.sh\necho x\n```\n',
        'README.md',
      );
    }).toThrow();
    for (const [file, fence] of [
      ['docs/releasing.md', 'sh'],
      ['docs/lxd-driver.md', 'text'],
    ] as const) {
      expect(() => {
        extractTypeScript(
          readFileSync(file, 'utf8') + `\n\`\`\`${fence} reference\necho x\n\`\`\`\n`,
          file,
        );
      }).toThrow();
    }
  });
  it('compares release pins to the supplied version', () => {
    expect(() => {
      checkReleasePins('container-pods@0.1.0', '0.1.0');
    }).not.toThrow();
    expect(() => {
      checkReleasePins('container-pods@0.1.1', '0.1.0');
    }).toThrow();
  });
  it.skipIf(!existsSync('/bin/bash'))(
    'stops the LXD recipe when import fails (requires /bin/bash)',
    () => {
      const root = mkdtempSync(resolve(tmpdir(), 'quickstart-'));
      try {
        writeFileSync(resolve(root, 'lxc'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
        writeFileSync(resolve(root, 'git'), '#!/bin/sh\n/bin/mkdir container-pods\n', {
          mode: 0o755,
        });
        writeFileSync(resolve(root, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        writeFileSync(
          resolve(root, 'node'),
          `#!/bin/sh\n[ -f "${root}/existing-alias" ] || exit 2\n: > "${root}/launched"\n`,
          {
            mode: 0o755,
          },
        );
        writeFileSync(resolve(root, 'existing-alias'), 'old image');
        const result = spawnSync('/bin/bash', [resolve('examples/lxd/quickstart.sh')], {
          cwd: root,
          env: {
            ...process.env,
            PATH: root,
            LXD_EXAMPLE_SOCKET: '/socket',
            LXD_EXAMPLE_IMAGE: 'existing-alias',
          },
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(42);
        expect(existsSync(resolve(root, 'launched'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('records release pins, tested LXD scope and published capabilities', () => {
    const readme = readFileSync('README.md', 'utf8');
    checkReleasePins(readme, stableRelease(readFileSync('CHANGELOG.md', 'utf8')));
    expect(readme).toContain('`5.21/stable`');
    expect(readme).toContain('`latest/stable`');
    expect(readme).toContain('`6.10-rc1`');
    const changes = readFileSync('CHANGELOG.md', 'utf8');
    const release = changes.split('## 0.1.0\n')[1]?.split('\n## ')[0] ?? '';
    expect(release.match(/Docker/g)).toHaveLength(1);
    expect(changes).toContain('Bootstrap local LXD');
    expect(changes).toContain('converge supported templates');
    expect(changes).toContain('interactive terminal');
  });
  it('states the limits of ambient recovery', () => {
    const guide = readFileSync('docs/failure-outcomes.md', 'utf8');
    expect(guide).toContain('`pendingOperations` is unsupported');
    expect(guide).toContain('inventory omits `instanceId`');
    expect(guide).toContain('cannot establish an incarnation identity');
  });
  it('documents Docker restart, uncertain exec and diagnostic boundaries', () => {
    const guide = readFileSync('docs/failure-outcomes.md', 'utf8');
    expect(guide).toContain("Engine error's `message` field");
    expect(guide).toContain('do not establish whether an uncertain restart completed');
    expect(guide).toContain('guest incarnation marker captured before the call');
    expect(guide).toContain('reconcile the selected publication and any command effects');
    expect(guide).toContain('uncertain command marks the publication non-quiescent');
  });
  it('rejects shell fences that are not verified quickstart scripts', () => {
    expect(() => extractTypeScript('```sh\necho unchecked\n```\n', 'README.md')).toThrow();
    expect(() => extractTypeScript('```sh reference\necho x\n```\n', 'docs/other.md')).toThrow();
    expect(() =>
      extractTypeScript('```sh reference\necho x\n```\n', 'docs/releasing.md'),
    ).toThrow();
  });
  it('requires quickstart commands to match the checked-in script exactly', () => {
    expect(() =>
      extractTypeScript('```sh examples/bare/quickstart.sh\necho typo\n```\n', 'README.md'),
    ).toThrow('quickstart differs');
  });
  it('does not compile generated API declarations as examples', () => {
    expect(
      extractTypeScript('```ts\nexport function example(): void;\n```\n', 'etc/index.api.md'),
    ).toEqual([]);
    expect(extractTypeScript('```ts\nconst example = 1;\n```\n', 'docs/example.md')).toHaveLength(
      1,
    );
  });
  it('rejects raw HTML links and images outside code', () => {
    for (const text of ['<a href=README.md#L1>go</a>', '<IMG src="x.png">']) {
      expect(() => {
        rejectUnsafeDocLinks(text, 'docs/page.md');
      }).toThrow('Markdown links');
    }
    expect(() => {
      rejectUnsafeDocLinks('```text\n<a href=x>\n```', 'docs/page.md');
    }).not.toThrow();
  });

  it('rejects links resolving to Git metadata', () => {
    for (const text of [
      '[config](../.git/config)',
      '[meta](/.git/HEAD)',
      '[encoded](../%2egit/config)',
      '[ref][x]\n\n[x]: ../.git/config',
    ]) {
      expect(() => {
        rejectUnsafeDocLinks(text, 'docs/page.md');
      }).toThrow('.git');
    }
    expect(() => {
      rejectUnsafeDocLinks(
        '[external](https://example.com/.git/config) [other](../git/config)',
        'docs/page.md',
      );
    }).not.toThrow();
  });

  it('fails the docs command for HTML and Git metadata links', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-unsafe-'));
    try {
      expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
      for (const text of ['<a href="README.md">link</a>', '[metadata](.git/config)']) {
        writeFileSync(resolve(root, 'README.md'), text);
        expect(spawnSync('git', ['add', 'README.md'], { cwd: root }).status).toBe(0);
        const result = spawnSync(
          process.execPath,
          ['--experimental-strip-types', resolve('tools/docs-samples.ts')],
          { cwd: root, encoding: 'utf8' },
        );
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/Markdown links|\.git/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects local source line anchors but ignores external links and code', () => {
    for (const text of [
      '[source](src/file.ts#L42)',
      '[range](file.ts#L1-L9)',
      '[local](#L3)',
      '[ref][x]\n\n[x]: file.ts#L12',
    ]) {
      expect(() => {
        rejectLineAnchors(text, 'README.md');
      }).toThrow('link the file or a heading');
    }
    expect(() => {
      rejectLineAnchors(
        '[web](https://example.com/file#L1)\n\n```text\n[example](file#L2)\n```\n',
        'README.md',
      );
    }).not.toThrow();
  });

  it.each(['[', ']', '*', '?', '{', '}'])('rejects %s in tracked Markdown paths', (character) => {
    expect(() => {
      validateMarkdownPaths([`docs/a${character}b.md`]);
    }).toThrow('rename');
  });

  it('rejects a tracked glob path before producing a lychee list', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-path-'));
    try {
      expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
      writeFileSync(resolve(root, 'file[1].md'), '# Title\n');
      expect(spawnSync('git', ['add', '--', ':(literal)file[1].md'], { cwd: root }).status).toBe(0);
      expect(() => {
        markdownFiles(root);
      }).toThrow('rename');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails the docs command for a tracked local line anchor', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-anchor-'));
    try {
      expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
      writeFileSync(resolve(root, 'README.md'), '[source](src/file.ts#L3-L9)\n');
      expect(spawnSync('git', ['add', 'README.md'], { cwd: root }).status).toBe(0);
      const result = spawnSync(
        process.execPath,
        ['--experimental-strip-types', resolve('tools/docs-samples.ts')],
        { cwd: root, encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('link the file or a heading');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the link job on a clean checkout without install or build', async () => {
    const workflow = await import('node:fs/promises').then((fs) =>
      fs.readFile('.github/workflows/ci.yml', 'utf8'),
    );
    const job = workflow.split('  docs-links:')[1]?.split('\n  collector:')[0] ?? '';
    expect(job).toContain('runs-on: ubuntu-24.04');
    expect(job).not.toContain('lycheeverse/lychee-action');
    expect(job).toContain('lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz');
    expect(job).toContain('sha256sum --check');
    expect(job).toContain('--offline --include-fragments --root-dir . --files-from');
    expect(job).not.toMatch(/npm (?:ci|install|run build)/);
  });

  it('does not copy an install-only link target into a clean checkout', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-checkout-'));
    try {
      const source = resolve(root, 'source');
      const clean = resolve(root, 'clean');
      mkdirSync(source);
      mkdirSync(clean);
      expect(spawnSync('git', ['init', '-q', source]).status).toBe(0);
      writeFileSync(resolve(source, 'README.md'), '[installed](node_modules/pkg/index.js)\n');
      expect(spawnSync('git', ['add', 'README.md'], { cwd: source }).status).toBe(0);
      mkdirSync(resolve(source, 'node_modules/pkg'), { recursive: true });
      writeFileSync(resolve(source, 'node_modules/pkg/index.js'), '');
      expect(existsSync(resolve(source, 'node_modules/pkg/index.js'))).toBe(true);
      expect(
        spawnSync('git', ['checkout-index', '--all', `--prefix=${clean}/`], { cwd: source }).status,
      ).toBe(0);
      expect(existsSync(resolve(clean, 'README.md'))).toBe(true);
      expect(existsSync(resolve(clean, 'node_modules/pkg/index.js'))).toBe(false);
      const result = spawnSync(
        'lychee',
        ['--offline', '--include-fragments', '--root-dir', clean, 'README.md'],
        { cwd: clean, encoding: 'utf8' },
      );
      if (!(result.error && 'code' in result.error && result.error.code === 'ENOENT')) {
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('node_modules/pkg/index.js');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('extracts TypeScript fences and rejects missing or unknown labels', () => {
    const samples = extractTypeScript(
      '```ts\nconst x: number = 1;\n```\n```tsx\nexport {};\n```\n',
      'README.md',
    );
    expect(samples.map((sample) => sample.line)).toEqual([1, 4]);
    expect(() => extractTypeScript('```\nhello\n```\n', 'README.md')).toThrow('README.md:1');
    expect(() => extractTypeScript('```javascript\nhello\n```\n', 'README.md')).toThrow(
      'README.md:1',
    );
    expect(() =>
      extractTypeScript('````text\n```ts\ninvalid\n```\n````\n', 'docs/example.md'),
    ).toThrow();
    expect(() => extractTypeScript('    unlabelled\n', 'README.md')).toThrow('README.md:1');
    expect(() => extractTypeScript('```ts\nconst x = 1;\n', 'README.md')).toThrow('unclosed');
  });

  it('rejects broken samples and accepts public imports only', () => {
    const samples = extractTypeScript(
      '```ts\nimport { createLocalExec } from "container-pods";\ncreateLocalExec();\n```\n```ts\nimport { supportsConditionalInstanceWrites } from "./src/lxd/version.js";\nsupportsConditionalInstanceWrites("5.21");\n```\n```tsx\nconst n: number = "wrong";\n```\n',
      'README.md',
    );
    expect(checkSamples(samples)).toHaveLength(2);
  }, 30000);

  it('rejects private subpaths, absolute references and require-style loading', () => {
    const examples = [
      'import { supportsConditionalInstanceWrites } from "container-pods/lxd/version.js";',
      `/// <reference path="${resolve('src/lxd/version.ts')}" />\nexport {};`,
      'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("container-pods/dist/lxd/version.js");',
    ];
    const diagnostics = checkSamples(
      examples.map((source) => ({ source, file: 'README.md', line: 1 })),
    );
    expect(diagnostics).toHaveLength(3);
  }, 30000);

  it('reports a missing lychee and propagates a failure when installed', () => {
    expect(
      lycheeResult({
        error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
        status: null,
      }),
    ).toBe('unavailable');
    expect(lycheeResult({ status: 1 })).toBe('failed');
    expect(lycheeResult({ status: 0 })).toBe('passed');
  });
});
