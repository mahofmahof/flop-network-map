import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { decodeAddress } from '@polkadot/util-crypto';

const OUT_FILE = path.resolve(process.cwd(), 'data/validators.json');
const HISTORY_FILE = path.join(path.dirname(OUT_FILE), 'history.json');
const RPC_URL = process.env.FLOP_RPC_URL || 'wss://testnet.flop.network';
const HISTORY_LIMIT = 48;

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
  return (text.match(/\b[1-9A-HJ-NP-Za-km-z]{47,49}\b/g) || []).find((address) => {
    try { return decodeAddress(address).length === 32; } catch { return false; }
  }) ?? null;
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


const accountKey = (address) => address ? Buffer.from(decodeAddress(address)).toString('hex') : null;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function attempt(label, task, fallback = null) {
  try {
    return await task();
  } catch (error) {
    console.warn(`${label}: ${error.message}`);
    return fallback;
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return { body: await response.json(), link: response.headers.get('link') };
}

async function fetchAllOperatorIssues() {
  const issues = [];
  let url = 'https://api.github.com/repos/flop-labs/network/issues?labels=intake:operator&state=all&per_page=100';
  const headers = { 'user-agent': 'flop-network-map', accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  for (let page = 0; url && page < 30; page++) {
    const { body, link } = await fetchJson(url, { headers }).catch((error) => {
      if (!headers.authorization || ![401, 403].includes(error.status)) throw error;
      delete headers.authorization; // A repo-scoped Actions token may be denied by the upstream repo.
      return fetchJson(url, { headers });
    });
    if (!Array.isArray(body)) throw new Error('Unexpected issue list');
    issues.push(...body);
    url = link?.match(/<([^>]+)>; rel="next"/)?.[1];
    if (url && new URL(url).origin !== 'https://api.github.com') throw new Error('Unexpected pagination host');
  }
  if (url) throw new Error('Incomplete issue list');
  return issues;
}

async function fetchFlopscanValidators() {
  const validators = new Map();
  const limit = 100;
  for (let offset = 0; offset < 10000; offset += limit) {
    const { body } = await fetchJson(`https://testnet.flopscan.io/api/validators?limit=${limit}&offset=${offset}`);
    if (!Array.isArray(body.data)) throw new Error('Unexpected validator list');
    for (const v of body.data) if (v.address) validators.set(accountKey(v.address), v);
    if (body.pagination?.hasMore === false || body.data.length < limit) return validators;
  }
  throw new Error('Incomplete validator list');
}

async function geoLookupBatch(ips) {
  const result = new Map();
  for (let i = 0; i < ips.length; i += 95) {
    const rows = await attempt('ip-api', async () => {
      const { body } = await fetchJson('http://ip-api.com/batch?fields=status,query,country,countryCode,regionName,city,lat,lon,isp,org,as', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ips.slice(i, i + 95)),
      });
      if (!Array.isArray(body)) throw new Error('Unexpected geo response');
      return body;
    });
    if (!rows) break;
    for (const r of rows) if (r.status === 'success') result.set(r.query, r);
    if (i + 95 < ips.length) await delay(1500);
  }
  return result;
}

async function within(task, ms) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const rpc = (label, task, ms = 5500) => attempt(label, () => within(Promise.resolve().then(task), ms));

async function recentBlocks(api, head) {
  const best = head.number.toNumber();
  // Bound the ticker by the observed best block, even if the chain advances mid-query.
  return (await Promise.all(Array.from({ length: Math.min(8, best + 1) }, (_, i) => rpc(`Block ${best - i}`, async () => {
    const blockNumber = best - i;
    const hash = i ? await api.rpc.chain.getBlockHash(blockNumber) : head.hash;
    const [signed, authored] = await Promise.all([
      rpc('Block body', () => api.rpc.chain.getBlock(hash), 3500),
      rpc('Block author', () => api.derive.chain.getHeader(hash), 3500),
    ]);
    const extrinsic = signed?.block.extrinsics.find(({ method }) => method.section === 'timestamp' && method.method === 'set');
    return { blockNumber, author: authored?.author?.toString() ?? null,
      timestamp: extrinsic ? new Date(Number(extrinsic.method.args[0].toString())).toISOString() : null };
  }, 9000)))).filter(Boolean);
}

