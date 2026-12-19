/** Documentation snippets are isolated consumers of the package exports. */
import { describe, expect, it } from 'vitest';
import { checkSamples, extractTypeScript, lycheeResult } from '../../tools/docs-samples.js';

describe('documentation sample checks', () => {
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
  });

  it('rejects broken samples and accepts public imports only', () => {
    const samples = extractTypeScript(
      '```ts\nimport { createLocalExec } from "container-pods";\ncreateLocalExec();\n```\n```ts\nimport { supportsConditionalInstanceWrites } from "./src/lxd/version.js";\nsupportsConditionalInstanceWrites("5.21");\n```\n```tsx\nconst n: number = "wrong";\n```\n',
      'README.md',
    );
    expect(checkSamples(samples)).toHaveLength(2);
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
