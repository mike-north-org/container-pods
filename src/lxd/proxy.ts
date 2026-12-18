/** Decide whether LXD's HTTPS transport would select an environment proxy. */
import { BlockList, isIP } from 'node:net';

/** Follow LXD's proxy bypass rules; uncertain entries conservatively retain the proxy. */
export function lxdUsesHttpsProxy(address: string, proxy: string, noProxy: string): boolean {
  if (!proxy) return false;
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  // URL normalization can change the textual IPv6 host LXD compares to NO_PROXY.
  const rawV6 = /^https:\/\/\[([^\]]+)\]/i.exec(address)?.[1]?.toLowerCase();
  if (rawV6 !== undefined && rawV6 !== host) return true;
  if (host === 'localhost' || host === '::1' || (isIP(host) === 4 && /^127\./.test(host)))
    return false;
  if (noProxy === '*') return false;
  const family = isIP(host);
  // LXD compares the host from its authority with IPv6 brackets retained.
  const authorityHost = family === 6 ? `[${host}]` : host;
  for (const entry of noProxy.split(',')) {
    let rule = entry.trim().toLowerCase();
    if (!rule) continue;
    // LXD strips the last colon suffix whenever it follows the last bracket.
    if (rule.lastIndexOf(':') > rule.lastIndexOf(']')) rule = rule.slice(0, rule.lastIndexOf(':'));
    if (authorityHost === rule) return false;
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
    if (
      authorityHost === rule ||
      (rule.startsWith('.') && (host === rule.slice(1) || host.endsWith(rule))) ||
      (!rule.startsWith('.') && host.endsWith(`.${rule}`))
    )
      return false;
  }
  return true;
}
