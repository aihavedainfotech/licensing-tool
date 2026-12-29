const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '.env') })

const express = require('express')
const cors = require('cors')
const fs = require('fs')
const crypto = require('crypto')
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3')
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')
const { v4: uuidv4 } = require('uuid')
const XLSX = require('xlsx')
const multer = require('multer')
const { PDFParse } = require('pdf-parse')
const { GoogleGenAI } = require('@google/genai');
const { executeOracleRoleRemediation, executeHierarchyRemediation, executeValidatedHierarchyPlan, getJobStatus, getAllJobs, captureLivePreviewFrame } = require('./services/oracleSecurityRpa');
const { buildRemediationPlan, normalizeRoleType } = require('./services/roleHierarchy');
const { verifyRoleByCode, checkRoleCodeConflictInOracle, verifyRolesBatch, suggestAvailableCustomRole } = require('./services/oracleRoleDiscovery');
const { isXlsxZipBuffer, streamXlsxRows } = require('./services/xlsxStreamingReader');

const hierarchyPlans = new Map();

function checkLiveOracleWriteAllowed() {
  if (process.env.REMEDIATION_READ_ONLY === 'true') {
    return {
      allowed: false,
      status: 423,
      error: 'REMEDIATION_READ_ONLY=true is active. Live Oracle write operations are disabled.'
    };
  }
  if (process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED !== 'true') {
    return {
      allowed: false,
      status: 423,
      error: 'Live Oracle modifications are disabled. Set ORACLE_LIVE_MODIFICATIONS_ENABLED=true in backend/.env to enable RPA writes.'
    };
  }
  return { allowed: true };
}

const genAI = new GoogleGenAI({
  vertexai: true,
  project: process.env.GCP_PROJECT_ID || 'project-b7e4de28-72cd-4ca3-92a',
  location: 'us-central1',
});

const DEEPSEEK_TIMEOUT_MS = Number(process.env.DEEPSEEK_TIMEOUT_MS) || 20000;
const AI_INSIGHT_CACHE_TTL_MS = Number(process.env.AI_INSIGHT_CACHE_TTL_MS) || (6 * 60 * 60 * 1000);
const MAX_AI_INSIGHT_CACHE = 500;
let privilegesConfigVersion = 0;
const aiInsightCache = new Map();
const aiInsightInFlight = new Map();

function invalidateAiInsightCache() {
  privilegesConfigVersion++;
  aiInsightCache.clear();
  aiInsightInFlight.clear();
}

function getAiInsightCache(key) {
  const entry = aiInsightCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > AI_INSIGHT_CACHE_TTL_MS) {
    aiInsightCache.delete(key);
    return null;
  }
  aiInsightCache.delete(key);
  aiInsightCache.set(key, entry);
  return entry.data;
}

function setAiInsightCache(key, data) {
  if (aiInsightCache.has(key)) aiInsightCache.delete(key);
  while (aiInsightCache.size >= MAX_AI_INSIGHT_CACHE) {
    const oldestKey = aiInsightCache.keys().next().value;
    aiInsightCache.delete(oldestKey);
  }
  aiInsightCache.set(key, { data, storedAt: Date.now() });
}

function getPrivilegeCacheContext(privilegeName, serviceName, configData) {
  const pUp = String(privilegeName || '').trim().toUpperCase();
  const sLow = String(serviceName || '').trim().toLowerCase();
  let inCatalog = 0;
  if (Array.isArray(configData)) {
    for (const svc of configData) {
      const name = String(svc?.service_name || svc?.serviceName || '').trim().toLowerCase();
      if (sLow && name && name !== sLow && !name.includes(sLow) && !sLow.includes(name)) continue;
      for (const entry of Array.isArray(svc?.privileges) ? svc.privileges : []) {
        const code = String(typeof entry === 'string' ? entry : (entry?.code || entry?.privilege || '')).trim().toUpperCase();
        if (code === pUp) { inCatalog = 1; break; }
      }
      if (inCatalog) break;
    }
  }
  return `v${privilegesConfigVersion}:cat${inCatalog}`;
}

async function generateAIContent(selectedModel, systemPrompt, userPrompt, temperature, isJson, options = {}) {
  if (selectedModel.startsWith('gemini')) {
    const resp = await genAI.models.generateContent({
      model: selectedModel,
      contents: userPrompt || 'Proceed.',
      config: {
        temperature,
        responseMimeType: isJson ? "application/json" : "text/plain",
        systemInstruction: systemPrompt,
      }
    });
    const content = resp.text;

    // Parse usage
    const usageMetadata = resp.usageMetadata || {};
    return {
      content,
      usage: {
        prompt_tokens: usageMetadata.promptTokenCount || 0,
        completion_tokens: usageMetadata.candidatesTokenCount || 0,
        total_tokens: usageMetadata.totalTokenCount || 0,
      }
    };
  } else {
    // DeepSeek
    const messages = [{ role: 'system', content: systemPrompt }];
    if (userPrompt) {
      messages.push({ role: 'user', content: userPrompt });
    }

    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEEPSEEK_TIMEOUT_MS;
    const maxTokens = Number(options.maxTokens) > 0 ? Number(options.maxTokens) : undefined;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const bodyPayload = {
      model: selectedModel,
      messages,
      temperature,
      ...(isJson ? { response_format: { type: 'json_object' } } : {}),
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    };

    try {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text();
        const err = new Error(`DeepSeek API Error (HTTP ${response.status}): ${errText}`);
        err.status = response.status === 429 ? 429 : 502;
        throw err;
      }

      const data = await response.json();
      return {
        content: data.choices[0].message.content,
        usage: data.usage
      };
    } catch (err) {
      if (timedOut || err?.name === 'AbortError') {
        const timeoutErr = new Error(
          timedOut
            ? `DeepSeek API request timed out after ${Math.round(timeoutMs / 1000)}s. Please retry.`
            : 'AI insight request was cancelled.'
        );
        timeoutErr.code = timedOut ? 'DEEPSEEK_TIMEOUT' : 'ABORTED';
        timeoutErr.status = timedOut ? 504 : 499;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
// Configure multer for memory storage
const upload = multer({ storage: multer.memoryStorage() })

/* Ã¢â€â‚¬Ã¢â€â‚¬ Validate required env vars on startup Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
const REQUIRED = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'S3_BUCKET_NAME']
const missing = REQUIRED.filter(k => !process.env[k])
if (missing.length) {
  console.error('Ã¢ÂÅ’  Missing required environment variables:', missing.join(', '))
  console.error('    Copy server/.env.example Ã¢â€ â€™ server/.env and fill in your values.')
  process.exit(1)
}

const PORT = Number(process.env.PORT) || 3001
const HOST = process.env.HOST || '0.0.0.0'
const IS_PRODUCTION = process.env.NODE_ENV === 'production'
const BUCKET = process.env.S3_BUCKET_NAME
const RAW_FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || (IS_PRODUCTION ? '' : 'http://localhost:5173')
const CONFIGURED_ORIGINS = RAW_FRONTEND_ORIGIN
  .split(',')
  .map(o => o.trim().replace(/\/+$/, ''))
  .filter(Boolean)
const ORIGIN = CONFIGURED_ORIGINS[0] || ''
const CONFIG_S3_KEY = 'config/oracle_fusion_services_privileges.json'

/* Ã¢â€â‚¬Ã¢â€â‚¬ AWS S3 client Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
})

/* ── High-Performance In-Memory Buffer & Config Caches ────────────────────── */
const uploadedBuffersCache = new Map();

function cacheUploadedBuffer(key, buffer) {
  uploadedBuffersCache.delete(key);
  uploadedBuffersCache.set(key, { buffer, timestamp: Date.now() });
  // Prune expired (> 45 mins) and cap total cached buffers to keep V8/RSS memory lean
  const now = Date.now();
  for (const [k, v] of uploadedBuffersCache.entries()) {
    if (now - v.timestamp > 45 * 60 * 1000) uploadedBuffersCache.delete(k);
  }
  const MAX_CACHE_BYTES = 150 * 1024 * 1024;
  let totalBytes = 0;
  for (const v of uploadedBuffersCache.values()) totalBytes += v.buffer?.length || 0;
  while ((uploadedBuffersCache.size > 6 || totalBytes > MAX_CACHE_BYTES) && uploadedBuffersCache.size > 1) {
    const oldestKey = uploadedBuffersCache.keys().next().value;
    const oldest = uploadedBuffersCache.get(oldestKey);
    totalBytes -= oldest?.buffer?.length || 0;
    uploadedBuffersCache.delete(oldestKey);
  }
}

function getCachedBuffer(key) {
  if (!key) return null;
  const item = uploadedBuffersCache.get(key);
  if (!item) return null;
  if (Date.now() - item.timestamp > 45 * 60 * 1000) {
    uploadedBuffersCache.delete(key);
    return null;
  }
  return item.buffer;
}

let cachedPrivilegesConfig = null;
let cachedCostSheetData = null;

async function getCostSheetData() {
  if (cachedCostSheetData && Array.isArray(cachedCostSheetData)) return cachedCostSheetData;
  try {
    const buf = await s3ToBuffer('config/global_cost_sheet_data.json');
    cachedCostSheetData = JSON.parse(buf.toString('utf-8'));
    console.log(`✅ Loaded global cost sheet data: ${cachedCostSheetData.length} prices`);
    return cachedCostSheetData;
  } catch (e) {
    console.log('⚠️ No global cost sheet data found. Proceeding without costs.');
    return [];
  }
}

async function getPrivilegesConfig() {
  if (cachedPrivilegesConfig && Array.isArray(cachedPrivilegesConfig)) return cachedPrivilegesConfig;
  try {
    console.log(`⚙️    Fetching config from S3: ${CONFIG_S3_KEY}`);
    const buf = await s3ToBuffer(CONFIG_S3_KEY);
    const parsedConfig = JSON.parse(buf.toString('utf-8'));
    cachedPrivilegesConfig = parsedConfig.services || parsedConfig;
    return cachedPrivilegesConfig;
  } catch (err) {
    console.warn(`⚠️    Config not found in S3 or error reading it:`, err.message);
    return [];
  }
}

async function getBuffer(key) {
  if (!key) return null;
  const fast = getCachedBuffer(key);
  if (fast) {
    console.log(`⚡ [Fast Buffer Cache] Instant 0ms load for: ${key}`);
    return fast;
  }
  console.log(`📥 [S3 Fetch] Downloading from S3: ${key}`);
  const buf = await s3ToBuffer(key);
  cacheUploadedBuffer(key, buf);
  return buf;
}


/* Ã¢â€â‚¬Ã¢â€â‚¬ Express app Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
const app = express()

const allowedOrigins = new Set(
  IS_PRODUCTION
    ? CONFIGURED_ORIGINS
    : ['http://localhost:5173', 'http://localhost:5175', ...CONFIGURED_ORIGINS]
)

const corsOptions = {
  origin: function (origin, callback) {
    // Allow non-browser requests (health probes, curl, server-to-server) with no Origin header
    if (!origin) return callback(null, true)
    const normalized = origin.trim().replace(/\/+$/, '')
    if (allowedOrigins.has(normalized)) return callback(null, true)
    // Allow arbitrary localhost / 127.0.0.1 ports ONLY outside production
    if (!IS_PRODUCTION && (normalized.startsWith('http://localhost:') || normalized.startsWith('http://127.0.0.1:'))) {
      return callback(null, true)
    }
    return callback(null, false)
  },
  methods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-API-Key', 'Accept', 'Origin'],
  credentials: true,
}

app.use(cors(corsOptions))
app.options('*', cors(corsOptions))

// Application-level session auth & short-lived proof-token protection.
// Permanent secrets (APP_ADMIN_PASSWORD, API_AUTH_TOKEN, SESSION_SECRET) stay exclusively on the backend.
const SESSION_COOKIE_NAME = 'lt_session'
const SESSION_TTL_MS = 8 * 60 * 60 * 1000 // 8 hours
const PROOF_TOKEN_TTL_MS = 2 * 60 * 60 * 1000 // 2 hours
const PROOF_SIGNING_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex')
const authSessions = new Map() // token -> { username, role, createdAt, expiresAt }
const loginAttemptsByIp = new Map() // ip -> { count, windowStart }

function getAuthConfig() {
  const adminPassword = String(process.env.APP_ADMIN_PASSWORD || process.env.API_AUTH_TOKEN || '').trim()
  const adminUsername = String(process.env.APP_ADMIN_USERNAME || 'admin').trim()
  const apiToken = String(process.env.API_AUTH_TOKEN || '').trim()
  const authConfigured = Boolean(adminPassword || apiToken)
  const authRequired = authConfigured || (IS_PRODUCTION && process.env.ALLOW_UNAUTHENTICATED_API !== 'true')
  return { adminUsername, adminPassword, apiToken, authConfigured, authRequired }
}

function isSafeTokenEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8')
  const b = Buffer.from(String(expected || ''), 'utf8')
  if (a.length === 0 || a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function parseCookies(cookieHeader) {
  const out = {}
  String(cookieHeader || '').split(';').forEach(part => {
    const idx = part.indexOf('=')
    if (idx <= 0) return
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  })
  return out
}

function createSessionSid(sessionToken) {
  return crypto.createHash('sha256').update(String(sessionToken || '')).digest('hex').slice(0, 24)
}

function isAllowedOriginHeader(originHeader) {
  if (!originHeader) return false
  let normalized = ''
  try {
    const parsed = new URL(originHeader)
    normalized = `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, '')
  } catch {
    normalized = String(originHeader).trim().replace(/\/+$/, '')
  }
  if (allowedOrigins.has(normalized)) return true
  if (!IS_PRODUCTION && (normalized.startsWith('http://localhost:') || normalized.startsWith('http://127.0.0.1:'))) {
    return true
  }
  return false
}

function createProofToken(username, sid = null) {
  const payloadObj = {
    u: String(username || 'user'),
    sid: sid ? String(sid) : null,
    exp: Date.now() + PROOF_TOKEN_TTL_MS,
    scope: 'proofs',
  }
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', PROOF_SIGNING_SECRET).update(payloadB64).digest('base64url')
  return `${payloadB64}.${sig}`
}

function isActiveSessionSid(sid) {
  if (!sid) return false
  pruneExpiredSessions()
  const { authRequired } = getAuthConfig()
  if (!authRequired && sid === 'local-dev') return true
  for (const sess of authSessions.values()) {
    if (sess && sess.sid === sid && sess.expiresAt > Date.now()) return true
  }
  return false
}

function verifyProofToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false
  const [payloadB64, sig] = token.split('.')
  if (!payloadB64 || !sig) return false
  const expectedSig = crypto.createHmac('sha256', PROOF_SIGNING_SECRET).update(payloadB64).digest('base64url')
  if (!isSafeTokenEqual(sig, expectedSig)) return false
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
    if (payload.scope !== 'proofs' || Number(payload.exp) <= Date.now()) return false
    // Fail-closed: proof token must be bound to an active non-revoked session (invalidated on logout)
    if (!payload.sid || !isActiveSessionSid(payload.sid)) return false
    return true
  } catch {
    return false
  }
}

function pruneExpiredSessions() {
  const now = Date.now()
  for (const [k, s] of authSessions.entries()) {
    if (!s || s.expiresAt <= now) authSessions.delete(k)
  }
}

function extractRequestAuthUser(req) {
  pruneExpiredSessions()
  const { apiToken } = getAuthConfig()
  const authHeader = String(req.headers.authorization || '')
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : ''
  const apiKeyHeader = String(req.headers['x-api-key'] || '').trim()
  const cookies = parseCookies(req.headers.cookie)
  const cookieToken = cookies[SESSION_COOKIE_NAME] || ''

  // Check opaque server-issued session token first (header or HttpOnly cookie)
  if (bearerToken && authSessions.has(bearerToken)) {
    const sess = authSessions.get(bearerToken)
    if (sess.expiresAt > Date.now()) {
      return { username: sess.username, role: sess.role, sessionToken: bearerToken, sid: sess.sid, authMethod: 'bearer' }
    }
    authSessions.delete(bearerToken)
  }
  if (cookieToken && authSessions.has(cookieToken)) {
    const sess = authSessions.get(cookieToken)
    if (sess.expiresAt > Date.now()) {
      return { username: sess.username, role: sess.role, sessionToken: cookieToken, sid: sess.sid, authMethod: 'cookie' }
    }
    authSessions.delete(cookieToken)
  }

  // Server-to-server static API token (never embedded in browser)
  if (apiToken && (isSafeTokenEqual(bearerToken, apiToken) || isSafeTokenEqual(apiKeyHeader, apiToken))) {
    return { username: 'api-client', role: 'admin', sessionToken: null, sid: 'api-client', authMethod: 'api-key' }
  }

  return null
}

function setSessionCookie(res, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000)
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    IS_PRODUCTION ? 'SameSite=None' : 'SameSite=Lax',
  ]
  if (IS_PRODUCTION) attrs.push('Secure')
  res.setHeader('Set-Cookie', attrs.join('; '))
}

function clearSessionCookie(res) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    IS_PRODUCTION ? 'SameSite=None' : 'SameSite=Lax',
  ]
  if (IS_PRODUCTION) attrs.push('Secure')
  res.setHeader('Set-Cookie', attrs.join('; '))
}

function requireApiAuth(req, res, next) {
  if (
    req.method === 'OPTIONS' ||
    req.path === '/health' ||
    req.path === '/api/health' ||
    req.path === '/auth/login' ||
    req.path === '/auth/logout' ||
    req.path === '/auth/me'
  ) {
    return next()
  }
  const { authConfigured, authRequired } = getAuthConfig()
  if (!authRequired) {
    req.authUser = { username: 'local-dev', role: 'admin' }
    return next()
  }
  if (!authConfigured) {
    return res.status(503).json({
      error: 'API authentication is not configured for production. Set APP_ADMIN_PASSWORD (or API_AUTH_TOKEN) on the backend.',
    })
  }
  const user = extractRequestAuthUser(req)
  if (user) {
    // CSRF protection: state-changing requests authenticated solely via cookie must originate from an allowed Origin/Referer
    const isStateChanging = !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    if (isStateChanging && user.authMethod === 'cookie') {
      const origin = String(req.headers.origin || req.headers.referer || '').trim()
      if (!isAllowedOriginHeader(origin)) {
        return res.status(403).json({ error: 'Forbidden: cross-site cookie-authenticated request rejected (CSRF protection).' })
      }
    }
    req.authUser = user
    return next()
  }
  return res.status(401).json({ error: 'Unauthorized: please sign in to access this resource.' })
}

function requireAdmin(req, res, next) {
  if (!req.authUser || req.authUser.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden: administrator authorization required.' })
  }
  return next()
}

function requireProofAuth(req, res, next) {
  const { authRequired, authConfigured } = getAuthConfig()
  if (!authRequired) return next()
  if (!authConfigured) return res.status(503).json({ error: 'Authentication not configured.' })
  const user = extractRequestAuthUser(req)
  if (user) return next()
  const proofToken = String(req.query?.pt || '').trim()
  if (verifyProofToken(proofToken)) return next()
  return res.status(401).json({ error: 'Unauthorized: sign in to view proof screenshots.' })
}

app.use(express.json({ limit: '50mb' }))
app.use(express.urlencoded({ extended: true, limit: '50mb' }))

/* ── Application Authentication Routes ──────────────────────────────────────── */
app.get('/api/auth/me', (req, res) => {
  const { authRequired, authConfigured } = getAuthConfig()
  if (!authRequired) {
    return res.json({
      authRequired: false,
      authenticated: true,
      user: { username: 'local-dev', role: 'admin' },
      proofToken: createProofToken('local-dev', 'local-dev'),
    })
  }
  if (!authConfigured) {
    return res.status(503).json({
      authRequired: true,
      authenticated: false,
      user: null,
      error: 'Authentication is not configured on the backend (set APP_ADMIN_PASSWORD).',
    })
  }
  const user = extractRequestAuthUser(req)
  if (!user) {
    return res.json({ authRequired: true, authenticated: false, user: null, proofToken: null })
  }
  return res.json({
    authRequired: true,
    authenticated: true,
    user: { username: user.username, role: user.role },
    proofToken: createProofToken(user.username, user.sid),
  })
})

app.post('/api/auth/login', (req, res) => {
  const { adminUsername, adminPassword, authConfigured } = getAuthConfig()
  if (!authConfigured) {
    return res.status(503).json({ error: 'Authentication is not configured on the backend.' })
  }
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown')
  const now = Date.now()
  const rec = loginAttemptsByIp.get(ip) || { count: 0, windowStart: now }
  if (now - rec.windowStart > 15 * 60 * 1000) {
    rec.count = 0
    rec.windowStart = now
  }
  if (rec.count >= 10) {
    return res.status(429).json({ error: 'Too many failed login attempts. Please wait 15 minutes and try again.' })
  }

  const submittedUser = String(req.body?.username || '').trim()
  const submittedPass = String(req.body?.password || '')
  const userOk = isSafeTokenEqual(submittedUser, adminUsername)
  const passOk = isSafeTokenEqual(submittedPass, adminPassword)
  if (!userOk || !passOk) {
    rec.count += 1
    loginAttemptsByIp.set(ip, rec)
    return res.status(401).json({ error: 'Invalid username or password.' })
  }

  loginAttemptsByIp.delete(ip)
  const token = crypto.randomBytes(32).toString('hex')
  const sid = createSessionSid(token)
  const expiresAt = now + SESSION_TTL_MS
  authSessions.set(token, { username: adminUsername, role: 'admin', sid, createdAt: now, expiresAt })
  setSessionCookie(res, token)
  return res.json({
    authenticated: true,
    token,
    user: { username: adminUsername, role: 'admin' },
    expiresAt: new Date(expiresAt).toISOString(),
    proofToken: createProofToken(adminUsername, sid),
  })
})

app.post('/api/auth/logout', (req, res) => {
  const user = extractRequestAuthUser(req)
  if (user?.sessionToken) authSessions.delete(user.sessionToken)
  clearSessionCookie(res)
  return res.json({ success: true })
})

app.use('/api', requireApiAuth)
app.use('/api/settings/oracle-credentials', requireAdmin)
app.delete('/api/settings/privileges', requireAdmin)
app.delete('/api/settings/costsheet', requireAdmin)
app.use('/api/remediation', requireAdmin)
app.use('/api/sod/remediate', requireAdmin)
app.use('/proofs', requireProofAuth, express.static(path.join(__dirname, 'public', 'proofs')))

/* ── Document Upload Multer Configuration ─────────────────────────────────── */
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB max file size
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase()
    const allowedExts = ['.xlsx', '.xls', '.pdf', '.csv', '.docx']
    const allowedMimes = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/pdf',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/octet-stream',
    ]

    if (allowedExts.includes(ext) || allowedMimes.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error(`File type "${file.mimetype || ext}" is not allowed. Supported formats: ${allowedExts.join(', ')}`))
    }
  },
})

