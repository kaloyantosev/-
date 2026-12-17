/**
 * Persistent Affiliate & Contract Attribution Store
 * IRIS Pay Document Portal
 * 
 * Supports:
 * 1. Vercel KV / Upstash Redis (Cloud persistence across all serverless containers)
 * 2. Fallback to /tmp in Lambda environments
 * 3. Fallback to local data/affiliates.json in local development
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const LOCAL_DATA_DIR = path.join(ROOT_DIR, 'data');
const LOCAL_DATA_FILE = path.join(LOCAL_DATA_DIR, 'affiliates.json');
const TMP_DATA_FILE = path.join(os.tmpdir(), 'iris_affiliates.json');

const DEFAULT_AFFILIATES = [];
const DEFAULT_CONTRACTS = [];

let cachedStore = null;

// Cloud Database configuration (Vercel KV or Upstash Redis with any prefix)
export function getKvConfig() {
  // 1. Direct standard keys
  if (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) {
    return { url: process.env.KV_REST_API_URL.replace(/\/+$/, ''), token: process.env.KV_REST_API_TOKEN };
  }
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    return { url: process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, ''), token: process.env.UPSTASH_REDIS_REST_TOKEN };
  }

  // 2. Scan all process.env keys for any prefixed Upstash / KV variables (e.g. DATABASE_DOGOVORI_...)
  const envKeys = Object.keys(process.env);

  const urlKey = envKeys.find(k => 
    (k.includes('REST_API_URL') || k.includes('REDIS_REST_URL') || (k.includes('UPSTASH') && k.includes('URL'))) &&
    process.env[k] && String(process.env[k]).startsWith('http')
  );

  const tokenKey = envKeys.find(k => 
    (k.includes('REST_API_TOKEN') || k.includes('REDIS_REST_TOKEN') || (k.includes('UPSTASH') && k.includes('TOKEN'))) &&
    process.env[k] && String(process.env[k]).length > 10
  );

  if (urlKey && tokenKey) {
    return {
      url: String(process.env[urlKey]).replace(/\/+$/, ''),
      token: String(process.env[tokenKey])
    };
  }

  return null;
}

const KV_STORE_KEY = 'iris_affiliates_store_v1';
const KV_PARTNER_STATS_KEY = 'iris_partner_stats_v1';
const KV_SIG_REF_PREFIX = 'kvref:';
const KV_SIG_OFFLOAD_MIN_BYTES = 2048;
const sigBlobCache = new Map();

async function kvCommand(cmdArr, retries = 1) {
  const kv = getKvConfig();
  if (!kv) return { ok: false, unconfigured: true, result: null, error: 'KV not configured' };

  let lastErr = null;
  let lastStatus = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      await new Promise(r => setTimeout(r, 300 * attempt));
    }
    try {
      const res = await fetch(`${kv.url}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${kv.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(cmdArr)
      });
      lastStatus = res.status;
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        lastErr = `HTTP ${res.status}: ${errTxt.slice(0, 200)}`;
        if (res.status >= 500 || res.status === 429) continue;
        return { ok: false, status: res.status, result: null, error: lastErr };
      }
      const json = await res.json();
      return { ok: true, status: res.status, result: json ? json.result : null, error: null };
    } catch (err) {
      lastErr = err.message || 'Network error';
    }
  }
  return { ok: false, status: lastStatus, result: null, error: lastErr || 'KV request failed' };
}

async function offloadSingleSig(val) {
  if (!val || typeof val !== 'string') return val;
  if (val.startsWith(KV_SIG_REF_PREFIX)) return val;
  if (val.length < KV_SIG_OFFLOAD_MIN_BYTES) return val;
  const hash = crypto.createHash('sha256').update(val).digest('hex').slice(0, 20);
  const kvKey = `iris_sig:${hash}`;
  const setRes = await kvCommand(['SET', kvKey, val], 1);
  if (!setRes.ok) {
    throw new Error(`Неуспешен запис на подпис в облачната база (${setRes.error})`);
  }
  sigBlobCache.set(kvKey, val);
  return KV_SIG_REF_PREFIX + kvKey;
}

async function resolveSigRef(val) {
  if (!val || typeof val !== 'string' || !val.startsWith(KV_SIG_REF_PREFIX)) return val;
  const kvKey = val.slice(KV_SIG_REF_PREFIX.length);
  if (sigBlobCache.has(kvKey)) return sigBlobCache.get(kvKey);
  const getRes = await kvCommand(['GET', kvKey], 1);
  if (getRes.ok && typeof getRes.result === 'string') {
    sigBlobCache.set(kvKey, getRes.result);
    return getRes.result;
  }
  return null;
}

async function offloadSignaturesToKv(data) {
  if (!getKvConfig() || !data || typeof data !== 'object') return;
  if (data.providerSignatureBase64) {
    data.providerSignatureBase64 = await offloadSingleSig(data.providerSignatureBase64);
  }
  if (Array.isArray(data.pendingContracts)) {
    for (const pc of data.pendingContracts) {
      if (pc && pc.signatureImageBase64) {
        pc.signatureImageBase64 = await offloadSingleSig(pc.signatureImageBase64);
      }
    }
  }
  if (Array.isArray(data.pendingPartners)) {
    for (const pp of data.pendingPartners) {
      if (pp && pp.contractSnapshot && pp.contractSnapshot.signatureImageBase64) {
        pp.contractSnapshot.signatureImageBase64 = await offloadSingleSig(pp.contractSnapshot.signatureImageBase64);
      }
    }
  }
  if (Array.isArray(data.contracts)) {
    for (const c of data.contracts) {
      if (c && c.contractData && c.contractData.signatureImageBase64) {
        c.contractData.signatureImageBase64 = await offloadSingleSig(c.contractData.signatureImageBase64);
      }
    }
  }
}

async function fetchFromKv() {
  const kv = getKvConfig();
  if (!kv) return { configured: false, ok: false, data: null };

  const res = await kvCommand(['GET', KV_STORE_KEY], 1);
  if (!res.ok) {
    console.error('[Store] Failed fetching from Vercel KV:', res.error);
    return { configured: true, ok: false, data: null, error: res.error };
  }
  if (!res.result) {
    return { configured: true, ok: true, data: null };
  }
  try {
    const parsed = typeof res.result === 'string' ? JSON.parse(res.result) : res.result;
    return { configured: true, ok: true, data: parsed };
  } catch (parseErr) {
    console.error('[Store] Failed parsing KV store JSON:', parseErr.message);
    return { configured: true, ok: false, data: null, error: parseErr.message };
  }
}

async function saveToKv(data) {
  const kv = getKvConfig();
  if (!kv) return { configured: false, ok: false };

  await offloadSignaturesToKv(data);
  const serialized = JSON.stringify(data);
  const res = await kvCommand(['SET', KV_STORE_KEY, serialized], 1);
  if (!res.ok) {
    console.error('[Store] Upstash KV save error:', res.status, res.error, `(payload bytes=${Buffer.byteLength(serialized, 'utf8')})`);
    return { configured: true, ok: false, error: res.error };
  }
  return { configured: true, ok: true, bytes: Buffer.byteLength(serialized, 'utf8') };
}

/**
 * Load store data from Vercel KV, /tmp, or local file
 */
