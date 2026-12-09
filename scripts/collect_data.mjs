import fs from 'node:fs';
import path from 'node:path';
import { ApiPromise, WsProvider } from '@polkadot/api';

const OUT_FILE = path.resolve('G:/xpow/flop-network-map/data/validators.json');
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const PRIVATE_IP_RE = /^(10\.|127\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|169\.254\.)/;
const PLACEHOLDER_IPS = new Set(['1.2.3.4', '8.8.8.8', '1.1.1.1', '255.255.255.255']);

function parseField(body, headingRegex) {
  if (!body) return '';
  const m = body.match(new RegExp(`###\\s*${headingRegex}\\s*\\r?\\n+([\\s\\S]*?)(?=\\r?\\n###\\s|$)`, 'i'));
  return m ? m[1].trim() : '';
}

function extractPublicIps(text) {
  if (!text) return [];
  const matches = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || [];
  const valid = [];
  for (const ip of matches) {
    const parts = ip.split('.').map(Number);
    if (parts.some((p) => p > 255)) continue;
    if (PRIVATE_IP_RE.test(ip) || PLACEHOLDER_IPS.has(ip)) continue;
    if (!valid.includes(ip)) valid.push(ip);
  }
  return valid;
}

function extractSs58(text) {
  if (!text) return null;
  const m = text.match(/\b5[1-9A-HJ-NP-Za-km-z]{47}\b/);
  return m ? m[0] : null;
}

function normalizeProvider(rawText, isp) {
  const s = `${rawText || ''} ${isp || ''}`.toLowerCase();
  if (s.includes('hetzner')) return 'Hetzner';
  if (s.includes('ovh')) return 'OVHcloud';
  if (s.includes('contabo')) return 'Contabo';
  if (s.includes('digitalocean')) return 'DigitalOcean';
  if (s.includes('amazon') || s.includes('aws')) return 'AWS';
  if (s.includes('google') || s.includes('gcp')) return 'Google Cloud';
  if (s.includes('vultr')) return 'Vultr';
  if (s.includes('linode') || s.includes('akamai')) return 'Akamai/Linode';
  if (s.includes('netcup')) return 'Netcup';
  if (s.includes('scaleway')) return 'Scaleway';
  if (s.includes('cherry')) return 'Cherry Servers';
  if (s.includes('leaseweb')) return 'Leaseweb';
  if (s.includes('ionos')) return 'IONOS';
  if (s.includes('turknet') || s.includes('turksat') || s.includes('turkcell') || s.includes('superonline') || s.includes('ttnet') || s.includes('turk telekom')) return 'Turkey ISP (Local)';
  if (isp) return isp.split(/[,\s]+/).slice(0, 2).join(' ');
  return 'Other / Unspecified';
}

