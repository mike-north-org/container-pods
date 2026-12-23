/** Machine names whose Linux O_PATH flag uses the generic ABI value. */
export const genericAbiMachinePatterns: readonly string[] = Object.freeze([
  'x86_64',
  'i[3-6]86',
  'arm',
  'armv[4-8][a-z0-9]*',
  'aarch64',
  'aarch64_be',
  'riscv32',
  'riscv64',
  's390',
  's390x',
  'loongarch64',
]);