export async function loadStore() {
  // 1. Try Vercel KV cloud storage first if configured
  const kvRes = await fetchFromKv();
  if (kvRes.configured) {
    if (!kvRes.ok) {
      // Never silently fall back to an empty store when KV is configured (would overwrite prod data on next save!)
      throw new Error(`Временна грешка при връзка с базата данни (${kvRes.error || 'KV unavailable'}).`);
    }
    if (kvRes.data && Array.isArray(kvRes.data.affiliates)) {
      cachedStore = ensureStoreArrays(kvRes.data);
      return cachedStore;
    }
    // KV is reachable and key does not exist yet -> initialize cleanly
    cachedStore = ensureStoreArrays({
      affiliates: DEFAULT_AFFILIATES.slice(),
      contracts: DEFAULT_CONTRACTS.slice(),
      customLinks: [],
      updatedAt: new Date().toISOString()
    });
    return cachedStore;
  }

  if (cachedStore) {
    return ensureStoreArrays(cachedStore);
  }

  // 2. Try /tmp file
  try {
    if (fs.existsSync(TMP_DATA_FILE)) {
      const raw = fs.readFileSync(TMP_DATA_FILE, 'utf-8');
      cachedStore = ensureStoreArrays(JSON.parse(raw));
      return cachedStore;
    }
  } catch (err) {
    // ignore
  }

  // 3. Try local project file
  try {
    if (fs.existsSync(LOCAL_DATA_FILE)) {
      const raw = fs.readFileSync(LOCAL_DATA_FILE, 'utf-8');
      cachedStore = ensureStoreArrays(JSON.parse(raw));
      return cachedStore;
    }
  } catch (err) {
    // ignore
  }

  cachedStore = ensureStoreArrays({
    affiliates: DEFAULT_AFFILIATES.slice(),
    contracts: DEFAULT_CONTRACTS.slice(),
    customLinks: [],
    updatedAt: new Date().toISOString()
  });
  return cachedStore;
}

function ensureStoreArrays(st) {
  if (!st || typeof st !== 'object') return st;
  if (!Array.isArray(st.affiliates)) st.affiliates = [];
  if (!Array.isArray(st.contracts)) st.contracts = [];
  if (!Array.isArray(st.customLinks)) st.customLinks = [];
  if (!Array.isArray(st.pendingPartners)) st.pendingPartners = [];
  if (!Array.isArray(st.pendingContracts)) st.pendingContracts = [];
  if (!Array.isArray(st.partnerLinks)) st.partnerLinks = [];
  if (!Array.isArray(st.pendingRoNotifications)) st.pendingRoNotifications = [];
  if (!st.partnerStats || typeof st.partnerStats !== 'object') st.partnerStats = {};

  if (!st.demoContractSeeded) {
    const demoClientSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 80" fill="none" stroke="#000000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M 20 52 C 36 18, 52 60, 74 28 C 88 12, 98 56, 126 30 C 148 16, 168 54, 198 32 C 216 20, 228 42, 242 28"/><path d="M 28 64 Q 130 56 230 62" stroke-width="1.6"/></svg>';
    const demoEntry = {
      id: 'pc_demo_test_1',
      isDemo: true,
      contractKind: 'direct',
      companyName: '„ДЕМО ТЕХ СОЛЮШЪНС“ ООД',
      companyEik: '206543210',
      companyAddress: 'гр. София 1000, бул. Витоша № 100, ет. 4',
      companyRepresentative: 'Георги Иванов Петров',
      bankName: 'УниКредит Булбанк АД',
      bankIban: 'BG18UNCR70001598765432',
      website: 'https://demo-tech.bg',
      contactAddress: 'гр. София 1000, ул. Граф Игнатиев № 15, офис 3',
      contactEmail: 'demo@techsolutions.bg',
      contactPhone: '+359 888 123 456',
      contractDate: '23.11.2026 г.',
      signedByClient: true,
      signatureImageBase64: 'data:image/svg+xml;base64,' + Buffer.from(demoClientSvg, 'utf-8').toString('base64'),
      customCommission: '0.49%',
      customToken: null,
      affiliateRef: null,
      partnerName: null,
      partnerToken: null,
      partnerTerms: null,
      createdAt: new Date().toISOString()
    };
    if (!st.pendingContracts.some(pc => pc.id === demoEntry.id)) {
      st.pendingContracts.unshift(demoEntry);
    }
    st.demoContractSeeded = true;
  }

  if (!st.demoPartnerContractSeeded) {
    const demoPartnerSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 80" fill="none" stroke="#000000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M 16 56 C 28 20, 44 22, 52 50 C 60 28, 76 18, 86 48 C 96 60, 114 26, 134 30 C 148 33, 152 52, 174 42 C 194 33, 212 18, 240 28"/><path d="M 32 65 Q 130 58 232 63" stroke-width="1.5"/></svg>';
    const demoPartnerEntry = {
      id: 'pc_demo_partner_1',
      isDemo: true,
      contractKind: 'partner',
      companyName: '„ДЕМО ПАРТНЬОР КОНСУЛТ“ ООД',
      companyEik: '207891234',
      companyAddress: 'гр. Пловдив 4000, ул. Княз Александър I № 22, ет. 2',
      companyRepresentative: 'Мария Николова Димитрова',
      bankName: '',
      bankIban: '',
      website: '',
      contactAddress: 'гр. Пловдив 4000, ул. Княз Александър I № 22, офис 4',
      contactEmail: 'partner-demo@consult.bg',
      contactPhone: '+359 887 654 321',
      contractDate: '23.11.2026 г.',
      signedByClient: true,
      signatureImageBase64: 'data:image/svg+xml;base64,' + Buffer.from(demoPartnerSvg, 'utf-8').toString('base64'),
      customCommission: null,
      customToken: null,
      affiliateRef: null,
      partnerName: null,
      partnerToken: null,
      partnerTerms: {
        months: 12,
        includeOneTime: true,
        includePercent: true,
        tiers: [
          { label: 'До 10 търговеца', oneTime: '50', percent: '5' },
          { label: 'От 11 до 50 търговеца', oneTime: '75', percent: '7' },
          { label: 'Над 50 търговеца', oneTime: '100', percent: '10' }
        ]
      },
      createdAt: new Date().toISOString()
    };
    if (!st.pendingContracts.some(pc => pc.id === demoPartnerEntry.id)) {
      st.pendingContracts.unshift(demoPartnerEntry);
    }
    st.demoPartnerContractSeeded = true;
  }

  if (!st.demoClientV2Seeded) {
    const demoClientV2Svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 80" fill="none" stroke="#000000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M 18 52 C 32 18, 48 60, 70 28 C 86 14, 96 54, 124 30 C 144 16, 166 52, 196 32 C 214 20, 228 42, 242 28"/><path d="M 30 64 Q 130 56 232 62" stroke-width="1.6"/></svg>';
    const demoClientV2Entry = {
      id: 'pc_demo_client_v2',
      isDemo: true,
      contractKind: 'direct',
      companyName: '„ДЕМО КЛИЕНТ БЪЛГАРИЯ“ ЕООД',
      companyEik: '208112233',
      companyAddress: 'гр. София 1407, бул. Черни връх № 47, ет. 2',
      companyRepresentative: 'Иван Стоянов Георгиев',
      bankName: 'Банка ДСК АД',
      bankIban: 'BG33STSA93000012345678',
      website: 'https://demo-client.bg',
      contactAddress: 'гр. София 1407, бул. Черни връх № 47, офис 5',
      contactEmail: 'client-demo@example.bg',
      contactPhone: '+359 889 777 888',
      contractDate: '23.11.2026 г.',
      signedByClient: true,
      signatureImageBase64: 'data:image/svg+xml;base64,' + Buffer.from(demoClientV2Svg, 'utf-8').toString('base64'),
      customCommission: '0.49%',
      customToken: null,
      affiliateRef: null,
      partnerName: null,
      partnerToken: null,
      partnerTerms: null,
      createdAt: new Date().toISOString()
    };
    if (!st.pendingContracts.some(pc => pc.id === demoClientV2Entry.id)) {
      st.pendingContracts.unshift(demoClientV2Entry);
    }
    st.demoClientV2Seeded = true;
  }

  if (!st.demoRoNotificationSeeded) {
    const demoRoNotif = {
      id: 'ro_notif_demo_1',
      companyName: 'DEMO COMERCIANT RO SRL',
      isPartner: false,
      isDemo: true,
      contractId: null,
      createdAt: new Date().toISOString()
    };
    if (!st.pendingRoNotifications.some(n => n.id === demoRoNotif.id)) {
      st.pendingRoNotifications.unshift(demoRoNotif);
    }
    st.demoRoNotificationSeeded = true;
  }

  if (!st.clientTermsV1LinkSeeded) {
    const specialToken = 's8k4m2p';
    if (!st.customLinks.some(l => l.token === specialToken)) {
      st.customLinks.push({
        id: 'cl_client_terms_v1',
        token: specialToken,
        commission: '0.49%',
        note: 'Договор със специални клаузи (успешни плащания, отказ без санкции, 30-дн. предизвестие)',
        customClausePreset: 'client_terms_v1',
        partnerSlug: null,
        partnerName: null,
        country: 'bg',
        createdAt: new Date().toISOString(),
        used: false,
        usedAt: null,
        usedByCompanyName: null,
        usedByEik: null,
        contractId: null
      });
    }
    st.clientTermsV1LinkSeeded = true;
  }
  if (!st.settings || typeof st.settings !== 'object') {
    st.settings = {
      standardCommission: '0.49%',
      integrationFee: '0 EUR',
      monthlyFee: '0 EUR',
      contractRecipientEmail: 'sales@irisbgsf.com',
      contractRecipientRoEmail: 'sales@irisbgsf.com',
      twoFaEmail: 'sales@irisbgsf.com',
      dashboardCardsOrder: ['partners', 'total', 'top', 'direct'],
      portalTitle: 'Портал за подписване на договор',
      bnbBadgeText: 'Лицензирана институция от БНБ',
      termsUrl: 'https://irisbgsf.com'
    };
  } else {
    // Ensure twoFaEmail and contractRecipientRoEmail are never pointing to kaloyan.tosev from old KV/store state
    if (st.settings.twoFaEmail && st.settings.twoFaEmail.toLowerCase().includes('kaloyan.tosev')) {
      st.settings.twoFaEmail = 'sales@irisbgsf.com';
    }
    if (!st.settings.contractRecipientRoEmail || st.settings.contractRecipientRoEmail.toLowerCase().includes('kaloyan.tosev')) {
      st.settings.contractRecipientRoEmail = 'sales@irisbgsf.com';
    }
  }
  return st;
}