/* ── Health check (Oracle-independent & always public) ──────────────────────── */
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'licensing-tool-backend',
    environment: IS_PRODUCTION ? 'production' : 'development',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    bucket: BUCKET,
    region: process.env.AWS_REGION,
    readOnlyMode: process.env.REMEDIATION_READ_ONLY === 'true',
  })
})

/* ── POST /api/upload
     Multipart form data:  file: File
     Uploads document to S3 bucket (uploads/<uuid>_<filename>)
     Returns: { success: true, s3Key: string, filename: string, size: number, mimetype: string }
─────────────────────────────────────────────────────────────────────────── */
app.post('/api/upload', (req, res, next) => {
  documentUpload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      console.warn(`⚠️  [Upload] Multer error: ${err.code} - ${err.message}`)
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File size exceeds maximum limit of 100MB.' })
      }
      return res.status(400).json({ error: `File upload error: ${err.message}` })
    } else if (err) {
      console.warn(`⚠️  [Upload] Validation error: ${err.message}`)
      return res.status(400).json({ error: err.message })
    }
    next()
  })
}, async (req, res) => {
  try {
    if (!req.file) {
      console.warn('⚠️  [Upload] No file attached in request')
      return res.status(400).json({ error: 'No file uploaded. Please select a file.' })
    }

    const originalName = req.file.originalname || 'document.bin'
    const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_')
    const s3Key = `uploads/${uuidv4()}_${safeName}`

    // Infer content type if octet-stream or missing
    let contentType = req.file.mimetype
    if (!contentType || contentType === 'application/octet-stream') {
      const ext = path.extname(originalName).toLowerCase()
      const mimeMap = {
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.xls': 'application/vnd.ms-excel',
        '.pdf': 'application/pdf',
        '.csv': 'text/csv',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }
      contentType = mimeMap[ext] || 'application/octet-stream'
    }

    console.log(`📤 [Upload] Uploading "${originalName}" (${req.file.size} bytes, ${contentType}) to S3: ${s3Key}`)

    const command = new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      Body: req.file.buffer,
      ContentType: contentType,
    })

    await s3.send(command)
    cacheUploadedBuffer(s3Key, req.file.buffer)

    console.log(`✅ [Upload] Successfully saved to S3 bucket "${BUCKET}": ${s3Key}`)
    return res.status(200).json({
      success: true,
      message: 'File successfully uploaded and stored in S3.',
      s3Key,
      filename: originalName,
      size: req.file.size,
      mimetype: contentType,
    })
  } catch (err) {
    console.error('❌ [Upload] Failed to upload document to S3:', err)
    return res.status(500).json({
      error: `Failed to upload document to S3: ${err.message || 'Unknown server error'}`,
    })
  }
})

app.post('/api/presigned-url', async (req, res) => {
  try {
    const { filename, contentType } = req.body

    if (!filename || !contentType) {
      return res.status(400).json({ error: 'filename and contentType are required' })
    }

    // Validate allowed types
    const ALLOWED_TYPES = [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv',
      'application/vnd.ms-excel',
      'application/json',
    ]
    if (!ALLOWED_TYPES.includes(contentType)) {
      return res.status(400).json({ error: `File type "${contentType}" is not allowed.` })
    }

    // Build a unique S3 key:  uploads/<uuid>_<original-filename>
    const ext = filename.includes('.') ? filename.split('.').pop() : 'bin'
    const s3Key = `uploads/${uuidv4()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`

    const command = new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      ContentType: contentType,
    })

    // Presigned URL valid for 10 minutes
    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 600 })

    console.log(`Ã¢Å“â€¦  Presigned URL issued for: ${s3Key}`)
    return res.json({ uploadUrl, s3Key })

  } catch (err) {
    console.error('Error generating presigned URL:', err)
    return res.status(500).json({ error: 'Failed to generate upload URL. Check server logs.' })
  }
})

/* ---------------------------------- DELETE /api/file
     Body:  { s3Key: string }
     Deletes a file from S3 (called when user clicks "Remove")
------------------------------------------------------------------------------------------------------------------------- */
app.delete('/api/file', async (req, res) => {
  try {
    const { s3Key } = req.body
    if (!s3Key) return res.status(400).json({ error: 's3Key is required' })

    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: s3Key }))
    console.log(`🗑️   Deleted from S3: ${s3Key}`)
    return res.json({ success: true })
  } catch (err) {
    console.error('Error deleting file:', err)
    return res.status(500).json({ error: 'Failed to delete file.' })
  }
})

/* Ã¢â€â‚¬Ã¢â€â‚¬ In-memory result cache Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
const ANALYSIS_CACHE_FILE = path.join(__dirname, 'config/analysis_results_cache.json');
const MAX_EAGER_CACHE_BYTES = Number(process.env.MAX_EAGER_CACHE_BYTES) || (40 * 1024 * 1024);

function formatMemoryMb() {
  const m = process.memoryUsage();
  const mb = (n) => (n / 1048576).toFixed(1);
  return `rss=${mb(m.rss)}MB heapUsed=${mb(m.heapUsed)}MB heapTotal=${mb(m.heapTotal)}MB external=${mb(m.external)}MB`;
}

function logMemoryUsage(stage) {
  console.log(`📊 [Memory] ${stage}: ${formatMemoryMb()}`);
}

function expandCompactEmployeeTuple(entry) {
  if (Array.isArray(entry)) {
    const login = String(entry[0] || '');
    const status = entry[1] === 0 ? 'inactive' : 'active';
    return {
      id: login,
      name: login,
      email: `${login.toLowerCase()}@corp.com`,
      department: '',
      status,
      avatar: login.slice(0, 2).toUpperCase(),
    };
  }
  return entry;
}

function compactHierarchyRowsList(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const edgeMap = new Map();
  for (const h of rows) {
    if (!h) continue;
    const key = `${h.ROLE_CODE || ''}|${h.ASSIGNED_ROLE_CODE || ''}|${h.HIERARCHY_PATH || ''}|${h.RELATIONSHIP_TYPE || ''}|${h.CYCLE_DETECTED || false}`;
    let edge = edgeMap.get(key);
    if (!edge) {
      const { EMPLOYEE_LOGIN, EMPLOYEE_LOGINS, ...rest } = h;
      edge = { ...rest, _logins: new Set() };
      edgeMap.set(key, edge);
    }
    if (Array.isArray(h.EMPLOYEE_LOGINS)) {
      for (const l of h.EMPLOYEE_LOGINS) if (l) edge._logins.add(l);
    } else if (h.EMPLOYEE_LOGIN) {
      edge._logins.add(h.EMPLOYEE_LOGIN);
    }
  }
  const out = [];
  for (const edge of edgeMap.values()) {
    const logins = [...edge._logins];
    delete edge._logins;
    if (logins.length > 0) edge.EMPLOYEE_LOGINS = logins;
    out.push(edge);
  }
  return out;
}

function compactAnalysisResultInPlace(data) {
  if (!data || !Array.isArray(data.services)) return data;
  for (const svc of data.services) {
    for (const priv of svc.privileges || []) {
      for (const role of priv.roles || []) {
        if (Array.isArray(role.employees) && role.employees.length > 0 && !Array.isArray(role.employees[0])) {
          role.employees = role.employees.map(e => [e.id, e.status === 'inactive' ? 0 : 1]);
        }
        if (Array.isArray(role.hierarchyRows) && role.hierarchyRows.length > 0) {
          role.hierarchyRows = compactHierarchyRowsList(role.hierarchyRows);
        }
      }
    }
  }
  data._compact = true;
  return data;
}

function writeChunkWithBackpressure(writable, chunk) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      writable.removeListener('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      writable.removeListener('error', onError);
      resolve();
    };
    try {
      const ok = writable.write(chunk);
      if (ok) resolve();
      else {
        writable.once('drain', onDrain);
        writable.once('error', onError);
      }
    } catch (err) {
      reject(err);
    }
  });
}

async function streamAnalysisResultJson(result, writable, { expandEmployees = false } = {}) {
  const services = Array.isArray(result?.services) ? result.services : [];
  const header = `{"processedAt":${JSON.stringify(result?.processedAt || new Date().toISOString())},"totalLicences":${JSON.stringify(result?.totalLicences || 0)}${expandEmployees ? '' : ',"_compact":true'},"services":[`;
  await writeChunkWithBackpressure(writable, header);

  for (let si = 0; si < services.length; si++) {
    const svc = services[si];
    const { privileges = [], ...svcMeta } = svc;
    const svcPrefix = `${si > 0 ? ',' : ''}${JSON.stringify(svcMeta).slice(0, -1)},"privileges":[`;
    await writeChunkWithBackpressure(writable, svcPrefix);

    for (let pi = 0; pi < privileges.length; pi++) {
      const priv = privileges[pi];
      const { roles = [], ...privMeta } = priv;
      const privPrefix = `${pi > 0 ? ',' : ''}${JSON.stringify(privMeta).slice(0, -1)},"roles":[`;
      await writeChunkWithBackpressure(writable, privPrefix);

      for (let ri = 0; ri < roles.length; ri++) {
        const role = roles[ri];
        const { employees = [], ...roleMeta } = role;
        const rolePrefix = `${ri > 0 ? ',' : ''}${JSON.stringify(roleMeta).slice(0, -1)},"employees":[`;
        await writeChunkWithBackpressure(writable, rolePrefix);

        const BATCH = 250;
        for (let ei = 0; ei < employees.length; ei += BATCH) {
          const end = Math.min(employees.length, ei + BATCH);
          const parts = new Array(end - ei);
          for (let j = ei; j < end; j++) {
            const emp = expandEmployees ? expandCompactEmployeeTuple(employees[j]) : employees[j];
            parts[j - ei] = JSON.stringify(emp);
          }
          await writeChunkWithBackpressure(writable, `${ei > 0 ? ',' : ''}${parts.join(',')}`);
        }
        await writeChunkWithBackpressure(writable, ']}');
      }
      await writeChunkWithBackpressure(writable, ']}');
    }
    await writeChunkWithBackpressure(writable, ']}');
  }

  await writeChunkWithBackpressure(writable, ']}');
}

async function persistAnalysisCacheStreaming(result) {
  const tmpFile = `${ANALYSIS_CACHE_FILE}.tmp`;
  const ws = fs.createWriteStream(tmpFile, { encoding: 'utf8' });
  const finished = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });
  try {
    await streamAnalysisResultJson(result, ws, { expandEmployees: false });
    ws.end();
    await finished;
    await fs.promises.rename(tmpFile, ANALYSIS_CACHE_FILE);
    const st = await fs.promises.stat(ANALYSIS_CACHE_FILE);
    console.log(`💾 Persisted compact analysis cache (${(st.size / 1048576).toFixed(2)} MB). ${formatMemoryMb()}`);
  } catch (err) {
    ws.destroy();
    fs.promises.unlink(tmpFile).catch(() => {});
    console.warn('Could not persist analysis_results_cache.json in background:', err.message);
  }
}

let cachedResult = null;
try {
  if (fs.existsSync(ANALYSIS_CACHE_FILE)) {
    const cacheSize = fs.statSync(ANALYSIS_CACHE_FILE).size;
    if (cacheSize > MAX_EAGER_CACHE_BYTES) {
      console.warn(`⚠️ Skipping eager load of oversized analysis_results_cache.json (${(cacheSize / 1048576).toFixed(1)} MB > ${(MAX_EAGER_CACHE_BYTES / 1048576).toFixed(0)} MB limit) to protect memory. Re-run analysis to regenerate the compact cache.`);
    } else {
      const loaded = JSON.parse(fs.readFileSync(ANALYSIS_CACHE_FILE, 'utf8'));
      cachedResult = loaded && loaded._compact ? loaded : compactAnalysisResultInPlace(loaded);
      console.log(`✅ Loaded cached analysis result from disk (${(cacheSize / 1048576).toFixed(2)} MB): ${cachedResult.services?.length || 0} services, ${cachedResult.totalLicences || 0} licences. ${formatMemoryMb()}`);
    }
  }
} catch (e) {
  console.warn('Could not load analysis_results_cache.json:', e.message);
}

/* Ã¢â€â‚¬Ã¢â€â‚¬ Helper: stream S3 object to Buffer Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
async function s3ToBuffer(s3Key) {
  const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: s3Key })
  const resp = await s3.send(cmd)
  const chunks = []
  for await (const chunk of resp.Body) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/* Ã¢â€â‚¬Ã¢â€â‚¬ Helper: pick newest XLSX from uploads/ Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ */
async function findLatestXlsx() {
  const list = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: 'uploads/' }))
  const files = (list.Contents || []).filter(o => o.Key.endsWith('.xlsx') || o.Key.endsWith('.csv'))
  if (!files.length) return null
  files.sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified))
  return files[0].Key
}

/* Ã¢â€ â‚¬Ã¢â€ â‚¬ Licence engine Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬Ã¢â€ â‚¬ */
//  Input rows: [{ SERVICE, USER_LOGIN, PRIVILEGE_NAME, ROLE_NAME, ROLE_CODE }]
//  Input costConfig: Parsed JSON array/object containing costed privileges per service
//  Rules:
//   - Only privileges listed in the JSON config consume a licence.
//   - One employee with N costed privileges from the SAME service = 1 licence.
//   - Output: hierarchy SERVICE → PRIVILEGE_NAME → ROLE_NAME → employees[]
function createHierarchyBuilder(costConfig, costData = [], subscribedData = new Map(), activeStatusMap = new Map()) {
  // Handle both Map (legacy) and object { skuMap, nameMap, entries }
  let subSkuMap = new Map();
  let subNameMap = new Map();
  let subEntries = [];

  if (subscribedData instanceof Map) {
    subSkuMap = subscribedData;
  } else if (subscribedData && typeof subscribedData === 'object') {
    subSkuMap = subscribedData.skuMap || new Map();
    subNameMap = subscribedData.nameMap || new Map();
    subEntries = subscribedData.entries || [];
  }

  // Build a fast lookup for costed privileges from the JSON config
  // Assumes JSON structure: [{ service_name: "...", privileges: ["Priv A", "Priv B"] }]
  // Create a reverse mapping from Privilege -> Array<Service Name>
  const privToServices = new Map()
  const knownServices = new Set()
  if (Array.isArray(costConfig)) {
    for (const item of costConfig) {
      const sName = (item.service_name || item.serviceName || item.SERVICE || '').trim()
      if (sName) knownServices.add(sName)
      const privs = Array.isArray(item.privileges) ? item.privileges : (item.PRIVILEGES || [])
      if (sName && privs.length > 0) {
        for (const p of privs) {
          let pName = '';
          if (typeof p === 'string') pName = p.trim();
          else if (typeof p === 'object' && p.privilege) pName = p.privilege.trim();

          if (pName) {
            if (!privToServices.has(pName)) privToServices.set(pName, new Set());
            privToServices.get(pName).add(sName);
          }
        }
      }
    }
  }

  // Service colour palette
  const PALETTE = [
    { color: '#1d6fa4', bg: 'linear-gradient(135deg,#eff8ff,#dbeafe)' },
    { color: '#059669', bg: 'linear-gradient(135deg,#f0fdf4,#dcfce7)' },
    { color: '#7c3aed', bg: 'linear-gradient(135deg,#faf5ff,#ede9fe)' },
    { color: '#d97706', bg: 'linear-gradient(135deg,#fffbeb,#fef3c7)' },
    { color: '#0891b2', bg: 'linear-gradient(135deg,#ecfeff,#cffafe)' },
    { color: '#dc2626', bg: 'linear-gradient(135deg,#fef2f2,#fee2e2)' },
    { color: '#db2777', bg: 'linear-gradient(135deg,#fdf2f8,#fce7f3)' },
  ]

  // Step 1: Build nested maps  SERVICE -> PRIVILEGE_NAME -> ROLE_KEY (ROLE_CODE || ROLE_NAME) -> metadata + users
  // Keep the source Oracle role code, ID, type, and hierarchy rows alongside each display name;
  // key by roleCode when available so duplicate display names with different codes never collide.
  const svcMap = new Map()
  const roleMetaMap = new Map()
  const svcUserMap = new Map()
  const uniqueSvcSkuPairs = new Map()

  function addRow(row) {
    if (!row) return;
    const svcRaw = String(row.SERVICE || row['Service Name'] || '').trim()
    const sku = String(row.SKU || '').trim()
    if (svcRaw && sku && !uniqueSvcSkuPairs.has(svcRaw)) {
      uniqueSvcSkuPairs.set(svcRaw, sku)
    }

    const priv = String(row.PRIVILEGE || row.PRIVILEGE_NAME || '').trim()
    if (!priv || !privToServices.has(priv)) return;

    const user = String(row.USER_LOGIN || row.EMPLOYEE_LOGIN || '').trim()
    if (!user) return;

    const privName = String(row.PRIVILEGE_NAME || priv).trim()
    const role = String(row.ROLE_NAME || '').trim()
    const roleCode = String(row.ROLE_CODE || '').trim()
    const roleId = String(row.ROLE_ID || '').trim()
    const rawRoleType = String(row.ROLE_TYPE || '').trim()
    const roleType = rawRoleType ? normalizeRoleType(rawRoleType) : ''
    const roleCategory = String(row.ROLE_CATEGORY || '').trim()
    const relationshipType = String(row.RELATIONSHIP_TYPE || '').trim().toUpperCase()
    const assignedRoleId = String(row.ASSIGNED_ROLE_ID || '').trim()
    const assignedRoleCode = String(row.ASSIGNED_ROLE_CODE || '').trim()
    const assignedRoleName = String(row.ASSIGNED_ROLE_NAME || '').trim()
    const effectiveRoleType = String(row.EFFECTIVE_ROLE_TYPE || '').trim()
    const hierarchyPath = row.HIERARCHY_PATH || ''
    const cycleDetected = row.CYCLE_DETECTED || false

    // Filter out cross-service BI Publisher cross-join anomalies:
    // Order Management REST privileges (FOM_*, DOO_*) do not belong to Maintenance, HCM, or OTL roles
    if (priv.startsWith('FOM_') || priv.startsWith('DOO_')) {
      if (role === 'Maintenance Technician' || role === 'Time and Labor Manager REST' || role === 'GSE_HCM_RESTAPI_ACCESS_ROLE') {
        return;
      }
    }

    const roleKey = roleCode || role
    let isActive = true;
    if (activeStatusMap.size > 0) {
      const normalizedRole = role.toLowerCase().replace(/_/g, ' ');
      const key = `${user.toLowerCase()}|${normalizedRole}`;
      if (activeStatusMap.has(key)) {
        isActive = activeStatusMap.get(key);
      }
    }

    for (const svc of privToServices.get(priv)) {
      if (!svc) continue;
      if (isActive) {
        if (!svcUserMap.has(svc)) svcUserMap.set(svc, new Set())
        svcUserMap.get(svc).add(user)
      }

      if (!svcMap.has(svc)) svcMap.set(svc, new Map())
      const privMap = svcMap.get(svc)
      if (!privMap.has(priv)) privMap.set(priv, new Map())
      const roleMap = privMap.get(priv)
      if (!roleMap.has(roleKey)) roleMap.set(roleKey, new Set())
      roleMap.get(roleKey).add(user)

      const metaKey = `${svc}|${priv}|${roleKey}`
      let existingMeta = roleMetaMap.get(metaKey)
      if (!existingMeta) {
        existingMeta = {
          name: role || roleCode || '(No Role)',
          roleCode,
          roleId,
          roleType: roleType !== 'UNKNOWN' ? roleType : '',
          roleCategory,
          relationshipTypes: new Set(),
          hierarchyEdgeMap: new Map(),
        }
        roleMetaMap.set(metaKey, existingMeta)
      }
      if (!existingMeta.roleCode && roleCode) existingMeta.roleCode = roleCode
      if (!existingMeta.roleId && roleId) existingMeta.roleId = roleId
      if (!existingMeta.roleType && roleType && roleType !== 'UNKNOWN') existingMeta.roleType = roleType
      if (!existingMeta.roleCategory && roleCategory) existingMeta.roleCategory = roleCategory
      if (relationshipType) existingMeta.relationshipTypes.add(relationshipType)

      if (roleCode) {
        const relType = relationshipType || (hierarchyPath && String(hierarchyPath).includes('>') ? 'INHERITED' : 'DIRECT')
        const effAssignedCode = assignedRoleCode || roleCode
        const effPath = hierarchyPath || roleCode
        const edgeKey = `${roleCode}|${effAssignedCode}|${effPath}|${relType}|${cycleDetected}`
        let edge = existingMeta.hierarchyEdgeMap.get(edgeKey)
        if (!edge) {
          edge = {
            PRIVILEGE_CODE: priv,
            PRIVILEGE_NAME: privName,
            ROLE_ID: roleId,
            ROLE_CODE: roleCode,
            ROLE_NAME: role || roleCode,
            ROLE_TYPE: roleType || 'UNKNOWN',
            ROLE_CATEGORY: roleCategory,
            RELATIONSHIP_TYPE: relType,
            ASSIGNED_ROLE_ID: assignedRoleId,
            ASSIGNED_ROLE_CODE: effAssignedCode,
            ASSIGNED_ROLE_NAME: assignedRoleName || role || roleCode,
            EFFECTIVE_ROLE_TYPE: effectiveRoleType || roleType || 'UNKNOWN',
            HIERARCHY_PATH: effPath,
            CYCLE_DETECTED: cycleDetected,
            _logins: new Set(),
          }
          existingMeta.hierarchyEdgeMap.set(edgeKey, edge)
        }
        edge._logins.add(user)
      }
    }
  }

  function finalize({ compact = false } = {}) {
    // Also preserve SKUs from original rows for fallback mapping
    const svcToSku = new Map()
    for (const [svcRaw, sku] of uniqueSvcSkuPairs) {
      const s1 = svcRaw.toLowerCase().replace(/[\-_]/g, ' ').replace(/\s+/g, ' ').trim();
      for (const knownSvc of knownServices) {
        const s2 = knownSvc.toLowerCase().replace(/[\-_]/g, ' ').replace(/\s+/g, ' ').trim();
        if (s1 === s2 || s1.replace(/ hosted named user| hosted employee/g, '').trim() === s2.replace(/ hosted named user| hosted employee/g, '').trim()) {
          svcToSku.set(knownSvc, sku);
        }
      }
    }

    // Step 3: Build output
    const services = []
    let paletteIdx = 0

    for (const [svcName, privMap] of svcMap) {
      const palette = PALETTE[paletteIdx % PALETTE.length]
      paletteIdx++

      const privileges = []
      for (const [privName, roleMap] of privMap) {
        const roles = []
        for (const [roleKey, userSet] of roleMap) {
          const metaKey = `${svcName}|${privName}|${roleKey}`
          const meta = roleMetaMap.get(metaKey) || {}
          roleMetaMap.delete(metaKey)
          const roleName = meta.name || roleKey || '(No Role)'
          const roleCode = meta.roleCode || ''
          const normalizedRole = roleName.trim().toLowerCase().replace(/_/g, ' ')
          const employees = new Array(userSet.size)
          let ei = 0
          for (const login of userSet) {
            let isActive = true
            if (activeStatusMap.size > 0) {
              const key = `${login.toLowerCase()}|${normalizedRole}`
              if (activeStatusMap.has(key)) isActive = activeStatusMap.get(key)
            }
            if (compact) {
              employees[ei++] = [login, isActive ? 1 : 0]
            } else {
              employees[ei++] = {
                id: login,
                name: login,
                email: `${login.toLowerCase()}@corp.com`,
                department: '',
                status: isActive ? 'active' : 'inactive',
                avatar: login.slice(0, 2).toUpperCase(),
              }
            }
          }
          userSet.clear()
          const relTypes = meta.relationshipTypes ? [...meta.relationshipTypes] : []
          const relationshipType = relTypes.length > 1 ? 'BOTH' : (relTypes[0] || '')
          const hierarchyRows = []
          if (meta.hierarchyEdgeMap) {
            for (const edge of meta.hierarchyEdgeMap.values()) {
              const logins = [...edge._logins]
              delete edge._logins
              if (logins.length > 0) edge.EMPLOYEE_LOGINS = logins
              hierarchyRows.push(edge)
            }
            meta.hierarchyEdgeMap.clear()
          }
          roles.push({
            id: `${svcName}|${privName}|${roleKey}`,
            name: roleName,
            originalRoleName: roleName,
            originalRoleCode: roleCode,
            roleCode,
            originalRoleId: meta.roleId || '',
            roleId: meta.roleId || '',
            originalRoleType: meta.roleType || '',
            roleType: meta.roleType || '',
            roleCategory: meta.roleCategory || '',
            relationshipType,
            hierarchyRows,
            employeeCount: employees.length,
            licenseUsed: employees.length,
            licenseTotal: employees.length,
            employees,
          })
        }

        const privUserSet = new Set()
        for (const r of roles) {
          for (const emp of r.employees) privUserSet.add(Array.isArray(emp) ? emp[0] : emp.id)
        }
        const totalUsersForPriv = privUserSet.size
        privileges.push({
          id: `${svcName}|${privName}`,
          name: privName,
          description: `${privName} - ${totalUsersForPriv} user${totalUsersForPriv !== 1 ? 's' : ''}`,
          costPerUser: 0,
          totalCost: 0,
          usageCount: totalUsersForPriv,
          usageLimit: 0,
          risk: 'medium',
          roles,
        })
      }

      const licenseCount = (svcUserMap.get(svcName) || new Set()).size
      const sku = svcToSku.get(svcName) || ''

      let unitCost = 0;
      let finalSku = sku;
      let minQty = 1;
      let metric = '';

      if (Array.isArray(costData)) {
        for (const cd of costData) {
          const sNameLower = svcName.toLowerCase();
          const cdNameLower = (cd.serviceName || '').toLowerCase();

          if (
            (cdNameLower && (sNameLower === cdNameLower || sNameLower.includes(cdNameLower) || cdNameLower.includes(sNameLower))) ||
            (cd.partNumber && sku && cd.partNumber === sku)
          ) {
            unitCost = parseFloat(cd.cost) || 0;
            if (cd.partNumber) finalSku = cd.partNumber;
            if (cd.minimumQuantity) minQty = parseInt(cd.minimumQuantity, 10) || 1;
            if (cd.metric) metric = cd.metric;
            break;
          }
        }
      }

      if (minQty < 1) minQty = 1;

      let subscribedQuantity = undefined;
      if (subSkuMap.has(finalSku)) {
        subscribedQuantity = subSkuMap.get(finalSku);
      } else if (sku && subSkuMap.has(sku)) {
        subscribedQuantity = subSkuMap.get(sku);
      } else {
        const cleanSvc = svcName.toLowerCase().replace(/[\-_]/g, ' ').replace(/\s+/g, ' ');
        for (const [sName, info] of subNameMap.entries()) {
          if (sName === cleanSvc || cleanSvc.includes(sName) || sName.includes(cleanSvc)) {
            subscribedQuantity = info.qty;
            if (!finalSku && info.partNumber) finalSku = info.partNumber;
            break;
          }
        }
      }

      // MANDATORY RULE: When a SAAS Service Usage Metrics Report is uploaded,
      // ONLY include services that match contracted subscriptions in the uploaded report!
      const hasSubscribedReport = subSkuMap.size > 0 || subNameMap.size > 0;
      if (hasSubscribedReport && subscribedQuantity === undefined) {
        continue;
      }

      const billingUnits = licenseCount > 0 ? Math.ceil(licenseCount / minQty) : 0;
      const billableQuantity = billingUnits * minQty;
      const totalCost = billingUnits * unitCost;

      const overProvisioned = subscribedQuantity !== undefined ? Math.max(0, billableQuantity - subscribedQuantity) : 0;

      const overageBillingUnits = overProvisioned > 0 ? Math.ceil(overProvisioned / minQty) : 0;
      const overageCost = overageBillingUnits * unitCost;

      services.push({
        id: svcName.replace(/[^a-z0-9]/gi, '_').toLowerCase(),
        name: svcName,
        sku: finalSku,
        vendor: '',
        icon: '🏢',
        color: palette.color,
        bgGradient: palette.bg,
        totalCost: totalCost,
        licenseCount,
        billableQuantity,
        billingUnits,
        minimumQuantity: minQty,
        metric,
        unitCost,
        overageCost,
        privilegeCount: privileges.length,
        overProvisioned: overProvisioned,
        subscribedQuantity,
        privileges,
      })
    }

    services.sort((a, b) => b.licenseCount - a.licenseCount)
    svcMap.clear()
    roleMetaMap.clear()
    svcUserMap.clear()

    return {
      processedAt: new Date().toISOString(),
      totalLicences: services.reduce((a, s) => a + s.licenseCount, 0),
      ...(compact ? { _compact: true } : {}),
      services,
    }
  }

  return { addRow, finalize };
}

function buildHierarchy(rows, costConfig, costData = [], subscribedData = new Map(), activeStatusMap = new Map()) {
  const builder = createHierarchyBuilder(costConfig, costData, subscribedData, activeStatusMap);
  for (const row of rows) {
    builder.addRow(row);
  }
  return builder.finalize();
}

