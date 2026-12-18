/** Decide whether LXD's HTTPS transport would select an environment proxy. */
import { BlockList, isIP } from 'node:net';

/** Follow LXD's proxy bypass rules; uncertain entries conservatively retain the proxy. */
export function lxdUsesHttpsProxy(address: string, proxy: string, noProxy: string): boolean {
  if (!proxy) return false;
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || (isIP(host) === 4 && /^127\./.test(host)))
    return false;
  if (noProxy === '*') return false;
  const family = isIP(host);
  for (const entry of noProxy.split(',')) {
    let rule = entry.trim().toLowerCase();
    if (!rule) continue;
    const cidr = /^(.+)\/(\d+)$/.exec(rule);
    if (cidr && family) {
      const network = cidr[1] ?? '';
      const bits = Number(cidr[2]);
      if (isIP(network) === family && bits <= (family === 4 ? 32 : 128)) {
        const block = new BlockList();
        block.addSubnet(network, bits, family === 4 ? 'ipv4' : 'ipv6');
        if (block.check(host, family === 4 ? 'ipv4' : 'ipv6')) return false;
      }
      continue;
    }
    if (!rule.includes(']') && rule.indexOf(':') === rule.lastIndexOf(':'))
      rule = rule.replace(/:\d+$/, '');
    if (
      host === rule ||
      (rule.startsWith('.') && (host === rule.slice(1) || host.endsWith(rule))) ||
      (!rule.startsWith('.') && host.endsWith(`.${rule}`))
    )
      return false;
  }
  return true;
}
