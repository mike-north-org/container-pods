/** Edit the instance-local raw LXC CPU weight without changing other lines. */

/** Retain liblxc line separators so unrelated configuration is byte-preserved. */
export function splitLxcLines(raw: string): string[] {
  return raw.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

/** Replace every weight assignment with one assignment, or remove them on clear. */
export function mergeCpuWeight(raw: string, weight: number | undefined): string {
  const lines = splitLxcLines(raw);
  const lastReset = lines.findLastIndex((line) =>
    /^[ \t]*lxc\.cgroup2[ \t]*=[ \t]*(?:""|'')?[ \t]*(?:\r\n|\r|\n)?$/.test(line),
  );
  let replaced = false;
  const output: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (/^[ \t]*lxc\.cgroup2\.cpu\.weight[ \t]*=/.test(line)) {
      if (!replaced && weight !== undefined && index > lastReset) {
        const ending = line.endsWith('\r\n')
          ? '\r\n'
          : line.endsWith('\n')
            ? '\n'
            : line.endsWith('\r')
              ? '\r'
              : '';
        output.push(`lxc.cgroup2.cpu.weight = ${String(weight)}${ending}`);
        replaced = true;
      }
    } else output.push(line);
  }
  let result = output.join('');
  if (!replaced && weight !== undefined) {
    if (result && !result.endsWith('\n') && !result.endsWith('\r')) result += '\n';
    result += `lxc.cgroup2.cpu.weight = ${String(weight)}`;
  }
  return result;
}
