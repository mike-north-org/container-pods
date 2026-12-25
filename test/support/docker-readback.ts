/** Contradict individual fields only after successful template publication. */
export const readbackFaults = {
  cgroup: "item['HostConfig']['CgroupnsMode']='host'",
  health: "item['Config']['Healthcheck']['Test']=['CMD','/fixture']",
  memory: "item['HostConfig']['MemorySwap']=0",
};

/** Keep line boundaries structural so Python receives a new statement. */
export function readbackChange(statement: string) {
  const anchor = '        verify_template(item,body,plan)';
  return (source: string) => source.replace(anchor, ['        ' + statement, anchor].join('\n'));
}