/* Ã¢â€â‚¬Ã¢â€â‚¬ POST /api/process
/* âŽ¯âŽ¯ POST /api/process
     Body: { s3Key: string }
     Downloads XLSX from S3, runs licence engine, caches result.
âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯ */
app.post('/api/process', async (req, res) => {
  const startTime = Date.now();
  try {
    const s3Key = req.body.xlsxS3Key || req.body.s3Key;
    const summaryS3Key = req.body.summaryS3Key;
    const statusS3Key = req.body.statusS3Key;

    if (!s3Key) {
      return res.status(400).json({ error: 'xlsxS3Key is required for analysis' });
    }

    console.log(`🚀 [Analysis Engine] Starting analysis for main sheet: ${s3Key}`);
    logMemoryUsage('process:start');

    // Fetch small config metadata concurrently; load uploaded workbooks one at a time
    // so peak memory stays bounded to a single document buffer on 512 MB instances.
    const [costSheetData, privilegesConfig] = await Promise.all([
      getCostSheetData(),
      getPrivilegesConfig(),
    ]);

    // ⚡ 1. Summary Sheet (SAAS Service Usage Metrics Report)
    const subscribedSkuMap = new Map();
    const subscribedNameMap = new Map();
    const subscribedEntries = [];
    if (summaryS3Key) {
      let summaryBuf = null;
      try {
        summaryBuf = await getBuffer(summaryS3Key);
        const handleSummaryArrayRow = (row) => {
          if (Array.isArray(row) && row.length >= 7) {
            const partNumber = typeof row[1] === 'string' ? row[1].replace(/^>\s*/, '').trim() : '';
            const serviceName = typeof row[2] === 'string' ? row[2].trim() : '';
            const subscribedQty = parseInt(row[6], 10);
            if (!isNaN(subscribedQty) && serviceName) {
              if (partNumber) subscribedSkuMap.set(partNumber, subscribedQty);
              const clean = serviceName.toLowerCase().replace(/[\-_]/g, ' ').replace(/\s+/g, ' ');
              subscribedNameMap.set(clean, { partNumber, serviceName, qty: subscribedQty });
              subscribedEntries.push({ partNumber, serviceName, qty: subscribedQty });
            }
          }
        };
        if (isXlsxZipBuffer(summaryBuf)) {
          await streamXlsxRows(summaryBuf, handleSummaryArrayRow, { asArray: true, includeHeaderRow: true });
        } else {
          const summaryWb = XLSX.read(summaryBuf, { type: 'buffer', dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellDates: false });
          const summarySheetName = summaryWb.SheetNames.includes('Sheet1') ? 'Sheet1' : summaryWb.SheetNames[0];
          const summaryRows = XLSX.utils.sheet_to_json(summaryWb.Sheets[summarySheetName], { header: 1 });
          for (const row of summaryRows) handleSummaryArrayRow(row);
        }
        console.log(`✅ Extracted ${subscribedEntries.length} subscribed services from Summary Sheet`);
      } catch (err) {
        console.warn(`⚠️ Error processing Summary Sheet:`, err.message);
      } finally {
        summaryBuf = null;
      }
    }

    // ⚡ 2. User Active Status Sheet
    const activeStatusMap = new Map();
    if (statusS3Key) {
      let statusBuf = null;
      try {
        statusBuf = await getBuffer(statusS3Key);
        const handleStatusRow = (row) => {
          if (row && row['User Name']) {
            const normalizedRole = String(row['Role Name'] || '').trim().toLowerCase().replace(/_/g, ' ');
            const key = `${String(row['User Name']).toLowerCase()}|${normalizedRole}`;
            activeStatusMap.set(key, row['User Suspended'] === 'No');
          }
        };
        if (isXlsxZipBuffer(statusBuf)) {
          await streamXlsxRows(statusBuf, handleStatusRow, { reuseRowObject: true });
        } else {
          const statusWb = XLSX.read(statusBuf, { type: 'buffer', dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellDates: false });
          const statusSheetName = statusWb.SheetNames.includes('Sheet1') ? 'Sheet1' : statusWb.SheetNames[0];
          const statusRows = XLSX.utils.sheet_to_json(statusWb.Sheets[statusSheetName], { defval: '' });
          for (const row of statusRows) handleStatusRow(row);
        }
        console.log(`✅ Extracted ${activeStatusMap.size} statuses from User Status Sheet`);
      } catch (err) {
        console.warn(`⚠️ Error processing User Status Sheet:`, err.message);
      } finally {
        statusBuf = null;
      }
    }
    logMemoryUsage('process:after-summary-status');

    // ⚡ 3. Main Users & Roles Document -> Streaming Build (release buffer immediately after parse)
    let mainBuf = await getBuffer(s3Key);
    const fetchDuration = Date.now() - startTime;
    console.log(`⏱️ [Analysis Engine] Document retrieval completed in ${fetchDuration}ms (${(mainBuf.length / 1048576).toFixed(2)} MB)`);
    logMemoryUsage('process:after-main-fetch');

    const hierarchyStartTime = Date.now();
    const builder = createHierarchyBuilder(
      privilegesConfig,
      costSheetData,
      { skuMap: subscribedSkuMap, nameMap: subscribedNameMap, entries: subscribedEntries },
      activeStatusMap
    );

    if (isXlsxZipBuffer(mainBuf)) {
      console.log(`⚙️  Streaming Users & Roles workbook (zero-DOM multi-sheet mode)...`);
      const parseStartTime = Date.now();
      const stats = await streamXlsxRows(mainBuf, (row) => builder.addRow(row), { reuseRowObject: true });
      const sheetSummary = stats.sheets.map(s => `${s.name}:${s.rows}`).join(', ');
      console.log(`   Streamed ${stats.totalRows} rows across ${stats.sheets.length} sheet(s) [${sheetSummary}] in ${Date.now() - parseStartTime}ms`);
    } else {
      console.log(`⚙️  Parsing Users & Roles workbook (dense mode)...`);
      const parseStartTime = Date.now();
      const wb = XLSX.read(mainBuf, { type: 'buffer', dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellDates: false });
      const sheetName = wb.SheetNames.includes('Sheet1') ? 'Sheet1' : wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
      console.log(`   Parsed ${rows.length} rows from sheet "${sheetName}" in ${Date.now() - parseStartTime}ms`);
      for (const row of rows) builder.addRow(row);
    }
    mainBuf = null;
    logMemoryUsage('process:after-main-stream');

    // Store compact in-memory cache (19x smaller RAM/disk; expanded per-role when streamed over HTTP)
    cachedResult = builder.finalize({ compact: true });
    logMemoryUsage('process:after-finalize');
    console.log(`â±ï¸ [Analysis Engine] Hierarchy built in ${Date.now() - hierarchyStartTime}ms`);
    const totalDuration = Date.now() - startTime;
    console.log(`✅  [Analysis Engine] Completed in ${totalDuration}ms: ${cachedResult.services.length} services, ${cachedResult.totalLicences} licences`);

    const response = { ok: true, services: cachedResult.services.length, totalLicences: cachedResult.totalLicences, durationMs: totalDuration };
    res.json(response);

    // Stream compact JSON directly to disk (temp file + atomic rename) — never allocates a giant contiguous string!
    const resultToPersist = cachedResult;
    setImmediate(() => {
      persistAnalysisCacheStreaming(resultToPersist);
    });
    return;
  } catch (err) {
    console.error('Error processing file:', err)
    return res.status(500).json({ error: err.message })
  }
})

/* âŽ¯âŽ¯ GET /api/analysis-results âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯âŽ¯ */
app.get('/api/analysis-results', async (_req, res) => {
  if (!cachedResult) {
    return res.status(404).json({ error: 'No analysis available. Please upload your XLSX usage report and click Analyse.' })
  }
  try {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    await streamAnalysisResultJson(cachedResult, res, { expandEmployees: true });
    res.end();
  } catch (err) {
    console.error('Error streaming analysis results:', err);
    if (!res.headersSent) return res.status(500).json({ error: err.message });
    res.destroy(err);
  }
})

/* ── AI Insight Helpers (Recommendation separated from Verification) ───────── */
const AI_NONE_SENTINELS = new Set([
  '',
  'none',
  'n/a',
  'na',
  'null',
  'undefined',
  'unknown',
  'none available',
  'none found',
  'none suggested',
  'no alternative',
  'no alternative found',
  'no replacement',
  'no safe replacement',
  'not applicable',
  'not available',
])

function isNoneAlternativeValue(val) {
  const s = String(val || '').trim().toLowerCase().replace(/[.]+$/, '')
  return !s || AI_NONE_SENTINELS.has(s)
}

function findExplicitFreeCatalogAlternative(privilegeName, serviceName, configData) {
  if (!Array.isArray(configData) || configData.length === 0) return null
  const origUpper = String(privilegeName || '').trim().toUpperCase()
  const targetSvc = String(serviceName || '').trim().toLowerCase()
  const stopWords = new Set(['PRIV', 'ORA', 'HRA', 'HWM', 'PER', 'FOM', 'INV', 'PO', 'AP', 'AR', 'GL', 'CREATE', 'MANAGE', 'EDIT', 'UPDATE', 'DELETE', 'MAINTAIN', 'SUBMIT', 'PROCESS', 'APPROVE', 'BY', 'THE', 'AND', 'FOR', 'OF', 'IN', 'TO', 'WITH'])
  const tokens = origUpper.split(/[^A-Z0-9]+/).filter(t => t.length >= 4 && !stopWords.has(t))
  if (tokens.length === 0) return null

  let best = null
  for (const svc of configData) {
    const sName = String(svc?.service_name || svc?.serviceName || '').trim().toLowerCase()
    const svcBonus = targetSvc && (sName === targetSvc || sName.includes(targetSvc) || targetSvc.includes(sName)) ? 2 : 0
    const list = Array.isArray(svc?.privileges) ? svc.privileges : []
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const explicitlyFree = entry.costed === false || entry.isFree === true || String(entry.licenseTier || '').toUpperCase() === 'FREE'
      if (!explicitlyFree) continue
      const code = String(entry.code || entry.privilege || entry.name || '').trim()
      if (!code || code.toUpperCase() === origUpper) continue
      const codeUpper = code.toUpperCase()
      const hitCount = tokens.filter(tok => codeUpper.includes(tok)).length
      if (hitCount === 0) continue
      const readOnlyBonus = /VIEW|READ|INQUIRY|REVIEW/.test(codeUpper) ? 1 : 0
      const score = hitCount * 2 + svcBonus + readOnlyBonus
      if (!best || score > best.score) {
        best = { code, score, serviceName: svc?.service_name || svc?.serviceName || '' }
      }
    }
  }
  return best
}

function classifyAlternativePrivilege(candidateCode, declaredObjectType, configData) {
  const cleanCode = String(candidateCode || '').trim()
  if (isNoneAlternativeValue(cleanCode)) {
    return {
      alternatePrivilege: 'None',
      alternatePrivilegeObjectType: 'NONE',
      alternatePrivilegeCosted: 'N/A',
      alternatePrivilegeVerificationStatus: 'NONE',
      alternatePrivilegeVerificationReason: 'No functionally suitable alternative was found by AI or the licensing catalog.',
    }
  }

  const rawObjType = String(declaredObjectType || '').trim().toUpperCase()
  const objectType = (rawObjType === 'ROLE' || rawObjType === 'PRIVILEGE')
    ? rawObjType
    : (/_(DUTY|JOB|ABSTRACT|ROLE)$/i.test(cleanCode) ? 'ROLE'
      : (/_PRIV$/i.test(cleanCode) ? 'PRIVILEGE' : 'UNKNOWN'))

  let matchedCosted = false
  let matchedExplicitFree = false
  if (Array.isArray(configData)) {
    const altUpper = cleanCode.toUpperCase()
    for (const svc of configData) {
      const list = Array.isArray(svc?.privileges) ? svc.privileges : []
      for (const entry of list) {
        if (typeof entry === 'string') {
          if (entry.trim().toUpperCase() === altUpper) matchedCosted = true
        } else if (entry && typeof entry === 'object') {
          const code = String(entry.code || entry.privilege || entry.name || '').trim().toUpperCase()
          if (code === altUpper) {
            if (entry.costed === false || entry.isFree === true || String(entry.licenseTier || '').toUpperCase() === 'FREE') {
              matchedExplicitFree = true
            } else {
              matchedCosted = true
            }
          }
        }
      }
    }
  }

  if (matchedCosted) {
    return {
      alternatePrivilege: cleanCode,
      alternatePrivilegeObjectType: objectType,
      alternatePrivilegeCosted: 'Yes',
      alternatePrivilegeVerificationStatus: 'VERIFIED_COSTED',
      alternatePrivilegeVerificationReason: 'Verified Costed: present in the costed privileges catalog.',
    }
  }
  if (matchedExplicitFree) {
    return {
      alternatePrivilege: cleanCode,
      alternatePrivilegeObjectType: objectType,
      alternatePrivilegeCosted: 'No',
      alternatePrivilegeVerificationStatus: 'VERIFIED_FREE',
      alternatePrivilegeVerificationReason: 'Verified Free: explicitly classified as free in the licensing catalog.',
    }
  }
  if (objectType === 'ROLE') {
    return {
      alternatePrivilege: cleanCode,
      alternatePrivilegeObjectType: 'ROLE',
      alternatePrivilegeCosted: 'Unknown',
      alternatePrivilegeVerificationStatus: 'ROLE_NOT_PRIVILEGE',
      alternatePrivilegeVerificationReason: 'Role, not a privilege. Verify in Oracle Security Console before adding to a copied role.',
    }
  }
  return {
    alternatePrivilege: cleanCode,
    alternatePrivilegeObjectType: objectType,
    alternatePrivilegeCosted: 'Unknown',
    alternatePrivilegeVerificationStatus: 'UNVERIFIED',
    alternatePrivilegeVerificationReason: 'Recommended candidate not yet verified in Oracle or the licensing catalog.',
  }
}

function normalizeAiInsightResponse(rawParsed, privilegeName, serviceName, configData) {
  const parsed = rawParsed && typeof rawParsed === 'object' ? { ...rawParsed } : {}
  parsed.costedPrivilege = parsed.costedPrivilege || parsed.privilegeName || privilegeName
  parsed.costedPrivilegeCosted = 'Yes'

  // Preserve the original AI recommendation before any normalization/classification
  const rawAiAlt = String(
    parsed.alternatePrivilege ??
    parsed.alternatePrivilegeCode ??
    parsed.alternativeName ??
    parsed.recommendedAlternative ??
    ''
  ).trim()
  parsed.rawAlternatePrivilege = rawAiAlt || 'None'

  let candidateCode = rawAiAlt
  let candidateSource = isNoneAlternativeValue(rawAiAlt) ? 'NONE' : 'AI'
  let declaredObjType = parsed.alternatePrivilegeObjectType || parsed.alternativeObjectType || ''

  // Separate catalog fallback when AI returns no candidate — uses ONLY explicit free catalog entries, never fabricates codes
  if (isNoneAlternativeValue(candidateCode)) {
    const catalogAlt = findExplicitFreeCatalogAlternative(privilegeName, serviceName, configData)
    if (catalogAlt) {
      candidateCode = catalogAlt.code
      candidateSource = 'CATALOG'
      declaredObjType = /_(DUTY|JOB|ABSTRACT|ROLE)$/i.test(catalogAlt.code) ? 'ROLE' : 'PRIVILEGE'
    }
  }

  const classification = classifyAlternativePrivilege(candidateCode, declaredObjType, configData)
  Object.assign(parsed, classification, { candidateSource })
  parsed.costed = 'Yes'
  parsed.isCostedMessage = 'Costed: Yes (Paid License)'

  if (parsed.impact && (
    parsed.impact.toLowerCase().includes('will lose access to this feature') ||
    parsed.impact.toLowerCase().includes('cannot perform this task') ||
    parsed.impact.trim().length < 15
  )) {
    parsed.impact = ''
  }

  return parsed
}

