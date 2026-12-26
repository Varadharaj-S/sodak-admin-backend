// PostgreSQL host identity verification helpers.
// inet_server_addr() returns an IP address, not a hostname.
// resolveHostToIPs() resolves the configured hostname to its IP set so the
// two can be compared correctly (e.g. "localhost" resolves to "127.0.0.1").
const dns = require('node:dns').promises;
const net = require('node:net');

/** Convert IPv4-mapped IPv6 (::ffff:x.x.x.x) to plain IPv4; lowercase everything else. */
function normalizeIP(ip) {
  if (!ip) return null;
  const m = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (m) return m[1];
  return ip.toLowerCase();
}

/**
 * Resolve a hostname or plain IP to the set of IP addresses it represents.
 * - Plain IPs are returned directly (no DNS lookup).
 * - 'localhost' always includes 127.0.0.1 and ::1.
 * - Docker service names and DNS-only names are resolved via dns.resolve4/resolve6.
 * - Throws if no IPs can be determined (never silently bypasses verification).
 * @returns {Promise<string[]>} non-empty array of normalized IP strings
 */
async function resolveHostToIPs(hostname) {
  if (net.isIPv4(hostname)) return [hostname];
  if (net.isIPv6(hostname)) return [normalizeIP(hostname)];

  const ips = new Set();

  // Hardcode well-known loopback addresses — DNS may not return both.
  if (hostname === 'localhost') {
    ips.add('127.0.0.1');
    ips.add('::1');
  }

  try {
    for (const ip of await dns.resolve4(hostname)) ips.add(ip);
  } catch { /* hostname may have no A record */ }

  try {
    for (const ip of await dns.resolve6(hostname)) ips.add(normalizeIP(ip));
  } catch { /* hostname may have no AAAA record */ }

  if (ips.size === 0) {
    throw new Error(
      `Cannot resolve host "${hostname}" to any IP address. ` +
      'Use an explicit IP, verify the hostname is resolvable, or check DNS.'
    );
  }
  return [...ips];
}

module.exports = { normalizeIP, resolveHostToIPs };
