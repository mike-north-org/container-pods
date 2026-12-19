/** Documentation TypeScript fences are complete programs checked against the public package. */
import { describe, expect, it } from 'vitest';
import { checkSamples, extractTypeScript } from '../../tools/docs-samples.js';

describe('documentation sample extraction', () => {
  it('extracts each TypeScript fence without including other languages', () => {
    expect(
      extractTypeScript(
        'text\n```ts\nconst x: number = 1;\n```\n```sh\necho hi\n```\n```typescript\nexport {};\n```\n',
      ),
    ).toEqual(['const x: number = 1;\n', 'export {};\n']);
  });

  it('rejects an unclosed TypeScript fence', () => {
    expect(() => extractTypeScript('```ts\nconst x = 1;\n')).toThrow('Unclosed');
  });

  it('rejects a type error in an extracted sample', () => {
    expect(
      checkSamples(extractTypeScript('```ts\nconst value: number = "wrong";\n```\n')).length,
    ).toBeGreaterThan(0);
    expect(checkSamples(extractTypeScript('```ts\nconst value: number = 1;\n```\n'))).toHaveLength(
      0,
    );
  }, 30_000);
});