/* ── POST /api/ai-insight ────────────────────────────────────────────────────────── */
app.post('/api/ai-insight', async (req, res) => {
  const tStart = Date.now();
  // Explicitly extract ONLY minimal metadata — never include employee arrays or large payloads in prompts
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
  const privilegeName = String(rawBody.privilegeName || '').trim();
  const serviceName = String(rawBody.serviceName || '').trim();
  const selectedModel = (!rawBody.model || rawBody.model === 'deepseek') ? 'deepseek-chat' : String(rawBody.model).trim();
  const forceRefresh = rawBody.forceRefresh === true;

  if (!privilegeName) return res.status(400).json({ error: 'privilegeName is required' });

  const ctxTag = getPrivilegeCacheContext(privilegeName, serviceName, cachedPrivilegesConfig);
  const cacheKey = `${privilegeName.toUpperCase()}|${serviceName.toLowerCase()}|${selectedModel}|${ctxTag}`;

  try {
    // 1) Serve from bounded in-memory cache (unless forceRefresh requested via Retry)
    if (!forceRefresh) {
      const cached = getAiInsightCache(cacheKey);
      if (cached) {
        const totalMs = Date.now() - tStart;
        console.log(`⚡ [AI Insight] priv=${privilegeName} model=${selectedModel} cache=HIT total=${totalMs}ms`);
        return res.json({ ...cached, cached: true, coalesced: false, timings: { totalMs, prepMs: totalMs, deepseekMs: 0, parseNormalizeMs: 0 } });
      }
    }

    // 2) Coalesce duplicate in-flight requests for the exact same privilege/context
    let pending = !forceRefresh ? aiInsightInFlight.get(cacheKey) : null;
    if (pending) {
      const sharedResult = await pending;
      const totalMs = Date.now() - tStart;
      console.log(`🔗 [AI Insight] priv=${privilegeName} model=${selectedModel} cache=COALESCED total=${totalMs}ms`);
      return res.json({ ...sharedResult, cached: false, coalesced: true, timings: { ...(sharedResult.timings || {}), waitTotalMs: totalMs } });
    }

    // Compact prompt (~140 tokens vs ~350 tokens) — preserves exact JSON contract & classification rules
    const systemPrompt = `Oracle Fusion Cloud Licensing Expert.
Analyze privilege "${privilegeName}"${serviceName ? ` (service: "${serviceName}")` : ''}.
Return ONLY valid JSON (all values plain strings, no markdown):
{
  "explanation": "2-3 concise sentences on what this privilege does.",
  "alternative": "1-2 concise sentences on the closest lower-cost, read-only, or self-service Oracle privilege or duty role candidate.",
  "costedPrivilege": "${privilegeName}",
  "costedPrivilegeCosted": "Yes",
  "alternatePrivilege": "Real Oracle code of best candidate privilege (preferred) or duty role, or 'None' only if none exists. Never invent codes.",
  "alternatePrivilegeObjectType": "PRIVILEGE | ROLE | UNKNOWN",
  "alternatePrivilegeCosted": "Unknown",
  "impact": "Specific functional distinction/edge case if replaced, or empty string if only generic access loss."
}`;

    const prepMs = Date.now() - tStart;

    const workPromise = (async () => {
      const tAiStart = Date.now();
      const aiResp = await generateAIContent(selectedModel, systemPrompt, null, 0.2, true, {
        timeoutMs: DEEPSEEK_TIMEOUT_MS,
        maxTokens: 400,
      });
      const deepseekMs = Date.now() - tAiStart;

      const tParseStart = Date.now();
      const rawContent = String(aiResp.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsedRaw = JSON.parse(rawContent);
      const parsed = normalizeAiInsightResponse(parsedRaw, privilegeName, serviceName, cachedPrivilegesConfig);
      parsed.usage = aiResp.usage;
      const parseNormalizeMs = Date.now() - tParseStart;
      const totalMs = Date.now() - tStart;

      parsed.timings = { totalMs, prepMs, deepseekMs, parseNormalizeMs };
      setAiInsightCache(cacheKey, parsed);
      console.log(`🤖 [AI Insight] priv=${privilegeName} model=${selectedModel} cache=MISS total=${totalMs}ms prep=${prepMs}ms deepseek=${deepseekMs}ms parseNormalize=${parseNormalizeMs}ms tokens=${aiResp.usage?.total_tokens || 0}`);
      return parsed;
    })();

    if (!forceRefresh) aiInsightInFlight.set(cacheKey, workPromise);
    let result;
    try {
      result = await workPromise;
    } finally {
      if (!forceRefresh && aiInsightInFlight.get(cacheKey) === workPromise) {
        aiInsightInFlight.delete(cacheKey);
      }
    }

    return res.json({ ...result, cached: false, coalesced: false });
  } catch (err) {
    const totalMs = Date.now() - tStart;
    const status = err?.code === 'DEEPSEEK_TIMEOUT' ? 504 : (err?.status || 500);
    console.warn(`⚠️ [AI Insight] priv=${privilegeName} model=${selectedModel} status=${status} total=${totalMs}ms error=${err.message}`);
    return res.status(status).json({ error: err.message || 'Internal server error', code: err?.code || 'AI_INSIGHT_ERROR' });
  }
})

/* ── CONFIGURATION ENDPOINTS (Oracle Privileges) ────────────────────────────── */

const extractionJobs = new Map();

app.post('/api/settings/privileges/extract', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ error: 'Uploaded file must be a PDF' });
    }

    const apiKey = process.env.DEEPSEEK_API_KEY;
    const selectedModel = req.body.model || 'deepseek-chat';

    console.log('📄 Parsing PDF:', req.file.originalname, `(${req.file.size} bytes)`);
    const parser = new PDFParse({ data: req.file.buffer });
    const pdfData = await parser.getText();
    const textContent = pdfData.text;
    await parser.destroy();
    console.log(`✅ PDF Parsed. Extracted ${textContent.length} characters.`);

    // We will chunk the text into roughly 20,000 characters per chunk
    const maxChars = 20000;
    const chunks = [];
    for (let i = 0; i < textContent.length; i += maxChars) {
      chunks.push(textContent.slice(i, i + maxChars));
    }

    const jobId = uuidv4();
    extractionJobs.set(jobId, {
      status: 'processing',
      progress: `Initializing chunk 1 of ${chunks.length}...`,
      currentChunk: 0,
      totalChunks: chunks.length,
      services: [],
      error: null,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    });

    const systemPrompt = `You are a data extraction assistant.
The user has provided a chunk of text from an Oracle Fusion Services Privileges PDF document.
Extract the structured data (services and their associated costed privileges) from the text.
Provide a strictly formatted JSON response consisting of a root object with a "services" key. The value of "services" must be an array of objects.
Each object in the array must have exactly these keys:
- "service_code": A short code or identifier for the service (e.g. "HCM", "ERP") or derived from the name if not present (MUST BE A STRING).
- "service_name": The full name of the service (MUST BE A STRING).
- "content": A brief description of the service (MUST BE A STRING).
- "privileges": An array of strings, where each string is the exact name of a privilege associated with this service (MUST BE AN ARRAY OF STRINGS).
Output ONLY valid JSON without any markdown formatting.`;

    // Process in background
    (async () => {
      const job = extractionJobs.get(jobId);
      try {
        for (let i = 0; i < chunks.length; i++) {
          job.currentChunk = i + 1;
          job.progress = `Extracting chunk ${i + 1} of ${chunks.length}...`;
          console.log(`🤖 [Job ${jobId}] Processing chunk ${i + 1}/${chunks.length}...`);

          const aiResp = await generateAIContent(selectedModel, systemPrompt, chunks[i], 0.1, true);
          let parsed = JSON.parse(aiResp.content);

          if (parsed && !Array.isArray(parsed)) {
            const arrayKey = Object.keys(parsed).find(k => Array.isArray(parsed[k]));
            parsed = arrayKey ? parsed[arrayKey] : [parsed];
          }

          job.services.push(...(parsed || []));


          if (aiResp.usage) {
            job.usage.prompt_tokens += aiResp.usage.prompt_tokens || 0;
            job.usage.completion_tokens += aiResp.usage.completion_tokens || 0;
            job.usage.total_tokens += aiResp.usage.total_tokens || 0;
          }

          // Give a very small delay (1 second) to be polite, DeepSeek limits are much higher than Groq
          if (i < chunks.length - 1) {
            job.progress = `Finished chunk ${i + 1}. Moving to chunk ${i + 2}...`;
            await new Promise(r => setTimeout(r, 1000));
          }
        }

        // Finalize
        job.status = 'completed';
        job.progress = `Successfully extracted ${job.services.length} services!`;
        console.log(`✅ [Job ${jobId}] Completed. Total services: ${job.services.length}`);
      } catch (err) {
        console.error(`❌ [Job ${jobId}] Failed:`, err);
        job.status = 'error';
        job.error = err.message || String(err);
      }
    })();

    return res.json({ jobId, totalChunks: chunks.length });

  } catch (err) {
    console.error('Error starting PDF extraction:', err);
    return res.status(500).json({ error: 'Internal server error during extraction initialization: ' + (err.message || String(err)) });
  }
});

app.get('/api/settings/privileges/extract/status/:jobId', (req, res) => {
  const job = extractionJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  return res.json(job);
});

/* ── BALANCE ENDPOINT ────────────────────────────────────────────────────────── */
app.get('/api/settings/balance', async (req, res) => {
  try {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      return res.json({ is_available: false });
    }
    const response = await fetch('https://api.deepseek.com/user/balance', {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json'
      }
    });
    if (!response.ok) {
      console.warn(`⚠️ DeepSeek balance check returned HTTP ${response.status}`);
      return res.json({ is_available: false });
    }
    const data = await response.json();
    return res.json(data);
  } catch (err) {
    console.warn('⚠️ Could not reach DeepSeek balance API:', err.message);
    return res.json({ is_available: false });
  }
});

app.post('/api/settings/privileges', async (req, res) => {
  try {
    const configData = req.body;
    if (!configData || !Array.isArray(configData)) {
      return res.status(400).json({ error: 'Invalid configuration data. Must be a JSON array.' });
    }

    const command = new PutObjectCommand({
      Bucket: BUCKET,
      Key: CONFIG_S3_KEY,
      Body: JSON.stringify(configData, null, 2),
      ContentType: 'application/json',
    });

    await s3.send(command);
    cachedPrivilegesConfig = configData;
    invalidateAiInsightCache();
    console.log(`✅ Configuration saved to S3: ${CONFIG_S3_KEY}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('Error saving configuration:', err);
    return res.status(500).json({ error: 'Failed to save configuration to S3' });
  }
});

app.get('/api/settings/privileges', async (req, res) => {
  try {
    if (cachedPrivilegesConfig && Array.isArray(cachedPrivilegesConfig)) {
      return res.json(cachedPrivilegesConfig);
    }
    const buf = await s3ToBuffer(CONFIG_S3_KEY);
    const configData = JSON.parse(buf.toString('utf-8'));
    cachedPrivilegesConfig = configData.services || configData;
    return res.json(configData);
  } catch (err) {
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      return res.json(null);
    }
    console.error('Error fetching privileges configuration:', err.message);
    return res.status(500).json({ error: 'Failed to load configuration from S3' });
  }
});

app.delete('/api/settings/privileges', async (req, res) => {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: CONFIG_S3_KEY }));
    cachedPrivilegesConfig = null;
    invalidateAiInsightCache();
    console.log(`🗑️ Deleted configuration from S3: ${CONFIG_S3_KEY}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('Error deleting configuration:', err);
    return res.status(500).json({ error: 'Failed to delete configuration' });
  }
});

/* ── CONFIGURATION ENDPOINTS (Cost Sheet) ────────────────────────────── */

const costExtractionJobs = new Map();

app.post('/api/settings/costsheet/extract', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ error: 'Uploaded file must be a PDF' });
    }

    const apiKey = process.env.DEEPSEEK_API_KEY;
    const selectedModel = req.body.model || 'deepseek-chat';

    const jobId = uuidv4();

    costExtractionJobs.set(jobId, {
      status: 'processing',
      progress: `Initializing extraction...`,
      currentChunk: 0,
      totalChunks: 1,
      costs: [],
      error: null,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    });

    // Process in background
    (async () => {
      const job = costExtractionJobs.get(jobId);
      try {
        job.progress = 'Reading known services from configuration...';

        let knownServiceNames = [];
        try {
          const configBuf = await s3ToBuffer(CONFIG_S3_KEY);
          const parsedConfig = JSON.parse(configBuf.toString('utf-8'));
          const services = parsedConfig.services || parsedConfig;
          knownServiceNames = services.map(s => s.service_name || s.serviceName).filter(Boolean);
        } catch (e) {
          console.warn('Could not read known services, proceeding without filter');
        }

        job.progress = 'Parsing PDF document...';
        console.log('📄 Parsing Cost Sheet PDF:', req.file.originalname, `(${req.file.size} bytes)`);
        const parser = new PDFParse({ data: req.file.buffer });
        const pdfData = await parser.getText();
        const textContent = pdfData.text;
        await parser.destroy();
        console.log(`✅ PDF Parsed. Extracted ${textContent.length} characters.`);

        // Chunk size 25000 chars to avoid hitting max_tokens on output
        const maxChars = 25000;
        const chunks = [];
        for (let i = 0; i < textContent.length; i += maxChars) {
          chunks.push(textContent.slice(i, i + maxChars));
        }
        job.totalChunks = chunks.length;

        const systemPrompt = `You are a data extraction assistant processing an Oracle Cost Sheet PDF.
We are only interested in finding the Monthly Subscription Price for a specific list of Known Services.
${knownServiceNames.length > 0 ? `Known Services List:\n${knownServiceNames.join('\n')}\n\nDo not extract prices for any services not in this list.` : ''}

Provide a strictly formatted JSON response consisting of a root object with a "costs" key. The value of "costs" must be an array of objects.
Each object must have exactly these keys:
- "partNumber": The exact Part Number/SKU (MUST BE A STRING).
- "serviceName": The exact name of the service from the Known Services List (MUST BE A STRING).
- "cost": The numeric Monthly Subscription Price, ignoring setup fees (MUST BE A NUMBER).
Output ONLY valid JSON without markdown formatting. Do not output anything if no costs are found in this chunk.`;

        for (let i = 0; i < chunks.length; i++) {
          job.currentChunk = i + 1;
          job.progress = `Extracting chunk ${i + 1} of ${chunks.length}...`;
          console.log(`🤖 [Cost Job ${jobId}] Processing chunk ${i + 1}/${chunks.length}...`);

          const aiResp = await generateAIContent(selectedModel, systemPrompt, chunks[i], 0.1, true);
          const rawContent = aiResp.content;

          try {
            let parsed = JSON.parse(rawContent);
            if (parsed && !Array.isArray(parsed)) {
              const arrayKey = Object.keys(parsed).find(k => Array.isArray(parsed[k]));
              parsed = arrayKey ? parsed[arrayKey] : [parsed];
            }
            job.costs.push(...(parsed || []));
          } catch (e) {
            console.error(`❌ [Cost Job ${jobId}] Failed to parse JSON on chunk ${i + 1}. Raw content was:`, rawContent.substring(0, 100) + '...');
          }

          if (aiResp.usage) {
            job.usage.prompt_tokens += aiResp.usage.prompt_tokens || 0;
            job.usage.completion_tokens += aiResp.usage.completion_tokens || 0;
            job.usage.total_tokens += aiResp.usage.total_tokens || 0;
          }

          if (i < chunks.length - 1) {
            job.progress = `Finished chunk ${i + 1}. Moving to chunk ${i + 2}...`;
            await new Promise(r => setTimeout(r, 1000));
          }
        }

        job.status = 'completed';
        job.progress = 'Extraction complete!';
        console.log(`✅ [Cost Job ${jobId}] Finished. Extracted ${job.costs.length} items.`);
      } catch (err) {
        console.error(`❌ [Cost Job ${jobId}] Failed:`, err);
        job.status = 'error';
        job.error = err.message || 'Background extraction failed';
      }
    })();

    return res.json({ success: true, jobId, message: 'Cost extraction started' });
  } catch (err) {
    console.error('Error starting cost extraction:', err);
    return res.status(500).json({ error: 'Failed to start extraction' });
  }
});

app.get('/api/settings/costsheet/extract/status/:jobId', (req, res) => {
  const job = costExtractionJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

app.post('/api/settings/costsheet/save', express.json(), async (req, res) => {
  try {
    const data = req.body;
    if (!Array.isArray(data)) {
      return res.status(400).json({ error: 'Expected an array of extracted costs' });
    }

    const command = new PutObjectCommand({
      Bucket: BUCKET,
      Key: 'config/global_cost_sheet_data.json',
      // Invalidate cache

      Body: Buffer.from(JSON.stringify(data)),
      ContentType: 'application/json',
    });
    await s3.send(command);

    cachedCostSheetData = data;
    return res.json({ success: true, message: 'Cost sheet data saved successfully.' });
  } catch (err) {
    console.error('Error saving cost sheet data:', err);
    return res.status(500).json({ error: 'Failed to save cost sheet data' });
  }
});

app.get('/api/settings/costsheet', async (req, res) => {
  try {
    if (cachedCostSheetData && Array.isArray(cachedCostSheetData)) {
      return res.json({ exists: true });
    }
    const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: 'config/global_cost_sheet_data.json' });
    await s3.send(cmd);
    return res.json({ exists: true });
  } catch (e) {
    if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) {
      return res.json({ exists: false });
    }
    console.error('Error checking cost sheet in S3:', e.message);
    return res.json({ exists: false });
  }
});

app.delete('/api/settings/costsheet', async (req, res) => {
  try {
    const cmd = new DeleteObjectCommand({ Bucket: BUCKET, Key: 'config/global_cost_sheet_data.json' });
    await s3.send(cmd);
    cachedCostSheetData = null;
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to delete' });
  }
});

/* ── REMEDIATION & ROLE SWAP API ────────────────────────────────────────────── */

function deriveCustomRoleCode(originalCode, customName) {
  if (customName) {
    const clean = customName.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    if (clean.startsWith('XX_')) return clean;
    return `XX_${clean}`;
  }
  if (originalCode.startsWith('ORA_')) {
    return 'XX_' + originalCode.slice(4);
  }
  return `XX_${originalCode}`;
}