async function collectChain() {
  let provider;
  try {
    // Use the Node WebSocket transport in the isolated worker.
    delete globalThis.WebSocket;
    const { ApiPromise, WsProvider } = await import('@polkadot/api');
    provider = new WsProvider(RPC_URL, 0, undefined, 4500);
    const api = await rpc('RPC connection', async () => {
      const ready = ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
      // Handle a fast socket failure even before connect() returns.
      ready.catch(() => {});
      await provider.connect();
      return ready;
    }, 10000);
    if (!api) return null;
    const [head, finalized, version, validators, sessionIndex, activeEra] = await Promise.all([
      rpc('Best head', () => api.rpc.chain.getHeader()),
      rpc('Finalized head', async () => api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())),
      rpc('Runtime version', () => api.rpc.state.getRuntimeVersion()),
      rpc('Session validators', () => api.query.session?.validators()),
      rpc('Session index', async () => (await api.query.session?.currentIndex())?.toNumber()),
      rpc('Active era', async () => {
        const era = await api.query.staking?.activeEra();
        return era?.isSome ? era.unwrap().index.toNumber() : null;
      }),
    ]);
    const active = validators == null ? null : new Map(validators.map((v) => [accountKey(v.toString()), v.toString()]));
    const identities = new Map();
    const lookupIdentities = async () => {
      if (!active?.size || !api.query.identity?.identityOf) return;
      const entries = [...active];
      const values = await rpc('Validator identities', () => api.query.identity.identityOf.multi(entries.map(([, address]) => address)));
      entries.forEach(([key], i) => {
        const value = values?.[i];
        const info = value?.isSome ? value.unwrap().toHuman()?.info : null;
        if (info?.display?.Raw) identities.set(key, info.display.Raw);
      });
    };
    const [blocks] = await Promise.all([head ? recentBlocks(api, head) : [], lookupIdentities()]);
    const timed = blocks.filter((b) => b.timestamp);
    const first = timed.at(-1), last = timed[0];
    const bestBlock = head?.number.toNumber() ?? null;
    const finalizedBlock = finalized?.number.toNumber() ?? null;
    return { active, identities, heartbeat: {
      observedAt: new Date().toISOString(), bestBlock, finalizedBlock,
      finalityLag: bestBlock != null && finalizedBlock != null ? Math.max(0, bestBlock - finalizedBlock) : null,
      specName: version?.specName.toString() ?? null, specVersion: version?.specVersion.toNumber() ?? null,
      sessionIndex: sessionIndex ?? null, activeEra: activeEra ?? null, recentBlocks: blocks,
      avgBlockTimeSec: timed.length > 1 ? Math.round((Date.parse(last.timestamp) - Date.parse(first.timestamp)) / (last.blockNumber - first.blockNumber) / 10) / 100 : null,
    } };
  } finally {
    if (provider) await attempt('RPC disconnect', () => within(provider.disconnect(), 1500));
  }
}

// Terminate the worker even if a socket handshake or library timer survives disconnect().
async function collectChainBounded() {
  const worker = new Worker(new URL(import.meta.url));
  try {
    return await within(new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`RPC worker exited (${code})`)));
    }), 28000);
  } finally {
    await worker.terminate();
  }
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temp, file);
}

function parseIssues(issues) {
  return issues.filter((issue) => issue.labels?.some((label) => label.name === 'role:validator') && !issue.pull_request).map((issue) => {
    const body = issue.body || '';
    const registration = parseField(body, 'Existing registration or introduction');
    const host = parseField(body, 'Provider / region') || parseField(body, 'Planned capacity and host');
    return {
      issueNumber: issue.number, issueUrl: issue.html_url, githubUser: issue.user?.login ?? null,
      teamId: (parseField(body, 'Team ID') || issue.user?.login || `issue-${issue.number}`).split(/\r?\n/)[0].slice(0, 60),
      address: extractSs58(registration) || extractSs58(body),
      stage: parseField(body, 'Preparation stage').split(/\r?\n/)[0].slice(0, 80),
      providerRegion: host.replace(/\s+/g, ' ').slice(0, 160),
      ip: extractPublicIps(body)[0] ?? null, issueState: issue.state, createdAt: issue.created_at,
    };
  });
}

function applyGeo(record, geo, previous) {
  const current = geo.get(record.ip);
  const cached = previous.get(record.ip);
  return {
    ...record, country: current ? (current.country === 'Türkiye' ? 'Turkey' : current.country) : cached?.country ?? null,
    countryCode: current?.countryCode || cached?.countryCode || null, city: current?.city || cached?.city || null,
    // Round the location to city level; the input IP is kept in the application cache.
    lat: Number.isFinite(current?.lat) ? Math.round(current.lat * 10) / 10 : cached?.lat ?? null,
    lon: Number.isFinite(current?.lon) ? Math.round(current.lon * 10) / 10 : cached?.lon ?? null,
    isp: current?.isp || current?.org || cached?.isp || null,
    asn: current?.as?.match(/^AS\d+\b/i)?.[0]?.toUpperCase() || cached?.asn || null,
  };
}

