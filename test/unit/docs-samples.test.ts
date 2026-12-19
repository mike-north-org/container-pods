/** Documentation fences and links are validated as a consumer sees them. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkSamples, extractTypeScript, relativeLinks } from '../../tools/docs-samples.js';

describe('documentation checks', () => {
  it('finds supported Markdown fences, including nested quotes, with locations', () => {
    const text =
      '  ~~~~ts\n  const x: number = "bad";\n  ~~~~\n> ```typescript\n> const y: number = "bad";\n> ```\n';
    const samples = extractTypeScript(text, 'docs/nested/page.md');
    expect(samples.map((sample) => sample.line)).toEqual([1, 4]);
    expect(checkSamples(samples).length).toBeGreaterThanOrEqual(2);
  }, 30000);

  it('rejects unlabelled and unsupported fences and ignores literal inner fences', () => {
    expect(() => extractTypeScript('```\nhello\n```\n', 'README.md')).toThrow('README.md:1');
    expect(() => extractTypeScript('```javascript\nhello\n```\n', 'README.md')).toThrow(
      'README.md:1',
    );
    expect(extractTypeScript('````text\n```ts\ninvalid\n```\n````\n', 'README.md')).toEqual([]);
  });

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

  it('finds relative links in nested Markdown and ignores web links', () => {
    expect(relativeLinks('[example](../../examples/lxd.ts) [web](https://example.com)')).toEqual([
      '../../examples/lxd.ts',
    ]);
  });

  it('fails the CLI for broken nested samples and missing links', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'docs-test-'));
    try {
      mkdirSync(resolve(root, 'docs/nested'), { recursive: true });
      writeFileSync(
        resolve(root, 'README.md'),
        '[example](examples/lxd.ts)\n```ts\nexport {};\n```\n',
      );
      writeFileSync(
        resolve(root, 'docs/nested/page.md'),
        '> ~~~ts\n> const x: number = "wrong";\n> ~~~\n',
      );
      const result = spawnSync(
        process.execPath,
        ['--experimental-strip-types', 'tools/docs-samples.ts', root],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('examples/lxd.ts');
      expect(result.stderr).toContain('page.md:2');
      writeFileSync(resolve(root, 'README.md'), '```\nconst value: number = "wrong";\n```\n');
      const unclassified = spawnSync(
        process.execPath,
        ['--experimental-strip-types', 'tools/docs-samples.ts', root],
        { encoding: 'utf8' },
      );
      expect(unclassified.status).toBe(1);
      expect(unclassified.stderr).toContain('README.md:1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