/**
 * Save store data safely to Vercel KV and disk fallback
 */
export async function saveStore(data) {
  data.updatedAt = new Date().toISOString();

  // 1. Save to Vercel KV cloud if configured — FAIL LOUDLY if KV persistence fails!
  const kvSave = await saveToKv(data);
  if (kvSave.configured) {
    if (!kvSave.ok) {
      throw new Error(`Грешка при запис в базата данни (${kvSave.error || 'KV write failed'}). Моля, опитайте отново.`);
    }
    console.log(`[Store] Successfully persisted to Vercel KV cloud storage (${kvSave.bytes} bytes).`);
  }

  cachedStore = data;

  // 2. Backup to /tmp or local file
  const serialized = JSON.stringify(data, null, 2);
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

  if (isServerless) {
    try {
      fs.writeFileSync(TMP_DATA_FILE, serialized, 'utf-8');
    } catch (e) {
      // ignore
    }
  } else {
    try {
      if (!fs.existsSync(LOCAL_DATA_DIR)) {
        fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(LOCAL_DATA_FILE, serialized, 'utf-8');
    } catch (e) {
      try {
        fs.writeFileSync(TMP_DATA_FILE, serialized, 'utf-8');
      } catch (err2) {}
    }
  }
}

/**
 * Keep contract snapshots compact while retaining all data needed to regenerate PDFs on demand
 */
function sanitizeContractSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    contractKind: snapshot.contractKind || (snapshot.isPartner ? 'partner' : 'direct'),
    isRo: Boolean(snapshot.isRo),
    isPartner: Boolean(snapshot.isPartner || snapshot.contractKind === 'partner'),
    companyName: String(snapshot.companyName || '').trim(),
    companyEik: String(snapshot.companyEik || '').trim(),
    companyAddress: String(snapshot.companyAddress || '').trim(),
    companyRepresentative: String(snapshot.companyRepresentative || '').trim(),
    companyRepresentativePin: String(snapshot.companyRepresentativePin || '').trim(),
    bankName: String(snapshot.bankName || '').trim(),
    bankIban: String(snapshot.bankIban || '').trim(),
    website: String(snapshot.website || '').trim(),
    contactAddress: String(snapshot.contactAddress || '').trim(),
    contactEmail: String(snapshot.contactEmail || '').trim(),
    contactPhone: String(snapshot.contactPhone || '').trim(),
    contractDate: String(snapshot.contractDate || '').trim(),
    signatureImageBase64: snapshot.signatureImageBase64 || null,
    includeProviderSignature: Boolean(snapshot.includeProviderSignature),
    customCommission: snapshot.customCommission || null,
    customClausePreset: snapshot.customClausePreset || null,
    partnerTerms: snapshot.partnerTerms || null,
    partnerName: snapshot.partnerName || null
  };
}

function toPublicContractItem(c) {
  if (!c || typeof c !== 'object') return c;
  const { contractData, ...rest } = c;
  return {
    ...rest,
    hasContractData: Boolean(contractData)
  };
}

/**
 * Clean & normalize a slug
 */