function percent(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function amount(value) {
  return /^\d+$/.test(String(value)) ? BigInt(value) : null;
}

function validatorStats(source, active, hasAddress) {
  const knownStatus = source?.status != null || typeof source?.isActive === 'boolean';
  const status = String(source?.status ?? '').toLowerCase();
  const slashed = amount(source?.totalSlashed) > 0n || /slash/.test(status);
  const jailed = source?.jailed === true || /jail/.test(status);
  const isActive = active ?? (source?.isActive ?? (knownStatus ? status === 'active' : null));
  const statusCode = jailed || slashed ? 0 : isActive === true ? 1 : isActive === false ? 2 : null;
  const measurement = source?.uptimeMeasurement;
  const good = count(measurement?.successfulSamples), eligible = count(measurement?.eligibleSamples);
  const produced = count(source?.blocksProduced), missed = count(source?.blocksMissed);
  const uptimePct = (measurement?.status === 'unavailable' ? null : percent(source?.uptime))
    ?? (eligible > 0 && good != null && good <= eligible ? good / eligible * 100 : null)
    ?? (produced != null && missed != null && produced + missed > 0 ? produced / (produced + missed) * 100 : null);
  const healthGrade = statusCode === 0 ? 'Risk' : uptimePct == null ? null
    : uptimePct < 85 ? 'Risk' : statusCode !== 1 || uptimePct < 95 ? 'C'
      : uptimePct < 98 ? 'B' : uptimePct < 99.9 ? 'A' : 'A+';
  const parts = [source?.selfStake, source?.sponsoredStake, source?.delegatedStake].map(amount);
  const combined = parts.some((part) => part !== null) ? parts.reduce((a, b) => a + (b ?? 0n), 0n) : null;
  const reported = amount(source?.stake);
  const total = combined === null ? reported : reported > combined ? reported : combined;
  return {
    isActive, statusCode, status: statusCode === 0 ? (jailed ? 'Jailed' : 'Slashed')
      : statusCode === 1 ? 'Active' : statusCode === 2 ? 'Waiting' : hasAddress ? 'Unknown' : 'Intake',
    rank: count(source?.rank), uptimePct, healthGrade, blocksProduced: produced, blocksMissed: missed,
    uptimeMeasurement: measurement ?? null, rewards24h: amount(source?.rewards24h)?.toString() ?? null,
    selfStake: parts[0]?.toString() ?? null, sponsoredStake: parts[1]?.toString() ?? null,
    delegatedStake: parts[2]?.toString() ?? null, totalStake: total?.toString() ?? null,
    commission: percent(source?.commission), jailed: source == null ? null : jailed,
    totalSlashed: amount(source?.totalSlashed)?.toString() ?? null,
  };
}

function groupsFor(records, field, population = records.length) {
  const counts = new Map();
  for (const r of records) if (r[field]) counts.set(r[field], (counts.get(r[field]) ?? 0) + 1);
  const groups = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  function threshold(pct) {
    let sum = 0;
    const i = groups.findIndex(([, n]) => (sum += n) * 100 > pct * population);
    return i < 0 ? null : i + 1;
  }
  return { population, known: records.filter((r) => r[field]).length, over33: threshold(33), over50: threshold(50),
    top: groups.slice(0, 10).map(([name, count]) => ({ name, count, sharePct: count / population * 100 })) };
}

async function main() {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const previous = readJson(OUT_FILE, { records: [] });
  const oldHistory = readJson(HISTORY_FILE, { validators: {} });
  const [issues, flopscan, chain] = await Promise.all([
    attempt('GitHub issues', fetchAllOperatorIssues),
    attempt('Flopscan validators', fetchFlopscanValidators),
    attempt('Substrate RPC', collectChainBounded),
  ]);
  const observedAt = new Date().toISOString();
  const oldApplications = previous.applications ?? previous.records.filter((r) => r.issueNumber);
  const cachedGeo = new Map(oldApplications.filter((r) => r.ip && r.lat != null).map((r) => [r.ip, r]));
  const parsed = issues ? parseIssues(issues) : oldApplications;
  const locations = await geoLookupBatch([...new Set(parsed.map((r) => r.ip).filter(Boolean))]);
  const applications = parsed.map((r) => applyGeo(r, locations, cachedGeo));
  const primaryApplications = new Map();
  for (const r of applications) {
    const key = accountKey(r.address);
    if (!key) continue;
    const old = primaryApplications.get(key);
    if (!old || (old.lat == null && r.lat != null)) primaryApplications.set(key, r);
  }
  const oldByKey = new Map(previous.records.filter((r) => r.address).map((r) => [accountKey(r.address), r]));
  const keys = new Set([...flopscan?.keys() ?? [], ...chain?.active?.keys() ?? [], ...primaryApplications.keys()]);
  if (!flopscan || !chain?.active) for (const key of oldByKey.keys()) keys.add(key);
  const generatedAt = new Date().toISOString();
  const history = { version: 1, generatedAt, limit: HISTORY_LIMIT, validators: oldHistory.validators ?? {} };
  const records = [];

  function addRecord(address, application, stats, identity, observed, metricsAt) {
    const { ip, ...publicApplication } = application ?? {};
    const provider = normalizeProvider(publicApplication.providerRegion, publicApplication.isp);
    const record = { ...publicApplication, address, displayName: identity ?? null,
      provider: provider === 'Other / Unspecified' ? null : provider, ...stats, metricsAt };
    if (address && observed && stats.statusCode != null) {
      history.validators[address] = [...(history.validators[address] || []), { timestamp: observedAt, status: stats.statusCode }].slice(-HISTORY_LIMIT);
    }
    records.push(record);
  }

  const cachedFields = Object.keys(validatorStats(null, null, true));
  for (const key of keys) {
    const source = flopscan?.get(key), old = oldByKey.get(key);
    const application = primaryApplications.get(key);
    const address = source?.address ?? chain?.active?.get(key) ?? application?.address ?? old?.address;
    const active = chain?.active ? chain.active.has(key) : null;
    // Keep stale metrics during an API outage, but never record stale statuses as a new observation.
    const stats = !flopscan && old?.metricsAt ? {
      ...Object.fromEntries(cachedFields.map((field) => [field, old[field]])),
      ...(active == null ? {} : { isActive: active, ...(old.statusCode === 0 ? {} : { statusCode: active ? 1 : 2, status: active ? 'Active' : 'Waiting' }) }),
    } : validatorStats(source, !source && old?.statusCode == null && active === false ? null : active, true);
    // Use fresh observed status for history, not old slashing metadata. An intake-only address is not proof of a validator.
    const observed = source != null || active === true || (active === false && old?.statusCode != null && stats.statusCode !== 0);
    if (old?.address && old.address !== address && history.validators[old.address]) {
      history.validators[address] ??= history.validators[old.address];
      delete history.validators[old.address];
    }
    addRecord(address, application, stats, chain?.identities.get(key) ?? old?.displayName,
      observed && (source != null || stats.statusCode !== 0), source ? observedAt : !flopscan ? old?.metricsAt ?? null : null);
  }
  for (const application of applications) if (!application.address) {
    addRecord(null, application, validatorStats(null, null, false), null, false, null);
  }

  const activeRecords = records.filter((r) => r.isActive === true);
  const registered = records.filter((r) => r.address && r.statusCode != null);
  const activeCount = chain?.active?.size ?? (flopscan ? activeRecords.length : null);
  const population = chain?.active ? activeRecords : flopscan ? activeRecords : [];
  const heartbeat = chain?.heartbeat ?? (previous.meta?.heartbeat ? { ...previous.meta.heartbeat, stale: true } : null);
  const out = {
    generatedAt, network: 'FLOP Testnet', activeValidatorsOnChain: chain?.active?.size ?? null,
    trackedValidatorApplications: applications.length, activeMatchedCount: activeRecords.filter((r) => r.issueNumber).length,
    geolocatedCount: records.filter((r) => r.lat != null && r.lon != null).length,
    meta: {
      sources: { rpc: Boolean(chain?.active), flopscan: Boolean(flopscan), github: Boolean(issues) },
      activeCount, totalValidators: flopscan ? registered.length : null,
      jailedOrSlashed: flopscan ? registered.filter((r) => r.statusCode === 0).length : null,
      tokenDecimals: 18, heartbeat,
      decentralization: {
        basis: chain?.active ? 'On-chain session validators' : flopscan ? 'Flopscan active validators' : 'Active roster unavailable',
        country: groupsFor(population, 'country'), provider: groupsFor(population, 'provider'), asn: groupsFor(population, 'asn'),
      },
    },
    applications, records,
  };
  writeJson(HISTORY_FILE, history);
  writeJson(OUT_FILE, out);
  console.log(`Saved ${records.length} records (${registered.length} validators with known status, ${applications.length} applications), ${Object.keys(history.validators).length} validator histories. Best: ${heartbeat?.bestBlock ?? 'unavailable'}.`);
}

if (isMainThread) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  parentPort.postMessage(await attempt('Substrate RPC', collectChain));
}
