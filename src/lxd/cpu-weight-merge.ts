/** Edit the instance-local raw LXC CPU weight without changing other lines. */

/** Replace every weight assignment with one assignment, or remove them on clear. */
export function mergeCpuWeight(raw: string, weight: number | undefined): string {
  const lines = raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let replaced = false;
  const output: string[] = [];
  for (const line of lines) {
    if (/^[ \t]*lxc\.cgroup2\.cpu\.weight[ \t]*=/.test(line)) {
      if (!replaced && weight !== undefined) {
        const ending = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '';
        output.push(`lxc.cgroup2.cpu.weight = ${String(weight)}${ending}`);
      }
      replaced = true;
    } else output.push(line);
  }
  let result = output.join('');
  if (!replaced && weight !== undefined) {
    if (result && !result.endsWith('\n')) result += '\n';
    result += `lxc.cgroup2.cpu.weight = ${String(weight)}`;
  }
  return result;
}
