/** Documentation fences and links are validated as a consumer sees them. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkSamples, extractTypeScript, relativeLinks } from '../../tools/docs-samples.js';

/** Run the gate against a tracked temporary fixture. */
function runGate(root: string) {
  spawnSync('git', ['init', '-q', root]);
  spawnSync('git', ['add', '-A'], { cwd: root });
  return spawnSync(
    process.execPath,
    ['--experimental-strip-types', 'tools/docs-samples.ts', root],
    { encoding: 'utf8' },
  );
}

describe('documentation checks', () => {
  it('rejects rewritten destinations and unsupported GFM autolinks', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs'));
      for (const content of ['https://a_b.example.com/', 'xmpp:foo@bar.baz']) {
        writeFileSync(resolve(root, 'README.md'), `${content}\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
        const result = runGate(root);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('rewrite');
      }
      for (const content of [
        '[web](https://example.com/a\\_b)',
        '[web](https://&#101;xample.com/)',
        '`[decoy](https://example.com/a_b)` [web](https://example.com/a\\_b)',
      ]) {
        writeFileSync(resolve(root, 'README.md'), `${content}\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
        expect(runGate(root).status).toBe(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects encoded path separators even beside an untracked backslash name', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      spawnSync('git', ['init', '-q', root]);
      mkdirSync(resolve(root, 'docs'));
      mkdirSync(resolve(root, 'guide'));
      writeFileSync(resolve(root, 'guide/start.md'), '# Guide\n');
      writeFileSync(
        resolve(root, 'README.md'),
        '[bad](/guide%5Cstart.md)\n\n```ts\nexport {};\n```\n',
      );
      spawnSync('git', ['add', 'README.md', 'guide/start.md'], { cwd: root });
      writeFileSync(resolve(root, 'guide\\start.md'), '# Untracked\n');
      const result = spawnSync(
        process.execPath,
        ['--experimental-strip-types', 'tools/docs-samples.ts', root],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('separator');
      writeFileSync(
        resolve(root, 'README.md'),
        '[bad](/guide%2Fstart.md)\n\n```ts\nexport {};\n```\n',
      );
      const slash = spawnSync(
        process.execPath,
        ['--experimental-strip-types', 'tools/docs-samples.ts', root],
        { encoding: 'utf8' },
      );
      expect(slash.status).toBe(1);
      expect(slash.stderr).toContain('separator');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
  it.each([
    ['www autolink', 'www.commonmark.org'],
    ['malformed HTML URL', '<a href="https://&#92;example.com">link</a>'],
    ['unrendered HTML ID', '<script id="ghost"></script>'],
    ['responsive image', '<picture><source srcset="missing-dark.png"><img src="ok.png"></picture>'],
  ])('rejects %s', (_name, source) => {
    expect(() => relativeLinks(source)).toThrow();
  });
  it('rejects unsupported links and enforces exact tracked paths', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      spawnSync('git', ['init', '-q', root]);
      mkdirSync(resolve(root, 'docs'));
      mkdirSync(resolve(root, 'guide'));
      writeFileSync(resolve(root, 'guide/start.md'), '# Guide\n');
      const run = (content: string) => {
        writeFileSync(resolve(root, 'README.md'), `${content}\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
        spawnSync('git', ['add', '-A'], { cwd: root });
        return runGate(root);
      };
      for (const text of [
        'See www.commonmark.org here.',
        'See https://example.com/ here.',
        '<a href="https://&#92;example.com">link</a>',
        '<script id="ghost"></script>\n\n[jump](#ghost)',
        '<picture>\n<source srcset="missing-dark.png">\n<img src="ok.png">\n</picture>',
        '[guide](/Guide/START.md)',
        '[ref][x]\n\n[x]: guide/start.md',
      ]) {
        expect(run(text).status, text).toBe(1);
      }
      expect(run('[guide](/guide/start.md)').status).toBe(0);
      expect(run('[web](https://example.com/) <https://example.com/>').status).toBe(0);
      expect(run('[web](https://EXAMPLE.com/)').status).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
  it('checks changelog links', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs'));
      writeFileSync(resolve(root, 'README.md'), '```ts\nexport {};\n```\n');
      writeFileSync(resolve(root, 'CHANGELOG.md'), '[missing](absent.md)\n');
      const result = runGate(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('absent.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
  it('finds supported Markdown fences, including nested quotes, with locations', () => {
    const text =
      '  ~~~~ts\n  const x: number = "bad";\n  ~~~~\n> ```typescript\n> const y: number = "bad";\n> ```\n';
    const samples = extractTypeScript(text, 'docs/nested/page.md');
    expect(samples.map((sample) => sample.line)).toEqual([1, 4]);
    expect(checkSamples(samples).length).toBeGreaterThanOrEqual(2);
  }, 30000);

  it('rejects unlabelled and unsupported fences and ignores literal inner fences', () => {
    expect(() => extractTypeScript('```\nhello\n```\n', 'README.md')).toThrow('README.md:1');
    expect(() => extractTypeScript('```javascript\nhello\n```\n', 'README.md')).toThrow();
    expect(extractTypeScript('````text\n```ts\ninvalid\n```\n````\n', 'README.md')).toEqual([]);
  });

  it('rejects invalid ts, typescript and tsx examples', () => {
    for (const label of ['ts', 'typescript', 'tsx']) {
      const samples = extractTypeScript(
        `\`\`\`${label}\nconst value: number = "bad";\n\`\`\`\n`,
        'README.md',
      );
      expect(checkSamples(samples).length).toBeGreaterThan(0);
    }
  }, 30000);

  it('checks top-level pages and heading fragments offline', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs'));
      writeFileSync(
        resolve(root, 'README.md'),
        '# Title\n\n[ok](#title)\n\n```ts\nexport {};\n```\n',
      );
      for (const page of ['CONTRIBUTING.md', 'SECURITY.md']) {
        writeFileSync(resolve(root, page), '[bad](missing.md)\n');
        const run = runGate(root);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain(page);
        writeFileSync(resolve(root, page), '# Present\n');
      }
      writeFileSync(
        resolve(root, 'README.md'),
        '# Title\n\n[bad](SECURITY.md#absent)\n\n```ts\nexport {};\n```\n',
      );
      const fragment = runGate(root);
      expect(fragment.status).toBe(1);
      expect(fragment.stderr).toContain('#absent');
      writeFileSync(
        resolve(root, 'README.md'),
        '# Title\n\n[bad](http://example.com)\n\n```ts\nexport {};\n```\n',
      );
      const external = runGate(root);
      expect(external.status).toBe(1);
      writeFileSync(
        resolve(root, 'README.md'),
        '# Hello!\n\n# Hello!\n\n[one](#hello) [two](#hello-1)\n\n```ts\nexport {};\n```\n',
      );
      const valid = runGate(root);
      expect(valid.status).toBe(0);
      for (const label of ['ts', 'typescript', 'tsx']) {
        writeFileSync(
          resolve(root, 'README.md'),
          `\`\`\`${label}\nconst value: number = "bad";\n\`\`\`\n`,
        );
        const bad = runGate(root);
        expect(bad.status).toBe(1);
        expect(bad.stderr).toContain('README.md:2');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects indented code and unclosed fences', () => {
    expect(() => extractTypeScript('    const x = 1;\n', 'docs/a.md')).toThrow('docs/a.md:1');
    expect(() => extractTypeScript('````text\n```ts\ninvalid\n```\n', 'docs/a.md')).toThrow(
      'docs/a.md:1',
    );
  });

  it('rejects path references and require-style loading', () => {
    const source = `/// <reference path="${resolve('src/lxd/version.ts')}" />\nexport {};`;
    const requireSource = `import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nload('container-pods/dist/lxd/version.js');`;
    expect(
      checkSamples([
        { source, file: 'README.md', line: 1 },
        { source: requireSource, file: 'README.md', line: 4 },
      ]).length,
    ).toBeGreaterThanOrEqual(2);
  }, 30000);

  it('does not ignore raw HTML links', () => {
    expect(() => relativeLinks('<a href="missing.ts">link</a>')).toThrow();
  });

  it('validates GitHub link forms and repository boundaries', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs'));
      mkdirSync(resolve(root, 'guide'));
      writeFileSync(resolve(root, 'guide/start.md'), '# Guide\n');
      const run = (content: string) => {
        writeFileSync(resolve(root, 'README.md'), `${content}\n\n\`\`\`ts\nexport {};\n\`\`\`\n`);
        return runGate(root);
      };
      expect(run('# Title\n[jump](#title#absent)').status).toBe(1);
      expect(run('<!-- id="ghost" -->\n[jump](#ghost)').status).toBe(1);
      expect(run('<a name="custom"></a>\n\n[jump](#custom)').status).toBe(1);
      expect(run('[guide](/guide/start.md)').status).toBe(0);
      expect(run('[host](/etc/hosts)').status).toBe(1);
      expect(run('[escape](../etc/hosts)').status).toBe(1);
      expect(run('See http://example.com here.').status).toBe(1);
      expect(run('See https://example.com here.').status).toBe(1);
      expect(run('[bad](https:/example.com)').status).toBe(1);
      const missing = run('[inline](missing-inline.md) ![image](missing-image.png)');
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('missing-inline.md');
      expect(missing.stderr).toContain('missing-image.png');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  it('accepts public imports and rejects checkout relative imports', () => {
    const samples = extractTypeScript(
      '```ts\nimport { createLocalExec } from "container-pods";\ncreateLocalExec();\n```\n```ts\nimport { supportsConditionalInstanceWrites } from "./src/lxd/version.js";\nsupportsConditionalInstanceWrites("5.21");\n```\n',
      'README.md',
    );
    const diagnostics = checkSamples(samples);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe(2307);
  }, 30000);

  it('rejects an absolute checkout import', () => {
    const path = resolve('src/lxd/version.js');
    const sample = extractTypeScript(
      `\`\`\`ts\nimport { supportsConditionalInstanceWrites } from '${path}';\nsupportsConditionalInstanceWrites('5.21');\n\`\`\`\n`,
      'README.md',
    );
    expect(checkSamples(sample).length).toBeGreaterThan(0);
  }, 30000);

  it('collects inline local and HTTPS destinations', () => {
    expect(relativeLinks('[example](../../examples/lxd.ts) [web](https://example.com)')).toEqual([
      '../../examples/lxd.ts',
      'https://example.com',
    ]);
  });

  it('fails the CLI for broken nested samples and missing links', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs/nested'), { recursive: true });
      writeFileSync(resolve(root, 'CHANGELOG.md'), '# Changelog\n');
      writeFileSync(
        resolve(root, 'README.md'),
        '[example](examples/lxd.ts)\n```ts\nexport {};\n```\n',
      );
      writeFileSync(
        resolve(root, 'docs/nested/page.md'),
        '> ~~~ts\n> const x: number = "wrong";\n> ~~~\n',
      );
      const result = runGate(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('examples/lxd.ts');
      expect(result.stderr).toContain('page.md:2');
      writeFileSync(resolve(root, 'README.md'), '```\nconst value: number = "wrong";\n```\n');
      const unclassified = runGate(root);
      expect(unclassified.status).toBe(1);
      expect(unclassified.stderr).toContain('README.md:1');
      writeFileSync(
        resolve(root, 'README.md'),
        '[example](examples/lxd.ts)\n```ts\nexport {};\n```\n',
      );
      mkdirSync(resolve(root, 'examples/lxd.ts'), { recursive: true });
      const directory = runGate(root);
      expect(directory.status).toBe(1);
      expect(directory.stderr).toContain('examples/lxd.ts');
      writeFileSync(resolve(root, 'README.md'), '```ts\nexport {};\n```\n');
      for (const bad of [
        '    const value: number = "wrong";\n',
        '````text\n```ts\nconst value: number = "wrong";\n```\n',
        '<a href="missing.ts">link</a>',
      ]) {
        writeFileSync(resolve(root, 'docs/nested/page.md'), bad);
        const result = runGate(root);
        expect(result.status).toBe(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
