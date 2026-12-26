/** Generate deterministic property-test cases and structural mutations of JSON payloads. */

/** A reproducible source of choices for one property. */
export interface SeededRandom {
  /** Return an integer from zero up to, but excluding, the limit. */
  int(limit: number): number;
  /** Return one of the supplied items. */
  pick<T>(items: readonly T[]): T;
}

/** Create a mulberry32 generator, so a seed identifies the same choices on every host. */
export function seededRandom(seed: number): SeededRandom {
  let state = seed >>> 0;
  const int = (limit: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
  return {
    int,
    pick: (items) => {
      if (items.length === 0) throw new RangeError('Cannot pick from an empty list');
      return items[int(items.length)] as (typeof items)[number];
    },
  };
}

/** Check a property for every case, naming the failing case before the original failure. */
export async function forEachCase<T>(
  cases: Iterable<T>,
  check: (input: T) => void | Promise<void>,
): Promise<void> {
  let index = 0;
  for (const input of cases) {
    try {
      await check(input);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`case ${String(index)}: ${JSON.stringify(input)}\n${detail}`, { cause });
    }
    index++;
  }
  if (index === 0) throw new Error('The property was given no cases');
}

/** Generate cases from consecutive seeds. Include the seed in a case to reproduce it alone. */
export function* seededCases<T>(
  count: number,
  generate: (random: SeededRandom) => T,
): Generator<{ readonly seed: number; readonly input: T }> {
  for (let seed = 1; seed <= count; seed++) yield { seed, input: generate(seededRandom(seed)) };
}

/** A payload with one node deleted or replaced by a value of another JSON type. */
export interface Mutation {
  readonly path: readonly string[];
  readonly change: string;
  readonly payload: unknown;
}

function jsonType(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

/** Yield every single-node deletion and change of type below the root. */
export function* structuralMutations(payload: unknown): Generator<Mutation> {
  const replacements: readonly unknown[] = [null, true, 7, -7.5, 'mutated', [], ['mutated'], {}];
  function* visit(node: unknown, path: readonly string[]): Generator<Mutation> {
    if (typeof node !== 'object' || node === null) return;
    for (const [key, child] of Object.entries(node)) {
      const childPath = [...path, key];
      const mutate = (change: string, apply: (parent: object) => void): Mutation => {
        const copy = structuredClone(payload);
        let parent = copy as Record<string, unknown>;
        for (const step of path) parent = parent[step] as Record<string, unknown>;
        apply(parent);
        return { path: childPath, change, payload: copy };
      };
      yield mutate('delete', (parent) => {
        if (Array.isArray(parent)) parent.splice(Number(key), 1);
        else Reflect.deleteProperty(parent, key);
      });
      for (const replacement of replacements) {
        if (jsonType(replacement) === jsonType(child)) continue;
        yield mutate(JSON.stringify(replacement), (parent) => {
          Reflect.set(parent, key, structuredClone(replacement));
        });
      }
      yield* visit(child, childPath);
    }
  }
  yield* visit(payload, []);
}

/** Whether every reported value also occurs in the reference, allowing only omissions. */
export function reportsOnly(actual: unknown, reference: unknown): boolean {
  if (typeof actual !== 'object' || actual === null) return Object.is(actual, reference);
  if (typeof reference !== 'object' || reference === null) return false;
  if (Array.isArray(actual))
    return (
      Array.isArray(reference) &&
      actual.every((item) => reference.some((expected) => reportsOnly(item, expected)))
    );
  return Object.entries(actual).every(
    ([key, value]) =>
      Object.hasOwn(reference, key) &&
      reportsOnly(value, (reference as Record<string, unknown>)[key]),
  );
}