app.post('/api/remediation/plan', express.json(), async (req, res) => {
  try {
    const { serviceName, roleName, roleCode, employeeName, employeeId, costlyPrivilege, customRoleName, customRoleCode } = req.body;

    const origRoleName = String(roleName || '').trim();
    const origRoleCode = String(roleCode || '').trim();
    if (!origRoleName || !origRoleCode) {
      return res.status(400).json({ error: 'Exact original Oracle roleName and roleCode are required; they cannot be inferred from defaults or display names.' });
    }
    const newRoleName = String(customRoleName || `XX_${origRoleName}`).trim();
    const newRoleCode = String(customRoleCode || deriveCustomRoleCode(origRoleCode, newRoleName)).trim();
    const empName = String(employeeName || employeeId || '').trim();
    const empId = String(employeeId || employeeName || '').trim();

    // Find all costly privileges under this service for this role if cachedResult exists
    const costlyPrivs = [];
    if (cachedResult && cachedResult.services) {
      const svc = cachedResult.services.find(s => s.name === serviceName || s.id === serviceName);
      if (svc && Array.isArray(svc.privileges)) {
        for (const priv of svc.privileges) {
          const hasRole = (priv.roles || []).some(r =>
            (r.roleCode && r.roleCode.toUpperCase() === origRoleCode.toUpperCase()) ||
            r.name.toLowerCase() === origRoleName.toLowerCase()
          );
          if (hasRole) {
            costlyPrivs.push({
              name: priv.name,
              id: priv.id,
              costPerUser: priv.costPerUser || svc.unitCost || 0,
            });
          }
        }
      }
    }

    if (costlyPrivs.length === 0) {
      if (!costlyPrivilege) {
        return res.status(400).json({ error: 'costlyPrivilege is required when no matching privilege is cached.' });
      }
      costlyPrivs.push({ name: costlyPrivilege, id: costlyPrivilege, costPerUser: 0 });
    }

    // Format Oracle HCM Data Loader (User.dat) syntax
    const hdlLines = [
      'METADATA|UserRole|PersonNumber|RoleCommonName|AddRemoveRole',
      ...(empId ? [
        `MERGE|UserRole|${empId}|${origRoleCode}|REMOVE`,
        `MERGE|UserRole|${empId}|${newRoleCode}|ADD`,
      ] : []),
    ];
    const hdlContent = hdlLines.join('\n');

    // Format SCIM v2 REST API payloads
    const scimRevoke = {
      method: 'PATCH',
      url: `/hcmRestApi/scim/Roles/<${origRoleCode}_GUID>`,
      headers: { 'Content-Type': 'application/scim+json', 'Authorization': 'Bearer <TOKEN>' },
      body: { members: [{ value: `<${(empName || 'USER').toUpperCase()}_USER_GUID>`, operation: 'REMOVE' }] }
    };

    const scimAssign = {
      method: 'PATCH',
      url: `/hcmRestApi/scim/Roles/<${newRoleCode}_GUID>`,
      headers: { 'Content-Type': 'application/scim+json', 'Authorization': 'Bearer <TOKEN>' },
      body: { members: [{ value: `<${(empName || 'USER').toUpperCase()}_USER_GUID>`, operation: 'ADD' }] }
    };

    // Format Oracle Security Console SOP
    const sopSteps = [
      `1. Log in to Oracle Fusion Cloud as IT Security Manager.`,
      `2. Navigate to: Navigator > Tools > Security Console > Roles.`,
      `3. Search for exact Oracle role code: "${origRoleCode}" (${origRoleName}).`,
      `4. Click the Actions menu (down arrow) > Select "Copy Role" > Choose "Copy top role".`,
      `5. In Step 1 (Basic Information): Set Role Name to "${newRoleName}" and Role Code to "${newRoleCode}".`,
      `6. In Step 2 (Function Security Privileges): Find and DELETE the following costly privileges:\n   ${costlyPrivs.map(p => `• ${p.name}`).join('\n   ')}`,
      `7. Complete the wizard and click "Submit and Close".`,
      `8. Run HDL (User.dat) or Security Console Users to remove "${origRoleCode}" and assign "${newRoleCode}"${empName ? ` for ${empName}` : ''}.`,
    ];

    return res.json({
      success: true,
      serviceName: serviceName || '',
      originalRole: { name: origRoleName, code: origRoleCode },
      customRole: { name: newRoleName, code: newRoleCode },
      targetEmployee: empName ? { name: empName, id: empId, login: empName.toLowerCase() } : null,
      assignmentType: 'DIRECT',
      costlyPrivileges: costlyPrivs,
      hdlContent,
      scimRevoke,
      scimAssign,
      sopSteps,
    });
  } catch (err) {
    console.error('Error generating remediation plan:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/remediation/download-hdl', express.json(), (req, res) => {
  const { hdlContent, filename } = req.body;
  const content = hdlContent || 'METADATA|UserRole|PersonNumber|RoleCommonName|AddRemoveRole\n';
  const outName = filename || 'User.dat';

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
  return res.send(content);
});

app.get('/api/remediation/oracle-config', (_req, res) => {
  const host = process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
  const username = process.env.ORACLE_USERNAME;
  const readOnlyMode = process.env.REMEDIATION_READ_ONLY === 'true';
  const liveModificationsEnabled = !readOnlyMode && process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED === 'true';
  return res.json({
    configured: Boolean(host && username && process.env.ORACLE_PASSWORD),
    host: host ? host.replace(/^https?:\/\//, '') : null,
    fullHost: host || null,
    username: username || null,
    readOnlyMode,
    liveModificationsEnabled,
  });
});

// Read-only Oracle role & XX_ conflict verification endpoint
app.post('/api/remediation/verify-roles', express.json(), async (req, res) => {
  try {
    const roles = Array.isArray(req.body?.roles) ? req.body.roles : [];
    if (roles.length === 0) {
      return res.status(400).json({ error: 'At least one role is required for live Oracle verification.' });
    }
    const results = await verifyRolesBatch({
      roles,
      podUrl: req.body?.podUrl,
      username: req.body?.username,
      password: req.body?.password,
    });
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.conflictCheck?.conflict) {
        const src = roles[i] || {};
        const suggestion = await suggestAvailableCustomRole({
          baseCode: r.newRoleCode || src.originalRoleCode,
          baseName: src.newRoleName || src.originalRoleName || r.sourceCheck?.originalRoleName,
          podUrl: req.body?.podUrl,
          username: req.body?.username,
          password: req.body?.password,
        }).catch(() => null);
        if (suggestion) {
          r.suggestedNewRoleCode = suggestion.newRoleCode;
          r.suggestedNewRoleName = suggestion.newRoleName;
        }
      }
    }
    const allVerified = results.every(r => r.sourceCheck?.verified);
    const hasConflicts = results.some(r => r.conflictCheck?.conflict && !r.suggestedNewRoleCode);
    return res.json({ success: allVerified && !hasConflicts, allVerified, hasConflicts, results });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

function rebuildApprovedPlan(planToExecute, { effectiveAllowAbstract, effectiveAllowAggregate, approvedAggregatePrivileges, aggregateApprovalBindings }) {
  const rebuildInput = {
    ...(planToExecute.input || {}),
    rows: planToExecute.input?.rows || (planToExecute.selectedPaths || []).flatMap(p => (
      (planToExecute.approvedEmployeeLogins?.length ? planToExecute.approvedEmployeeLogins : ['']).map(login => ({
        PRIVILEGE_CODE: planToExecute.privilegeCode,
        PRIVILEGE_NAME: planToExecute.privilegeCode,
        ROLE_CODE: p.privilegeRoleCode,
        ROLE_NAME: p.privilegeRoleCode,
        ROLE_TYPE: p.roleCodes.length === 1 ? 'JOB_ROLE' : 'DUTY_ROLE',
        ASSIGNED_ROLE_CODE: p.assignedRoleCode,
        ASSIGNED_ROLE_NAME: p.assignedRoleCode,
        HIERARCHY_PATH: p.roleCodes.join(' > '),
        EMPLOYEE_LOGIN: login,
      }))
    )),
    roleCatalog: planToExecute.input?.roleCatalog || (planToExecute.hierarchy?.nodes || []).map(n => ({
      ROLE_CODE: n.roleCode,
      ROLE_NAME: n.roleName,
      ROLE_TYPE: n.roleType,
      ROLE_CATEGORY: n.roleCategory,
    })),
    privilegeCode: planToExecute.privilegeCode,
    alternativePrivilege: planToExecute.alternativePrivilege,
    addAlternativePrivilege: planToExecute.addAlternativePrivilege !== undefined
      ? Boolean(planToExecute.addAlternativePrivilege)
      : Boolean(planToExecute.alternativePrivilege),
    grantingRoleCode: planToExecute.grantingRoleCode,
    approvedAssignedRoleCodes: planToExecute.approvedAssignedRoleCodes?.length ? planToExecute.approvedAssignedRoleCodes : (planToExecute.assignedRoleCodes || []),
    approvedEmployeeLogins: planToExecute.approvedEmployeeLogins || [],
    allowAbstractRoles: effectiveAllowAbstract,
    allowAggregatePrivilegeRemoval: effectiveAllowAggregate,
    approvedAggregatePrivileges: approvedAggregatePrivileges || planToExecute.input?.approvedAggregatePrivileges || [],
    aggregateApprovalBindings: Array.isArray(aggregateApprovalBindings) ? aggregateApprovalBindings : (planToExecute.input?.aggregateApprovalBindings || []),
    autoResolveConflicts: true,
    scopeMode: 'IMMEDIATE_PARENTS',
    isolateUnsupportedBranches: true,
    planId: planToExecute.planId,
  };
  return buildRemediationPlan(rebuildInput);
}

function launchValidatedPlanJob(res, { reqBody = {}, plan, headless, jobPrefix = 'rpa', successMessage }) {
  const podUrl = reqBody.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
  const username = reqBody.username || process.env.ORACLE_USERNAME;
  const password = reqBody.password || process.env.ORACLE_PASSWORD;
  if (!podUrl || !username || !password) {
    return res.status(400).json({ error: 'Oracle credentials not configured in backend .env (ORACLE_HOST, ORACLE_USERNAME, ORACLE_PASSWORD).' });
  }
  const jobId = `${jobPrefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const freshStart = reqBody?.freshStart !== false;
  const allowRoleReuse = freshStart ? false : reqBody?.allowRoleReuse === true;
  const allowStripWithoutAlternative = reqBody?.allowStripWithoutAlternative !== false;
  executeValidatedHierarchyPlan({
    jobId, podUrl, username, password, plan, headless: Boolean(headless), approved: true,
    freshStart,
    allowRoleReuse,
    allowStripWithoutAlternative,
    requireLiveHierarchyCheck: reqBody?.requireLiveHierarchyCheck !== false,
  }).catch(err => {
    console.error(`[Oracle RPA] Background execution error on ${jobId}:`, err.message);
  });
  return res.json({
    success: true,
    jobId,
    planId: plan.planId,
    roleCodeMap: plan.roleCodeMap || {},
    unsupportedBranches: plan.unsupportedBranches || [],
    coverageSummary: plan.coverageSummary || null,
    savingsSummary: plan.savingsSummary || null,
    message: successMessage || `Approved remediation plan initiated for ${plan.proposedRoles?.length || 0} role(s).`,
  });
}

app.post('/api/remediation/oracle-auto-clone', express.json(), async (req, res) => {
  try {
    const writeGate = checkLiveOracleWriteAllowed();
    if (!writeGate.allowed) {
      return res.status(writeGate.status).json({ error: writeGate.error });
    }
    const {
      planId,
      plan: approvedPlanBody,
      approved,
      roles,
      originalRoleName,
      originalRoleCode,
      originalRoleId,
      originalRoleType,
      customRoleName,
      customRoleCode,
      privilegeToStrip,
      replacementPrivilege,
      employees,
      hierarchyRows = [],
      roleCatalog = [],
      approvedAssignedRoleCodes = [],
      selectedGrantingRoleCode = '',
      selectedParentRoleCode = '',
      maxImmediateParents = null,
      roleCapabilities = {},
      allowAbstractRoles = false,
      allowAggregatePrivilegeRemoval = false,
      approvedAggregatePrivileges = [],
      aggregatePrivilegeImpacts = {},
      aggregateApprovalBindings = [],
      headless = process.env.ORACLE_PUPPETEER_HEADLESS !== 'false'
    } = req.body || {};

    // Explicit approval gate before launching browser or mutating Oracle
    if (approved !== true && !planId) {
      return res.status(409).json({
        error: 'Explicit approval (approved: true) on a validated READY plan is required before executing live Oracle modifications.'
      });
    }

    const effectiveAllowAbstract = Boolean(
      allowAbstractRoles ||
      req.body.allowAbstractRoles ||
      approvedPlanBody?.allowAbstractRoles ||
      approvedPlanBody?.input?.allowAbstractRoles
    );

    // Aggregate privilege removal ALWAYS requires explicit opt-in bound to approved impact — never default true!
    const effectiveAllowAggregate = Boolean(allowAggregatePrivilegeRemoval === true);

    let planToExecute = approvedPlanBody;
    if (planToExecute && approved === true) {
      if (planToExecute.status !== 'READY' && (planToExecute.input || planToExecute.selectedPaths)) {
        planToExecute = rebuildApprovedPlan(planToExecute, {
          effectiveAllowAbstract,
          effectiveAllowAggregate,
          approvedAggregatePrivileges,
          aggregateApprovalBindings,
        });
      }
    }

    if (planToExecute && approved === true && planToExecute.status === 'READY') {
      return launchValidatedPlanJob(res, { reqBody: req.body, plan: planToExecute, headless, jobPrefix: 'rpa' });
    }

    if (planToExecute && approved === true && planToExecute.status !== 'READY') {
      return res.status(422).json({
        error: (planToExecute.validationErrors || []).join(' | ') || `Plan ended in ${planToExecute.status}.`,
        plan: planToExecute,
        manualReview: planToExecute.manualReview || [],
        unsupportedBranches: planToExecute.unsupportedBranches || [],
      });
    }

    if (planId) {
      const record = hierarchyPlans.get(planId);
      if (!record) return res.status(404).json({ error: 'Hierarchy plan not found.' });
      if (!record.approvedAt || record.plan.status !== 'READY') {
        return res.status(409).json({ error: 'Approve the validated READY plan before executing live Oracle modifications.' });
      }
      return launchValidatedPlanJob(res, {
        reqBody: req.body,
        plan: record.plan,
        headless,
        jobPrefix: 'rpa',
        successMessage: `Unified validated remediation initiated for ${record.plan.proposedRoles.length} role(s).`,
      });
    }

    const isAltProvided = replacementPrivilege && !['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED'].includes(String(replacementPrivilege).trim().toUpperCase());
    const explicitAddAlt = req.body.addAlternativePrivilege === true;
    if (explicitAddAlt && !isAltProvided) {
      return res.status(400).json({ error: 'Approved alternative privilege code is required when addAlternativePrivilege=true.' });
    }
    const addAlternativePrivilege = explicitAddAlt || (req.body.addAlternativePrivilege !== false && Boolean(isAltProvided));
    const altTrimmed = addAlternativePrivilege ? String(replacementPrivilege).trim() : '';

    const rawRoles = (Array.isArray(roles) && roles.length > 0)
      ? roles
      : (originalRoleName ? [{
        originalRoleName,
        originalRoleCode: originalRoleCode || '',
        originalRoleId: originalRoleId || '',
        originalRoleType: originalRoleType || '',
        customRoleName: customRoleName || `XX_${originalRoleName}`,
        customRoleCode: customRoleCode || (originalRoleCode ? deriveCustomRoleCode(originalRoleCode, customRoleName) : ''),
        employees: Array.isArray(employees) ? employees : []
      }] : []);

    const targetRoles = rawRoles.map(r => ({
      ...r,
      originalRoleCode: String(r.originalRoleCode || r.roleCode || '').trim(),
      originalRoleId: String(r.originalRoleId || r.roleId || '').trim(),
      originalRoleType: String(r.originalRoleType || r.roleType || '').trim(),
      newRoleName: String(r.newRoleName || r.customRoleName || '').trim(),
      newRoleCode: String(r.newRoleCode || r.customRoleCode || '').trim(),
      customRoleName: String(r.customRoleName || r.newRoleName || '').trim(),
      customRoleCode: String(r.customRoleCode || r.newRoleCode || '').trim(),
      employees: (Array.isArray(r.employees) && r.employees.length > 0)
        ? r.employees
        : (Array.isArray(employees) && employees.length > 0 ? employees : []),
      replacementPrivilege: String(r.replacementPrivilege || altTrimmed).trim()
    }));

    const missingSourceCode = targetRoles.find(r => !r.originalRoleCode);
    const privilegeDrivenMode = Boolean(privilegeToStrip && (targetRoles.length === 0 || missingSourceCode));
    if (!privilegeToStrip) {
      return res.status(400).json({ error: 'privilegeToStrip (exact costed privilege code) is required.' });
    }
    if (!privilegeDrivenMode && missingSourceCode) {
      return res.status(400).json({ error: `Exact original Oracle roleCode is required for "${missingSourceCode.originalRoleName}".` });
    }

    const podUrl = req.body.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
    const username = req.body.username || process.env.ORACLE_USERNAME;
    const password = req.body.password || process.env.ORACLE_PASSWORD;
    if (!podUrl || !username || !password) {
      return res.status(400).json({ error: 'Oracle credentials not configured in backend .env (ORACLE_HOST, ORACLE_USERNAME, ORACLE_PASSWORD).' });
    }

    const jobId = `rpa_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const primaryRole = targetRoles[0] || { originalRoleName: '', originalRoleCode: '', customRoleName: '', customRoleCode: '' };

    // Launch unified RPA background execution (mandatory live privilege-driven discovery)
    executeOracleRoleRemediation({
      jobId,
      podUrl,
      username,
      password,
      roles: targetRoles,
      originalRoleName: primaryRole.originalRoleName,
      grantingRoleCode: req.body.grantingRoleCode || primaryRole.originalRoleCode,
      customRoleName: primaryRole.customRoleName,
      customRoleCode: primaryRole.customRoleCode,
      privilegeToStrip,
      replacementPrivilege: altTrimmed,
      addAlternativePrivilege,
      hierarchyRows: privilegeDrivenMode ? [] : hierarchyRows,
      requireLiveDiscovery: true,
      roleCatalog,
      approvedAssignedRoleCodes: Array.isArray(approvedAssignedRoleCodes) ? approvedAssignedRoleCodes : [],
      selectedGrantingRoleCode: String(selectedGrantingRoleCode || '').trim(),
      selectedParentRoleCode: String(selectedParentRoleCode || '').trim(),
      maxImmediateParents: maxImmediateParents !== null && maxImmediateParents !== undefined ? Number(maxImmediateParents) : null,
      roleCapabilities: roleCapabilities && typeof roleCapabilities === 'object' ? roleCapabilities : {},
      approved: true,
      freshStart: req.body.freshStart !== false,
      allowRoleReuse: req.body.allowRoleReuse === true ? true : false,
      allowAbstractRoles: Boolean(allowAbstractRoles),
      allowAggregatePrivilegeRemoval: effectiveAllowAggregate,
      approvedAggregatePrivileges: Array.isArray(approvedAggregatePrivileges) ? approvedAggregatePrivileges : [],
      aggregatePrivilegeImpacts: aggregatePrivilegeImpacts || {},
      aggregateApprovalBindings: Array.isArray(aggregateApprovalBindings) ? aggregateApprovalBindings : [],
      employees: (Array.isArray(primaryRole.employees) && primaryRole.employees.length > 0)
        ? primaryRole.employees
        : (Array.isArray(employees) ? employees : []),
      headless: Boolean(headless)
    }).catch(err => {
      console.error(`[Oracle RPA] Background execution error on ${jobId}:`, err.message);
    });

    return res.json({
      success: true,
      jobId,
      message: `Oracle Cloud unified RPA automation initiated for ${targetRoles.length} role(s).`,
      rolesCount: targetRoles.length,
      targetRoles,
      target: {
        originalRoleName: primaryRole.originalRoleName,
        originalRoleCode: primaryRole.originalRoleCode,
        customRoleName: primaryRole.customRoleName,
        customRoleCode: primaryRole.customRoleCode,
        privilegeToStrip
      }
    });
  } catch (err) {
    console.error('Error starting Oracle RPA automation:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/remediation/oracle-jobs', (_req, res) => {
  return res.json(getAllJobs ? getAllJobs() : []);
});

app.get('/api/remediation/oracle-status/:jobId', (req, res) => {
  const job = getJobStatus(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'RPA Job not found.' });
  }
  return res.json(job);
});

app.get('/api/remediation/oracle-live-preview/:jobId', requireProofAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const result = await captureLivePreviewFrame(req.params.jobId);
  if (result.ok && result.buffer) {
    res.setHeader('Content-Type', result.contentType || 'image/jpeg');
    res.setHeader('X-Preview-Masked', result.masked ? '1' : '0');
    res.setHeader('X-Preview-Ended', '0');
    res.setHeader('X-Preview-Timestamp', result.capturedAt || '');
    res.setHeader('X-Preview-Url', result.url || '');
    return res.status(200).send(result.buffer);
  }
  if (result.status === 'NOT_FOUND') {
    return res.status(404).json({ error: result.message || 'RPA Job not found.', ended: true, status: 'NOT_FOUND' });
  }
  if (result.ended) {
    return res.status(200).json({
      status: result.status || 'ENDED',
      ended: true,
      jobStatus: result.jobStatus || '',
      message: result.message || 'Execution ended — live preview stopped.',
      capturedAt: result.capturedAt || null,
      url: result.url || '',
    });
  }
  return res.status(202).json({
    status: result.status || 'INITIALIZING',
    masked: Boolean(result.masked),
    ended: false,
    message: result.message || 'Waiting for live browser frame...',
    capturedAt: result.capturedAt || null,
    url: result.url || '',
  });
});

app.post('/api/remediation/oracle-resume/:jobId', express.json(), async (req, res) => {
  try {
    const writeGate = checkLiveOracleWriteAllowed();
    if (!writeGate.allowed) {
      return res.status(writeGate.status).json({ error: writeGate.error });
    }
    if (req.body?.approved !== true) {
      return res.status(409).json({ error: 'Explicit approval (approved: true) is required to resume live remediation.' });
    }
    const prevJob = getJobStatus(req.params.jobId);
    if (!prevJob || !prevJob.plan || !prevJob.journal) {
      return res.status(404).json({ error: 'No resumable remediation checkpoint found for this job.' });
    }
    const podUrl = req.body.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
    const username = req.body.username || process.env.ORACLE_USERNAME;
    const password = req.body.password || process.env.ORACLE_PASSWORD;
    if (!podUrl || !username || !password) {
      return res.status(400).json({ error: 'Oracle credentials not configured in backend .env.' });
    }
    const newJobId = `rpa_resume_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    executeValidatedHierarchyPlan({
      jobId: newJobId,
      podUrl,
      username,
      password,
      plan: prevJob.plan,
      resumeJournal: prevJob.journal,
      resumedFromJobId: req.params.jobId,
      headless: req.body?.headless !== undefined ? Boolean(req.body.headless) : process.env.ORACLE_PUPPETEER_HEADLESS !== 'false',
      approved: true,
      requireLiveHierarchyCheck: Boolean(req.body?.requireLiveHierarchyCheck === true),
    }).catch(err => {
      console.error(`[Oracle RPA Resume] Background error on ${newJobId}:`, err.message);
    });
    return res.json({
      success: true,
      jobId: newJobId,
      resumedFromJobId: req.params.jobId,
      message: `Resuming remediation from checkpoint (${(prevJob.journal.operations || []).length} recorded operation(s)).`,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* ── HIERARCHY REMEDIATION ENDPOINT ──────────────────────────────────────────
 *
 * POST /api/remediation/oracle-hierarchy-remediate
 *
 * Body:
 *  {
 *    targetUsername:   "Parveen",           // HCM username to remediate
 *    targetRoleName:   "OTL Administrator US",  // Top-level role on the user
 *    costlyPrivileges: [
 *      {
 *        privilegeName:    "HWM_MANAGE_TIME_WORK_AREA_PRIV",
 *        freeAlternative:  "HWM_VIEW_TIME_WORK_AREA_PRIV",
 *        parentServiceName:"Fusion Cloud Time & Labor"
 *      },
 *      ...
 *    ],
 *    headless: true
 *  }
 *
 * Recursive Logic:
 *   For each costlyPrivilege:
 *     1. Find its immediate parent service
 *     2. Create XX_ copy of that service, remove costly priv, add free alt
 *     3. If parent service directly on user → swap assignment
 *        If inherited → copy parent role too, replace seeded service with XX_,
 *                       then swap user's role assignment
 * ─────────────────────────────────────────────────────────────────────────── */
app.post('/api/remediation/hierarchy/plan', express.json(), async (req, res) => {
  try {
    const input = {
      ...(req.body || {}),
      scopeMode: 'IMMEDIATE_PARENTS',
      isolateUnsupportedBranches: true,
    };
    if (req.body?.addAlternativePrivilege !== undefined) {
      input.addAlternativePrivilege = Boolean(req.body.addAlternativePrivilege);
    }
    if (input.verifyWithOracle === true && Array.isArray(input.rows) && input.rows.length > 0) {
      const uniqueCodes = [...new Set(input.rows.flatMap(r => {
        const pathCodes = String(r.HIERARCHY_PATH || r.hierarchyPath || '').split('>').map(s => s.trim()).filter(Boolean);
        return [r.ROLE_CODE || r.roleCode, r.ASSIGNED_ROLE_CODE || r.assignedRoleCode, ...pathCodes].filter(Boolean);
      }))];
      const verifiedCatalog = Array.isArray(input.roleCatalog) ? [...input.roleCatalog] : [];
      for (const code of uniqueCodes) {
        const resOracle = await verifyRoleByCode({ roleCode: code });
        if (resOracle.verified) {
          verifiedCatalog.push({
            ROLE_ID: resOracle.originalRoleId,
            ROLE_CODE: resOracle.originalRoleCode,
            ROLE_NAME: resOracle.originalRoleName,
            ROLE_TYPE: resOracle.originalRoleType,
            ROLE_CATEGORY: resOracle.roleCategory,
          });
        }
      }
      input.roleCatalog = verifiedCatalog;
    }

    const plan = buildRemediationPlan(input);
    if (input.verifyWithOracle === true && plan.proposedRoles?.length > 0) {
      const conflicts = [];
      for (const pr of plan.proposedRoles) {
        const chk = await checkRoleCodeConflictInOracle({ roleCode: pr.newRoleCode, roleName: pr.newRoleName });
        if (chk.conflict) conflicts.push(pr.newRoleCode);
      }
      if (conflicts.length > 0) {
        input.existingRoleCodes = [...new Set([...(input.existingRoleCodes || []), ...conflicts])];
      }
    }

    const finalPlan = input.existingRoleCodes?.length
      ? buildRemediationPlan({ ...input, autoResolveConflicts: Boolean(input.autoResolveConflicts), planId: plan.planId })
      : plan;
    hierarchyPlans.set(finalPlan.planId, { plan: finalPlan, input, approvedAt: null });
    return res.status(200).json(finalPlan);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get('/api/remediation/hierarchy/plan/:planId', (req, res) => {
  const record = hierarchyPlans.get(req.params.planId);
  if (!record) return res.status(404).json({ error: 'Hierarchy plan not found.' });
  return res.json({ ...record.plan, approvedAt: record.approvedAt });
});

app.post('/api/remediation/hierarchy/plan/:planId/approve', express.json(), (req, res) => {
  const record = hierarchyPlans.get(req.params.planId);
  if (!record) return res.status(404).json({ error: 'Hierarchy plan not found.' });
  if (req.body?.approved !== true) return res.status(400).json({ error: 'Explicit approval is required.' });
  const updatedInput = {
    ...record.input,
    planId: record.plan.planId,
    approvedAssignedRoleCodes: req.body.approvedAssignedRoleCodes?.length ? req.body.approvedAssignedRoleCodes : (record.input.approvedAssignedRoleCodes || record.plan.assignedRoleCodes || []),
    approvedEmployeeLogins: req.body.approvedEmployeeLogins?.length ? req.body.approvedEmployeeLogins : (record.input.approvedEmployeeLogins || []),
    proposedRoleEdits: req.body.proposedRoleEdits || record.input.proposedRoleEdits || {},
    existingRoleCodes: req.body.existingRoleCodes || record.input.existingRoleCodes || [],
    allowAbstractRoles: req.body.allowAbstractRoles !== undefined ? Boolean(req.body.allowAbstractRoles) : Boolean(record.input.allowAbstractRoles || record.plan.allowAbstractRoles),
    allowAggregatePrivilegeRemoval: req.body.allowAggregatePrivilegeRemoval !== undefined ? Boolean(req.body.allowAggregatePrivilegeRemoval) : Boolean(record.input.allowAggregatePrivilegeRemoval),
    addAlternativePrivilege: req.body.addAlternativePrivilege !== undefined ? Boolean(req.body.addAlternativePrivilege) : (record.input.addAlternativePrivilege !== undefined ? Boolean(record.input.addAlternativePrivilege) : true),
    approvedAggregatePrivileges: req.body.approvedAggregatePrivileges || record.input.approvedAggregatePrivileges || [],
    aggregatePrivilegeImpacts: req.body.aggregatePrivilegeImpacts || record.input.aggregatePrivilegeImpacts || {},
    aggregateApprovalBindings: Array.isArray(req.body.aggregateApprovalBindings) ? req.body.aggregateApprovalBindings : (record.input.aggregateApprovalBindings || []),
    scopeMode: 'IMMEDIATE_PARENTS',
    isolateUnsupportedBranches: true,
  };
  const plan = buildRemediationPlan(updatedInput);
  if (plan.status !== 'READY') return res.status(422).json({ ...plan, error: 'Plan cannot be approved until all validation and manual-review blockers are resolved.' });
  record.input = updatedInput;
  record.plan = plan;
  record.approvedAt = new Date().toISOString();
  record.approvedBy = String(req.body.approvedBy || 'operator');
  record.approvedRoleCodes = [...plan.approvedAssignedRoleCodes];
  record.approvedEmployeeLogins = [...plan.approvedEmployeeLogins];
  hierarchyPlans.set(plan.planId, record);
  return res.json({ ...plan, approvedAt: record.approvedAt, approvedBy: record.approvedBy });
});

app.post('/api/remediation/hierarchy/plan/:planId/execute', express.json(), async (req, res) => {
  const record = hierarchyPlans.get(req.params.planId);
  if (!record) return res.status(404).json({ error: 'Hierarchy plan not found.' });
  if (!record.approvedAt) return res.status(409).json({ error: 'Approve the complete hierarchy plan before execution.' });
  const writeGate = checkLiveOracleWriteAllowed();
  if (!writeGate.allowed) {
    return res.status(writeGate.status).json({ error: writeGate.error });
  }
  const podUrl = req.body?.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
  const username = req.body?.username || process.env.ORACLE_USERNAME;
  const password = req.body?.password || process.env.ORACLE_PASSWORD;
  const headless = req.body?.headless !== undefined ? Boolean(req.body.headless) : process.env.ORACLE_PUPPETEER_HEADLESS !== 'false';
  if (!podUrl || !username || !password) {
    return res.status(400).json({ error: 'Oracle credentials not configured in backend .env.' });
  }
  const jobId = `rpa_plan_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  executeValidatedHierarchyPlan({
    jobId, podUrl, username, password,
    plan: record.plan,
    headless,
    approved: true,
    requireLiveHierarchyCheck: req.body?.requireLiveHierarchyCheck !== false,
  }).catch(err => {
    console.error(`[Oracle Hierarchy Plan RPA] Background error on ${jobId}:`, err.message);
  });
  return res.json({
    success: true,
    jobId,
    planId: record.plan.planId,
    message: `Validated bottom-up hierarchy remediation initiated (${record.plan.proposedRoles.length} roles).`,
  });
});

app.post('/api/remediation/oracle-hierarchy-remediate', express.json(), async (req, res) => {
  try {
    const writeGate = checkLiveOracleWriteAllowed();
    if (!writeGate.allowed) {
      return res.status(writeGate.status).json({ error: writeGate.error });
    }
    const podUrl = req.body.podUrl || process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
    const username = req.body.username || process.env.ORACLE_USERNAME;
    const password = req.body.password || process.env.ORACLE_PASSWORD;
    const headless = req.body.headless !== undefined
      ? Boolean(req.body.headless)
      : process.env.ORACLE_PUPPETEER_HEADLESS !== 'false';

    const {
      planId,
      plan: approvedPlanBody,
      approved,
      allowAbstractRoles = false,
      allowAggregatePrivilegeRemoval = false,
      approvedAggregatePrivileges = [],
      targetUsername,
      targetRoleName,
      targetRoleCode,
      customRoleName,
      customRoleCode,
      costlyPrivileges = []
    } = req.body || {};

    if (!podUrl || !username || !password) {
      return res.status(400).json({
        error: 'Oracle credentials not configured. Set ORACLE_HOST, ORACLE_USERNAME, ORACLE_PASSWORD in backend .env.'
      });
    }

    const effectiveAllowAbstract = Boolean(
      allowAbstractRoles ||
      approvedPlanBody?.allowAbstractRoles ||
      approvedPlanBody?.input?.allowAbstractRoles
    );

    // Aggregate privilege removal ALWAYS requires explicit opt-in bound to approved impact — never default true!
    const effectiveAllowAggregate = Boolean(allowAggregatePrivilegeRemoval === true);

    let planToExecute = approvedPlanBody;
    if (planToExecute && approved === true) {
      if (planToExecute.status !== 'READY' && (planToExecute.input || planToExecute.selectedPaths)) {
        planToExecute = rebuildApprovedPlan(planToExecute, {
          effectiveAllowAbstract,
          effectiveAllowAggregate,
          approvedAggregatePrivileges,
          aggregateApprovalBindings,
        });
      }
    }

    if (planToExecute && approved === true && planToExecute.status === 'READY') {
      return launchValidatedPlanJob(res, { reqBody: req.body, plan: planToExecute, headless, jobPrefix: 'rpa_hier' });
    }

    if (planToExecute && approved === true && planToExecute.status !== 'READY') {
      return res.status(422).json({
        error: (planToExecute.validationErrors || []).join(' | ') || `Plan ended in ${planToExecute.status}.`,
        plan: planToExecute,
        manualReview: planToExecute.manualReview || [],
        unsupportedBranches: planToExecute.unsupportedBranches || [],
      });
    }

    if (planId) {
      const record = hierarchyPlans.get(planId);
      if (!record) return res.status(404).json({ error: 'Hierarchy plan not found.' });
      if (!record.approvedAt || record.plan.status !== 'READY') {
        return res.status(409).json({ error: 'Approve the validated READY hierarchy plan before execution.' });
      }
      return launchValidatedPlanJob(res, {
        reqBody: req.body,
        plan: record.plan,
        headless,
        jobPrefix: 'rpa_hier',
        successMessage: `Validated hierarchy remediation initiated (${record.plan.proposedRoles.length} role(s)).`,
      });
    }

    if (!targetUsername || !targetRoleName || !targetRoleCode) {
      return res.status(400).json({
        error: 'targetUsername, targetRoleName, and exact original targetRoleCode are required.'
      });
    }

    if (!costlyPrivileges || costlyPrivileges.length === 0) {
      return res.status(400).json({
        error: 'At least one costlyPrivilege entry is required.'
      });
    }

    if (!planId && req.body.approved !== true) {
      return res.status(409).json({
        error: 'Explicit approval (approved: true) is required before executing live Oracle hierarchy remediation.'
      });
    }

    const jobId = `rpa_hier_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Launch unified hierarchy remediation as a background job
    executeHierarchyRemediation({
      jobId, podUrl, username, password,
      targetUsername,
      targetRoleName,
      targetRoleCode,
      customRoleName,
      customRoleCode,
      costlyPrivileges,
      hierarchyRows: Array.isArray(req.body.hierarchyRows) ? req.body.hierarchyRows : [],
      roleCatalog: Array.isArray(req.body.roleCatalog) ? req.body.roleCatalog : [],
      allowAbstractRoles: Boolean(req.body.allowAbstractRoles),
      approved: true,
      headless
    }).catch(err => {
      console.error(`[Oracle Hierarchy RPA] Background error on ${jobId}:`, err.message);
    });

    return res.json({
      success: true,
      jobId,
      message: `Hierarchy remediation job initiated for user "${targetUsername}".`,
      target: {
        user: targetUsername,
        role: targetRoleName,
        roleCode: targetRoleCode,
        privilegesCount: costlyPrivileges.length,
        privileges: costlyPrivileges.map(p => p.privilegeName)
      }
    });
  } catch (err) {
    console.error('Error starting Oracle Hierarchy RPA:', err);
    return res.status(500).json({ error: err.message });
  }
});

/* ── USER AUDIT ENDPOINTS (Oracle Demo Instance) ───────────────────────── */
const { fetchUserAuditHistory, getUserFullRoleAudit, syncLiveOracleAudit, generateFullAuditCsv } = require('./services/oracleAuditService');

app.get('/api/user-audit/config', (_req, res) => {
  const host = process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
  const username = process.env.ORACLE_USERNAME;
  const configured = Boolean(host && username && process.env.ORACLE_PASSWORD);
  return res.json({
    configured,
    connectionStatus: configured ? 'CONFIGURED_UNVERIFIED' : 'NOT_CONFIGURED',
    host: host ? host.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : null,
    username: username || null,
  });
});

app.get('/api/user-audit/export-csv', async (req, res) => {
  try {
    const threshold = parseInt(req.query.threshold, 10) || 90;
    const search = req.query.search || req.query.q || '';
    const sortBy = req.query.sortBy || 'name_asc';
    const status = req.query.status || 'All';
    const csvData = await generateFullAuditCsv({ threshold, search, sortBy, status });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Oracle_User_Audit_Full_Export_${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csvData);
  } catch (err) {
    console.error('Error generating full audit CSV export:', err);
    return res.status(500).json({ error: err.message || 'Failed to export CSV' });
  }
});

app.get('/api/user-audit/history', async (req, res) => {
  try {
    const forceFresh = req.query.fresh === 'true';
    const limit = parseInt(req.query.limit, 10) || 50;
    const offset = parseInt(req.query.offset, 10) || 0;
    const threshold = parseInt(req.query.threshold, 10) || 90;
    const search = req.query.search || req.query.q || '';
    const sortBy = req.query.sortBy || 'name_asc';
    const auditData = await fetchUserAuditHistory({ forceFresh, limit, offset, threshold, search, sortBy });
    return res.json(auditData);
  } catch (err) {
    console.error('Error fetching user audit history:', err);
    return res.status(500).json({ error: err.message || 'Failed to fetch user audit history' });
  }
});

app.post('/api/user-audit/sync-live', express.json(), async (req, res) => {
  try {
    const threshold = parseInt(req.body.threshold, 10) || 90;
    const limit = parseInt(req.body.limit, 10) || 50;
    const offset = parseInt(req.body.offset, 10) || 0;
    const search = req.body.search || '';
    const sortBy = req.body.sortBy || 'name_asc';
    const liveData = await syncLiveOracleAudit({ threshold, forceFresh: true, limit, offset, search, sortBy });
    return res.json(liveData);
  } catch (err) {
    console.error('Error during live sync with Oracle Cloud:', err);
    return res.status(500).json({ error: err.message || 'Live audit synchronization failed' });
  }
});

app.get('/api/user-audit/user/:username/roles', async (req, res) => {
  try {
    const { username } = req.params;
    const threshold = parseInt(req.query.threshold, 10) || 90;
    const roleData = await getUserFullRoleAudit(username, threshold);
    return res.json(roleData);
  } catch (err) {
    console.error('Error fetching full roles for user:', err);
    return res.status(500).json({ error: err.message || 'Failed to fetch user roles' });
  }
});

/* ── FUNCTIONAL CONFLICTS / SOD AUDIT ENDPOINTS ───────────────────────────── */
const { detectFunctionalConflicts, loadSodRules } = require('./services/sodConflictService');
const { stripPrivilegeFromOracleRole, revokeRoleFromOracleUser } = require('./services/oracleSodRemediation');

const sodJobs = new Map();

app.get('/api/sod/config', (_req, res) => {
  const host = process.env.ORACLE_HOST || process.env.ORACLE_POD_URL;
  const username = process.env.ORACLE_USERNAME;
  const configured = Boolean(host && username && process.env.ORACLE_PASSWORD);
  return res.json({
    configured,
    connectionStatus: configured ? 'CONFIGURED_UNVERIFIED' : 'NOT_CONFIGURED',
    host: host ? host.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : null,
    username: username || null,
  });
});

app.get('/api/sod/rules', (_req, res) => {
  return res.json(loadSodRules());
});

app.get('/api/sod/conflicts', async (req, res) => {
  try {
    const forceFresh = req.query.fresh === 'true';
    const limit = parseInt(req.query.limit, 10) || 100;
    const conflictData = await detectFunctionalConflicts({ forceFresh, limit });
    return res.json(conflictData);
  } catch (err) {
    console.error('Error detecting functional conflicts:', err);
    return res.status(500).json({ error: err.message || 'Failed to detect functional conflicts' });
  }
});

app.get('/api/sod/status/:jobId', (req, res) => {
  const job = sodJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'SoD Remediation job not found.' });
  }
  return res.json(job);
});

app.post('/api/sod/remediate', express.json(), async (req, res) => {
  const {
    username,
    roleToRevoke,
    targetRole,
    privilegeToStrip,
    privilegeCode,
    strategy = 'STRIP_PRIVILEGE',
    customRoleName,
    customRoleCode,
    headless = true,
    ruleId,
    conflictName
  } = req.body;

  const effectiveRole = targetRole || roleToRevoke;
  if (!username || !effectiveRole) {
    return res.status(400).json({ error: 'Username and targetRole/roleToRevoke are required.' });
  }

  const jobId = 'sod_job_' + Date.now();
  const startTime = new Date();

  const isStripPrivilege = strategy === 'STRIP_PRIVILEGE';
  const isHeadless = Boolean(headless);
  const initialJob = {
    jobId,
    username,
    roleToRevoke: effectiveRole,
    targetRole: effectiveRole,
    privilegeToStrip: privilegeToStrip || 'Conflicting Privilege',
    privilegeCode: privilegeCode || 'P01',
    strategy,
    headless: isHeadless,
    ruleId: ruleId || 'SOD-019',
    conflictName: conflictName || 'Segregation of Duties Conflict',
    status: 'STARTING',
    progress: 10,
    currentStep: isStripPrivilege
      ? `Initializing Privilege Stripping Agent for "${effectiveRole}" (${isHeadless ? 'Headless' : 'Visible Browser'})...`
      : `Initializing Role Revocation Agent for "${effectiveRole}" (${isHeadless ? 'Headless' : 'Visible Browser'})...`,
    logs: [
      `[${startTime.toLocaleTimeString()}] 🚀 Initiated Automated SoD Remediation Studio for "${username}".`,
      `[${startTime.toLocaleTimeString()}] 🛡️ Target Role: "${effectiveRole}".`,
      `[${startTime.toLocaleTimeString()}] 🖥️ Verification Browser: ${isHeadless ? 'Headless (Capturing Verification Proof Screenshots)' : 'Visible (Interactive Window on Desktop)'}.`,
      isStripPrivilege
        ? `[${startTime.toLocaleTimeString()}] ✂️ Remediation Strategy: Strip privilege "${privilegeToStrip || privilegeCode}" & preserve user capabilities.`
        : `[${startTime.toLocaleTimeString()}] 🗑️ Remediation Strategy: De-provision entire role "${effectiveRole}".`,
      `[${startTime.toLocaleTimeString()}] 📜 Compliance Rule: ${ruleId || 'SOD-RULE'}.`
    ],
    createdAt: startTime.toISOString()
  };

  sodJobs.set(jobId, initialJob);

  const updateJob = (updates) => {
    const current = sodJobs.get(jobId) || {};
    sodJobs.set(jobId, { ...current, ...updates, updatedAt: new Date().toISOString() });
  };

  // Route to either Privilege Stripping (Recommended) or Role Revocation
  if (isStripPrivilege) {
    stripPrivilegeFromOracleRole({
      username,
      roleName: effectiveRole,
      roleCode: req.body.roleCode || '',
      privilegeToStrip,
      privilegeCode,
      customRoleName,
      customRoleCode,
      ruleId,
      jobId,
      headless: isHeadless,
      updateJob
    }).catch((err) => {
      console.error(`[SoD Strip Bot] Error on ${jobId}:`, err);
      const cur = sodJobs.get(jobId) || {};
      sodJobs.set(jobId, {
        ...cur,
        status: 'FAILED',
        currentStep: `Remediation failed: ${err.message}`,
        logs: [...(cur.logs || []), `[${new Date().toLocaleTimeString()}] ❌ Failed: ${err.message}`]
      });
    });
  } else {
    revokeRoleFromOracleUser({
      username,
      roleName: effectiveRole,
      roleCode: req.body.roleCode || '',
      ruleId,
      jobId,
      headless: isHeadless,
      updateJob
    }).catch((err) => {
      console.error(`[SoD Revoke Bot] Error on ${jobId}:`, err);
      const cur = sodJobs.get(jobId) || {};
      sodJobs.set(jobId, {
        ...cur,
        status: 'FAILED',
        currentStep: `Remediation failed: ${err.message}`,
        logs: [...(cur.logs || []), `[${new Date().toLocaleTimeString()}] ❌ Failed: ${err.message}`]
      });
    });
  }

  return res.json({
    success: true,
    jobId,
    strategy,
    message: isStripPrivilege
      ? `Privilege stripping initiated for "${username}": removing "${privilegeToStrip || privilegeCode}" from "${effectiveRole}".`
      : `Role revocation initiated for "${username}": removing "${effectiveRole}".`,
    timestamp: new Date().toISOString()
  });
});

/* ── ORACLE CREDENTIALS ENDPOINTS ───────────────────────────────────────────── */
const ORACLE_CREDS_KEY = 'config/oracle_credentials.json';

// GET — load saved credentials metadata (NEVER returns plaintext Oracle password!)
app.get('/api/settings/oracle-credentials', async (req, res) => {
  try {
    const buf = await s3ToBuffer(ORACLE_CREDS_KEY);
    const data = JSON.parse(buf.toString('utf-8'));
    return res.json({
      configured: Boolean(data?.host && data?.username && data?.password),
      host: data?.host || '',
      username: data?.username || '',
      hasPassword: Boolean(data?.password),
    });
  } catch (e) {
    if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) {
      return res.json({ configured: false, hasPassword: false });
    }
    console.error('Error fetching Oracle credentials:', e.message);
    return res.json({ configured: false, hasPassword: false });
  }
});

// POST — save credentials to S3 (keeps existing password server-side if omitted on update)
app.post('/api/settings/oracle-credentials', async (req, res) => {
  try {
    const { host, username, password } = req.body;
    if (!host || !username) {
      return res.status(400).json({ error: 'host and username are required' });
    }
    let effectivePassword = String(password || '');
    if (!effectivePassword) {
      const existing = await loadOracleCredentials();
      effectivePassword = String(existing?.password || '');
    }
    if (!effectivePassword) {
      return res.status(400).json({ error: 'password is required' });
    }
    const payload = { host: host.trim().replace(/\/$/, ''), username: username.trim(), password: effectivePassword };
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: ORACLE_CREDS_KEY,
      Body: JSON.stringify(payload, null, 2),
      ContentType: 'application/json',
    }));
    console.log('✅ Oracle credentials saved to S3');
    return res.json({ success: true, host: payload.host, username: payload.username, hasPassword: true });
  } catch (err) {
    console.error('Error saving Oracle credentials:', err.message);
    return res.status(500).json({ error: 'Failed to save credentials' });
  }
});

// DELETE — remove credentials
app.delete('/api/settings/oracle-credentials', async (req, res) => {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: ORACLE_CREDS_KEY }));
    console.log('🗑️ Oracle credentials deleted');
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete credentials' });
  }
});

// POST — test connection
// Tries multiple Oracle Fusion Cloud REST API paths in order.
app.post('/api/settings/oracle-credentials/test', async (req, res) => {
  try {
    const { host, username, password } = req.body;
    if (!host || !username) {
      return res.status(400).json({ error: 'host and username are required' });
    }
    let effectivePassword = String(password || '');
    if (!effectivePassword) {
      const existing = await loadOracleCredentials();
      effectivePassword = String(existing?.password || '');
    }
    if (!effectivePassword) {
      return res.status(400).json({ error: 'password is required' });
    }

    const cleanHost = host.trim().replace(/\/$/, '');
    const authHeader = 'Basic ' + Buffer.from(`${username.trim()}:${effectivePassword}`).toString('base64');
    const headers = { 'Authorization': authHeader, 'Accept': 'application/json' };

    // Oracle Fusion Cloud SaaS uses hcmRestApi/fscmRestApi, NOT /iam/governance (on-premise OIG)
    const candidates = [
      { path: '/hcmRestApi/scim/Roles?count=1',                    label: 'HCM SCIM Roles' },
      { path: '/hcmRestApi/resources/11.13.18.05/roles?limit=1',   label: 'HCM REST API v11' },
      { path: '/fscmRestApi/resources/11.13.18.05/roles?limit=1',  label: 'FSCM REST API v11' },
      { path: '/hcmRestApi/resources/latest/roles?limit=1',        label: 'HCM REST API latest' },
      { path: '/iam/governance/selfservice/api/v1/roles?limit=1',  label: 'OIG REST API' },
    ];

    console.log(`🔌 [Oracle Test] Connecting to ${cleanHost}...`);

    let lastStatus = null;
    for (const { path, label } of candidates) {
      let testRes;
      try {
        testRes = await fetch(`${cleanHost}${path}`, {
          headers,
          signal: AbortSignal.timeout(12000),
        });
      } catch (fetchErr) {
        const isTimeout = fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError';
        return res.status(503).json({
          error: isTimeout
            ? `Connection timed out reaching ${cleanHost}. Ensure your network/VPN can reach this host.`
            : `Network error: ${fetchErr.message}`
        });
      }

      lastStatus = testRes.status;

      // 401/403 = host reachable but wrong credentials — stop trying paths
      if (testRes.status === 401 || testRes.status === 403) {
        console.warn(`⚠️  [Oracle Test] ${label} — Auth failed (${testRes.status})`);
        return res.status(401).json({
          error: `Wrong username or password (HTTP ${testRes.status}). The Oracle host is reachable — please check your credentials.`
        });
      }

      // 200 = success
      if (testRes.ok) {
        console.log(`✅ [Oracle Test] Connected via ${label}`);
        return res.json({ success: true, message: `Connected to Oracle Fusion successfully via ${label}` });
      }

      console.warn(`⚠️  [Oracle Test] ${label} → HTTP ${testRes.status}, trying next...`);
    }

    // All paths failed
    console.error(`❌ [Oracle Test] All paths failed. Last HTTP: ${lastStatus}`);
    return res.status(404).json({
      error: `Could not connect — all Oracle API paths returned errors (last HTTP ${lastStatus}). Check the host URL is correct, e.g. https://yourcompany.fa.us2.oraclecloud.com`
    });

  } catch (err) {
    console.error('❌ [Oracle Test] Unexpected error:', err.message);
    return res.status(500).json({ error: err.message || 'Unexpected server error' });
  }
});

/* ── Helper: load Oracle credentials from S3 ─────────────────────────── */
async function loadOracleCredentials() {
  try {
    const buf = await s3ToBuffer(ORACLE_CREDS_KEY);
    return JSON.parse(buf.toString('utf-8'));
  } catch {
    return null;
  }
}

/* ── SERVER START ───────────────────────────────────────────────────────────── */
if (require.main === module) {
  const server = app.listen(PORT, HOST, () => {
    console.log('')
    console.log('🚀  HCM Upload Server started')
    console.log(`    Bind:   http://${HOST}:${PORT} (${IS_PRODUCTION ? 'production' : 'development'})`)
    console.log(`    Bucket: ${BUCKET}  (${process.env.AWS_REGION})`)
    console.log(`    CORS:   ${CONFIGURED_ORIGINS.length > 0 ? CONFIGURED_ORIGINS.join(', ') : '(none configured)'}`)
    console.log(`    Auth:   ${getAuthConfig().authConfigured ? 'Session login + API auth enabled' : (IS_PRODUCTION && process.env.ALLOW_UNAUTHENTICATED_API !== 'true' ? 'FAIL-CLOSED (set APP_ADMIN_PASSWORD)' : 'disabled (development)')}`)
    console.log('')
  })

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the other server or set $env:PORT='3002' before running npm run dev.`)
      process.exitCode = 1
      return
    }

    console.error('Server failed to start:', err)
    process.exitCode = 1
  })
}

app.buildHierarchy = buildHierarchy;
app.isNoneAlternativeValue = isNoneAlternativeValue;
app.findExplicitFreeCatalogAlternative = findExplicitFreeCatalogAlternative;
app.classifyAlternativePrivilege = classifyAlternativePrivilege;
app.normalizeAiInsightResponse = normalizeAiInsightResponse;
app.invalidateAiInsightCache = invalidateAiInsightCache;

module.exports = app;
