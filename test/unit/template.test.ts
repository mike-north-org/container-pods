/** Template parsing describes every supported workspace effect.
 * @see https://containers.dev/implementors/json_reference/
 */
import { describe, expect, it } from 'vitest';
import { parseTemplate } from '../../src/template.js';

describe('parseTemplate', () => {
  it('accepts JSONC, lifecycle commands, bind mounts, and parsed settings', () => {
    const result = parseTemplate(`{
      // Image references are interpreted by LXD.
      "image": "images:alpine/3.20",
      "containerEnv": { "EXAMPLE": "a=b" },
      "mounts": [{ "type": "bind", "source": "/srv/data", "target": "/data", "readonly": true, }],
      "onCreateCommand": "echo ready",
      "postCreateCommand": ["echo", "created"],
      "postStartCommand": { "one": "echo one", "two": ["echo", "two"] },
      "customizations": {
        "container-pods": { "settings": { "memoryMax": { "action": "set", "value": 4096 } } },
        "another-consumer": { "anything": true },
      },
      "name": "Example",
    }`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.image).toBe('images:alpine/3.20');
    expect(result.value.ignoredKeys).toEqual(['customizations', 'name']);
    expect(result.value.mounts).toEqual([{ source: '/srv/data', target: '/data', readonly: true }]);
    expect(result.value.settings?.memoryMax).toEqual({ action: 'set', value: 4096 });
  });

  it.each(['build', 'dockerFile', 'dockerComposeFile', 'features', 'service', 'runServices'])(
    'rejects unsupported workspace key %s',
    (key) => {
      const result = parseTemplate(JSON.stringify({ image: 'images:alpine', [key]: {} }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(key);
    },
  );

  it.each([
    '{}',
    '{"image": 1}',
    '{"image":"x", "containerEnv":{"A":3}}',
    '{"image":"x", "containerEnv":{"BAD=NAME":"value"}}',
    '{"image":"x", "mounts":[{"type":"bind", "source":"/a\\n", "target":"/b"}]}',
    '{"image":"x", "image":"y"}',
    '{"image":"x", "mounts":[{"type":"bind", "source":"/a", "target":"/b", "extra":true}]}',
    '{"image":"x", "mounts":[{"source":"/a"}]}',
    '{"image":"x", "onCreateCommand": "echo \\u0000"}',
    '{"image":"x", "postCreateCommand": {"a": [3]}}',
    '{"image":"x", "customizations":{"container-pods":{"settings":{"unknown":{}}}}}',
    '{"image":"x", "customizations":{"container-pods":{"extra":true}}}',
    '{"image":"x",',
  ])('rejects malformed input %s', (json) => {
    expect(parseTemplate(json).ok).toBe(false);
  });
});