export function sanitizeSlug(input) {
  if (!input) return '';
  return String(input)
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Atomically track a partner referral link event ('open' or 'attempt')
 * Uses Redis HINCRBY on a separate hash key so pageviews/submits never race on iris_affiliates_store_v1.
 */
export async function trackPartnerEvent({ slug, country = 'bg', event = 'open' }) {
  const cleanSlug = String(slug || '').toLowerCase().trim();
  if (!cleanSlug) return null;
  const targetCountry = String(country || 'bg').toLowerCase() === 'ro' ? 'ro' : 'bg';
  const metric = event === 'attempt' ? 'attempts' : 'opens';
  const field = `${targetCountry}:${cleanSlug}:${metric}`;

  if (getKvConfig()) {
    const res = await kvCommand(['HINCRBY', KV_PARTNER_STATS_KEY, field, 1], 1);
    if (!res.ok) {
      console.warn('[Store] Failed to track partner stat in KV:', field, res.error);
      return null;
    }
    return { field, value: Number(res.result) || 0 };
  }

  // Local dev fallback (no KV)
  const store = await loadStore();
  if (!store.partnerStats || typeof store.partnerStats !== 'object') {
    store.partnerStats = {};
  }
  store.partnerStats[field] = (Number(store.partnerStats[field]) || 0) + 1;
  await saveStore(store);
  return { field, value: store.partnerStats[field] };
}

/**
 * Fetch all partner open/attempt stats in a single Redis HGETALL call.
 * Returns a map: { "bg:slug": { opens: N, attempts: M }, ... }
 */
export async function getAllPartnerStats(localStore = null) {
  const statsMap = {};
  let isBackfilled = false;

  const addEntry = (field, rawVal) => {
    if (field === '_backfilled_v1') {
      if (String(rawVal) === '1') isBackfilled = true;
      return;
    }
    const parts = String(field || '').split(':');
    if (parts.length < 3) return;
    const metric = parts.pop();
    const country = parts.shift();
    const slug = parts.join(':').toLowerCase();
    const key = `${country}:${slug}`;
    if (!statsMap[key]) statsMap[key] = { opens: 0, attempts: 0 };
    const num = Number(rawVal) || 0;
    if (metric === 'opens') statsMap[key].opens = num;
    if (metric === 'attempts') statsMap[key].attempts = num;
  };

  const hasKv = Boolean(getKvConfig());
  if (hasKv) {
    const res = await kvCommand(['HGETALL', KV_PARTNER_STATS_KEY], 1);
    if (res.ok && res.result) {
      if (Array.isArray(res.result)) {
        for (let i = 0; i < res.result.length - 1; i += 2) {
          addEntry(res.result[i], res.result[i + 1]);
        }
      } else if (typeof res.result === 'object') {
        Object.entries(res.result).forEach(([k, v]) => addEntry(k, v));
      }
    }
  } else {
    const st = localStore || await loadStore();
    if (st && st.partnerStats && typeof st.partnerStats === 'object') {
      Object.entries(st.partnerStats).forEach(([k, v]) => addEntry(k, v));
    }
  }

  // One-time historical baseline backfill: partners who already have signed/pending contracts
  // before tracking was added start with opens & attempts equal to those existing contracts.
  if (!isBackfilled && localStore && Array.isArray(localStore.affiliates)) {
    const updates = [];
    for (const aff of localStore.affiliates) {
      if (!aff || !aff.slug) continue;
      const affCountry = aff.country === 'ro' ? 'ro' : 'bg';
      const slugLower = String(aff.slug).toLowerCase().trim();
      const signedCount = (localStore.contracts || []).filter(c =>
        c.affiliateSlug &&
        String(c.affiliateSlug).toLowerCase().trim() === slugLower &&
        (affCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro')
      ).length;
      const pendingCount = affCountry === 'ro' ? 0 : (localStore.pendingContracts || []).filter(pc =>
        !pc.isDemo &&
        pc.affiliateRef &&
        String(pc.affiliateRef).toLowerCase().trim() === slugLower
      ).length;
      const baseline = signedCount + pendingCount;
      if (baseline <= 0) continue;

      const key = `${affCountry}:${slugLower}`;
      if (!statsMap[key]) statsMap[key] = { opens: 0, attempts: 0 };
      const needOpens = Math.max(0, baseline - statsMap[key].opens);
      const needAttempts = Math.max(0, baseline - statsMap[key].attempts);
      if (needOpens > 0) {
        statsMap[key].opens += needOpens;
        updates.push({ field: `${key}:opens`, inc: needOpens });
      }
      if (needAttempts > 0) {
        statsMap[key].attempts += needAttempts;
        updates.push({ field: `${key}:attempts`, inc: needAttempts });
      }
    }

    if (hasKv) {
      for (const u of updates) {
        await kvCommand(['HINCRBY', KV_PARTNER_STATS_KEY, u.field, u.inc], 1);
      }
      await kvCommand(['HSET', KV_PARTNER_STATS_KEY, '_backfilled_v1', '1'], 1);
    } else {
      if (!localStore.partnerStats || typeof localStore.partnerStats !== 'object') {
        localStore.partnerStats = {};
      }
      for (const u of updates) {
        localStore.partnerStats[u.field] = (Number(localStore.partnerStats[u.field]) || 0) + u.inc;
      }
      localStore.partnerStats._backfilled_v1 = 1;
      await saveStore(localStore);
    }
  }

  return statsMap;
}

/**
 * Get all affiliates with dynamic contract counters based on filters
 */
export async function getAffiliatesData({ month = '', fromDate = '', toDate = '', search = '', country = 'bg' } = {}) {
  const store = await loadStore();
  const partnerStatsMap = await getAllPartnerStats(store);
  const searchLower = (search || '').trim().toLowerCase();
  const targetCountry = String(country || 'bg').toLowerCase();

  // Filter affiliates by country ('ro' vs 'bg' where undefined/null is treated as 'bg')
  const matchedAffiliates = store.affiliates.filter(a => {
    if (targetCountry === 'all') return true;
    return targetCountry === 'ro' ? a.country === 'ro' : a.country !== 'ro';
  });

  return matchedAffiliates.map(aff => {
    // Filter contracts for this affiliate matching country and period
    const affContracts = store.contracts.filter(c => {
      if (!c.affiliateSlug || c.affiliateSlug.toLowerCase() !== aff.slug.toLowerCase()) return false;
      if (targetCountry !== 'all') {
        const cIsRo = c.country === 'ro';
        if (targetCountry === 'ro' && !cIsRo) return false;
        if (targetCountry !== 'ro' && cIsRo) return false;
      }

      const cDate = new Date(c.date);
      if (isNaN(cDate.getTime())) return false;

      // Filter by Month: format YYYY-MM
      if (month) {
        const cMonth = `${cDate.getFullYear()}-${String(cDate.getMonth() + 1).padStart(2, '0')}`;
        if (cMonth !== month) return false;
      }

      // Filter by Date From: format YYYY-MM-DD
      if (fromDate) {
        const from = new Date(fromDate);
        from.setHours(0, 0, 0, 0);
        if (cDate < from) return false;
      }

      // Filter by Date To: format YYYY-MM-DD
      if (toDate) {
        const to = new Date(toDate);
        to.setHours(23, 59, 59, 999);
        if (cDate > to) return false;
      }

      return true;
    });

    // Total all-time contracts
    const totalAllTime = store.contracts.filter(c => {
      if (!c.affiliateSlug || c.affiliateSlug.toLowerCase() !== aff.slug.toLowerCase()) return false;
      if (targetCountry === 'all') return true;
      return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
    }).length;

    // Latest contract date
    const latestContract = store.contracts
      .filter(c => {
        if (!c.affiliateSlug || c.affiliateSlug.toLowerCase() !== aff.slug.toLowerCase()) return false;
        if (targetCountry === 'all') return true;
        return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
      })
      .sort((a, b) => new Date(b.date) - new Date(a.date))[0];

    const affCountry = aff.country === 'ro' ? 'ro' : 'bg';
    const statBucket = partnerStatsMap[`${affCountry}:${aff.slug.toLowerCase()}`] || { opens: 0, attempts: 0 };
    const pendingCount = affCountry === 'ro'
      ? 0
      : (store.pendingContracts || []).filter(pc =>
          !pc.isDemo &&
          pc.affiliateRef &&
          String(pc.affiliateRef).toLowerCase().trim() === aff.slug.toLowerCase()
        ).length;

    return {
      id: aff.id,
      name: aff.name,
      slug: aff.slug,
      country: affCountry,
      createdAt: aff.createdAt,
      active: aff.active !== false,
      contractCount: affContracts.length,
      totalContractCount: totalAllTime,
      pendingCount,
      opens: statBucket.opens || 0,
      attempts: statBucket.attempts || 0,
      lastContractDate: latestContract ? latestContract.date : null,
      contracts: affContracts.map(toPublicContractItem)
    };
  }).filter(aff => {
    if (!searchLower) return true;
    return (
      aff.name.toLowerCase().includes(searchLower) ||
      aff.slug.toLowerCase().includes(searchLower)
    );
  }).sort((a, b) => b.contractCount - a.contractCount || a.name.localeCompare(b.name));
}

/**
 * Create a new affiliate partner
 */
export async function createAffiliate({ name, slug, country = 'bg' }) {
  const store = await loadStore();
  const cleanName = String(name || '').trim();
  const cleanSlug = sanitizeSlug(slug || name);
  const targetCountry = String(country || 'bg').toLowerCase();

  if (!cleanName) {
    throw new Error('Името на партньора е задължително.');
  }
  if (!cleanSlug || cleanSlug.length < 2) {
    throw new Error('Кодът/линкът трябва да съдържа поне 2 символа (букви, цифри, тире).');
  }

  // Check for duplicate slug within same country
  const exists = store.affiliates.find(a => {
    const aCountry = a.country === 'ro' ? 'ro' : 'bg';
    return aCountry === targetCountry && a.slug.toLowerCase() === cleanSlug.toLowerCase();
  });

  if (exists) {
    throw new Error(`Линк с код "${cleanSlug}" вече съществува за партньор "${exists.name}".`);
  }

  const newAff = {
    id: 'aff_' + Date.now(),
    name: cleanName,
    slug: cleanSlug,
    country: targetCountry,
    createdAt: new Date().toISOString(),
    active: true
  };

  store.affiliates.push(newAff);

  // If a preferential partner link was signed by this company, remove it from Sent Preferential Partner Links
  const nameLower = cleanName.toLowerCase();
  const matchingTokens = new Set(
    (store.pendingPartners || [])
      .filter(p => p.partnerToken && String(p.companyName || '').trim().toLowerCase() === nameLower)
      .map(p => p.partnerToken)
  );
  store.partnerLinks = (store.partnerLinks || []).filter(pl => {
    if (matchingTokens.has(pl.token)) return false;
    if (pl.usedByCompanyName && String(pl.usedByCompanyName).trim().toLowerCase() === nameLower) return false;
    return true;
  });

  await saveStore(store);
  return newAff;
}

/**
 * Record a contract attribution
 */
export async function recordContractAttribution({ affiliateSlug, companyName, companyEik, commission = null, country = 'bg', contractData = null }) {
  const store = await loadStore();
  const targetCountry = String(country || 'bg').toLowerCase();
  const defaultComm = targetCountry === 'ro' ? '0.25%' : '0.49%';
  const cleanComm = commission ? formatCommissionText(commission) : defaultComm;
  const cleanSnapshot = sanitizeContractSnapshot(contractData);

  const createDirectContract = async (logReason) => {
    const newContract = {
      id: 'cnt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      affiliateSlug: null,
      companyName: String(companyName || '—').trim(),
      companyEik: String(companyEik || '—').trim(),
      commission: cleanComm,
      country: targetCountry,
      date: new Date().toISOString(),
      ...(cleanSnapshot ? { contractData: cleanSnapshot } : {})
    };
    store.contracts.push(newContract);
    await saveStore(store);
    console.log(`[Store] ${logReason}:`, newContract);
    return newContract;
  };

  if (!affiliateSlug) {
    return await createDirectContract('Direct contract recorded (no partner)');
  }

  const cleanSlug = sanitizeSlug(affiliateSlug);
  if (!cleanSlug) {
    return await createDirectContract('Direct contract recorded (invalid slug)');
  }

  // Look up partner ONLY in registered affiliates for this country
  const aff = store.affiliates.find(a => {
    const aCountry = a.country === 'ro' ? 'ro' : 'bg';
    return aCountry === targetCountry && a.slug && a.slug.toLowerCase() === cleanSlug.toLowerCase() && a.active !== false;
  });

  // If the partner does NOT exist in the portal, treat as direct contract without partner
  if (!aff) {
    return await createDirectContract(`Affiliate slug "${cleanSlug}" is not registered in portal for country ${targetCountry}. Recorded as direct contract without partner`);
  }

  // Partner is valid and registered in portal
  const newContract = {
    id: 'cnt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
    affiliateSlug: aff.slug,
    companyName: String(companyName || '—').trim(),
    companyEik: String(companyEik || '—').trim(),
    commission: cleanComm,
    country: targetCountry,
    date: new Date().toISOString(),
    ...(cleanSnapshot ? { contractData: cleanSnapshot } : {})
  };

  store.contracts.push(newContract);
  await saveStore(store);
  console.log(`[Store] Contract attribution recorded for registered partner ${aff.slug} (${targetCountry}):`, newContract);
  return {
    ...newContract,
    partnerName: aff.name
  };
}

/**
 * Delete a registered affiliate partner.
 * Existing contracts of this partner are preserved and safely re-attributed as direct contracts without partner.
 */
export async function deleteAffiliate({ affiliateId, slug }) {
  if (!affiliateId && !slug) {
    throw new Error('Липсва ID или slug на партньора за изтриване.');
  }

  const store = await loadStore();
  const affIndex = store.affiliates.findIndex(a => 
    (affiliateId && a.id === affiliateId) || 
    (slug && a.slug.toLowerCase() === String(slug).toLowerCase())
  );

  if (affIndex === -1) {
    throw new Error('Партньорът не е намерен.');
  }

  const targetAff = store.affiliates[affIndex];
  const targetSlug = targetAff.slug.toLowerCase();

  // Remove affiliate from store
  store.affiliates.splice(affIndex, 1);

  // Preserve contracts by converting them to direct contracts without partner
  let reattributedCount = 0;
  store.contracts = store.contracts.map(c => {
    if (c.affiliateSlug && c.affiliateSlug.toLowerCase() === targetSlug) {
      reattributedCount++;
      return { ...c, affiliateSlug: null };
    }
    return c;
  });

  await saveStore(store);
  console.log(`[Store] Deleted affiliate "${targetAff.name}" (/${targetAff.slug}). ${reattributedCount} contracts converted to direct.`);
  return { 
    success: true, 
    deletedAffiliate: targetAff.name,
    reattributedContracts: reattributedCount 
  };
}

/**
 * Delete a specific contract (supports { contractId } or contractId string)
 */
export async function deleteContract(arg) {
  const contractId = (typeof arg === 'object' && arg !== null) ? arg.contractId : arg;
  if (!contractId) {
    throw new Error('Липсва идентификатор (ID) на договора.');
  }

  const store = await loadStore();
  const initialLength = (store.contracts || []).length;
  store.contracts = (store.contracts || []).filter(c => c.id !== contractId);

  if (store.contracts.length === initialLength) {
    throw new Error('Договорът с това ID не е намерен.');
  }

  await saveStore(store);
  console.log(`[Store] Deleted contract ${contractId}. Remaining: ${store.contracts.length}`);
  return { success: true };
}

/**
 * Summary KPI stats for dashboard
 */
export async function getDashboardSummary({ month = '', fromDate = '', toDate = '', country = 'bg' } = {}) {
  const store = await loadStore();
  const targetCountry = String(country || 'bg').toLowerCase();
  const affiliates = await getAffiliatesData({ month, fromDate, toDate, country: targetCountry });

  const totalPartners = store.affiliates.filter(a => {
    if (targetCountry === 'all') return true;
    return targetCountry === 'ro' ? a.country === 'ro' : a.country !== 'ro';
  }).length;

  const totalContractsAllTime = store.contracts.filter(c => {
    if (targetCountry === 'all') return true;
    return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
  }).length;

  const periodContracts = affiliates.reduce((sum, a) => sum + a.contractCount, 0);

  // Direct contracts without partner
  const directContractsInPeriod = store.contracts.filter(c => {
    if (c.affiliateSlug) return false;
    if (targetCountry !== 'all') {
      const cIsRo = c.country === 'ro';
      if (targetCountry === 'ro' && !cIsRo) return false;
      if (targetCountry !== 'ro' && cIsRo) return false;
    }

    const cDate = new Date(c.date);
    if (isNaN(cDate.getTime())) return false;
    if (month) {
      const cMonth = `${cDate.getFullYear()}-${String(cDate.getMonth() + 1).padStart(2, '0')}`;
      if (cMonth !== month) return false;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      if (cDate < from) return false;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      if (cDate > to) return false;
    }
    return true;
  });

  const directContractsCount = directContractsInPeriod.length;
  const directContractsAllTime = store.contracts.filter(c => {
    if (c.affiliateSlug) return false;
    if (targetCountry === 'all') return true;
    return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
  }).length;

  // Top performing partner in period
  const topPartner = affiliates.length > 0 && affiliates[0].contractCount > 0
    ? { name: affiliates[0].name, slug: affiliates[0].slug, count: affiliates[0].contractCount }
    : null;

  // Distinct months available in data
  const monthsSet = new Set();
  store.contracts.filter(c => {
    if (targetCountry === 'all') return true;
    return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
  }).forEach(c => {
    const d = new Date(c.date);
    if (!isNaN(d.getTime())) {
      monthsSet.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
  });

  const monthNamesBG = [
    'Януари', 'Февруари', 'Март', 'Април', 'Май', 'Юни',
    'Юли', 'Август', 'Септември', 'Октомври', 'Ноември', 'Декември'
  ];
  const monthNamesRO = [
    'Ianuarie', 'Februarie', 'Martie', 'Aprilie', 'Mai', 'Iunie',
    'Iulie', 'August', 'Septembrie', 'Octombrie', 'Noiembrie', 'Decembrie'
  ];

  const monthsList = Array.from(monthsSet).sort().reverse().map(ym => {
    const [y, m] = ym.split('-');
    const mIdx = parseInt(m, 10) - 1;
    const label = targetCountry === 'ro'
      ? `${monthNamesRO[mIdx]} ${y}`
      : `${monthNamesBG[mIdx]} ${y} г.`;
    return {
      value: ym,
      label
    };
  });

  const kvConfig = getKvConfig();
  const cloudStatus = {
    connected: Boolean(kvConfig),
    provider: kvConfig ? 'Upstash Redis / Vercel KV' : 'Не е свързана (Local/Tmp)',
    host: kvConfig ? kvConfig.url.split('//').pop().split('/')[0] : null
  };

  return {
    totalPartners,
    totalContractsAllTime,
    periodContracts,
    directContractsCount,
    directContractsAllTime,
    directContractsList: directContractsInPeriod.map(toPublicContractItem),
    topPartner,
    monthsList,
    cloudStatus,
    cardsOrder: store.settings?.dashboardCardsOrder || ['partners', 'total', 'top', 'direct']
  };
}

/**
 * Format commission string nicely (e.g. "0.35" -> "0.35%", "0.35%" -> "0.35%")
 */
export function formatCommissionText(val) {
  let clean = String(val || '').trim();
  if (!clean) return '0.49%';
  clean = clean.replace(',', '.');
  if (/^\d+(\.\d+)?$/.test(clean)) {
    return clean + '%';
  }
  return clean;
}

/**
 * Generate unique short token for one-time link
 */
export function generateCustomToken() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let rand = '';
  for (let i = 0; i < 7; i++) {
    rand += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return rand;
}

/**
 * Create a one-time custom commission link (direct or partner-specific)
 */
export async function createCustomLink({ commission, note = '', partnerSlug = null, country = 'bg' }) {
  const store = await loadStore();
  const targetCountry = String(country || 'bg').toLowerCase();
  const defaultComm = targetCountry === 'ro' ? '0.25%' : '0.49%';
  const cleanComm = commission ? formatCommissionText(commission) : defaultComm;
  const token = generateCustomToken();

  let matchedPartner = null;
  let resolvedSlug = null;
  let resolvedName = null;
  if (partnerSlug) {
    const cleanSlug = String(partnerSlug).toLowerCase().trim();
    matchedPartner = (store.affiliates || []).find(
      a => {
        const aCountry = a.country === 'ro' ? 'ro' : 'bg';
        return aCountry === targetCountry && a.slug && (a.slug.toLowerCase() === cleanSlug || a.slug.toLowerCase() === sanitizeSlug(cleanSlug)) && a.active !== false;
      }
    );
    if (matchedPartner) {
      resolvedSlug = matchedPartner.slug;
      resolvedName = matchedPartner.name;
    } else {
      resolvedSlug = sanitizeSlug(cleanSlug);
      resolvedName = partnerSlug;
    }
  }

  const newLink = {
    id: 'cl_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
    token,
    commission: cleanComm,
    note: String(note || '').trim(),
    partnerSlug: resolvedSlug,
    partnerName: resolvedName,
    country: targetCountry,
    createdAt: new Date().toISOString(),
    used: false,
    usedAt: null,
    usedByCompanyName: null,
    usedByEik: null,
    contractId: null
  };

  store.customLinks.push(newLink);
  await saveStore(store);
  console.log(`[Store] Created one-time custom commission link (${cleanComm}, ${targetCountry}): token=${token}, partner=${newLink.partnerSlug || 'none'}`);
  return newLink;
}

/**
 * Get custom link details by token
 */
export async function getCustomLink(token) {
  if (!token) return null;
  const store = await loadStore();
  const rawToken = String(token).toLowerCase().trim();
  const cleanToken = rawToken.replace(/^c-|^c_|^c\//, '').trim();

  return (store.customLinks || []).find(l => {
    const lTok = l.token.toLowerCase();
    return lTok === rawToken || lTok === cleanToken || ('c-' + lTok) === rawToken;
  }) || null;
}

/**
 * Mark a custom link as used after contract is signed and submitted
 */
export async function useCustomLink({ token, companyName, companyEik, contractId }) {
  if (!token) return null;
  const store = await loadStore();
  const rawToken = String(token).toLowerCase().trim();
  const cleanToken = rawToken.replace(/^c-|^c_|^c\//, '').trim();

  const link = (store.customLinks || []).find(l => {
    const lTok = l.token.toLowerCase();
    return lTok === rawToken || lTok === cleanToken || ('c-' + lTok) === rawToken;
  });

  if (!link || link.used) {
    return null;
  }

  link.used = true;
  link.usedAt = new Date().toISOString();
  link.usedByCompanyName = String(companyName || '—').trim();
  link.usedByEik = String(companyEik || '—').trim();
  link.contractId = contractId || null;

  if (link.customClausePreset === 'client_terms_v1') {
    store.customLinks = (store.customLinks || []).filter(l => l.token !== link.token);
    store.clientTermsV1LinkSeeded = true;
  }

  await saveStore(store);
  console.log(`[Store] Custom link ${link.token} (${link.commission}) successfully marked as used by ${companyName}.`);
  return link;
}

/**
 * List all custom commission links (optionally filtered by country)
 */
export async function listCustomLinks(arg = null) {
  const store = await loadStore();
  const rawCountry = (typeof arg === 'object' && arg !== null) ? arg.country : arg;
  const targetCountry = rawCountry ? String(rawCountry).toLowerCase() : null;

  return (store.customLinks || [])
    .filter(l => {
      if (!targetCountry || targetCountry === 'all') return true;
      return targetCountry === 'ro' ? l.country === 'ro' : l.country !== 'ro';
    })
    .slice()
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

/**
 * Delete / cancel a custom link
 */
export async function deleteCustomLink({ id, token }) {
  const store = await loadStore();
  const initialLen = (store.customLinks || []).length;

  store.customLinks = (store.customLinks || []).filter(l => {
    if (id && l.id === id) return false;
    if (token) {
      const raw = String(token).toLowerCase().trim();
      const clean = raw.replace(/^c-|^c_|^c\//, '').trim();
      if (l.token.toLowerCase() === raw || l.token.toLowerCase() === clean) return false;
    }
    return true;
  });

  if (store.customLinks.length === initialLen) {
    throw new Error('Линкът не е намерен.');
  }

  await saveStore(store);
  console.log(`[Store] Deleted custom link (id=${id}, token=${token}). Remaining: ${store.customLinks.length}`);
  return { success: true };
}

/**
 * System and Site Settings
 */
export async function getSettings() {
  const store = await loadStore();
  return store.settings;
}

export async function updateSettings(newSettings) {
  const store = await loadStore();
  if (newSettings && newSettings.twoFaEmail && newSettings.twoFaEmail.toLowerCase().includes('kaloyan.tosev')) {
    newSettings.twoFaEmail = 'sales@irisbgsf.com';
  }
  store.settings = {
    ...store.settings,
    ...newSettings
  };
  await saveStore(store);
  return store.settings;
}

/**
 * Get all contracts with partner info (optionally filtered by country)
 */
export async function getAllContracts(arg = null) {
  const store = await loadStore();
  const rawCountry = (typeof arg === 'object' && arg !== null) ? arg.country : arg;
  const targetCountry = rawCountry ? String(rawCountry).toLowerCase() : null;
  const affMap = new Map((store.affiliates || []).map(a => [a.slug.toLowerCase(), a.name]));

  return (store.contracts || [])
    .filter(c => {
      if (!targetCountry || targetCountry === 'all') return true;
      return targetCountry === 'ro' ? c.country === 'ro' : c.country !== 'ro';
    })
    .slice()
    .map(c => toPublicContractItem({
      ...c,
      partnerName: c.affiliateSlug ? (affMap.get(c.affiliateSlug.toLowerCase()) || c.affiliateSlug) : null
    }))
    .sort((a, b) => new Date(b.date) - new Date(a.date));
}

export async function getContractById(id) {
  if (!id) return null;
  const store = await loadStore();
  const found = (store.contracts || []).find(c => c.id === id) || null;
  if (!found) return null;
  if (found.contractData && found.contractData.signatureImageBase64) {
    const resolvedSig = await resolveSigRef(found.contractData.signatureImageBase64);
    return { ...found, contractData: { ...found.contractData, signatureImageBase64: resolvedSig } };
  }
  return found;
}

/**
 * Record a newly signed partner agreement (/partner) as a pending partner tab in dashboard
 */
export async function recordPendingPartner({ companyName, companyEik = '', contactEmail = '', contactPhone = '', partnerToken = null, contractSnapshot = null }) {
  const store = await loadStore();
  const cleanCompany = String(companyName || 'Нов партньор').trim();
  const cleanToken = partnerToken ? String(partnerToken).trim() : null;
  const cleanSnapshot = sanitizeContractSnapshot(contractSnapshot);
  const entry = {
    id: `pp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    companyName: cleanCompany,
    companyEik: String(companyEik || '').trim(),
    contactEmail: String(contactEmail || '').trim(),
    contactPhone: String(contactPhone || '').trim(),
    partnerToken: cleanToken,
    ...(cleanSnapshot ? { contractSnapshot: cleanSnapshot } : {}),
    createdAt: new Date().toISOString()
  };
  store.pendingPartners.unshift(entry);

  if (cleanToken) {
    const pl = (store.partnerLinks || []).find(l => l.token === cleanToken);
    if (pl) {
      pl.used = true;
      pl.usedByCompanyName = cleanCompany;
      pl.usedAt = new Date().toISOString();
    }
  }

  await saveStore(store);
  return entry;
}

/**
 * Get all pending signed partner agreements
 */
export async function getPendingPartners() {
  const store = await loadStore();
  return (store.pendingPartners || []).map(({ contractSnapshot, ...rest }) => ({
    ...rest,
    hasContractSnapshot: Boolean(contractSnapshot)
  }));
}

export async function getPendingPartnerById(id) {
  if (!id) return null;
  const store = await loadStore();
  const found = (store.pendingPartners || []).find(p => p.id === id) || null;
  if (!found) return null;
  if (found.contractSnapshot && found.contractSnapshot.signatureImageBase64) {
    const resolvedSig = await resolveSigRef(found.contractSnapshot.signatureImageBase64);
    return { ...found, contractSnapshot: { ...found.contractSnapshot, signatureImageBase64: resolvedSig } };
  }
  return found;
}

/**
 * Delete/dismiss a pending partner agreement tab
 */
export async function deletePendingPartner({ id }) {
  const store = await loadStore();
  const before = (store.pendingPartners || []).length;
  store.pendingPartners = (store.pendingPartners || []).filter(p => p.id !== id);
  if (store.pendingPartners.length !== before) {
    await saveStore(store);
  }
  return { deleted: before - store.pendingPartners.length };
}

/**
 * Create a custom partner agreement link (/partner?p=token) with custom Annex 1 terms
 */
export async function createPartnerLink({ months = 12, includeOneTime = true, includePercent = true, tiers = [] }) {
  const store = await loadStore();
  const token = 'pt_' + generateCustomToken();
  const cleanTiers = (Array.isArray(tiers) && tiers.length > 0 ? tiers : [
    { label: 'До 10 търговеца', oneTime: '50', percent: '5' },
    { label: 'От 11 до 50 търговеца', oneTime: '75', percent: '7' },
    { label: 'Над 50 търговеца', oneTime: '100', percent: '10' }
  ]).map(t => ({
    label: String(t.label || '').trim() || 'Етап',
    oneTime: String(t.oneTime ?? '0').trim(),
    percent: String(t.percent ?? '0').trim()
  }));

  const entry = {
    token,
    months: Math.max(1, parseInt(months, 10) || 12),
    includeOneTime: Boolean(includeOneTime),
    includePercent: Boolean(includePercent),
    tiers: cleanTiers,
    createdAt: new Date().toISOString()
  };

  store.partnerLinks.unshift(entry);
  await saveStore(store);
  return entry;
}

/**
 * Get a custom partner agreement link by token
 */
export async function getPartnerLink(token) {
  if (!token) return null;
  const store = await loadStore();
  return (store.partnerLinks || []).find(l => l.token === String(token).trim()) || null;
}

/**
 * List all sent preferential partner links
 */
export async function listPartnerLinks() {
  const store = await loadStore();
  return (store.partnerLinks || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

/**
 * Delete a sent preferential partner link by token
 */
export async function deletePartnerLink({ token }) {
  const store = await loadStore();
  const before = (store.partnerLinks || []).length;
  store.partnerLinks = (store.partnerLinks || []).filter(l => l.token !== String(token || '').trim());
  if (store.partnerLinks.length !== before) {
    await saveStore(store);
  }
  return { deleted: before - store.partnerLinks.length };
}

export async function findAffiliateBySlug({ slug, country = 'bg' }) {
  const cleanSlug = String(slug || '').toLowerCase().trim();
  if (!cleanSlug) return null;
  const targetCountry = country === 'ro' ? 'ro' : 'bg';
  const store = await loadStore();
  const aff = (store.affiliates || []).find(a => {
    const aCountry = a.country === 'ro' ? 'ro' : 'bg';
    return aCountry === targetCountry &&
      String(a.slug || '').toLowerCase().trim() === cleanSlug &&
      a.active !== false;
  });
  return aff ? { slug: aff.slug, name: aff.name, country: aff.country || 'bg' } : null;
}

/**
 * Record a newly submitted Bulgarian contract (merchant direct, merchant from partner, or partner agreement)
 * awaiting IRIS review and counter-signature in the Bulgarian dashboard.
 */
export async function recordPendingContract(payload) {
  const store = await loadStore();
  const entry = {
    id: `pc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    isDemo: false,
    contractKind: payload.contractKind || 'direct', // 'partner' | 'from_partner' | 'direct'
    companyName: String(payload.companyName || '—').trim(),
    companyEik: String(payload.companyEik || '—').trim(),
    companyAddress: String(payload.companyAddress || '').trim(),
    companyRepresentative: String(payload.companyRepresentative || '—').trim(),
    bankName: String(payload.bankName || '').trim(),
    bankIban: String(payload.bankIban || '').trim(),
    website: String(payload.website || '').trim(),
    contactAddress: String(payload.contactAddress || '').trim(),
    contactEmail: String(payload.contactEmail || '—').trim(),
    contactPhone: String(payload.contactPhone || '—').trim(),
    contractDate: String(payload.contractDate || '').trim(),
    signedByClient: Boolean(payload.signatureImageBase64),
    signatureImageBase64: payload.signatureImageBase64 || null,
    customCommission: payload.customCommission || null,
    customToken: payload.customToken || null,
    customClausePreset: payload.customClausePreset || null,
    affiliateRef: payload.affiliateRef || null,
    partnerName: payload.partnerName || null,
    partnerToken: payload.partnerToken || null,
    partnerTerms: payload.partnerTerms || null,
    notificationMessageId: payload.notificationMessageId || null,
    notificationSubject: payload.notificationSubject || null,
    createdAt: new Date().toISOString()
  };

  store.pendingContracts.unshift(entry);
  store.demoContractSeeded = true;
  store.demoPartnerContractSeeded = true;
  store.demoClientV2Seeded = true;

  if (entry.contractKind === 'partner' && entry.partnerToken) {
    const pl = (store.partnerLinks || []).find(l => l.token === String(entry.partnerToken).trim());
    if (pl) {
      pl.used = true;
      pl.usedByCompanyName = entry.companyName;
      pl.usedAt = new Date().toISOString();
    }
  }

  await saveStore(store);
  return entry;
}

export async function getPendingContracts() {
  const store = await loadStore();
  const list = (store.pendingContracts || []).slice();
  return Promise.all(list.map(async (c) => {
    if (c && c.signatureImageBase64 && String(c.signatureImageBase64).startsWith(KV_SIG_REF_PREFIX)) {
      const resolvedSig = await resolveSigRef(c.signatureImageBase64);
      return { ...c, signatureImageBase64: resolvedSig };
    }
    return c;
  }));
}

export async function getPendingContractById(id) {
  if (!id) return null;
  const store = await loadStore();
  const found = (store.pendingContracts || []).find(c => c.id === id) || null;
  if (!found) return null;
  if (found.signatureImageBase64 && String(found.signatureImageBase64).startsWith(KV_SIG_REF_PREFIX)) {
    const resolvedSig = await resolveSigRef(found.signatureImageBase64);
    return { ...found, signatureImageBase64: resolvedSig };
  }
  return found;
}

export async function updatePendingContractEmailMeta(id, { notificationMessageId = null, notificationSubject = null, emailAlertFailed = false, emailAlertError = null } = {}) {
  if (!id) return null;
  const store = await loadStore();
  const target = (store.pendingContracts || []).find(c => c.id === id);
  if (!target) return null;
  if (notificationMessageId) target.notificationMessageId = notificationMessageId;
  if (notificationSubject) target.notificationSubject = notificationSubject;
  if (emailAlertFailed) {
    target.emailAlertFailed = true;
    target.emailAlertError = emailAlertError || 'Unknown email dispatch error';
  }
  await saveStore(store);
  return target;
}

export async function deletePendingContract({ id }) {
  const store = await loadStore();
  const before = (store.pendingContracts || []).length;
  store.pendingContracts = (store.pendingContracts || []).filter(c => c.id !== id);
  store.demoContractSeeded = true;
  store.demoPartnerContractSeeded = true;
  store.demoClientV2Seeded = true;
  if (store.pendingContracts.length !== before) {
    await saveStore(store);
  }
  return { deleted: before - store.pendingContracts.length };
}

/**
 * Official IRIS Pay Provider Signature (one-time capture via /podpis)
 */
export async function getProviderSignatureState() {
  const store = await loadStore();
  const resolvedSig = store.providerSignatureBase64
    ? await resolveSigRef(store.providerSignatureBase64)
    : null;
  return {
    locked: Boolean(store.providerSignatureLocked),
    signatureImageBase64: resolvedSig || null,
    createdAt: store.providerSignatureCreatedAt || null
  };
}

export async function saveProviderSignature({ signatureImageBase64 }) {
  const store = await loadStore();
  if (store.providerSignatureLocked) {
    throw new Error('Официалният подпис вече е запазен и тази страница не е активна.');
  }
  const clean = String(signatureImageBase64 || '').trim();
  if (!clean || !clean.startsWith('data:image/')) {
    throw new Error('Невалиден формат на подписа.');
  }
  store.providerSignatureBase64 = clean;
  store.providerSignatureLocked = true;
  store.providerSignatureCreatedAt = new Date().toISOString();
  await saveStore(store);
  return {
    locked: true,
    createdAt: store.providerSignatureCreatedAt
  };
}

/**
 * Romanian Dashboard Notifications (lightweight list of newly signed RO contracts)
 */
export async function recordPendingRoNotification({ companyName, isPartner = false, isDemo = false, contractId = null }) {
  const store = await loadStore();
  const entry = {
    id: `ro_n_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    companyName: String(companyName || '—').trim(),
    isPartner: Boolean(isPartner),
    isDemo: Boolean(isDemo),
    contractId: contractId || null,
    createdAt: new Date().toISOString()
  };
  store.pendingRoNotifications.unshift(entry);
  store.demoRoNotificationSeeded = true;
  await saveStore(store);
  return entry;
}

export async function getPendingRoNotifications() {
  const store = await loadStore();
  return (store.pendingRoNotifications || []).slice();
}

export async function deletePendingRoNotification({ id }) {
  const store = await loadStore();
  const before = (store.pendingRoNotifications || []).length;
  store.pendingRoNotifications = (store.pendingRoNotifications || []).filter(n => n.id !== id);
  store.demoRoNotificationSeeded = true;
  if (store.pendingRoNotifications.length !== before) {
    await saveStore(store);
  }
  return { deleted: before - store.pendingRoNotifications.length };
}