async function fetchAllOperatorIssues() {
  const issues = [];
  for (let page = 1; page <= 15; page++) {
    const url = `https://api.github.com/repos/flop-labs/network/issues?labels=intake:operator&state=all&per_page=100&page=${page}`;
    const res = await fetch(url, {
      headers: { 'user-agent': 'flop-network-map', accept: 'application/vnd.github+json' },
    });
    if (!res.ok) {
      console.warn(`GitHub page ${page} HTTP ${res.status}`);
      break;
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    issues.push(...batch);
    console.log(`Fetched GitHub issues page ${page}: ${batch.length} (total ${issues.length})`);
    if (batch.length < 100) break;
  }
  return issues;
}

async function fetchFlopscanValidators() {
  const map = new Map();
  let offset = 0;
  const limit = 100;
  for (let p = 0; p < 10; p++) {
    const res = await fetch(`https://testnet.flopscan.io/api/validators?limit=${limit}&offset=${offset}`);
    if (!res.ok) break;
    const json = await res.json();
    const list = json.data || [];
    for (const v of list) map.set(v.address, v);
    if (list.length < limit) break;
    offset += limit;
  }
  return map;
}

async function geoLookupBatch(ips) {
  const result = new Map();
  for (let i = 0; i < ips.length; i += 95) {
    const chunk = ips.slice(i, i + 95);
    const res = await fetch('http://ip-api.com/batch?fields=status,query,country,countryCode,regionName,city,lat,lon,isp,org,as', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) {
      console.warn(`ip-api HTTP ${res.status}`);
      continue;
    }
    const rows = await res.json();
    for (const r of rows) {
      if (r.status === 'success') result.set(r.query, r);
    }
    if (i + 95 < ips.length) await new Promise((r) => setTimeout(r, 1500));
  }
  return result;
}

async function main() {
  console.log('1/4 Fetching GitHub operator issues...');
  const issues = await fetchAllOperatorIssues();

  console.log('2/4 Fetching Flopscan validators...');
  const flopscanMap = await fetchFlopscanValidators();
  console.log(`Flopscan validators loaded: ${flopscanMap.size}`);

  console.log('3/4 Fetching on-chain session.validators & identities...');
  const api = await ApiPromise.create({
    provider: new WsProvider('wss://testnet.flop.network', 5000),
    noInitWarn: true,
  });
  const activeVals = (await api.query.session.validators()).map((v) => v.toString());
  const activeSet = new Set(activeVals);

  // Query identities for all active validators
  const idEntries = await api.query.identity.identityOf.multi(activeVals);
  const identityMap = new Map();
  activeVals.forEach((addr, i) => {
    if (idEntries[i]?.isSome) {
      const h = idEntries[i].unwrap().toHuman();
      const disp = h?.info?.display?.Raw || null;
      if (disp) identityMap.set(addr, disp);
    }
  });
  await api.disconnect();
  console.log(`On-chain active validators: ${activeVals.length}, with identity: ${identityMap.size}`);

  // Parse issues
  const records = [];
  const allIps = new Set();

  for (const iss of issues) {
    const labels = (iss.labels || []).map((l) => l.name);
    if (!labels.includes('role:validator')) continue;
    const body = iss.body || '';
    const teamId = parseField(body, 'Team ID') || iss.user?.login || `issue-${iss.number}`;
    const providerRegion = parseField(body, 'Provider / region') || parseField(body, 'Planned capacity and host');
    const stage = parseField(body, 'Preparation stage');
    const ips = extractPublicIps(body);
    const primaryIp = ips[0] || null;
    if (primaryIp) allIps.add(primaryIp);

    const address = extractSs58(body);
    const fsInfo = address ? flopscanMap.get(address) : null;
    const isActive = address ? activeSet.has(address) || Boolean(fsInfo?.isActive) : false;

    records.push({
      issueNumber: iss.number,
      issueUrl: iss.html_url,
      githubUser: iss.user?.login || null,
      teamId: teamId.split(/\r?\n/)[0].slice(0, 60),
      displayName: (address && identityMap.get(address)) || null,
      address,
      isActive,
      rank: fsInfo?.rank ?? null,
      stakeFlop: fsInfo ? Math.round(Number(fsInfo.sponsoredStake || fsInfo.stake || 0) / 1e18) : 0,
      stage: stage.split(/\r?\n/)[0].slice(0, 80),
      providerRegion: providerRegion.replace(/\s+/g, ' ').slice(0, 160),
      ip: primaryIp,
      issueState: iss.state,
      createdAt: iss.created_at,
    });
  }

  console.log(`4/4 Geo-locating ${allIps.size} unique public IPs...`);
  const geoMap = await geoLookupBatch([...allIps]);

  for (const r of records) {
    const geo = r.ip ? geoMap.get(r.ip) : null;
    r.country = geo?.country === 'Türkiye' ? 'Turkey' : (geo?.country || null);
    r.countryCode = geo?.countryCode || null;
    r.city = geo?.city || null;
    // Round to 1 decimal (~11 km city-level) for operator privacy
    r.lat = geo?.lat != null ? Math.round(geo.lat * 10) / 10 : null;
    r.lon = geo?.lon != null ? Math.round(geo.lon * 10) / 10 : null;
    r.isp = geo?.isp || geo?.org || null;
    r.provider = normalizeProvider(r.providerRegion, r.isp);
  }

  const countryCounts = {};
  const providerCounts = {};
  for (const r of records) {
    if (r.country) countryCounts[r.country] = (countryCounts[r.country] || 0) + 1;
    providerCounts[r.provider] = (providerCounts[r.provider] || 0) + 1;
  }

  const out = {
    generatedAt: new Date().toISOString(),
    network: 'FLOP Testnet',
    activeValidatorsOnChain: activeVals.length,
    trackedValidatorApplications: records.length,
    geolocatedCount: records.filter((r) => r.lat !== null).length,
    activeMatchedCount: records.filter((r) => r.isActive).length,
    countryCounts,
    providerCounts,
    records,
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
  console.log(`Saved ${OUT_FILE}:`, {
    activeValidatorsOnChain: out.activeValidatorsOnChain,
    trackedValidatorApplications: out.trackedValidatorApplications,
    geolocatedCount: out.geolocatedCount,
    activeMatchedCount: out.activeMatchedCount,
    topCountries: Object.entries(countryCounts).sort((a, b) => b[1] - a[1]).slice(0, 8),
    topProviders: Object.entries(providerCounts).sort((a, b) => b[1] - a[1]).slice(0, 8),
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
