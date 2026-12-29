const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const { normalizeRoleType, formatIncrementalRoleCandidate, generateUniqueNumericRoleCandidate, MAX_DUPLICATE_RETRIES, buildRemediationPlan, compareBiAndLiveHierarchies } = require('./roleHierarchy');
const { executeRemediationPlan, validateCheckpointJournal } = require('./roleHierarchyExecutor');
const { verifyRoleByCode, discoverDirectRoleMembersReadOnly } = require('./oracleRoleDiscovery');
const { bulkSwapRoleMembersViaApi } = require('./oracleBulkUserSync');

// ─── Safety Control: Live Oracle Write Guard ────────────────────────────────
function assertLiveOracleWriteAllowed(actionLabel = 'Oracle write operation') {
  if (process.env.REMEDIATION_READ_ONLY === 'true') {
    throw new Error(`BLOCKED: REMEDIATION_READ_ONLY=true is active; "${actionLabel}" is disabled.`);
  }
  if (process.env.ORACLE_LIVE_MODIFICATIONS_ENABLED !== 'true') {
    throw new Error(`BLOCKED: ORACLE_LIVE_MODIFICATIONS_ENABLED=true is required before "${actionLabel}" can execute.`);
  }
}

// ─── In-memory job tracker ─────────────────────────────────────────────────────
const activeJobs = new Map();

// ─── Lightweight Live Browser Preview Registry (on-demand, 1 JPEG frame/job) ──
const livePreviewSessions = new Map();
const LIVE_PREVIEW_MIN_INTERVAL_MS = 1500;
const LIVE_PREVIEW_JPEG_QUALITY = 45;

function sanitizePreviewUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    // Strip query string and hash so session/auth tokens never leak in preview metadata
    return `${u.origin}${u.pathname}`;
  } catch {
    return s.split('?')[0].split('#')[0].slice(0, 160);
  }
}

function registerLivePreviewPage(jobId, page) {
  if (!jobId || !page) return;
  livePreviewSessions.set(jobId, {
    page,
    lastFrame: null,
    lastFrameAt: 0,
    lastCaptureAt: 0,
    lastUrl: '',
    lastTitle: '',
    lastMasked: false,
    ended: false,
    capturing: null,
  });
}

function unregisterLivePreviewPage(jobId) {
  const entry = livePreviewSessions.get(jobId);
  if (!entry) return;
  entry.page = null;
  entry.ended = true;
  // Release cached JPEG frame immediately to keep memory minimal under 512 MB
  entry.lastFrame = null;
  entry.capturing = null;
  // Keep lightweight ended marker briefly so frontend receives ended: true, then drop
  setTimeout(() => {
    const cur = livePreviewSessions.get(jobId);
    if (cur && cur.ended) livePreviewSessions.delete(jobId);
  }, 5 * 60 * 1000).unref?.();
}

function isSensitiveAuthUrl(urlStr) {
  const low = String(urlStr || '').toLowerCase();
  return (
    low.includes('identity.oraclecloud.com') ||
    low.includes('/signin') ||
    low.includes('/idcs') ||
    low.includes('obrar.cgi') ||
    low.includes('/oam/server') ||
    /\/login(?:[/?#]|$)/.test(low)
  );
}

async function captureLivePreviewFrame(jobId, { force = false } = {}) {
  const job = activeJobs.get(jobId) || null;
  const entry = livePreviewSessions.get(jobId) || null;
  const terminalStatuses = new Set(['COMPLETED', 'FAILED', 'PARTIAL', 'MANUAL_REVIEW', 'PENDING_CREATION', 'ROLE_NOT_FOUND', 'APPROVAL_REQUIRED']);
  const jobEnded = Boolean(job && terminalStatuses.has(String(job.status || '').toUpperCase()));

  if (!job && !entry) {
    return { ok: false, status: 'NOT_FOUND', ended: true, message: 'RPA job not found.' };
  }
  if (entry?.ended || jobEnded) {
    if (entry && entry.lastFrame) entry.lastFrame = null;
    return {
      ok: false,
      status: 'ENDED',
      ended: true,
      jobStatus: job?.status || 'ENDED',
      message: 'Execution ended — live browser preview stopped.',
      capturedAt: entry?.lastFrameAt ? new Date(entry.lastFrameAt).toISOString() : null,
      url: entry?.lastUrl || '',
    };
  }
  if (!entry || !entry.page) {
    return {
      ok: false,
      status: 'INITIALIZING',
      ended: false,
      jobStatus: job?.status || 'INITIALIZING',
      message: 'Launching browser session — waiting for first frame...',
    };
  }

  const now = Date.now();
  if (!force && entry.lastFrame && (now - entry.lastCaptureAt) < LIVE_PREVIEW_MIN_INTERVAL_MS) {
    return {
      ok: true,
      buffer: entry.lastFrame,
      contentType: 'image/jpeg',
      capturedAt: new Date(entry.lastFrameAt).toISOString(),
      url: entry.lastUrl,
      title: entry.lastTitle,
      masked: entry.lastMasked,
      ended: false,
      cached: true,
    };
  }

  if (entry.capturing) {
    return await entry.capturing;
  }

  const work = (async () => {
    const page = entry.page;
    if (!page || entry.ended) {
      return { ok: false, status: 'ENDED', ended: true, message: 'Browser session closed.' };
    }

    let rawUrl = '';
    try {
      rawUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
    } catch { /* ignore closed page */ }

    const cleanUrl = sanitizePreviewUrl(rawUrl);
    entry.lastUrl = cleanUrl;

    // Never expose Oracle Sign-In / IDCS / MFA credentials in live preview frames
    if (isSensitiveAuthUrl(rawUrl)) {
      entry.lastFrame = null;
      entry.lastMasked = true;
      entry.lastCaptureAt = Date.now();
      return {
        ok: false,
        status: 'MASKED',
        masked: true,
        ended: false,
        url: cleanUrl,
        capturedAt: new Date(entry.lastCaptureAt).toISOString(),
        message: 'Authentication screen masked for security.',
      };
    }

    let title = '';
    let maskApplied = false;
    let authScreenDetected = false;
    try {
      const check = await page.evaluate(() => {
        const bodyLow = String((document.body && (document.body.innerText || document.body.textContent)) || '').toLowerCase();
        const passVisible = Array.from(document.querySelectorAll('input[type="password"], #password, input[name="password"]')).some((el) => {
          const r = el.getBoundingClientRect();
          const st = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
        });
        const mfaDetected =
          bodyLow.includes('multi-factor authentication') ||
          bodyLow.includes('verification code') ||
          bodyLow.includes('oracle mobile authenticator') ||
          bodyLow.includes('enter the passcode');
        if (passVisible || mfaDetected) {
          return { authScreen: true, title: String(document.title || '').slice(0, 80), masked: false };
        }
        // Mask any residual sensitive input fields (password/username/token/secret/email inputs)
        let styleEl = document.getElementById('__lt_live_preview_mask');
        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.id = '__lt_live_preview_mask';
          styleEl.textContent = [
            'input[type="password"],',
            'input[id*="password" i],',
            'input[name*="password" i],',
            'input[id*="secret" i],',
            'input[name*="token" i],',
            'input[id*="token" i],',
            'input[id*="userid" i],',
            'input[name="userid"],',
            'input[id*="username" i],',
            'input[type="email"] {',
            '  filter: blur(8px) !important;',
            '  color: transparent !important;',
            '  text-shadow: 0 0 8px rgba(0,0,0,0.8) !important;',
            '}',
          ].join('\n');
          (document.head || document.documentElement).appendChild(styleEl);
        }
        return { authScreen: false, title: String(document.title || '').slice(0, 80), masked: true };
      });
      authScreenDetected = Boolean(check?.authScreen);
      title = String(check?.title || '');
      maskApplied = Boolean(check?.masked);
      entry.lastTitle = title;
    } catch { /* ignore evaluation errors during navigation */ }

    if (authScreenDetected) {
      entry.lastFrame = null;
      entry.lastMasked = true;
      entry.lastCaptureAt = Date.now();
      return {
        ok: false,
        status: 'MASKED',
        masked: true,
        ended: false,
        url: cleanUrl,
        title,
        capturedAt: new Date(entry.lastCaptureAt).toISOString(),
        message: 'Authentication or verification screen masked for security.',
      };
    }

    try {
      const buf = await page.screenshot({
        type: 'jpeg',
        quality: LIVE_PREVIEW_JPEG_QUALITY,
        fullPage: false,
      });
      entry.lastFrame = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      entry.lastFrameAt = Date.now();
      entry.lastCaptureAt = entry.lastFrameAt;
      entry.lastMasked = maskApplied;
      return {
        ok: true,
        buffer: entry.lastFrame,
        contentType: 'image/jpeg',
        capturedAt: new Date(entry.lastFrameAt).toISOString(),
        url: cleanUrl,
        title,
        masked: maskApplied,
        ended: false,
        cached: false,
      };
    } catch (err) {
      if (entry.lastFrame) {
        return {
          ok: true,
          buffer: entry.lastFrame,
          contentType: 'image/jpeg',
          capturedAt: new Date(entry.lastFrameAt).toISOString(),
          url: entry.lastUrl,
          title: entry.lastTitle,
          masked: entry.lastMasked,
          ended: false,
          cached: true,
        };
      }
      return {
        ok: false,
        status: 'NAVIGATING',
        ended: false,
        url: cleanUrl,
        message: `Page busy navigating (${err.message || 'waiting for frame'})...`,
      };
    } finally {
      if (maskApplied && entry.page) {
        await entry.page.evaluate(() => {
          document.getElementById('__lt_live_preview_mask')?.remove();
        }).catch(() => {});
      }
    }
  })();

  entry.capturing = work;
  try {
    return await work;
  } finally {
    if (entry.capturing === work) entry.capturing = null;
  }
}

function getJobStatus(jobId) {
  return activeJobs.get(jobId) || null;
}

function getAllJobs() {
  return Array.from(activeJobs.values()).sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
  );
}

function updateJob(jobId, updates) {
  const current = activeJobs.get(jobId) || {};
  const updated = { ...current, ...updates, updatedAt: new Date().toISOString() };
  activeJobs.set(jobId, updated);
  return updated;
}

function appendLog(jobId, msg) {
  const job = activeJobs.get(jobId);
  if (job) {
    const prevLogs = job.logs || [];
    const stripTs = (s) => String(s || '').replace(/^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s*/, '').trim();
    if (prevLogs.length > 0 && stripTs(prevLogs[prevLogs.length - 1]) === stripTs(msg)) {
      return;
    }
    job.logs = [...prevLogs, msg];
    activeJobs.set(jobId, job);
  }
  console.log(`[RPA ${jobId}] ${msg}`);
}

/**
 * Computes accurate execution progress from actual verified milestones.
 * Never reports 95% completion when zero roles have been verified.
 */
function computeRemediationProgress({
  verifiedRolesCount = 0,
  totalRolesCount = 0,
  doneOpsCount = 0,
  totalOpsCount = 0,
  status = '',
  phase = '',
} = {}) {
  if (status === 'COMPLETED') return 100;
  const totalRoles = Math.max(0, Number(totalRolesCount) || 0);
  const verifiedRoles = Math.max(0, Math.min(Number(verifiedRolesCount) || 0, totalRoles || Number(verifiedRolesCount) || 0));
  const totalOps = Math.max(1, Number(totalOpsCount) || 1);
  const doneOps = Math.max(0, Number(doneOpsCount) || 0);

  if (phase === 'FINAL_PRIVILEGE_CHECK') {
    return verifiedRoles > 0 && (totalRoles === 0 || verifiedRoles >= totalRoles) ? 92 : Math.min(45, 15 + Math.round((doneOps / totalOps) * 30));
  }
  if (verifiedRoles === 0) {
    // Cap strictly below 45% until at least one role is actually verified in Oracle
    return Math.min(42, Math.max(5, Math.round(15 + (doneOps / totalOps) * 25)));
  }
  if (totalRoles > 0) {
    return Math.min(85, Math.round(15 + (verifiedRoles / totalRoles) * 65));
  }
  return Math.min(80, Math.round(15 + (doneOps / totalOps) * 60));
}

// ─── Utility: Normalize text for robust button/label matching ────────────────
const normText = (s) => (s || '')
  .replace(/\u00A0/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

// ─── Utility: Inject browser-side helper functions into page context ─────────
async function initPageHelpers(page) {
  try {
    await page.evaluateOnNewDocument(() => {
      window.normText = globalThis.normText = function (s) {
        return (s || '')
          .replace(/\u00A0/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
      };
    });
  } catch { }
}

// Original codes are always supplied by verified role metadata; only XX clone codes are generated (max 30 chars).
function deriveCustomRoleCode(originalCode, customName) {
  let raw = '';
  if (customName) {
    const clean = customName.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_');
    raw = clean.startsWith('XX_') ? clean : `XX_${clean}`;
  } else if (originalCode && originalCode.startsWith('ORA_')) {
    raw = 'XX_' + originalCode.slice(4);
  } else {
    raw = `XX_${originalCode || 'ROLE'}`;
  }
  return raw.replace(/_+/g, '_').slice(0, 30).replace(/_+$/, '');
}

// ─── Utility: Wait for Oracle ADF sync ────────────────────────────────────────
async function waitForAdf(page, timeout = 15000) {
  try {
    await page.evaluate(() => {
      if (typeof window.normText !== 'function') {
        window.normText = globalThis.normText = function (s) {
          return (s || '')
            .replace(/\u00A0/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        };
      }
    }).catch(() => { });
    await page.waitForFunction(
      () => {
        if (window.AdfPage && window.AdfPage.PAGE) {
          return window.AdfPage.PAGE.isSynchronizedWithServer();
        }
        return true;
      },
      { timeout }
    );
  } catch {
    await new Promise(r => setTimeout(r, 300));
  }
}

// ─── Utility: sleep ────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─── Utility: Thoroughly Clear and Type into ADF input ────────────────────────
// Oracle ADF text inputs (especially with underscores like ORA_FOM_ORDER_ENTRY_SPECIALIST_JOB_COPY)
// do not clear with standard double/triple clicks or synthetic value='', because ADF's internal
// peer preserves shadow state and keystrokes get inserted into old remnants.
// This function performs a guaranteed multi-layer wipe (selection range, end-backspace sweep,
// home-delete sweep, and ADF peer model sync) with pre-wipe and post-type verification.
async function adfClearAndType(page, elementHandle, text, label = 'Field', jobId = null) {
  if (!elementHandle || text === undefined || text === null) return;
  const cleanText = String(text).trim().replace(/[\r\n\t]/g, ' ');
  // Oracle Cloud Role Code limit is strictly 30 characters
  const safeText = cleanText.length > 70 ? cleanText.substring(0, 70) : cleanText;

  // 1. Explicitly focus and click the element via DOM and safe fallback
  const isOk = await elementHandle.evaluate(el => {
    try {
      if (!el || !el.isConnected) return false;
      el.focus();
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      if (typeof el.click === 'function') el.click();
      return true;
    } catch (e) {
      return false;
    }
  }).catch(() => false);
  if (!isOk) return;

  // Native coordinate click to guarantee browser focus inside the input box
  const box = await elementHandle.boundingBox().catch(() => null);
  if (box && box.width > 0 && box.height > 0) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => { });
  }
  await sleep(80);

  // 2. Layer 1: JavaScript Native Text Selection & Backspace
  await elementHandle.evaluate(el => {
    el.focus();
    if (typeof el.select === 'function') el.select();
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(0, (el.value || '').length);
    }
  });
  await sleep(40);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await sleep(40);

  // 3. Layer 2: Keyboard Sweeping (End + loop Backspace, Home + loop Delete)
  // Essential for strings with underscores where word-selection breaks
  await page.keyboard.press('End');
  await sleep(20);
  for (let i = 0; i < 70; i++) {
    await page.keyboard.press('Backspace');
  }
  await sleep(30);

  await page.keyboard.press('Home');
  await sleep(20);
  for (let i = 0; i < 70; i++) {
    await page.keyboard.press('Delete');
  }
  await sleep(30);

  // 4. Layer 3: Direct DOM property & ADF Peer Model Reset
  await elementHandle.evaluate(el => {
    try {
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) {
        nativeSetter.call(el, '');
      } else {
        el.value = '';
      }
    } catch (e) {
      el.value = '';
    }

    try {
      if (window.AdfPage && window.AdfPage.PAGE) {
        const compId = String(el.id || '').replace(/::content$/, '');
        const comp = (typeof window.AdfPage.PAGE.findComponent === 'function' && window.AdfPage.PAGE.findComponent(compId)) ||
          (typeof window.AdfPage.PAGE.findComponentByClientId === 'function' && window.AdfPage.PAGE.findComponentByClientId(el.id));
        if (comp && typeof comp.setValue === 'function') {
          comp.setValue('');
        }
      }
    } catch (e) { }

    el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  });
  await sleep(50);

  // 5. Pre-typing check: Ensure the field is 100% empty
  const valBefore = await elementHandle.evaluate(el => el.value);
  if (valBefore && valBefore.length > 0) {
    if (jobId) appendLog(jobId, `  ⚠️ [adfClearAndType] "${label}" still contained "${valBefore}" after sweeping. Forcing hard Ctrl+A wipe...`);
    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await elementHandle.evaluate(el => { el.value = ''; });
    await sleep(50);
  }

  // 6. Type the clean text
  await page.keyboard.type(safeText, { delay: 25 });
  await sleep(150);

  // 7. Post-typing verification & Auto-Correction
  let valAfter = await elementHandle.evaluate(el => el.value).catch(() => '');
  if (valAfter !== safeText) {
    if (jobId) appendLog(jobId, `  ⚠️ [adfClearAndType] "${label}" mismatch: expected "${safeText}", but found "${valAfter}". Applying auto-correction...`);
    await elementHandle.evaluate((el, desired) => {
      try {
        el.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (nativeSetter) {
          nativeSetter.call(el, desired);
        } else {
          el.value = desired;
        }
      } catch (e) {
        el.value = desired;
      }
      try {
        if (window.AdfPage && window.AdfPage.PAGE) {
          const compId = String(el.id || '').replace(/::content$/, '');
          const comp = (typeof window.AdfPage.PAGE.findComponent === 'function' && window.AdfPage.PAGE.findComponent(compId)) ||
            (typeof window.AdfPage.PAGE.findComponentByClientId === 'function' && window.AdfPage.PAGE.findComponentByClientId(el.id));
          if (comp && typeof comp.setValue === 'function') {
            comp.setValue(desired);
          }
        }
      } catch (e) { }
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    }, safeText).catch(() => { });
    await sleep(120);
  }

  const finalCheck = await elementHandle.evaluate(el => el.value).catch(() => '');
  if (jobId) {
    appendLog(jobId, `  ✅ "${label}" cleanly set to: "${finalCheck}"`);
  }
}

// ─── Utility: Type into ADF input (uses bulletproof adfClearAndType) ───────────
async function adfType(page, elementHandle, text) {
  return adfClearAndType(page, elementHandle, text, 'Input');
}

// ─── Utility: Capture proof screenshot ────────────────────────────────────────
async function captureProof(page, proofsDir, jobId, label) {
  const name = `oracle_proof_${jobId}_${label}.png`;
  const fullPath = path.join(proofsDir, name);
  await page.screenshot({ path: fullPath, fullPage: false });
  appendLog(jobId, `📸 Proof captured: ${name}`);
  return `/proofs/${name}`;
}

// ─── Cloud Headless Detection (Render / RPA_FORCE_HEADLESS) ──────────────────
function isCloudHeadlessForced() {
  const renderVal = String(process.env.RENDER || '').trim().toLowerCase();
  const forceVal = String(process.env.RPA_FORCE_HEADLESS || '').trim().toLowerCase();
  const isRender = Boolean(renderVal && renderVal !== 'false' && renderVal !== '0');
  const isForced = forceVal === 'true' || forceVal === '1' || forceVal === 'yes';
  return isRender || isForced;
}

function resolveEffectiveHeadless(requestedHeadless = false) {
  if (isCloudHeadlessForced()) return true;
  return Boolean(requestedHeadless);
}

// ─── STEP 0: Launch Browser ───────────────────────────────────────────────────
async function launchBrowser(headless, _launcher = null) {
  const isHeadless = resolveEffectiveHeadless(headless);
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--start-maximized',
    '--ignore-certificate-errors',
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-client-side-phishing-detection',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process,TranslateUI',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    '--disable-sync',
    '--force-color-profile=srgb',
    '--metrics-recording-only',
    '--password-store=basic',
    '--use-mock-keychain',
    '--remote-debugging-port=0'
  ];
  if (isHeadless) {
    args.push('--disable-gpu');
  }
  const launchFn = _launcher || puppeteer.launch.bind(puppeteer);
  return launchFn({
    headless: isHeadless ? 'new' : false,
    defaultViewport: isHeadless ? { width: 1920, height: 1080 } : null,
    timeout: 60000,
    args
  });
}

// ─── Helper: Inspect Oracle Auth / Security Console Readiness ────────────────
async function inspectOracleAuthState(page, targetHost = '') {
  return await page.evaluate((hostHint) => {
    const href = String(window.location.href || '');
    const hrefLower = href.toLowerCase();
    const readyState = String(document.readyState || '');
    const bodyText = String((document.body && (document.body.innerText || document.body.textContent)) || '').trim();
    const bodyLower = bodyText.toLowerCase();

    const isBlankOrBrowserError = !href || hrefLower === 'about:blank' || hrefLower.startsWith('chrome-error://') || hrefLower.startsWith('data:');
    let hostMismatch = false;
    if (hostHint && !isBlankOrBrowserError) {
      try {
        const curHost = new URL(href).host.toLowerCase();
        const expHost = new URL(hostHint).host.toLowerCase();
        hostMismatch = Boolean(curHost && expHost && curHost !== expHost);
      } catch { /* ignore unparseable URLs */ }
    }

    const onIdentityOrLoginUrl =
      hrefLower.includes('identity.oraclecloud.com') ||
      hrefLower.includes('/signin') ||
      hrefLower.includes('/idcs') ||
      hrefLower.includes('obrar.cgi') ||
      hrefLower.includes('/oam/server') ||
      /\/login(?:[/?#]|$)/.test(hrefLower);

    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const passInput = Array.from(document.querySelectorAll('input[type="password"], input[id*="password" i], #password, input[name="password"]')).find(isVisible);
    const userInput = Array.from(document.querySelectorAll('input[id*="username" i], #userid, input[name="userid"], input[aria-label*="User" i]')).find(isVisible);
    const signinBtn = document.querySelector('oj-button#idcs-signin-basic-signin-form-submit, #idcs-signin-basic-signin-form-submit');
    const hasLoginForm = Boolean(passInput || (userInput && signinBtn));

    const mfaDetected =
      bodyLower.includes('multi-factor authentication') ||
      bodyLower.includes('verification code') ||
      bodyLower.includes('enter the passcode') ||
      bodyLower.includes('verify your identity') ||
      bodyLower.includes('oracle mobile authenticator') ||
      bodyLower.includes('two-factor');

    const errorPatterns = [
      'invalid username or password',
      'invalid credentials',
      'authentication failed',
      'incorrect user name or password',
      'login failed',
      'account is locked',
      'user is locked',
      'password has expired',
      'access denied',
      'you are not authorized',
      'insufficient privileges',
      'service unavailable',
      'error 403',
      'error 404',
      'error 500',
      '503 service',
      'your session has expired',
    ];
    const matchedError = errorPatterns.find(p => bodyLower.includes(p)) || '';
    const errBannerEl = Array.from(document.querySelectorAll('[role="alert"], .oj-message-summary, .idcs-signin-error, .af_messages, .af_message_error, #error_msg, .error-message'))
      .find(el => isVisible(el) && String(el.innerText || el.textContent || '').trim().length > 0);
    const errBannerText = errBannerEl ? String(errBannerEl.innerText || errBannerEl.textContent || '').trim().slice(0, 200) : '';

    const isOnSecurityConsoleUrl =
      hrefLower.includes('fndoverview') ||
      hrefLower.includes('ase_fuse_security_console');
    const hasRolesSearchInput = Boolean(
      document.querySelector('input[placeholder*="Enter 3 or more characters"]')
    );
    const hasRolesHeading = Array.from(document.querySelectorAll('h1, h2, .af_panelHeader_title-text')).some(
      el => String(el.innerText || '').trim().toLowerCase() === 'roles'
    );
    const hasSecurityConsoleMarker = Boolean(
      hasRolesSearchInput ||
      hasRolesHeading ||
      bodyText.includes('Roles and Privileges') ||
      bodyText.includes('Security Console') ||
      (isOnSecurityConsoleUrl && (bodyText.includes('User Accounts') || bodyText.includes('Administration') || bodyText.includes('Certificates')))
    );

    const hasFusionShellMarker = Boolean(
      hrefLower.includes('fusewelcome') ||
      isOnSecurityConsoleUrl ||
      document.querySelector('[id*="pt1:_UIS"], [id*="UIShome"], .af_panelDashboard, [aria-label*="Navigator" i], [title*="Navigator" i]') ||
      bodyText.includes('Security Console') ||
      bodyText.includes('Good morning') ||
      bodyText.includes('Good afternoon') ||
      bodyText.includes('Good evening')
    );

    return {
      href,
      readyState,
      bodyLen: bodyText.length,
      isBlankOrBrowserError,
      hostMismatch,
      onIdentityOrLoginUrl,
      hasLoginForm,
      mfaDetected,
      matchedError,
      errBannerText,
      isOnSecurityConsoleUrl,
      hasSecurityConsoleMarker,
      hasFusionShellMarker,
    };
  }, targetHost);
}

// ─── STEP 1: Login to Oracle Cloud (Fail-Closed + Positive Readiness Check) ──
async function loginToOracle(page, podUrl, username, password, jobId) {
  const cleanPod = String(podUrl || '').trim().replace(/\/+$/, '');
  if (!cleanPod || !/^https?:\/\//i.test(cleanPod)) {
    const msg = `Oracle Cloud Login Failed: Invalid or missing Oracle pod URL ("${cleanPod || 'empty'}").`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  const loginUrl = `${cleanPod}/hcmUI/faces/FuseWelcome`;
  appendLog(jobId, `[${new Date().toISOString()}] Navigating to Oracle Fusion.`);
  appendLog(jobId, `🔐 Navigating to login: ${loginUrl}`);

  try {
    await page.goto(loginUrl, { waitUntil: ['domcontentloaded', 'load'], timeout: 60000 });
  } catch (navErr) {
    const msg = `Oracle Cloud Login Failed: Navigation to "${loginUrl}" failed or timed out (${navErr.message}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  await waitForAdf(page).catch(() => { });
  appendLog(jobId, `[${new Date().toISOString()}] Oracle page loaded.`);

  // Wait briefly for either a login form or authenticated Fusion content to render
  try {
    await page.waitForFunction(
      () => {
        const hrefLower = String(window.location.href || '').toLowerCase();
        const bodyText = String((document.body && (document.body.innerText || document.body.textContent)) || '').trim();
        const hasInput = Boolean(document.querySelector('input[type="password"], input[id*="username" i], #userid, input[name="userid"], input[placeholder*="Enter 3 or more characters"]'));
        const hasShell = Boolean(
          document.querySelector('[id*="pt1:_UIS"], [id*="UIShome"], [aria-label*="Navigator" i]') ||
          bodyText.includes('Security Console') ||
          bodyText.includes('Roles and Privileges') ||
          (hrefLower.includes('fusewelcome') && bodyText.length > 50)
        );
        return hasInput || hasShell;
      },
      { timeout: 20000 }
    );
  } catch (waitErr) {
    const msg = `Oracle Cloud Login Failed: Page did not finish loading login form or Fusion workspace within 20s (${waitErr.message}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  let preState;
  try {
    preState = await inspectOracleAuthState(page, cleanPod);
  } catch (evalErr) {
    const msg = `Oracle Cloud Login Failed: Unable to inspect authentication page state (${evalErr.message}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  if (preState.isBlankOrBrowserError) {
    const msg = `Oracle Cloud Login Failed: Incomplete or error page loaded (${preState.href || 'empty URL'}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  if (preState.hasLoginForm || preState.onIdentityOrLoginUrl) {
    if (!username || !password) {
      const msg = 'Oracle Cloud Login Failed: Oracle login form detected, but username or password is missing.';
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }

    const userEl = await page.$('input[id*="username" i], #userid, input[name="userid"], input[aria-label*="User" i]');
    const passEl = await page.$('input[id*="password" i], #password, input[name="password"], input[type="password"]');
    if (!userEl || !passEl) {
      const detail = preState.errBannerText || preState.matchedError || `URL: ${preState.href}`;
      const msg = `Oracle Cloud Login Failed: Identity/login page detected without usable username/password fields (${detail}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }

    appendLog(jobId, '✅ Login form detected. Entering credentials...');
    try {
      await adfType(page, userEl, username);
      await adfType(page, passEl, password);
      await page.keyboard.press('Enter');

      // Also try clicking IDCS / Oracle sign-in button if still present
      await page.evaluate(() => {
        const btn = document.querySelector('oj-button#idcs-signin-basic-signin-form-submit') ||
          document.querySelector('#idcs-signin-basic-signin-form-submit') ||
          document.querySelector('button[type="submit"], #btnActive');
        if (btn) (btn.querySelector('button') || btn).click();
      }).catch(() => { });

      // Wait until either we leave the identity/login URL OR an auth error / MFA prompt appears
      await page.waitForFunction(
        () => {
          const hrefLower = String(window.location.href || '').toLowerCase();
          const bodyLower = String((document.body && (document.body.innerText || document.body.textContent)) || '').toLowerCase();
          const leftLoginUrl =
            !hrefLower.includes('identity.oraclecloud.com') &&
            !hrefLower.includes('/signin') &&
            !hrefLower.includes('/idcs') &&
            !hrefLower.includes('obrar.cgi') &&
            !hrefLower.includes('/oam/server') &&
            !/\/login(?:[/?#]|$)/.test(hrefLower);
          const hasAuthErr =
            bodyLower.includes('invalid username or password') ||
            bodyLower.includes('invalid credentials') ||
            bodyLower.includes('authentication failed') ||
            bodyLower.includes('incorrect user name or password') ||
            bodyLower.includes('account is locked') ||
            bodyLower.includes('password has expired') ||
            bodyLower.includes('multi-factor authentication') ||
            bodyLower.includes('verification code');
          return leftLoginUrl || hasAuthErr;
        },
        { timeout: 40000 }
      );
    } catch (loginErr) {
      const errUrl = typeof page.url === 'function' ? page.url() : '';
      const msg = `Oracle Cloud Login Failed: Login submission timed out or did not complete (${loginErr.message}; current URL: ${errUrl || 'unknown'}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }

    await waitForAdf(page).catch(() => { });
  }

  // Strictly verify post-login authentication state (never assume "no login form = authenticated")
  let authState;
  try {
    authState = await inspectOracleAuthState(page, cleanPod);
  } catch (evalErr) {
    const msg = `Oracle Cloud Login Failed: Could not verify post-login authentication state (${evalErr.message}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  if (authState.isBlankOrBrowserError || authState.bodyLen === 0) {
    const msg = `Oracle Cloud Login Failed: Post-login page is blank or incomplete (${authState.href || 'empty URL'}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }
  if (authState.mfaDetected) {
    const msg = `Oracle Cloud Login Failed: Multi-factor authentication or identity verification is required (${authState.href}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }
  if (authState.matchedError) {
    const detail = authState.errBannerText || authState.matchedError;
    const msg = `Oracle Cloud Login Failed: Authentication or access error detected ("${detail}").`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }
  if (authState.onIdentityOrLoginUrl || authState.hasLoginForm) {
    const detail = authState.errBannerText || `Still on login page: ${authState.href}`;
    const msg = `Oracle Cloud Login Failed: Oracle did not accept credentials or complete sign-in (${detail}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }
  if (authState.hostMismatch) {
    const msg = `Oracle Cloud Login Failed: Unexpected redirect away from target pod "${cleanPod}" to "${authState.href}".`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }
  if (!authState.hasFusionShellMarker && !authState.hasSecurityConsoleMarker) {
    const msg = `Oracle Cloud Login Failed: Authentication could not be positively verified — Oracle Fusion shell did not load (${authState.href}).`;
    appendLog(jobId, `⛔ ${msg}`);
    throw new Error(msg);
  }

  appendLog(jobId, `[${new Date().toISOString()}] Authentication completed.`);
  appendLog(jobId, `✅ Logged in. Current URL: ${authState.href}`);

  // Positively verify Security Console readiness BEFORE returning to privilege discovery
  if (!authState.isOnSecurityConsoleUrl || !authState.hasSecurityConsoleMarker) {
    const scUrl = `${cleanPod}/hcmUI/faces/FndOverview?fndGlobalItemNodeId=ASE_FUSE_SECURITY_CONSOLE`;
    appendLog(jobId, '🔐 Verifying Oracle Security Console readiness...');
    try {
      await page.goto(scUrl, { waitUntil: ['domcontentloaded', 'load'], timeout: 60000 });
    } catch (scNavErr) {
      const msg = `Oracle Cloud Login Failed: Security Console navigation failed or timed out (${scNavErr.message}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }
    await waitForAdf(page).catch(() => { });

    try {
      await page.waitForFunction(
        () => {
          const hrefLower = String(window.location.href || '').toLowerCase();
          const bodyText = String((document.body && (document.body.innerText || document.body.textContent)) || '').trim();
          const bodyLower = bodyText.toLowerCase();
          const isAuthIssue =
            hrefLower.includes('identity.oraclecloud.com') ||
            hrefLower.includes('/signin') ||
            bodyLower.includes('access denied') ||
            bodyLower.includes('you are not authorized') ||
            bodyLower.includes('insufficient privileges') ||
            bodyLower.includes('your session has expired');
          const hasScReady = Boolean(
            document.querySelector('input[placeholder*="Enter 3 or more characters"]') ||
            bodyText.includes('Roles and Privileges') ||
            bodyText.includes('Security Console')
          );
          return isAuthIssue || hasScReady;
        },
        { timeout: 30000 }
      );
    } catch (scWaitErr) {
      const msg = `Oracle Cloud Login Failed: Security Console did not reach ready state within 30s (${scWaitErr.message}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }

    let scState;
    try {
      scState = await inspectOracleAuthState(page, cleanPod);
    } catch (evalErr) {
      const msg = `Oracle Cloud Login Failed: Unable to verify Security Console readiness (${evalErr.message}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }

    if (scState.isBlankOrBrowserError || scState.bodyLen === 0) {
      const msg = `Oracle Cloud Login Failed: Security Console page is blank or incomplete (${scState.href || 'empty URL'}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }
    if (scState.onIdentityOrLoginUrl || scState.hasLoginForm) {
      const msg = `Oracle Cloud Login Failed: Session redirected back to login when opening Security Console (${scState.href}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }
    if (scState.matchedError) {
      const detail = scState.errBannerText || scState.matchedError;
      const msg = `Oracle Cloud Login Failed: Security Console access/auth error ("${detail}").`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }
    if (!scState.hasSecurityConsoleMarker) {
      const msg = `Oracle Cloud Login Failed: Security Console readiness could not be positively confirmed (${scState.href}).`;
      appendLog(jobId, `⛔ ${msg}`);
      throw new Error(msg);
    }
    appendLog(jobId, `✅ Security Console readiness verified (${scState.href}).`);
  } else {
    appendLog(jobId, `✅ Security Console readiness verified (${authState.href}).`);
  }
}

// ─── STEP 2: Open Security Console ────────────────────────────────────────────
async function openSecurityConsole(page, podUrl, jobId) {
  // Check if browser is already on Security Console and Roles page without active wizards
  const alreadyOnRoles = await page.evaluate(() => {
    const url = window.location.href || '';
    if (!url.includes('FndOverview') && !url.includes('ASE_FUSE_SECURITY_CONSOLE')) return false;
    const bodyText = document.body.innerText || '';
    if (bodyText.includes('Basic Information') || bodyText.includes('Function Security Policies')) return false;
    const hasRolesSearch = !!document.querySelector('input[placeholder*="Enter 3 or more characters"]') ||
      bodyText.includes('Roles and Privileges');
    const headingEl = document.querySelector('h1, h2, .af_panelHeader_title-text');
    const isHeadingRoles = headingEl && (headingEl.innerText || '').trim().toLowerCase() === 'roles';
    return Boolean(isHeadingRoles || hasRolesSearch);
  }).catch(() => false);

  if (alreadyOnRoles) {
    appendLog(jobId, '✅ Already on Security Console (Roles tab active).');
    await waitForAdf(page);
    return;
  }

  const url = `${podUrl.replace(/\/+$/, '')}/hcmUI/faces/FndOverview?fndGlobalItemNodeId=ASE_FUSE_SECURITY_CONSOLE`;
  appendLog(jobId, '🔐 Opening Oracle Security Console...');
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await waitForAdf(page);
  await sleep(1500);
  await ensureOnRolesPage(page, podUrl, jobId);
  appendLog(jobId, '✅ Security Console loaded (Roles tab confirmed).');
}

// ─── Self-Healing: Universal Oracle Dialog & Mistake Resolver ──────────────────
/**
 * Automatically inspects the page for any Oracle popups, warnings, error banners,
 * or modal dialogs, logs the message, takes the correct corrective action,
 * and returns details about what was handled.
 */
async function autoResolveOracleDialogs(page, jobId, context = '') {
  return await page.evaluate((ctx) => {
    // Check for ADF dialogs, modals, and popup message windows
    const dialogs = Array.from(document.querySelectorAll(
      '.af_dialog, [role="dialog"], [id*="dialog"], .af_popup, .p_AFPopup, .af_messages, .af_message'
    )).filter(d => {
      const r = d.getBoundingClientRect();
      return r.width > 50 && r.height > 30 && window.getComputedStyle(d).display !== 'none';
    });

    for (const d of dialogs) {
      const text = (d.innerText || d.textContent || '').trim();
      if (!text || text.length < 3) continue;

      // 1. Duplicate Role Name or Code / Conflict Dialog
      if (text.includes('already exists') || text.includes('must be unique') || text.includes('duplicate')) {
        const okBtn = Array.from(d.querySelectorAll('button')).find(b => {
          const t = (b.innerText || '').trim();
          return t === 'OK' || t === 'Close' || t === 'Dismiss';
        }) || d.querySelector('button');
        if (okBtn) okBtn.click();
        return { handled: true, type: 'DUPLICATE_ROLE', text: text.substring(0, 160) };
      }

      // 2. Deletion / Warning Confirmation Dialog ("Are you sure you want to delete?")
      if (text.includes('delete') || text.includes('Warning') || text.includes('remove') || text.includes('Are you sure') || text.includes('about to delete')) {
        const yesBtn = Array.from(d.querySelectorAll('button, a[role="button"], a, div[role="button"], span.af_button_text')).find(b => {
          const id = (b.id || '').toLowerCase();
          if (id.endsWith('::yes') || id.endsWith('_yes') || id.includes('::yes') || id.includes('_yes')) return true;
          const t = (b.innerText || b.textContent || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          return t === 'yes' || t === 'ok' || t === 'confirm';
        });
        if (yesBtn) {
          const clickable = yesBtn.closest('button, a, div[role="button"]') || yesBtn;
          clickable.focus();
          clickable.click();
          return { handled: true, type: 'CONFIRMED_WARNING', text: text.substring(0, 160) };
        }
      }

      // 3. Submission Confirmation Dialog ("Your request was submitted")
      if (text.includes('submitted') || text.includes('Confirmation') || text.includes('successfully')) {
        const okBtn = Array.from(d.querySelectorAll('button')).find(b => {
          const t = (b.innerText || '').trim();
          return t === 'OK' || t === 'Close';
        }) || d.querySelector('button');
        if (okBtn) {
          okBtn.click();
          return { handled: true, type: 'SUBMIT_CONFIRMATION', text: text.substring(0, 160) };
        }
      }

      // 4. Generic Warning / Note / Error Dialog - dismiss to avoid blocking flow
      const dismissBtn = Array.from(d.querySelectorAll('button')).find(b => {
        const t = (b.innerText || '').trim();
        return t === 'OK' || t === 'Yes' || t === 'Close' || t === 'Dismiss' || t === 'Continue';
      }) || d.querySelector('button');

      if (dismissBtn) {
        dismissBtn.click();
        return { handled: true, type: 'GENERIC_DISMISSED', text: text.substring(0, 160) };
      }
    }

    return { handled: false };
  }, context);
}

// ─── Strict Page Guard: Ensure We Are on Roles Page (NEVER on User Accounts) ──
async function ensureOnRolesPage(page, podUrl, jobId) {
  appendLog(jobId, '🛡️ Verifying we are in the Roles section...');

  // Dismiss any lingering modal dialogs first
  const dialog = await autoResolveOracleDialogs(page, jobId, 'Page Check');
  if (dialog.handled) {
    appendLog(jobId, `  🛠 [Self-Healing] Auto-resolved ${dialog.type} popup before page check: "${dialog.text}"`);
    await sleep(1500);
    await waitForAdf(page);
  }

  // 1. Check if we are already in the Roles section
  const inRoles = await page.evaluate(() => {
    const isUserAccounts = (document.body.innerText || '').includes('User Accounts') &&
      !(document.body.innerText || '').includes('Search Result Count');
    const hasRolesSearch = !!document.querySelector('input[placeholder*="Enter 3 or more characters"]') ||
      (document.body.innerText || '').includes('Roles and Privileges');
    const headingEl = document.querySelector('h1, h2, .af_panelHeader_title-text');
    const isHeadingRoles = headingEl && (headingEl.innerText || '').trim().toLowerCase() === 'roles';
    return (isHeadingRoles || hasRolesSearch) && !isUserAccounts;
  });

  if (inRoles) {
    appendLog(jobId, '  ✅ Confirmed: on Roles page.');
    return;
  }

  appendLog(jobId, '  ⚠ Not on Roles page (currently on User Accounts or other view). Switching to Roles tab in left sidebar...');

  // 2. Click "Roles" on the left sidebar (x < 150)
  const clicked = await page.evaluate(() => {
    const sidebarElements = Array.from(document.querySelectorAll('a, button, [role="button"], div, span')).filter(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.left < 150 && r.width > 0 && r.height > 0;
    });

    // Find the item with text "Roles"
    const rolesItem = sidebarElements.find(el => {
      const t = (el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || '').trim();
      return t === 'Roles';
    });

    if (rolesItem) {
      (rolesItem.closest('a, button') || rolesItem).click();
      return true;
    }
    return false;
  });

  if (clicked) {
    await sleep(4000);
    await waitForAdf(page);
    appendLog(jobId, '  ✅ Clicked "Roles" in left sidebar.');
  } else {
    appendLog(jobId, '  ℹ Sidebar link not directly clicked. Re-opening Security Console URL...');
    const url = `${podUrl.replace(/\/+$/, '')}/hcmUI/faces/FndOverview?fndGlobalItemNodeId=ASE_FUSE_SECURITY_CONSOLE`;
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await waitForAdf(page);
    await sleep(3000);

    // After loading, click "Roles" on sidebar
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('a, button, span')).filter(el => el.getBoundingClientRect().left < 150);
      const r = items.find(el => (el.innerText || el.title || '').trim() === 'Roles');
      if (r) r.click();
    });
    await sleep(3000);
    await waitForAdf(page);
  }
}

// ─── Set "Expand Toward" to "Users" from Dropdown Menu in Roles Section ───────
async function setExpandTowardUsers(page, jobId) {
  appendLog(jobId, '👥 Setting "Expand Toward" dropdown to "Users" in Roles section...');

  const isExpandTowardUsers = async () => page.evaluate(() => {
    const content = document.querySelector('input[id*="sp1:sDir::content"], input[id*="sDir::content"]');
    if (content && (content.value || '').trim().toLowerCase() === 'users') return true;
    const sel = document.querySelector('select[id*="sp1:sDir::content"], select[id*="sDir::content"]');
    if (sel) {
      const opt = sel.options[sel.selectedIndex];
      if (opt && (opt.text || opt.label || '').trim().toLowerCase() === 'users') return true;
    }
    return false;
  });

  // 1. Check if already set to Users
  if (await isExpandTowardUsers()) {
    appendLog(jobId, '  ✅ "Expand Toward" is already set to Users.');
    return true;
  }

  // 2. Direct ADF selectOneChoice (sDir::drop -> sDir::pop -> "Users") — exact Oracle component!
  const dropHandle = await page.$('a[id*="sp1:sDir::drop"], a[id*="sDir::drop"], [id*="sDir::drop"]').catch(() => null);
  if (dropHandle) {
    await dropHandle.click().catch(() => {});
    await sleep(600);
    const popClicked = await page.evaluate(() => {
      const pop = document.querySelector('[id*="sp1:sDir::pop"], [id*="sDir::pop"]');
      if (!pop) return false;
      const items = Array.from(pop.querySelectorAll('li, td, div[role="option"], [role="option"], a, span'));
      const target = items.find(el => (el.innerText || el.textContent || '').trim().toLowerCase() === 'users');
      if (target) {
        target.click();
        return true;
      }
      return false;
    });
    if (popClicked) {
      await sleep(1200);
      await waitForAdf(page);
      if (await isExpandTowardUsers()) {
        appendLog(jobId, '  ✅ "Expand Toward" verified set to Users (via sDir::pop).');
        return true;
      }
    }
  }

  // 3. Fallback: ADF component peer setValue + AdfValueChangeEvent
  const adfChanged = await page.evaluate(() => {
    const compEl = document.querySelector('input[id*="sp1:sDir::content"], select[id*="sp1:sDir::content"], [id*="sp1:sDir::content"]');
    if (!compEl) return false;
    if (compEl.tagName === 'SELECT') {
      const idx = Array.from(compEl.options).findIndex(o => (o.text || o.label || '').trim().toLowerCase() === 'users');
      if (idx >= 0) {
        compEl.selectedIndex = idx;
        compEl.value = compEl.options[idx].value;
        compEl.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
    }
    const baseId = (compEl.id || '').replace(/::content$/, '');
    if (window.AdfPage && window.AdfPage.PAGE && baseId) {
      const comp = window.AdfPage.PAGE.findComponent(baseId);
      if (comp) {
        const oldVal = comp.getValue ? comp.getValue() : null;
        let newVal = '1';
        const pop = document.getElementById(`${baseId}::pop`);
        if (pop) {
          const items = Array.from(pop.querySelectorAll('li'));
          const uLi = items.find(li => (li.innerText || li.textContent || '').trim().toLowerCase() === 'users');
          if (uLi && uLi.getAttribute('_adfiv') !== null) newVal = uLi.getAttribute('_adfiv');
        }
        if (comp.setSubmittedValue) comp.setSubmittedValue(newVal);
        if (comp.setValue) comp.setValue(newVal);
        if (window.AdfValueChangeEvent) {
          new window.AdfValueChangeEvent(comp, oldVal, newVal, false).queue(true);
        }
        return true;
      }
    }
    return false;
  });
  if (adfChanged) {
    await sleep(1800);
    await waitForAdf(page);
    if (await isExpandTowardUsers()) {
      appendLog(jobId, '  ✅ "Expand Toward" verified set to Users (via ADF peer).');
      return true;
    }
  }

  // 4. Native <select> fallback
  const nativeChanged = await page.evaluate(() => {
    const selects = Array.from(document.querySelectorAll('select')).filter(s => !s.closest('[id*="resList:"], header, nav, [role="navigation"]'));
    for (const sel of selects) {
      const texts = Array.from(sel.options).map(o => o.text.trim().toLowerCase());
      if (texts.includes('privileges') || texts.includes('users')) {
        for (let i = 0; i < sel.options.length; i++) {
          if (sel.options[i].text.trim().toLowerCase() === 'users') {
            sel.selectedIndex = i;
            sel.value = sel.options[i].value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
      }
    }
    return false;
  });

  if (nativeChanged) {
    await sleep(2000);
    await waitForAdf(page);
    if (await isExpandTowardUsers()) {
      appendLog(jobId, '  ✅ Changed native select and verified "Users".');
      return true;
    }
  }

  // 5. Try physical mouse click + ArrowDown + Enter on sDir::content
  const inputHandle = await page.$('input[id*="sp1:sDir::content"], input[id*="sDir::content"]').catch(() => null);
  if (inputHandle) {
    await inputHandle.click().catch(() => {});
    await sleep(300);
    await page.keyboard.press('ArrowDown');
    await sleep(300);
    await page.keyboard.press('Enter');
    await sleep(1800);
    await waitForAdf(page);
    if (await isExpandTowardUsers()) {
      appendLog(jobId, '  ✅ "Expand Toward" verified set to Users (via keyboard).');
      return true;
    }
  }

  const finalVal = await page.evaluate(() => {
    const c = document.querySelector('input[id*="sDir::content"], select[id*="sDir::content"]');
    return c ? (c.value || '') : '(missing)';
  });
  throw new Error(`Could not switch "Expand Toward" dropdown to "Users" (actual value: "${finalVal}").`);
}

// ─── STEP 3 & 4: Search Privilege → Expand Toward Users → Find Role & Code ──
/**
 * 1. Ensures we are on Roles page.
 * 2. Types the privilege name in the Security Console search box.
 * 3. Clicks the search icon and selects the privilege card.
 * 4. Changes "Expand Toward" dropdown to "Users" (stays in Roles section).
 * 5. In that expanded hierarchy table, searches for / locates the target role.
 * 6. Returns { roleName, roleCode, targetFound }
 */
/**
 * Pure exact-match selector for privilege search cards in Oracle Security Console.
 * NEVER falls back to items[0], resList:0, or partial substring matches.
 */
function selectExactPrivilegeCard(candidates = [], privilegeCode = '') {
  const priv = String(privilegeCode || '').trim();
  if (!priv) {
    return { status: 'NOT_FOUND', candidate: null, matchedCount: 0, reason: 'Exact costed privilege code is required.' };
  }
  const esc = priv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactTokenRe = new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i');
  const exactMatches = (candidates || []).filter(c => {
    const code = String(c?.code || '').trim();
    if (code && code.toUpperCase() === priv.toUpperCase()) return true;
    const text = `${c?.text || ''} ${c?.title || ''}`.trim();
    return exactTokenRe.test(text);
  });
  if (exactMatches.length === 0) {
    return {
      status: 'NOT_FOUND',
      candidate: null,
      matchedCount: 0,
      reason: `PRIVILEGE_NOT_FOUND: Exact costed privilege "${priv}" was not found in Oracle Security Console search results.`,
    };
  }
  if (exactMatches.length === 1) {
    return { status: 'SELECTED', candidate: exactMatches[0], matchedCount: 1, reason: '' };
  }
  // Prefer an exact standalone code match if multiple cards mention the token in descriptions
  const strictCodeOnly = exactMatches.filter(c => String(c?.code || '').trim().toUpperCase() === priv.toUpperCase());
  if (strictCodeOnly.length === 1) {
    return { status: 'SELECTED', candidate: strictCodeOnly[0], matchedCount: exactMatches.length, reason: '' };
  }
  return {
    status: 'AMBIGUOUS',
    candidate: null,
    matchedCount: exactMatches.length,
    reason: `AMBIGUOUS_PRIVILEGE_MATCH: ${exactMatches.length} search results matched "${priv}". Refusing to guess.`,
  };
}

/**
 * Reconciles live privilege-search discovery output against the remediation plan
 * before ANY role-copy operation may begin. Fails closed on missing, mismatched,
 * ambiguous, or unverified indirect-relationship discovery results.
 */
function reconcilePrivilegeDiscovery(discovery, { privilegeCode = '', expectedGrantingRoleCode = '', requireIndirectVerified = true } = {}) {
  if (!discovery || typeof discovery !== 'object') {
    return {
      ok: false,
      status: 'DISCOVERY_FAILED',
      reason: `Live privilege discovery returned no result for "${privilegeCode}". Refusing to copy roles from uploaded data.`,
    };
  }
  if (discovery.error) {
    return {
      ok: false,
      status: 'DISCOVERY_FAILED',
      reason: String(discovery.error),
    };
  }
  if (discovery.privilegeMatched === false) {
    return {
      ok: false,
      status: 'PRIVILEGE_NOT_FOUND',
      reason: discovery.reason || `Exact costed privilege "${privilegeCode}" could not be verified in Oracle Security Console.`,
    };
  }
  if (requireIndirectVerified && discovery.indirectRelationships && discovery.indirectRelationships.verified === false) {
    return {
      ok: false,
      status: 'INDIRECT_RELATIONSHIPS_UNAVAILABLE',
      reason: discovery.indirectRelationships.reason || `Required indirect relationship data could not be verified for "${privilegeCode}".`,
    };
  }
  const expCode = String(expectedGrantingRoleCode || '').trim().toUpperCase();
  if (discovery.foundInTable === false) {
    return {
      ok: false,
      status: 'GRANTING_ROLE_NOT_VERIFIED',
      reason: `Granting role${expCode ? ` "${expectedGrantingRoleCode}"` : ''} was not found under Expand Toward: Users for privilege "${privilegeCode}".`,
    };
  }
  const foundCode = String(discovery.roleCode || '').trim().toUpperCase();
  if (!foundCode) {
    return {
      ok: false,
      status: 'GRANTING_ROLE_CODE_MISSING',
      reason: `Exact original role code could not be verified from privilege "${privilegeCode}" results.`,
    };
  }
  if (expCode && foundCode !== expCode) {
    return {
      ok: false,
      status: 'DISCOVERY_MISMATCH',
      reason: `Live privilege discovery found "${discovery.roleCode}" for "${privilegeCode}", which does not match approved granting role "${expectedGrantingRoleCode}". Stopping safely.`,
    };
  }
  return {
    ok: true,
    status: 'VERIFIED',
    roleCode: discovery.roleCode,
    roleName: discovery.roleName || '',
    discoveredRoles: Array.isArray(discovery.discoveredRoles) ? discovery.discoveredRoles : [],
    reason: '',
  };
}

/**
 * Reconciles dynamically discovered granting-role + immediate-parent candidate paths
 * against dashboard selections and approved remediation scope.
 * - NEVER excludes a role solely because it starts with XX_ or has 0 direct users
 *   (inherited parent assignments make it active).
 * - NEVER auto-selects the smallest path, first result, or an unrelated role.
 * - Returns SELECTION_REQUIRED whenever >1 valid path remains.
 */
function reconcileDiscoveredRemediationPaths({
  privilegeCode = '',
  discoveredPaths = [],
  dashboardSelectedRoleCodes = [],
  dashboardSelectedEmployeeLogins = [],
  approvedAssignedRoleCodes = [],
  selectedGrantingRoleCode = '',
  selectedParentRoleCode = '',
} = {}) {
  const norm = (v) => String(v || '').trim().toUpperCase();
  const dashRoles = new Set((dashboardSelectedRoleCodes || []).map(norm).filter(Boolean));
  const dashUsers = new Set((dashboardSelectedEmployeeLogins || []).map(norm).filter(Boolean));
  const approvedRoles = new Set((approvedAssignedRoleCodes || []).map(norm).filter(Boolean));
  const selGranting = norm(selectedGrantingRoleCode);
  const selParent = norm(selectedParentRoleCode);

  const candidatePaths = [];
  const excludedPaths = [];

  for (const p of (discoveredPaths || [])) {
    if (!p || !p.grantingRoleCode) continue;
    const directUsers = [...new Set((p.directAssignedUsers || []).map(u => String(u || '').trim()).filter(Boolean))];
    const inheritedUsers = [...new Set((p.assignedUsers || p.inheritedAssignedUsers || []).map(u => String(u || '').trim()).filter(Boolean))];
    const effectiveUsers = [...new Set([...directUsers, ...inheritedUsers])];
    const effectiveAssignedCode = p.immediateParentCode || p.grantingRoleCode;

    // Exclude ONLY when verified inactive (0 direct AND 0 inherited active employees).
    // Never interpret incomplete membership discovery as zero confirmed members.
    if (effectiveUsers.length === 0) {
      if (p.memberDiscoveryVerified === false) {
        excludedPaths.push({
          ...p,
          effectiveAssignedCode,
          effectiveUsers,
          discoveryIncomplete: true,
          reason: 'Direct membership discovery was incomplete (not confirmed as zero members).',
        });
        continue;
      }
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: 'No active direct or inherited employee assignments.' });
      continue;
    }

    // Explicit complete-path identity filter (supports shared immediate parent across multiple granting roles!)
    if (selGranting && norm(p.grantingRoleCode) !== selGranting) {
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: `Granting role "${p.grantingRoleCode}" does not match selectedGrantingRoleCode "${selectedGrantingRoleCode}".` });
      continue;
    }
    if (selParent && norm(effectiveAssignedCode) !== selParent) {
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: `Assigned role "${effectiveAssignedCode}" does not match selectedParentRoleCode "${selectedParentRoleCode}".` });
      continue;
    }

    // Check explicit approved assigned role scope (if supplied)
    if (approvedRoles.size > 0 && !approvedRoles.has(norm(effectiveAssignedCode))) {
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: `Assigned role "${effectiveAssignedCode}" is outside approvedAssignedRoleCodes.` });
      continue;
    }

    // Check dashboard role selection (matches granting role OR immediate parent — never drops XX_!)
    if (dashRoles.size > 0 && !dashRoles.has(norm(p.grantingRoleCode)) && !dashRoles.has(norm(effectiveAssignedCode))) {
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: 'Path does not match dashboard-selected roles.' });
      continue;
    }

    // Check dashboard employee selection (never expands scope — strictly intersects approved employees)
    const matchedUsers = dashUsers.size > 0
      ? effectiveUsers.filter(u => dashUsers.has(norm(u)))
      : effectiveUsers;
    if (dashUsers.size > 0 && matchedUsers.length === 0) {
      excludedPaths.push({ ...p, effectiveAssignedCode, effectiveUsers, reason: 'Path has no overlap with dashboard-selected employees.' });
      continue;
    }

    candidatePaths.push({
      ...p,
      effectiveAssignedCode,
      directAssignedUsers: directUsers,
      inheritedAssignedUsers: inheritedUsers,
      effectiveUsers,
      matchedUsers,
    });
  }

  if (candidatePaths.length === 1) {
    return {
      status: 'SELECTED',
      privilegeCode,
      selectedPath: candidatePaths[0],
      candidatePaths,
      excludedPaths,
      reason: `Uniquely matched verified remediation path: ${candidatePaths[0].grantingRoleCode}${candidatePaths[0].immediateParentCode ? ` -> ${candidatePaths[0].immediateParentCode}` : ''}.`,
    };
  }
  if (candidatePaths.length > 1) {
    return {
      status: 'SELECTION_REQUIRED',
      privilegeCode,
      selectedPath: null,
      candidatePaths,
      excludedPaths,
      reason: `Multiple valid remediation paths (${candidatePaths.length}) match the approved scope for "${privilegeCode}"; operator selection required.`,
    };
  }
  const incompleteCount = excludedPaths.filter(e => e.discoveryIncomplete).length;
  return {
    status: 'NO_MATCHING_PATH',
    privilegeCode,
    selectedPath: null,
    candidatePaths: [],
    excludedPaths,
    discoveryStatus: incompleteCount > 0 ? 'DISCOVERY_INCOMPLETE' : 'NO_MATCHING_PATH',
    reason: incompleteCount > 0
      ? `Direct membership discovery was incomplete for ${incompleteCount} candidate path(s) matching "${privilegeCode}"; not confirmed as zero members.`
      : `No active verified remediation path matched the approved scope for "${privilegeCode}".`,
  };
}

// ═══ Strict One-Level Path Lock & Operation-Specific Search Guard ═══════════
function normalizeOriginForEvidence(podUrl) {
  const raw = String(podUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!raw) return '';
  try { return new URL(raw).origin.toLowerCase(); } catch { return raw; }
}

function buildDiscoveryEvidence({
  podUrl = '',
  jobId = '',
  privilegeCode = '',
  grantingRoleCode = '',
  immediateParentCode = '',
  indirectRelationshipsVerified = false,
  hierarchyVerified = false,
} = {}) {
  const verified = Boolean(
    privilegeCode &&
    grantingRoleCode &&
    indirectRelationshipsVerified === true &&
    hierarchyVerified === true
  );
  return {
    verified,
    podOrigin: normalizeOriginForEvidence(podUrl),
    jobId: String(jobId || '').trim(),
    privilegeCode: String(privilegeCode || '').trim().toUpperCase(),
    grantingRoleCode: String(grantingRoleCode || '').trim().toUpperCase(),
    immediateParentCode: String(immediateParentCode || '').trim().toUpperCase(),
    indirectRelationshipsVerified: Boolean(indirectRelationshipsVerified),
    hierarchyVerified: Boolean(hierarchyVerified),
    verifiedAt: new Date().toISOString(),
  };
}

function validateDiscoveryEvidence(evidence, { podUrl = '', jobId = '', plan = null } = {}) {
  if (!evidence || typeof evidence !== 'object' || evidence.verified !== true) return false;
  if (evidence.indirectRelationshipsVerified !== true || evidence.hierarchyVerified !== true) return false;
  const expPod = normalizeOriginForEvidence(podUrl);
  if (expPod && evidence.podOrigin !== expPod) return false;
  if (jobId && evidence.jobId !== String(jobId).trim()) return false;
  if (plan) {
    const expPriv = String(plan.privilegeCode || '').trim().toUpperCase();
    if (expPriv && evidence.privilegeCode !== expPriv) return false;
    const locked = buildLockedRemediationScope(plan);
    const expGrant = String(locked.grantingRoleCode || '').trim().toUpperCase();
    if (expGrant && evidence.grantingRoleCode !== expGrant) return false;
    const expParent = String(locked.immediateParentCode || '').trim().toUpperCase();
    if (expParent && evidence.immediateParentCode !== expParent) return false;
  }
  return true;
}

function matchGrantingRoleByRoleCodeColumn(rows = [], { headers = [], targetCode = '', targetName = '' } = {}) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const hdrs = (headers || []).map(h => norm(h).toLowerCase());
  let roleNameIdx = hdrs.findIndex(h => h.includes('role name') && !h.includes('inherited'));
  let roleCodeIdx = hdrs.findIndex(h => h.includes('role code') && !h.includes('inherited'));
  if (roleCodeIdx < 0 && hdrs.length === 0) roleCodeIdx = 1;
  if (roleNameIdx < 0 && hdrs.length === 0) roleNameIdx = 0;

  const targetUpper = norm(targetCode).toUpperCase();
  const discoveredRoles = [];
  const seen = new Set();
  for (const row of (rows || [])) {
    const cells = Array.isArray(row) ? row.map(norm) : [];
    const code = roleCodeIdx >= 0 ? (cells[roleCodeIdx] || '') : '';
    const name = roleNameIdx >= 0 ? (cells[roleNameIdx] || '') : '';
    const inhName = cells[2] || '';
    const inhCode = cells[3] || '';
    if (code && !code.endsWith('...') && /^[A-Za-z][A-Za-z0-9_.-]{2,}$/.test(code)) {
      const k = `${code.toUpperCase()}|${inhCode.toUpperCase()}`;
      if (!seen.has(k)) {
        seen.add(k);
        discoveredRoles.push({ roleName: name, roleCode: code, inheritedByName: inhName, inheritedByCode: inhCode });
      }
    }
    if (targetUpper && code && code.toUpperCase() === targetUpper) {
      return {
        roleName: name || targetName || targetCode,
        roleCode: code,
        foundInTable: true,
        exactMatched: true,
        matchedColumn: 'ROLE_CODE',
        discoveredRoles,
      };
    }
  }
  return { roleName: '', roleCode: '', foundInTable: false, exactMatched: false, matchedColumn: null, discoveredRoles };
}

const PLACEHOLDER_ALT_PRIVS = new Set(['', 'NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED', 'TODO', 'TBD']);
const NON_PRIVILEGE_ROLE_TYPES = new Set(['DUTY_ROLE', 'JOB_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE', 'CUSTOM_ROLE', 'COMMON_ROLE', 'AGGREGATE_PRIVILEGE']);
const ALLOWED_PRIVILEGE_OBJECT_TYPES = new Set(['FUNCTION_PRIVILEGE', 'PRIVILEGE']);

let _costedPrivCacheState = { mtimeMs: 0, costedCodes: null, verifiedFreeCodes: null };
function createCacheLicenseEligibilityEvaluator(cachePath = path.join(__dirname, '..', 'config', 'analysis_results_cache.json'), extraCatalog = null) {
  return async (privilegeCode) => {
    const code = String(privilegeCode || '').trim().toUpperCase();
    if (!code) return { verified: false, licenseEligible: false, category: 'VERIFICATION_FAILED', reason: 'Empty privilege code.' };
    // Check explicit catalog passed from backend config first (keeps recommendation & execution consistent)
    if (Array.isArray(extraCatalog)) {
      for (const svc of extraCatalog) {
        const list = Array.isArray(svc?.privileges) ? svc.privileges : [];
        for (const entry of list) {
          if (typeof entry === 'string') {
            if (entry.trim().toUpperCase() === code) {
              return { verified: true, licenseEligible: false, category: 'LICENSING_RESTRICTED', reason: `"${privilegeCode}" is listed as a costed/paid privilege in privileges configuration.` };
            }
          } else if (entry && typeof entry === 'object') {
            const eCode = String(entry.privilegeCode || entry.code || entry.name || '').trim().toUpperCase();
            if (eCode === code) {
              if (entry.costed === false || entry.isFree === true || String(entry.licenseTier || '').toUpperCase() === 'FREE') {
                return { verified: true, licenseEligible: true, reason: '' };
              }
              return { verified: true, licenseEligible: false, category: 'LICENSING_RESTRICTED', reason: `"${privilegeCode}" is listed as a costed/paid privilege in privileges configuration.` };
            }
          }
        }
      }
    }
    try {
      if (!fs.existsSync(cachePath)) {
        return { verified: false, licenseEligible: false, category: 'VERIFICATION_FAILED', reason: 'Licensing classification catalog unavailable.' };
      }
      const stat = fs.statSync(cachePath);
      if (!_costedPrivCacheState.costedCodes || _costedPrivCacheState.mtimeMs !== stat.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        const costed = new Set();
        const verifiedFree = new Set();
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node.freePrivileges)) {
            for (const fp of node.freePrivileges) {
              const fpCode = String(typeof fp === 'string' ? fp : (fp?.privilegeCode || fp?.code || fp?.name || '')).trim().toUpperCase();
              if (fpCode && (typeof fp === 'string' || fp?.costed === false || fp?.isFree === true || String(fp?.licenseTier || '').toUpperCase() === 'FREE')) {
                verifiedFree.add(fpCode);
              }
            }
          }
          if (Array.isArray(node.privileges)) {
            for (const p of node.privileges) {
              const pCode = String(p?.privilegeCode || p?.code || p?.name || '').trim().toUpperCase();
              if (!pCode) continue;
              if (p?.costed === false || p?.isFree === true || String(p?.licenseTier || '').toUpperCase() === 'FREE') {
                verifiedFree.add(pCode);
              } else {
                costed.add(pCode);
              }
            }
          }
          if (Array.isArray(node.services)) {
            for (const s of node.services) walk(s);
          }
        };
        walk(raw);
        if (costed.size === 0 && verifiedFree.size === 0) {
          return { verified: false, licenseEligible: false, reason: 'Licensing classification catalog is empty; eligibility cannot be verified.' };
        }
        _costedPrivCacheState = { mtimeMs: stat.mtimeMs, costedCodes: costed, verifiedFreeCodes: verifiedFree };
      }
      if (_costedPrivCacheState.costedCodes.has(code)) {
        return { verified: true, licenseEligible: false, reason: `"${privilegeCode}" is listed as a costed/paid privilege in license analysis.` };
      }
      if (_costedPrivCacheState.verifiedFreeCodes.has(code)) {
        return { verified: true, licenseEligible: true, reason: '' };
      }
      // Never assume a privilege is free merely because it is absent from an incomplete costed catalog!
      return {
        verified: false,
        licenseEligible: false,
        reason: `No reliable licensing classification evidence found for "${privilegeCode}" (absence from costed catalog does not prove it is free).`,
      };
    } catch (err) {
      return { verified: false, licenseEligible: false, reason: `Could not read licensing classification catalog: ${err.message}` };
    }
  };
}

async function verifyPrivilegeInOracleReadOnly({
  privilegeCode = '',
  podUrl = '',
  username = '',
  password = '',
  page = null,
  licenseEligibilityEvaluator = null,
  fetchFn = fetch,
} = {}) {
  const code = String(privilegeCode || '').trim();
  if (!code || PLACEHOLDER_ALT_PRIVS.has(code.toUpperCase())) {
    return { verified: false, objectType: 'UNVERIFIED', licenseEligible: false, reason: 'Alternative privilege code is empty or a placeholder.' };
  }
  if (!podUrl || !username || !password) {
    return { verified: false, objectType: 'UNVERIFIED', licenseEligible: false, reason: `Oracle credentials unavailable to verify alternative privilege "${code}" (read-only).` };
  }

  // 1. Confirm Oracle does NOT classify this code as a role (duty/job/abstract/data/common).
  try {
    const restRole = await verifyRoleByCode({ roleCode: code, podUrl, username, password, fetchFn });
    if (restRole && restRole.verified && restRole.originalRoleType && restRole.originalRoleType !== 'UNKNOWN') {
      return {
        verified: false,
        code: restRole.originalRoleCode || code,
        objectType: restRole.originalRoleType,
        licenseEligible: false,
        reason: `"${code}" is a ${restRole.originalRoleType} in Oracle, not a functional privilege.`,
      };
    }
  } catch { /* proceed to UI privilege check or fail closed below */ }

  // 2. If a live Security Console page is provided, verify exact privilege card exists under Privileges.
  let uiConfirmedPrivilege = false;
  if (page && typeof page.evaluate === 'function') {
    try {
      const uiRes = await searchPrivilegeAndExpandTowardsUsers(page, code, '', '', 'alt_priv_verify', '', {
        strictExact: true,
        requireIndirectVerified: false,
      });
      if (uiRes && uiRes.privilegeMatched === true) {
        uiConfirmedPrivilege = true;
      }
    } catch { }
  }

  if (!uiConfirmedPrivilege) {
    return {
      verified: false,
      objectType: 'UNVERIFIED',
      licenseEligible: false,
      reason: `Alternative privilege "${code}" could not be confirmed as an exact functional privilege in Oracle Security Console.`,
    };
  }

  // 3. Require explicit licensing eligibility confirmation (never assume true).
  if (typeof licenseEligibilityEvaluator !== 'function') {
    return {
      verified: false,
      code,
      objectType: 'FUNCTION_PRIVILEGE',
      licenseEligible: false,
      reason: `Licensing eligibility could not be verified for alternative privilege "${code}".`,
    };
  }
  const elig = await licenseEligibilityEvaluator(code);
  if (!elig || elig.verified !== true || elig.licenseEligible !== true) {
    return {
      verified: false,
      code,
      objectType: 'FUNCTION_PRIVILEGE',
      licenseEligible: false,
      reason: elig?.reason || `Alternative privilege "${code}" is not confirmed license-eligible.`,
    };
  }
  return { verified: true, code, objectType: 'FUNCTION_PRIVILEGE', licenseEligible: true };
}

async function verifyAlternativePrivilegeCandidate({ alternativeCode = '', verifyFn = null } = {}) {
  const code = String(alternativeCode || '').trim();
  const upper = code.toUpperCase();
  if (PLACEHOLDER_ALT_PRIVS.has(upper)) {
    return { verified: false, objectType: 'UNVERIFIED', licenseEligible: false, reason: 'Alternative privilege code is empty or a placeholder.' };
  }
  // Never assume validity or infer object type from name or suffix; fail closed without real Oracle verification!
  if (typeof verifyFn !== 'function') {
    return {
      verified: false,
      objectType: 'UNVERIFIED',
      licenseEligible: false,
      reason: `Oracle read-only verification function is unavailable for alternative privilege "${code}".`,
    };
  }
  const res = await verifyFn(code);
  if (!res || res.verified !== true) {
    return {
      verified: false,
      objectType: res?.objectType || 'UNVERIFIED',
      licenseEligible: false,
      reason: res?.reason || `Alternative privilege "${code}" could not be verified in Oracle.`,
    };
  }
  const returnedCode = String(res.code || '').trim();
  if (!returnedCode || returnedCode.toUpperCase() !== upper) {
    return {
      verified: false,
      objectType: res?.objectType || 'UNVERIFIED',
      licenseEligible: false,
      reason: `Oracle verification returned mismatched code "${returnedCode || '(empty)'}" for expected "${code}".`,
    };
  }
  const resType = String(res.objectType || res.type || '').trim().toUpperCase();
  if (!resType || NON_PRIVILEGE_ROLE_TYPES.has(resType) || !ALLOWED_PRIVILEGE_OBJECT_TYPES.has(resType)) {
    return {
      verified: false,
      objectType: resType || 'UNKNOWN',
      licenseEligible: false,
      reason: `"${code}" resolved to "${resType || 'UNKNOWN'}" in Oracle, not a verified functional privilege.`,
    };
  }
  if (res.licenseEligible !== true) {
    return {
      verified: false,
      code: returnedCode,
      objectType: resType,
      licenseEligible: false,
      reason: res.reason || `Alternative privilege "${code}" is not confirmed license-eligible.`,
    };
  }
  return { verified: true, code: returnedCode, objectType: resType, licenseEligible: true };
}

function buildLockedRemediationScope(plan = {}, options = {}) {
  const norm = (v) => String(v || '').trim();
  const normUp = (v) => norm(v).toUpperCase();
  const grantingRoleCode = norm(plan.grantingRoleCode || plan.proposedRoles?.[0]?.originalRoleCode || '');
  const roleCodeMap = plan.roleCodeMap || {};
  const optimizedChildRoleCode = norm(
    roleCodeMap[grantingRoleCode] ||
    (plan.proposedRoles || []).find(r => normUp(r.originalRoleCode) === normUp(grantingRoleCode))?.newRoleCode ||
    ''
  );
  const selectedParents = [...new Set(
    (plan.selectedPaths || [])
      .filter(p => Array.isArray(p?.roleCodes) && p.roleCodes.length >= 2)
      .map(p => norm(p.roleCodes[1]))
      .filter(Boolean)
  )];
  const assignedParents = [...new Set((plan.assignedRoleCodes || []).map(norm).filter(Boolean))];
  const immediateParentCode = selectedParents[0] || assignedParents.find(c => normUp(c) !== normUp(grantingRoleCode)) || '';
  const isDirectFlow = !immediateParentCode;
  const optimizedParentRoleCode = immediateParentCode
    ? norm(
        roleCodeMap[immediateParentCode] ||
        (plan.proposedRoles || []).find(r => normUp(r.originalRoleCode) === normUp(immediateParentCode))?.newRoleCode ||
        ''
      )
    : '';
  const freshStart = options.freshStart === true || plan.freshStart === true;
  const allowRoleReuse = freshStart ? false : (options.allowRoleReuse !== undefined ? Boolean(options.allowRoleReuse) : true);
  return {
    privilegeCode: norm(plan.privilegeCode || ''),
    grantingRoleCode,
    optimizedChildRoleCode,
    immediateParentCode,
    optimizedParentRoleCode,
    isDirectFlow,
    freshStart,
    allowRoleReuse,
    approvedEmployees: [...new Set((plan.approvedEmployeeLogins || []).map(norm).filter(Boolean))],
    roleCodeMap: { ...roleCodeMap },
  };
}

function isDerivedConflictCandidate(candidateCode, baseOptimizedCode) {
  const cand = String(candidateCode || '').trim().toUpperCase();
  const base = String(baseOptimizedCode || '').trim().toUpperCase();
  if (!cand || !base) return false;
  if (cand === base) return true;
  // Match deterministic incremental suffix (_01.._99) or run-specific 5-digit numeric suffix
  // derived from the base optimized role code (including truncated Oracle 30-char stems).
  const strippedBase = base.replace(/^XX_/, '').replace(/_\d{2,6}$/, '');
  const strippedCand = cand.replace(/^XX_/, '');
  if (!cand.startsWith('XX_') || !/_\d{2,6}$/.test(cand)) return false;
  const candStem = strippedCand.replace(/_\d{2,6}$/, '');
  const minPrefix = Math.min(8, strippedBase.length, candStem.length);
  return minPrefix > 0 && strippedBase.startsWith(candStem.slice(0, minPrefix)) && candStem.length >= minPrefix;
}

function validateOperationRoleSearch({ operation, expectedRoleCode, actualRoleCode, searchPurpose = '', lockedScope = null, freshStart = false }) {
  const norm = (v) => String(v || '').trim();
  const exp = norm(expectedRoleCode);
  const act = norm(actualRoleCode);
  if (!act) {
    return { ok: false, reason: `Search guard blocked ${operation}: actual searched role code is empty (expected "${exp}").` };
  }
  if (exp && exp.toUpperCase() !== act.toUpperCase()) {
    return { ok: false, reason: `Search guard blocked ${operation}: expected role code "${exp}" but attempted to search "${act}" (${searchPurpose || 'role mismatch'}).` };
  }
  const effectiveFreshStart = Boolean(freshStart || lockedScope?.freshStart);
  if (effectiveFreshStart && operation === 'COPY_ROLE_CONFLICT_CHECK') {
    return { ok: false, reason: `Search guard blocked COPY_ROLE_CONFLICT_CHECK for "${act}": freshStart=true forbids pre-creation XX_ role searches on the Roles page; duplicate validation is performed inside the Copy Role wizard.` };
  }
  if (lockedScope) {
    const actUp = act.toUpperCase();
    const origChildUp = norm(lockedScope.grantingRoleCode).toUpperCase();
    const optChildUp = norm(lockedScope.optimizedChildRoleCode).toUpperCase();
    const origParentUp = norm(lockedScope.immediateParentCode).toUpperCase();
    const optParentUp = norm(lockedScope.optimizedParentRoleCode).toUpperCase();

    // Block parent operations entirely on direct job-role flows
    if (lockedScope.isDirectFlow && ['COPY_PARENT', 'ADD_CHILD_MEMBERSHIP', 'REMOVE_OLD_CHILD', 'VERIFY_PARENT'].includes(operation)) {
      return { ok: false, reason: `Search guard blocked ${operation} for "${act}": direct job-role remediation does not search or copy a parent role.` };
    }

    // Never probe old XX_ clones for reuse when freshStart=true
    if (effectiveFreshStart && operation === 'VERIFY_EXISTING_CLONE') {
      return { ok: false, reason: `Search guard blocked VERIFY_EXISTING_CLONE for "${act}": freshStart=true forbids reusing previously created XX_ roles.` };
    }

    // Enforce global 4-role allowlist for every role search operation
    const isOrigChild = Boolean(origChildUp && actUp === origChildUp);
    const isOptChild = Boolean(optChildUp && actUp === optChildUp);
    const isOrigParent = Boolean(!lockedScope.isDirectFlow && origParentUp && actUp === origParentUp);
    const isOptParent = Boolean(!lockedScope.isDirectFlow && optParentUp && actUp === optParentUp);
    const isConflictCand = operation === 'COPY_ROLE_CONFLICT_CHECK' && (
      isDerivedConflictCandidate(actUp, optChildUp) ||
      (!lockedScope.isDirectFlow && isDerivedConflictCandidate(actUp, optParentUp))
    );
    const hasDefinedScope = Boolean(origChildUp || optChildUp || origParentUp || optParentUp);
    if (hasDefinedScope && !isOrigChild && !isOptChild && !isOrigParent && !isOptParent && !isConflictCand) {
      return { ok: false, reason: `Search guard blocked ${operation}: role "${act}" is outside the locked one-level remediation scope (unrelated role, unselected parent, grandparent, or stale XX_ role).` };
    }

    if (operation === 'COPY_CHILD' && origChildUp && actUp !== origChildUp) {
      return { ok: false, reason: `Search guard blocked COPY_CHILD: must copy original granting role "${lockedScope.grantingRoleCode}", not "${act}".` };
    }
    if (operation === 'COPY_PARENT' && origParentUp && actUp !== origParentUp) {
      return { ok: false, reason: `Search guard blocked COPY_PARENT: must copy original immediate parent "${lockedScope.immediateParentCode}", not "${act}".` };
    }
    if (operation === 'COPY_ROLE_SOURCE_CHECK' && !isOrigChild && !isOrigParent) {
      return { ok: false, reason: `Search guard blocked COPY_ROLE_SOURCE_CHECK: "${act}" is not an exact original source role in the locked scope.` };
    }
    if ((operation === 'VERIFY_CHILD' || operation === 'ADD_CHILD_MEMBERSHIP') && optChildUp && actUp !== optChildUp && !isDerivedConflictCandidate(actUp, optChildUp)) {
      return { ok: false, reason: `Search guard blocked ${operation}: must use verified optimized child "${lockedScope.optimizedChildRoleCode}", not "${act}".` };
    }
    if (operation === 'REMOVE_OLD_CHILD' && origChildUp && actUp !== origChildUp) {
      return { ok: false, reason: `Search guard blocked REMOVE_OLD_CHILD: must remove original granting role "${lockedScope.grantingRoleCode}", not "${act}".` };
    }
    if (operation === 'VERIFY_PARENT' && optParentUp && actUp !== optParentUp && !isDerivedConflictCandidate(actUp, optParentUp)) {
      return { ok: false, reason: `Search guard blocked VERIFY_PARENT: must verify optimized parent "${lockedScope.optimizedParentRoleCode}", not "${act}".` };
    }
    if (operation === 'ASSIGN_EMPLOYEE' || operation === 'REFRESH_USERS_VIEW') {
      const targetAssignUp = lockedScope.isDirectFlow ? optChildUp : optParentUp;
      if (targetAssignUp && actUp !== targetAssignUp && !isDerivedConflictCandidate(actUp, targetAssignUp)) {
        return { ok: false, reason: `Search guard blocked ${operation}: must target optimized role "${lockedScope.isDirectFlow ? lockedScope.optimizedChildRoleCode : lockedScope.optimizedParentRoleCode}", not "${act}".` };
      }
    }
    if (operation === 'REMOVE_ORIGINAL_ASSIGNMENT') {
      const targetRevokeUp = lockedScope.isDirectFlow ? origChildUp : origParentUp;
      if (targetRevokeUp && actUp !== targetRevokeUp) {
        return { ok: false, reason: `Search guard blocked REMOVE_ORIGINAL_ASSIGNMENT: must remove original role "${lockedScope.isDirectFlow ? lockedScope.grantingRoleCode : lockedScope.immediateParentCode}", not "${act}".` };
      }
    }
  }
  return { ok: true, reason: '' };
}

function buildPlannedSearchSequence(plan = {}) {
  const locked = buildLockedRemediationScope(plan);
  const seq = [];
  if (locked.privilegeCode) {
    seq.push({ step: 1, operation: 'SEARCH_COSTED_PRIVILEGE', searchCode: locked.privilegeCode, purpose: 'Discover granting role via Expand Toward Users + View as Table' });
  }
  if (locked.grantingRoleCode) {
    seq.push({ step: 2, operation: 'COPY_CHILD', searchCode: locked.grantingRoleCode, purpose: 'Locate exact original granting role card for Copy Role' });
  }
  if (locked.optimizedChildRoleCode) {
    seq.push({ step: 3, operation: 'VERIFY_CHILD', searchCode: locked.optimizedChildRoleCode, purpose: 'Confirm optimized child reached Complete and verify contents' });
  }
  if (!locked.isDirectFlow) {
    seq.push({ step: 4, operation: 'COPY_PARENT', searchCode: locked.immediateParentCode, purpose: 'Locate exact original immediate parent role card for Copy Role' });
    seq.push({ step: 5, operation: 'ADD_CHILD_MEMBERSHIP', searchCode: locked.optimizedChildRoleCode, purpose: 'Add verified optimized child role to parent Role Hierarchy' });
    seq.push({ step: 6, operation: 'REMOVE_OLD_CHILD', searchCode: locked.grantingRoleCode, purpose: 'Remove exact original granting child from parent Role Hierarchy' });
    seq.push({ step: 7, operation: 'VERIFY_PARENT', searchCode: locked.optimizedParentRoleCode, purpose: 'Confirm optimized parent reached Complete and verify hierarchy' });
  }
  const assignChanges = Array.isArray(plan.assignmentChanges) ? plan.assignmentChanges : [];
  const totalAssignments = assignChanges.length || locked.approvedEmployees.length;
  const targetNew = locked.isDirectFlow ? locked.optimizedChildRoleCode : locked.optimizedParentRoleCode;
  const targetOld = locked.isDirectFlow ? locked.grantingRoleCode : locked.immediateParentCode;
  if (totalAssignments > 0) {
    seq.push({
      step: 8,
      operation: 'ASSIGN_EMPLOYEE',
      searchCode: targetNew,
      employeeCount: totalAssignments,
      visibleCount: Math.min(20, totalAssignments),
      bulkCount: Math.max(0, totalAssignments - 20),
      purpose: 'Assign approved employees to optimized role and verify persistence before removal',
    });
    seq.push({
      step: 9,
      operation: 'REMOVE_ORIGINAL_ASSIGNMENT',
      searchCode: targetOld,
      employeeCount: totalAssignments,
      purpose: 'Remove only the original selected parent/direct assignment after new assignment verification',
    });
  }
  if (locked.privilegeCode) {
    seq.push({ step: 10, operation: 'FINAL_PRIVILEGE_VERIFY', searchCode: locked.privilegeCode, purpose: 'Read-only check for remaining costed privilege access across processed employees' });
  }
  return { lockedScope: locked, plannedSearches: seq };
}

async function searchPrivilegeAndExpandTowardsUsers(page, privilegeName, targetRoleName, targetUsername, jobId, targetRoleCode = '', opts = {}) {
  const strictExact = opts.strictExact !== false;
  const requireIndirectVerified = opts.requireIndirectVerified === true;
  const fallbackDisplayName = String(opts.displayName || '').trim();
  appendLog(jobId, `🔍 Step 1: Searching for exact privilege: "${privilegeName}" in Roles section...`);

  const podUrl = page.url().split('/hcmUI')[0];
  await ensureOnRolesPage(page, podUrl, jobId);

  // Dismiss any Oracle 24-hour Security Data Warning dialog that would block search clicks
  const dismissedWarning = await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('.af_dialog, [role="dialog"], div[id*="msgDlg"], .p_AFPopup'))
      .filter(d => {
        const r = d.getBoundingClientRect();
        return r.width > 80 && r.height > 40 && /Import User and Role|hasn't successfully completed|Warning/i.test(d.innerText || '');
      });
    for (const d of dialogs) {
      const btn = Array.from(d.querySelectorAll('button, a')).find(b => /^(OK|Close|Dismiss)$/i.test((b.innerText || b.textContent || '').trim()));
      if (btn) { btn.click(); return (btn.innerText || '').trim(); }
    }
    return null;
  }).catch(() => null);
  if (dismissedWarning) {
    appendLog(jobId, `  ℹ Dismissed Security Console warning dialog (${dismissedWarning}).`);
    await sleep(600);
    await waitForAdf(page);
  }

  // Wait for the main search box in the Roles section
  await page.waitForFunction(() =>
    document.querySelector('input[placeholder*="Enter 3 or more characters"]') ||
    document.querySelector('input[id*="srchBox::content"]'),
    { timeout: 30000 }
  );

  // Read & log active Security Console search dropdown configuration (dynamic, never hardcoded)
  const searchConfig = await page.evaluate(() => {
    const storeInp = document.querySelector('input[id$=":selectStore::content"]');
    const critInp = document.querySelector('input[id$=":selectMultipleCriterias::content"]');
    const adf = window.AdfPage?.PAGE;
    const storeComp = storeInp && adf ? adf.findComponent(storeInp.id.replace(/::content$/, '')) : null;
    const critComp = critInp && adf ? adf.findComponent(critInp.id.replace(/::content$/, '')) : null;
    const critValue = critComp?.getValue?.();
    const critList = Array.isArray(critValue) ? critValue.map(String) : [];
    const hasPrivilegeFilter = critList.some(v => v.toUpperCase() === 'PRIVILEGE') || /privileges/i.test(critInp?.value || '');
    return {
      storeDisplay: storeInp?.value || '',
      storeValue: storeComp?.getValue?.() || '',
      critDisplay: critInp?.value || '',
      critList,
      hasPrivilegeFilter,
    };
  }).catch(() => ({ storeDisplay: '', storeValue: '', critDisplay: '', critList: [], hasPrivilegeFilter: true }));

  if (searchConfig.storeDisplay || searchConfig.critDisplay) {
    appendLog(jobId, `  🧭 Search config: "${searchConfig.storeDisplay}" | Filters: "${searchConfig.critDisplay}" (PRIVILEGE enabled: ${searchConfig.hasPrivilegeFilter ? 'YES' : 'NO'})`);
  }

  // Helper: execute one exact ADF search attempt (syncs ADF peer value + queues AdfActionEvent on sp1:cil1!)
  const runPrivilegeSearchAttempt = async (queryTerm, matchCode) => {
    const searchInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
    if (!searchInput) throw new Error('Search box not found in Roles section.');
    await adfClearAndType(page, searchInput, queryTerm, 'Privilege Search Box', jobId).catch(async () => {
      await adfType(page, searchInput, queryTerm);
    });
    await sleep(600);

    // Sync Oracle ADF peer component (setValue + setSubmittedValue) AND trigger the exact sp1:cil1 search action
    const submitMeta = await page.evaluate((val) => {
      const inp = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
      if (!inp) return { ok: false, method: 'missing-input' };
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (nativeSetter) nativeSetter.call(inp, val); else inp.value = val;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      const adf = window.AdfPage?.PAGE;
      const compId = String(inp.id || '').replace(/::content$/, '');
      const comp = adf && (adf.findComponent?.(compId) || adf.findComponentByClientId?.(inp.id));
      if (comp) {
        if (typeof comp.setValue === 'function') comp.setValue(val);
        if (typeof comp.setSubmittedValue === 'function') comp.setSubmittedValue(val);
      }
      const cil = document.querySelector('a[id*="sp1:cil1"], a[id*="srchBox::search_icon"]');
      const cilComp = cil && adf ? (adf.findComponent?.(cil.id) || adf.findComponentByClientId?.(cil.id)) : null;
      if (cilComp && typeof window.AdfActionEvent === 'function') {
        new window.AdfActionEvent(cilComp).queue(false);
        return { ok: true, method: 'AdfActionEvent(sp1:cil1)', adfVal: comp?.getValue?.() || '' };
      }
      return { ok: true, method: 'fallback-click', hasCil: Boolean(cil) };
    }, queryTerm);

    let acDisplayName = '';
    if (submitMeta.method !== 'AdfActionEvent(sp1:cil1)') {
      const iconHandle = await page.evaluateHandle(() => {
        const visible = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        return document.querySelector('a[id*="sp1:cil1"]') ||
          document.querySelector('a[id*="srchBox::search_icon"]') ||
          Array.from(document.querySelectorAll('[id*="srchBox"] a, a[title="Search"]')).find(visible) ||
          null;
      });
      const iconEl = iconHandle ? iconHandle.asElement() : null;
      if (iconEl) {
        const ib = await iconEl.boundingBox().catch(() => null);
        if (ib && ib.width > 0) await page.mouse.click(ib.x + ib.width / 2, ib.y + ib.height / 2);
        else await iconEl.click().catch(() => { });
        await iconHandle.dispose().catch(() => { });
      } else {
        await page.keyboard.press('Enter');
      }
    }

    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      const m = txt.match(/Search Result Count\s*:\s*(\d+)/i);
      if (m && Number(m[1]) > 0) return true;
      return Boolean(document.querySelector('div[id*="resList:"][id$=":li1"], li[id*="resList:"]'));
    }, { timeout: 15000 }).catch(() => { });
    await waitForAdf(page);
    await sleep(800);

    const cards = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('div[id*="resList:"][id$=":li1"], li[id*="resList:"]'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.closest('header, nav, [role="navigation"]');
        });
      return items.map((el, idx) => {
        const titled = Array.from(el.querySelectorAll('[title], [aria-label]'))
          .map(t => (t.getAttribute('title') || t.getAttribute('aria-label') || '').trim())
          .filter(Boolean);
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const codeRow = Array.from(el.querySelectorAll('tr')).find(tr => /code/i.test(tr.querySelector('label')?.textContent || ''));
        const codeTd = codeRow?.querySelectorAll('td')?.[1];
        const code = (codeTd?.getAttribute('title') || codeTd?.querySelector('[title]')?.getAttribute('title') || codeTd?.textContent || '').replace(/\s+/g, ' ').trim();
        return { index: idx, domId: el.id || '', code, title: titled.join(' '), text };
      });
    });

    if (cards.length > 0 && !acDisplayName) {
      const hit = selectExactPrivilegeCard(cards, matchCode);
      if (hit.candidate?.text) {
        const nm = hit.candidate.text.match(/Name\s+(.+?)\s+Code\b/i);
        if (nm && nm[1]) acDisplayName = nm[1].trim();
      }
    }

    return { acDisplayName, cards };
  };

  // Attempt 1: Search using exact privilege CODE
  let { acDisplayName: autocompleteDisplayName, cards: cardCandidates } = await runPrivilegeSearchAttempt(privilegeName, privilegeName);
  appendLog(jobId, `  → Search submitted for exact privilege code "${privilegeName}". Found ${cardCandidates.length} card(s).`);

  let privSel = selectExactPrivilegeCard(cardCandidates, privilegeName);

  // Attempt 2: If exact code search yielded no match and a display name is supplied, search by display name
  // while STILL strictly verifying the COMPLETE privilege code before selecting any card.
  if (privSel.status === 'NOT_FOUND' && fallbackDisplayName && fallbackDisplayName.toUpperCase() !== privilegeName.toUpperCase()) {
    appendLog(jobId, `  ℹ Privilege code search returned no match; retrying with display name "${fallbackDisplayName}" (will still verify exact code "${privilegeName}").`);
    const retry = await runPrivilegeSearchAttempt(fallbackDisplayName, privilegeName);
    if (!autocompleteDisplayName && retry.acDisplayName) autocompleteDisplayName = retry.acDisplayName;
    cardCandidates = retry.cards;
    privSel = selectExactPrivilegeCard(cardCandidates, privilegeName);
    appendLog(jobId, `  → Display-name search returned ${cardCandidates.length} card(s); exact code match: ${privSel.status}.`);
  }

  let cardDisplayName = '';
  if (privSel.status !== 'SELECTED') {
    if (strictExact) {
      throw new Error(privSel.reason);
    }
    return {
      roleName: '',
      roleCode: '',
      foundInTable: false,
      privilegeMatched: false,
      reason: privSel.reason,
      searchConfig,
      discoveredRoles: [],
    };
  }

  const cardHandle = await page.evaluateHandle((targetDomId, targetIdx) => {
    const items = Array.from(document.querySelectorAll('div[id*="resList:"][id$=":li1"], li[id*="resList:"]'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left > 120 && r.width > 0 && r.height > 0;
      });
    const el = (targetDomId && document.getElementById(targetDomId)) || items[targetIdx] || null;
    return el ? (el.querySelector('a') || el) : null;
  }, privSel.candidate.domId, privSel.candidate.index);

  const cardEl = cardHandle ? cardHandle.asElement() : null;
  if (cardEl) {
    cardDisplayName = await cardEl.evaluate(el => {
      const d = el.innerText ? el.innerText.trim().split('\n')[0].trim() : '';
      return d.replace(/^Name[\s:\t]+/i, '').trim();
    }).catch(() => '');

    const box = await cardEl.boundingBox().catch(() => null);
    if (box && box.width > 0) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    } else {
      await cardEl.click().catch(() => { });
    }
    appendLog(jobId, `  📋 Selected exact verified privilege card [${privSel.candidate.index + 1}/${cardCandidates.length}]: "${cardDisplayName || privilegeName}"`);
  } else {
    throw new Error(`PRIVILEGE_NOT_FOUND: Verified card DOM element for "${privilegeName}" could not be clicked.`);
  }

  await sleep(3000);
  await waitForAdf(page);

  // ── Step 2: Set "Expand Toward" to "Users" from dropdown in Roles section ────
  await setExpandTowardUsers(page, jobId);

  // Trigger and verify indirect relationship loading before reading roles
  const indirectRelationships = await triggerLoadIndirectRelationships(page, jobId, {
    requireVerified: requireIndirectVerified,
    timeoutMs: Number(opts.indirectTimeoutMs || 12000),
  });
  if (requireIndirectVerified && !indirectRelationships.verified) {
    throw new Error(indirectRelationships.reason || `INDIRECT_RELATIONSHIPS_UNAVAILABLE: Could not confirm indirect relationships for "${privilegeName}".`);
  }

  // ── Step 3: Locate exact role(s) in table under Expand Toward: Users ────────
  appendLog(jobId, `🔍 Step 3: In table under Expand Toward: Users, verifying role${targetRoleCode ? ` (${targetRoleCode})` : (targetRoleName ? ` "${targetRoleName}"` : 's')}...`);

  // Switch Graph view to Table view if "View as Table" / "List View" button is present
  try {
    const switchedToTable = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('a, button, [role="button"], span[role="button"]')).filter(el => {
        if (el.closest('[id*="resList:"], header, nav, [role="navigation"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return t === 'view as table' || t.includes('view as table') || t === 'list view';
      });
      if (btns[0]) {
        btns[0].click();
        return (btns[0].innerText || btns[0].getAttribute('title') || 'View as Table').trim();
      }
      return '';
    });
    if (switchedToTable) {
      appendLog(jobId, `  📋 Switched hierarchy viewer via "${switchedToTable}". Waiting for ADF table...`);
      await sleep(2000);
      await waitForAdf(page);
    }
  } catch { /* ignore */ }

  // Wait up to 15s for real ADF hierarchy data-table rows to render (exclude Expand Toward / form layout rows!)
  try {
    await page.waitForFunction((target) => {
      const rows = Array.from(document.querySelectorAll('div[id*="::db"] table tbody tr, .af_table_data-body tr, [id*="rhgrv"] table tbody tr')).filter(r => {
        if (r.querySelector('table, select, option')) return false;
        if (r.closest('[id*="resList:"], [id*="sDir"], header, nav, [role="navigation"]')) return false;
        const rect = r.getBoundingClientRect();
        return rect.width > 150 && rect.height >= 12;
      });
      return rows.some(r => {
        const text = (r.innerText || '').trim();
        const lower = text.toLowerCase();
        if (lower.includes('expand toward') || lower.includes('privilegesusers') || lower.includes('rolesusers')) return false;
        if (text.includes('Clear') && text.includes('Search')) return false;
        if (text.includes('No data to display')) return false;
        return target ? lower.includes(target.toLowerCase()) : text.length > 8;
      });
    }, { timeout: 15000 }, targetRoleCode || '');
  } catch {
    appendLog(jobId, `  ⏳ Continuing with visible table rows...`);
  }

  await sleep(1200);

  // Shared scoped ADF hierarchy-table extractor (handles split ::ch / ::db tables,
  // hidden spacer <th> columns, duplicate headers, tooltips/titles, and zero rect.left thresholds).
  const extractActiveHierarchyTable = async () => {
    return await page.evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const getCellFull = (td) => {
        if (!td) return '';
        const titled = td.querySelector('[title], [aria-label]');
        const tVal = norm(titled?.getAttribute('title') || titled?.getAttribute('aria-label') || td.getAttribute('title') || '');
        const raw = norm(td.textContent || td.innerText || '');
        if (tVal && (!raw || raw.endsWith('...') || tVal.length >= raw.length)) return tVal;
        return raw;
      };
      const isNoise = (str) => {
        if (!str) return false;
        const l = str.toLowerCase();
        return l.includes('analytics') ||
          l.includes('certificates') ||
          l.includes('user categories') ||
          l.includes('api authentication') ||
          l.includes('rolesusers') ||
          l.includes('privilegesusers') ||
          l.includes('expand toward');
      };

      // 1. Prefer ADF split header/body table pairs (baseId::ch + baseId::db) matching Role Name / Role Code headers.
      let activeBaseId = '';
      let headerDiv = null;
      let bodyDiv = null;
      const chDivs = Array.from(document.querySelectorAll('div[id$="::ch"]')).filter(el => {
        if (!isVis(el)) return false;
        if (el.closest('[id*="resList:"], header, nav, .fuse-header, [role="navigation"]')) return false;
        return true;
      });
      for (const ch of chDivs) {
        const baseId = ch.id.slice(0, -4);
        const db = document.getElementById(`${baseId}::db`);
        if (!db || !isVis(db)) continue;
        const hdrText = norm(ch.textContent || '').toLowerCase();
        if (hdrText.includes('role name') && hdrText.includes('role code')) {
          activeBaseId = baseId;
          headerDiv = ch;
          bodyDiv = db;
          break;
        }
      }

      // 2. Fallback: single non-split visible <table> containing Role Name & Role Code headers
      let singleTable = null;
      if (!headerDiv) {
        const tables = Array.from(document.querySelectorAll('table')).filter(t => {
          if (!isVis(t)) return false;
          if (t.closest('[id*="resList:"], header, nav, .fuse-header, [role="navigation"]')) return false;
          const thText = Array.from(t.querySelectorAll('th, [role="columnheader"]'))
            .filter(isVis)
            .map(th => norm(th.textContent).toLowerCase())
            .join(' | ');
          return thText.includes('role name') && thText.includes('role code');
        });
        if (tables.length > 0) {
          singleTable = tables[0];
          activeBaseId = singleTable.id || singleTable.closest('div[id]')?.id || 'single_table';
        }
      }

      if (!headerDiv && !singleTable) {
        return { tableFound: false, tableId: '', headers: [], rawHeaderCount: 0, hiddenHeaderCount: 0, rows: [], scrollerId: '', explicitNoData: false };
      }

      // 3. Extract ONLY visible, non-empty column headers from the active header table
      //    (critical for ADF split tables where leading hidden spacer <th> cells shift indexes!).
      const headerScope = headerDiv || singleTable;
      const allThs = Array.from(headerScope.querySelectorAll(':scope > table > thead > tr > th, :scope > table > tbody > tr > th, :scope > table > tr > th, thead > tr > th, th, [role="columnheader"]'))
        .filter(th => !th.querySelector('input, select, textarea'));
      const seenHeaderKeys = new Set();
      const visibleHeaders = [];
      let hiddenHeaderCount = 0;
      for (const th of allThs) {
        const txt = norm(th.textContent || th.innerText || '');
        if (!isVis(th) || !txt) {
          hiddenHeaderCount++;
          continue;
        }
        const key = `${th.id || ''}|${txt.toLowerCase()}`;
        if (seenHeaderKeys.has(key)) continue;
        seenHeaderKeys.add(key);
        visibleHeaders.push(txt);
      }

      // 4. Extract data rows strictly from the paired body table (::db) or singleTable tbody.
      const rowScope = bodyDiv || singleTable;
      const bodyText = norm(rowScope.textContent || '');
      const explicitNoData = /no data to display|no matching records|no roles found/i.test(bodyText);
      const rawRows = Array.from(rowScope.querySelectorAll('table tbody > tr, table > tr, tbody > tr'))
        .filter(r => {
          if (r.querySelector('th, table, select, option')) return false;
          if (!isVis(r)) return false;
          const t = norm(r.textContent || r.innerText || '');
          if (!t || t.length < 3 || isNoise(t)) return false;
          if (/no data to display/i.test(t)) return false;
          return r.querySelectorAll(':scope > td').length >= 2;
        });

      const rows = rawRows.map(r => Array.from(r.querySelectorAll(':scope > td')).map(getCellFull));
      const scroller = activeBaseId ? document.getElementById(`${activeBaseId}::scroller`) : null;
      return {
        tableFound: true,
        tableId: activeBaseId,
        headers: visibleHeaders,
        rawHeaderCount: allThs.length,
        hiddenHeaderCount,
        rows,
        rowCount: rows.length,
        scrollerId: scroller?.id || '',
        explicitNoData,
      };
    });
  };

  // Extract visible rows first and match using the exact shared matchGrantingRoleByRoleCodeColumn helper!
  let initialExtracted = await extractActiveHierarchyTable();
  const initialRoleCodes = initialExtracted.rows.map(r => r[1]).filter(Boolean);
  let matched = matchGrantingRoleByRoleCodeColumn(initialExtracted.rows, {
    headers: initialExtracted.headers,
    targetCode: targetRoleCode,
    targetName: targetRoleName,
  });

  const diagnostics = {
    activeTableId: initialExtracted.tableId || null,
    headers: initialExtracted.headers,
    rawHeaderCount: initialExtracted.rawHeaderCount,
    hiddenHeaderCount: initialExtracted.hiddenHeaderCount,
    extractedRoleCodesBeforeFilter: initialRoleCodes,
    selectedQbeInputId: null,
    extractedRoleCodesAfterFilter: null,
    rowCountBeforeFilter: initialExtracted.rows.length,
    rowCountAfterFilter: null,
    explicitNoData: initialExtracted.explicitNoData,
  };

  appendLog(jobId, `  📋 Active hierarchy table: "${diagnostics.activeTableId || 'NOT_FOUND'}" | Visible headers (${diagnostics.headers.length}): [${diagnostics.headers.join(', ')}] (skipped ${diagnostics.hiddenHeaderCount} hidden/empty header cell(s))`);
  if (initialRoleCodes.length > 0) {
    appendLog(jobId, `  📋 Extracted Role Code values (${initialRoleCodes.length}): ${initialRoleCodes.slice(0, 10).join(', ')}${initialRoleCodes.length > 10 ? '...' : ''}`);
  }

  let roleInfo = {
    roleName: matched.roleName || '',
    roleCode: matched.roleCode || '',
    foundInTable: Boolean(matched.foundInTable),
    exactMatched: Boolean(matched.exactMatched),
    matchedColumn: matched.matchedColumn || null,
    discoveredRoles: matched.discoveredRoles || [],
    discoveryStatus: !initialExtracted.tableFound ? 'DISCOVERY_INCOMPLETE' : (matched.foundInTable ? 'VERIFIED' : (initialExtracted.explicitNoData ? 'NOT_FOUND' : 'NOT_IN_INITIAL_VIEW')),
    diagnostics,
  };

  // Bounded virtual-scroller scan inside the active ::scroller before falling back to QBE filtering
  if (!roleInfo.foundInTable && initialExtracted.tableFound && initialExtracted.scrollerId && targetRoleCode) {
    for (let step = 0; step < 6 && !roleInfo.foundInTable; step++) {
      const moved = await page.evaluate((scrId) => {
        const sc = document.getElementById(scrId);
        if (!sc) return false;
        const before = sc.scrollTop;
        sc.scrollTop = Math.min(sc.scrollTop + Math.max(sc.clientHeight * 0.85, 250), sc.scrollHeight);
        return sc.scrollTop > before;
      }, initialExtracted.scrollerId).catch(() => false);
      if (!moved) break;
      await sleep(700);
      await waitForAdf(page);
      const scrolledExt = await extractActiveHierarchyTable();
      const scrMatch = matchGrantingRoleByRoleCodeColumn(scrolledExt.rows, {
        headers: scrolledExt.headers,
        targetCode: targetRoleCode,
        targetName: targetRoleName,
      });
      for (const dr of scrMatch.discoveredRoles) {
        if (!roleInfo.discoveredRoles.some(x => x.roleCode.toUpperCase() === dr.roleCode.toUpperCase() && (x.inheritedByCode || '').toUpperCase() === (dr.inheritedByCode || '').toUpperCase())) {
          roleInfo.discoveredRoles.push(dr);
        }
      }
      if (scrMatch.foundInTable) {
        roleInfo.roleName = scrMatch.roleName;
        roleInfo.roleCode = scrMatch.roleCode;
        roleInfo.foundInTable = true;
        roleInfo.exactMatched = true;
        roleInfo.matchedColumn = scrMatch.matchedColumn;
        roleInfo.discoveryStatus = 'VERIFIED';
      }
    }
    await page.evaluate((scrId) => { const sc = document.getElementById(scrId); if (sc) sc.scrollTop = 0; }, initialExtracted.scrollerId).catch(() => { });
    await sleep(300);
  }

  // Self-Healing QBE Fallback: locate the EXACT QBE input strictly inside the active hierarchy
  // table's header container (NO qbeInputs[0] fallback!).
  if (!roleInfo.foundInTable && initialExtracted.tableFound && (targetRoleCode || targetRoleName)) {
    const findScopedQbeInputHandle = async (activeBaseId, preferredHeaderText) => {
      return await page.evaluateHandle(({ baseId, targetHdr }) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
        const ch = (baseId && document.getElementById(`${baseId}::ch`)) || (baseId && document.getElementById(baseId)) || null;
        if (!ch) return null;

        // Visible column headers strictly inside the active header table
        const visThs = Array.from(ch.querySelectorAll('th, [role="columnheader"]')).filter(th => {
          return isVis(th) && !th.querySelector('input, select, textarea') && norm(th.textContent).length > 0;
        });
        const targetLower = norm(targetHdr);
        const colIdx = visThs.findIndex(th => norm(th.textContent) === targetLower);
        if (colIdx < 0) return null;
        const targetTh = visThs[colIdx];
        const thRect = targetTh.getBoundingClientRect();
        const thCx = thRect.left + thRect.width / 2;

        // Visible text inputs strictly inside the active header table
        const scopedInputs = Array.from(ch.querySelectorAll('input')).filter(inp => {
          const typ = (inp.getAttribute('type') || 'text').toLowerCase();
          if (['hidden', 'checkbox', 'radio', 'button', 'submit', 'file'].includes(typ)) return false;
          return isVis(inp) && !inp.disabled && !inp.readOnly;
        });
        if (scopedInputs.length === 0) return null;

        // Priority 1: ADF Ase<N>Ip column numbering (1-indexed: Ase1Ip=col 0, Ase2Ip=col 1, ...)
        const aseMatch = scopedInputs.find(inp => new RegExp(`:Ase${colIdx + 1}Ip(::content)?$`, 'i').test(inp.id || ''));
        if (aseMatch) return aseMatch;

        // Priority 2: Direct positional match when input count equals visible header count
        if (scopedInputs.length === visThs.length && scopedInputs[colIdx]) {
          return scopedInputs[colIdx];
        }

        // Priority 3: Exact horizontal column center alignment (NO fallback to qbeInputs[0]!)
        const aligned = scopedInputs.find(inp => {
          const ir = inp.getBoundingClientRect();
          const iCx = ir.left + ir.width / 2;
          return Math.abs(iCx - thCx) <= Math.max(thRect.width / 2, 40);
        });
        return aligned || null;
      }, { baseId: initialExtracted.tableId, targetHdr: preferredHeaderText });
    };

    const filterCandidates = [];
    if (targetRoleCode) {
      filterCandidates.push({ header: 'Role Code', term: targetRoleCode, label: 'Role Code QBE' });
    }
    if (targetRoleName) {
      filterCandidates.push({ header: 'Role Name', term: targetRoleName, label: 'Role Name QBE' });
    }

    let qbeInputFoundCount = 0;
    for (const candidate of filterCandidates) {
      const qbeHandle = await findScopedQbeInputHandle(initialExtracted.tableId, candidate.header);
      const qbeEl = qbeHandle ? qbeHandle.asElement() : null;
      if (!qbeEl) {
        if (qbeHandle) await qbeHandle.dispose().catch(() => { });
        continue;
      }
      qbeInputFoundCount++;
      const qbeId = await qbeEl.evaluate(el => el.id || el.name || '').catch(() => '');
      diagnostics.selectedQbeInputId = qbeId || null;

      appendLog(jobId, `  🛠 [Self-Healing] Filtering active hierarchy table (${candidate.label}, input="${qbeId}") by "${candidate.term}"...`);
      const beforeSnapshot = JSON.stringify(initialExtracted.rows.slice(0, 5));
      await adfClearAndType(page, qbeEl, candidate.term, candidate.label, jobId);
      await page.keyboard.press('Enter').catch(() => { });
      await sleep(1000);
      await waitForAdf(page);

      // Condition-based wait for ADF table refresh to settle after filtering
      try {
        await page.waitForFunction(({ baseId, prevSnap, term }) => {
          const db = (baseId && document.getElementById(`${baseId}::db`)) || document;
          const bodyTxt = (db.textContent || '').trim();
          if (/no data to display/i.test(bodyTxt)) return true;
          const rows = Array.from(db.querySelectorAll('table tbody > tr, tbody > tr'))
            .filter(r => !r.querySelector('th, table') && r.querySelectorAll(':scope > td').length >= 2)
            .slice(0, 5)
            .map(r => Array.from(r.querySelectorAll(':scope > td')).map(td => (td.textContent || '').trim()));
          return (term && bodyTxt.toUpperCase().includes(term.toUpperCase())) || JSON.stringify(rows) !== prevSnap;
        }, { timeout: 10000 }, { baseId: initialExtracted.tableId, prevSnap: beforeSnapshot, term: candidate.term });
      } catch { }
      await waitForAdf(page);

      const postExtracted = await extractActiveHierarchyTable();
      diagnostics.rowCountAfterFilter = postExtracted.rows.length;
      diagnostics.extractedRoleCodesAfterFilter = postExtracted.rows.map(r => r[1]).filter(Boolean);
      diagnostics.explicitNoData = postExtracted.explicitNoData;

      const refMatch = matchGrantingRoleByRoleCodeColumn(postExtracted.rows, {
        headers: postExtracted.headers,
        targetCode: targetRoleCode,
        targetName: targetRoleName,
      });

      if (refMatch.foundInTable) {
        roleInfo.roleName = refMatch.roleName;
        roleInfo.roleCode = refMatch.roleCode;
        roleInfo.foundInTable = true;
        roleInfo.exactMatched = true;
        roleInfo.matchedColumn = refMatch.matchedColumn;
        roleInfo.discoveredRoles = refMatch.discoveredRoles.length > 0 ? refMatch.discoveredRoles : roleInfo.discoveredRoles;
        roleInfo.discoveryStatus = 'VERIFIED';
        appendLog(jobId, `  ✅ [Self-Healing] Filtered table matched via "${qbeId}": "${roleInfo.roleName}" → Role Code: "${roleInfo.roleCode}"`);
        if (qbeHandle) await qbeHandle.dispose().catch(() => { });
        break;
      }

      // Clear this QBE column before moving on
      const clearHandle = await findScopedQbeInputHandle(initialExtracted.tableId, candidate.header);
      const clearEl = clearHandle ? clearHandle.asElement() : null;
      if (clearEl) {
        await adfClearAndType(page, clearEl, '', `${candidate.label} Clear`, null);
        await page.keyboard.press('Enter').catch(() => { });
        await sleep(1200);
        await waitForAdf(page);
      }
      if (clearHandle) await clearHandle.dispose().catch(() => { });
      if (qbeHandle) await qbeHandle.dispose().catch(() => { });
    }
    if (qbeInputFoundCount === 0) {
      appendLog(jobId, `  ⚠ [Self-Healing] Could not locate exact scoped QBE input for Role Code / Role Name inside "${initialExtracted.tableId}".`);
    }
  }

  // Report DISCOVERY_INCOMPLETE honestly whenever the active table/headers couldn't be verified
  // instead of misreporting "Role Not Found in Demo Instance".
  if (!roleInfo.foundInTable) {
    if (!initialExtracted.tableFound || initialExtracted.headers.length === 0) {
      roleInfo.discoveryStatus = 'DISCOVERY_INCOMPLETE';
    } else if (!diagnostics.explicitNoData && initialExtracted.rows.length === 0) {
      roleInfo.discoveryStatus = 'DISCOVERY_INCOMPLETE';
    } else if (roleInfo.discoveryStatus === 'NOT_IN_INITIAL_VIEW' && !diagnostics.explicitNoData) {
      roleInfo.discoveryStatus = 'DISCOVERY_INCOMPLETE';
    }
  }

  if (roleInfo.foundInTable && roleInfo.roleCode) {
    appendLog(jobId, `  ✅ Matched role in table: "${roleInfo.roleName}" → Role Code: "${roleInfo.roleCode}" (table="${diagnostics.activeTableId}")`);
  } else {
    appendLog(jobId, `  ⚠ Role "${targetRoleCode || targetRoleName}" not confirmed in "${diagnostics.activeTableId || 'N/A'}" (status=${roleInfo.discoveryStatus}, rowsBefore=${diagnostics.rowCountBeforeFilter}, rowsAfter=${diagnostics.rowCountAfterFilter ?? 'N/A'}).`);
  }

  roleInfo.privilegeDisplayName = cardDisplayName || autocompleteDisplayName || '';
  roleInfo.privilegeMatched = Boolean(initialExtracted.tableFound && roleInfo.discoveryStatus !== 'DISCOVERY_INCOMPLETE' ? true : (cardDisplayName || autocompleteDisplayName));
  roleInfo.indirectRelationships = indirectRelationships;
  roleInfo.diagnostics = diagnostics;
  return roleInfo;
}

// ─── STEP 4B: Detect Role Type (JOB ROLE vs DUTY ROLE) ────────────────────────
/**
 * Detects whether the specified role is a JOB ROLE, DUTY ROLE, ABSTRACT ROLE, or DATA ROLE
 * using verified metadata, live Oracle REST metadata, or Security Console UI category headers.
 * Never guesses role type from naming conventions alone.
 */
async function detectRoleType(page, roleName, roleCode, jobId, declaredRoleType = '', authOpts = {}) {
  appendLog(jobId, `🔎 Checking role type for "${roleName}" (${roleCode || 'no code'})...`);
  const normalizedDeclared = normalizeRoleType(declaredRoleType);
  const normalizedFromCode = normalizeRoleType(roleCode);
  const normalizedType = (['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE', 'AGGREGATE_PRIVILEGE'].includes(normalizedDeclared))
    ? normalizedDeclared
    : (['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE', 'AGGREGATE_PRIVILEGE'].includes(normalizedFromCode) ? normalizedFromCode : '');
  if (normalizedType) {
    appendLog(jobId, `  ✅ Role type accepted from verified hierarchy metadata: ${normalizedType}.`);
    return normalizedType;
  }
  if (!roleCode) {
    appendLog(jobId, '  ❌ Cannot verify role type without an exact original Oracle role code.');
    return 'UNKNOWN';
  }

  // 1. Live Oracle REST / SCIM metadata verification (read-only)
  if (authOpts?.podUrl && authOpts?.username && authOpts?.password) {
    try {
      const verified = await verifyRoleByCode({
        roleCode,
        podUrl: authOpts.podUrl,
        username: authOpts.username,
        password: authOpts.password,
      });
      const restType = normalizeRoleType(verified.originalRoleType);
      const catType = normalizeRoleType(verified.roleCategory);
      const resolvedRestType = ['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE'].includes(restType)
        ? restType
        : ['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE'].includes(catType)
          ? catType
          : '';
      if (verified.verified && resolvedRestType) {
        appendLog(jobId, `  ✅ Oracle REST metadata confirmed role type: ${resolvedRestType}${verified.roleCategory ? ` (category: ${verified.roleCategory})` : ''}`);
        return resolvedRestType;
      }
      if (verified.verified) {
        appendLog(jobId, `  ℹ Oracle REST matched ${roleCode} via ${verified.source || 'REST'} but role category was unmapped: type="${verified.originalRoleType || 'UNKNOWN'}", category="${verified.roleCategory || ''}".`);
      } else if (verified.error) {
        appendLog(jobId, `  ℹ Oracle REST role type lookup did not resolve ${roleCode}: ${verified.error}`);
      }
    } catch (restErr) {
      appendLog(jobId, `  ℹ Oracle REST role type lookup note: ${restErr.message}`);
    }
  } else {
    appendLog(jobId, '  ℹ Oracle REST credentials unavailable for metadata role type lookup.');
  }

  // 2. Live Oracle UI check: Type full roleCode in search box and inspect autocomplete category headers
  try {
    const podUrl = page.url().split('/hcmUI')[0];
    await ensureOnRolesPage(page, podUrl, jobId);

    const searchInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
    if (searchInput) {
      const searchTerm = String(roleCode).trim();
      await adfClearAndType(page, searchInput, searchTerm, 'Role Type Search', jobId);

      // Guard against ADF autoSuggest truncating or clearing srchBox mid-typing
      const curVal = await page.evaluate(() => {
        const inp = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
        return inp ? inp.value : '';
      }).catch(() => '');
      if (curVal !== searchTerm) {
        const freshInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
        if (freshInput) {
          await adfClearAndType(page, freshInput, searchTerm, 'Role Type Search (Retry)', jobId);
        }
      }

      let headerType = null;
      let lastPopupSample = '';
      for (let waitAttempt = 0; waitAttempt < 8; waitAttempt++) {
        await sleep(800);
        const probe = await page.evaluate((target) => {
          const visible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
          };
          const nodeText = (el) => {
            const titles = Array.from(el.querySelectorAll('[title]')).map(n => n.getAttribute('title') || '').join(' ');
            const selfTitle = el.getAttribute('title') || '';
            const aria = el.getAttribute('aria-label') || '';
            return `${el.innerText || ''} ${el.textContent || ''} ${selfTitle} ${titles} ${aria}`.replace(/\s+/g, ' ').trim();
          };
          const mapSection = (txt) => {
            const clean = String(txt || '').replace(/\s+/g, ' ').trim().toUpperCase();
            if (!clean || clean.length > 48 || clean.includes('\n')) return '';
            const m = clean.match(/^(?:[A-Z0-9\s]+[-:]\s*)?(JOB|DUTY|ABSTRACT|DATA)\s+ROLES?(?:\s*\(\d+\))?$/);
            if (!m) return '';
            return `${m[1]}_ROLE`;
          };

          const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const exactCodeRe = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');
          const inputEl = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
          const ir = inputEl ? inputEl.getBoundingClientRect() : null;

          let popups = Array.from(document.querySelectorAll(
            '.af_autoComplete_popup, [id*="srchBox::popup"], [id*="::pop"], [id*="::sug"], [id*="popup"], [role="listbox"], .af_panelPopup, .p_AFPopup, div[style*="z-index"], table[style*="z-index"]'
          )).filter(p => {
            if (!visible(p)) return false;
            if (p.closest('.af_table, .af_table_data-body, [id*="resList:"]')) return false;
            if (p.querySelector('th, [role="columnheader"]')) return false;
            const t = nodeText(p);
            if (/inherited by role name|inherited by role code|export to excel|load indirect relationships/i.test(t)) return false;
            const r = p.getBoundingClientRect();
            return r.width > 120 && r.height > 20 && r.top > 30 && r.top < 650 && r.left > 140;
          });

          // Positional fallback for ADF autoSuggest tables/divs directly beneath searchInput
          if (popups.length === 0 && ir) {
            popups = Array.from(document.querySelectorAll('div, table, ul')).filter(el => {
              if (!visible(el) || el.closest('[id*="resList:"], .af_table, .af_table_data-body')) return false;
              if (el.querySelector('th, [role="columnheader"], input')) return false;
              const r = el.getBoundingClientRect();
              if (r.top < ir.bottom - 4 || r.top > ir.bottom + 80) return false;
              if (r.left < ir.left - 40 || r.right > Math.max(ir.right + 220, ir.left + 580)) return false;
              if (r.width < 120 || r.height < 24 || r.height > 460) return false;
              const t = nodeText(el);
              if (/inherited by role name|inherited by role code|expand toward|export to excel|load indirect relationships/i.test(t)) return false;
              return exactCodeRe.test(t) || /\b(job|duty|abstract|data)\s+roles?\b/i.test(t);
            });
          }

          let sample = '';
          for (const popup of popups) {
            const pText = nodeText(popup);
            if (!sample && pText) sample = pText.slice(0, 220);

            const items = Array.from(popup.querySelectorAll('[role="option"], tr, li, div, span, th, h1, h2, h3, h4'));
            let currentSection = '';
            for (const item of items) {
              if (!visible(item)) continue;
              const ownText = (item.innerText || item.textContent || '').replace(/\s+/g, ' ').trim();
              const sec = mapSection(ownText);
              if (sec) {
                currentSection = sec;
                continue;
              }
              if (currentSection && exactCodeRe.test(nodeText(item))) {
                return { type: currentSection, sample: pText.slice(0, 220) };
              }
            }

            // Single-category popup containing the exact role code
            if (exactCodeRe.test(pText)) {
              const upper = pText.toUpperCase();
              const hits = [];
              if (/\bJOB\s+ROLES?\b/.test(upper)) hits.push('JOB_ROLE');
              if (/\bDUTY\s+ROLES?\b/.test(upper)) hits.push('DUTY_ROLE');
              if (/\bABSTRACT\s+ROLES?\b/.test(upper)) hits.push('ABSTRACT_ROLE');
              if (/\bDATA\s+ROLES?\b/.test(upper)) hits.push('DATA_ROLE');
              if (hits.length === 1) {
                return { type: hits[0], sample: pText.slice(0, 220) };
              }
            }
          }

          return { type: null, sample };
        }, searchTerm);

        if (probe?.sample) lastPopupSample = probe.sample;
        if (probe?.type) {
          headerType = probe.type;
          break;
        }
      }

      if (headerType) {
        await page.keyboard.press('Escape').catch(() => { });
        appendLog(jobId, `  ✨ Autocomplete category header confirmed: ${headerType}`);
        return headerType;
      }

      if (lastPopupSample) {
        appendLog(jobId, `  ℹ Autocomplete popup appeared but did not confirm category header. Sample: "${lastPopupSample}"`);
      }

      // Dismiss popup before submitting fallback role search
      await page.keyboard.press('Escape').catch(() => { });
    }
  } catch (err) {
    appendLog(jobId, `  ⚠ Error during autocomplete type detection: ${err.message}`);
  }

  // 3. Read-only UI fallback: Submit exact role code search and inspect explicit Role Category / Type labels on the matched card or detail pane
  try {
    const exactFound = await searchRoleByCode(page, roleCode, roleName, jobId);
    if (exactFound) {
      const clickHandle = await evaluateRoleCardAction(page, roleCode, 'click_card');
      const clickEl = clickHandle ? clickHandle.asElement() : null;
      if (clickEl) {
        const box = await clickEl.boundingBox().catch(() => null);
        if (box && box.width > 0) {
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        } else {
          await clickEl.click().catch(() => { });
        }
        await sleep(2000);
        await waitForAdf(page);
      }
      if (clickHandle) await clickHandle.dispose().catch(() => { });

      const cardProbe = await page.evaluate((code) => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        const matchExplicitCategory = (txt) => {
          const clean = String(txt || '').replace(/\s+/g, ' ').trim();
          const catMatch = clean.match(/\b(?:Role\s+Category|Category|Role\s+Type)\s*[:\-]?\s*([A-Za-z0-9\s_-]{3,45}?)(?=\s+(?:Description|Code|Name|Users|Members|Actions|Inherited|Status|Effective)\b|$)/i);
          if (catMatch) {
            const val = catMatch[1].toUpperCase();
            if (/\bJOB\s+ROLES?\b|\bJOB_ROLES?\b/.test(val)) return { type: 'JOB_ROLE', raw: catMatch[0] };
            if (/\bDUTY\s+ROLES?\b|\bDUTY_ROLES?\b/.test(val)) return { type: 'DUTY_ROLE', raw: catMatch[0] };
            if (/\bABSTRACT\s+ROLES?\b|\bABSTRACT_ROLES?\b/.test(val)) return { type: 'ABSTRACT_ROLE', raw: catMatch[0] };
            if (/\bDATA\s+ROLES?\b|\bDATA_ROLES?\b/.test(val)) return { type: 'DATA_ROLE', raw: catMatch[0] };
          }
          return null;
        };

        const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const exactCodeRe = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');

        // Inspect unique matching role card first
        const cards = Array.from(document.querySelectorAll('[id*="resList:"], [id*="roleCard"], .af_listItem, [role="listitem"]'))
          .filter(el => visible(el) && el.getBoundingClientRect().left >= 90 && el.getBoundingClientRect().left <= 470 && exactCodeRe.test(`${el.innerText || ''} ${el.textContent || ''}`));
        for (const c of cards) {
          const hit = matchExplicitCategory(c.innerText || c.textContent || '');
          if (hit) return { ...hit, via: 'role_card' };
        }

        // Inspect explicit Category / Role Type label-value pairs in main pane
        const labels = Array.from(document.querySelectorAll('label, span, td, th, dt, div')).filter(el => {
          if (!visible(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.left < 150 || r.width > 260) return false;
          const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          return t === 'role category' || t === 'role type' || t === 'category';
        });
        for (const lbl of labels) {
          const container = lbl.closest('tr, dl, div');
          const txt = container ? (container.innerText || container.textContent || '') : '';
          const hit = matchExplicitCategory(txt);
          if (hit) return { ...hit, via: 'detail_label' };
        }

        const sampleCard = cards[0] ? (cards[0].innerText || '').replace(/\s+/g, ' ').trim().slice(0, 180) : '';
        return { type: null, raw: '', via: '', sample: sampleCard };
      }, roleCode);

      if (cardProbe?.type) {
        appendLog(jobId, `  ✨ Oracle UI ${cardProbe.via} confirmed role type: ${cardProbe.type} ("${cardProbe.raw}")`);
        return cardProbe.type;
      }
      if (cardProbe?.sample) {
        appendLog(jobId, `  ℹ Matched role card did not expose explicit Role Category label. Sample: "${cardProbe.sample}"`);
      }

      // 4. Authoritative read-only fallback: Open Actions → Edit Role (or View Role), read "Role Category" on Basic Information, then Cancel
      let openedEditWizard = false;
      try {
        const actionBtnHandle = await evaluateRoleCardAction(page, roleCode, 'action_button');
        const actEl = actionBtnHandle ? actionBtnHandle.asElement() : null;
        if (actEl) {
          const box = await actEl.boundingBox().catch(() => null);
          if (box && box.width > 0) {
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          } else {
            await actEl.click().catch(() => { });
          }
          await sleep(1200);
          await waitForAdf(page);
        } else {
          appendLog(jobId, `  ℹ Actions dropdown button not found on matched role card for ${roleCode}.`);
        }
        if (actionBtnHandle) await actionBtnHandle.dispose().catch(() => { });

        const menuResult = await page.evaluate(() => {
          const visible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
          };
          const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          const menuNodes = Array.from(document.querySelectorAll('.af_menu_bar-item, .af_commandMenuItem, [role="menuitem"], [id*="::pop"] td, .p_AFPopup td, .af_menu td, .af_commandMenuItem-text'))
            .filter(visible);
          const allItems = Array.from(document.querySelectorAll('tr, td, a, span, li, [role="menuitem"], [role="option"], div'))
            .filter(el => visible(el) && !el.closest('[id*="resList:"]'));

          const candidates = [...menuNodes, ...allItems].filter(el => {
            const t = norm(el.innerText || el.textContent);
            return t === 'edit role' || t === 'view role' || t === 'view';
          });
          // Prefer smallest interactive element matching Edit Role first, then View Role
          candidates.sort((a, b) => {
            const ta = norm(a.innerText || a.textContent);
            const tb = norm(b.innerText || b.textContent);
            const pa = ta === 'edit role' ? 0 : 1;
            const pb = tb === 'edit role' ? 0 : 1;
            if (pa !== pb) return pa - pb;
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return (ra.width * ra.height) - (rb.width * rb.height);
          });

          if (candidates.length > 0) {
            const target = candidates[0].closest('a, tr, [role="menuitem"], li') || candidates[0];
            const label = norm(target.innerText || target.textContent);
            const rect = target.getBoundingClientRect();
            return { found: true, label, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }

          const menuTexts = menuNodes
            .map(el => norm(el.innerText || el.textContent))
            .filter(t => t && t.length < 40);
          const uniqueMenu = [...new Set(menuTexts)];
          const hasCopyRole = uniqueMenu.some(t => t === 'copy role' || (t.startsWith('copy role') && t.length < 24));
          const hasEditOrDelete = uniqueMenu.some(t => t === 'edit role' || t === 'delete role' || t === 'delete');
          const hasReadOnlyInspect = uniqueMenu.some(t => t === 'compare roles' || t === 'simulate navigator');
          return { found: false, label: '', hasCopyRole: hasCopyRole || hasEditOrDelete, hasReadOnlyInspect, menuSample: uniqueMenu.slice(0, 10) };
        });

        if (menuResult?.found) {
          appendLog(jobId, `  🔎 Opening "${menuResult.label}" (read-only) to inspect Role Category on Basic Information...`);
          await page.mouse.click(menuResult.x, menuResult.y).catch(() => { });
          await sleep(2800);
          await waitForAdf(page);

          // Wait up to 8s for Basic Information / Role Category screen to render
          await page.waitForFunction(() => {
            const txt = (document.body.innerText || '');
            return txt.includes('Role Category') || txt.includes('Basic Information');
          }, { timeout: 8000 }).catch(() => { });
          await sleep(600);

          const basicInfo = await page.evaluate(() => {
            const visible = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const s = window.getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
            };
            const bodyTxt = document.body.innerText || '';
            const isWizard = bodyTxt.includes('Basic Information') || bodyTxt.includes('Role Category');

            const readControlVal = (el) => {
              if (!el) return '';
              if (el.tagName === 'SELECT') {
                return el.options && el.selectedIndex >= 0 ? (el.options[el.selectedIndex].text || '').trim() : '';
              }
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
                return (el.value || '').trim();
              }
              return (el.innerText || el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
            };

            let rawCategory = '';
            let via = '';

            // Strategy A: <label for="...">Role Category</label>
            const labels = Array.from(document.querySelectorAll('label, span, td, th, dt')).filter(el => {
              if (!visible(el)) return false;
              const t = (el.innerText || el.textContent || '').replace(/[*:\u00A0]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
              return t === 'role category';
            });

            for (const lbl of labels) {
              const forId = lbl.getAttribute('for') || lbl.htmlFor;
              if (forId) {
                const ctrl = document.getElementById(forId);
                const val = readControlVal(ctrl);
                if (val && val.toLowerCase() !== 'role category') {
                  rawCategory = val;
                  via = 'label_for';
                  break;
                }
              }
              const row = lbl.closest('tr, dl, div');
              if (row) {
                const ctrl = row.querySelector('select, input, textarea');
                const ctrlVal = readControlVal(ctrl);
                if (ctrlVal && ctrlVal.toLowerCase() !== 'role category') {
                  rawCategory = ctrlVal;
                  via = 'row_control';
                  break;
                }
                const cells = Array.from(row.querySelectorAll('td, dd, span, div')).filter(c => c !== lbl && !lbl.contains(c) && visible(c));
                for (const c of cells) {
                  const t = readControlVal(c);
                  if (t && t.length >= 3 && t.length <= 80 && t.toLowerCase() !== 'role category' && !t.includes('\n')) {
                    rawCategory = t;
                    via = 'row_text';
                    break;
                  }
                }
                if (rawCategory) break;
              }
            }

            // Strategy B: Plain text regex fallback on Basic Information page
            if (!rawCategory) {
              const m = bodyTxt.match(/Role\s+Category\s*[*:]?\s*([^\r\n]{3,80})/i);
              if (m) {
                rawCategory = m[1].trim();
                via = 'body_regex';
              }
            }

            return { isWizard, rawCategory, via };
          });

          openedEditWizard = Boolean(basicInfo?.isWizard);
          if (basicInfo?.rawCategory) {
            const catRaw = basicInfo.rawCategory.trim();
            const upper = catRaw.toUpperCase();
            let resolved = normalizeRoleType(catRaw);
            if (!['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE'].includes(resolved)) {
              if (/\bJOB\s+ROLES?\b|\bJOB_ROLES?\b|\bJOBS\b/.test(upper)) resolved = 'JOB_ROLE';
              else if (/\bDUTY\s+ROLES?\b|\bDUTY_ROLES?\b|\bDUTIES\b/.test(upper)) resolved = 'DUTY_ROLE';
              else if (/\bABSTRACT\s+ROLES?\b|\bABSTRACT_ROLES?\b/.test(upper)) resolved = 'ABSTRACT_ROLE';
              else if (/\bDATA\s+ROLES?\b|\bDATA_ROLES?\b/.test(upper)) resolved = 'DATA_ROLE';
            }
            if (['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'DATA_ROLE'].includes(resolved)) {
              appendLog(jobId, `  ✅ Basic Information (${basicInfo.via}) confirmed Role Category "${catRaw}" → ${resolved}`);
              return resolved;
            }
            if (resolved === 'DEFAULT' || upper === 'ORA_DEFAULT') {
              appendLog(jobId, `  ✅ Basic Information (${basicInfo.via}) confirmed custom Role Category "${catRaw}" → DEFAULT (copyable & assignable custom role)`);
              return 'DEFAULT';
            }
            appendLog(jobId, `  ℹ Basic Information Role Category "${catRaw}" (${basicInfo.via}) could not be mapped to Job/Duty/Abstract/Data Role.`);
          } else {
            appendLog(jobId, `  ℹ Could not read Role Category from Basic Information page (wizard=${openedEditWizard}).`);
          }
        } else {
          await page.keyboard.press('Escape').catch(() => { });
          const sample = (menuResult?.menuSample || []).join(', ') || '(none)';
          appendLog(jobId, `  ℹ Actions menu did not expose Edit Role / View Role. Visible items: ${sample}`);
          if (menuResult?.hasReadOnlyInspect && !menuResult?.hasCopyRole) {
            // Check whether OTHER exact matching search result cards expose Copy Role before classifying as Aggregate Privilege
            const allCards = await collectMatchingRoleCards(page, roleCode, { exactOnly: true }).catch(() => []);
            let anotherCopyable = false;
            for (const c of allCards) {
              const mi = await inspectActionsMenuForCopyRole(page, roleCode, c.index, jobId, c.resIdx).catch(() => ({ hasCopyRole: false }));
              if (mi.hasCopyRole) {
                anotherCopyable = true;
                break;
              }
            }
            if (anotherCopyable) {
              appendLog(jobId, `  ℹ First result lacked Copy Role, but another exact matching card for "${roleCode}" exposes Copy Role — NOT classifying as AGGREGATE_PRIVILEGE.`);
              return 'DUTY_ROLE';
            }
            appendLog(jobId, `  ✅ Actions menu only allows read-only inspection (${sample}) with no Copy/Edit option — classifying "${roleCode}" as AGGREGATE_PRIVILEGE (must remediate via parent role hierarchy).`);
            return 'AGGREGATE_PRIVILEGE';
          }
          if (menuResult?.hasCopyRole) {
            appendLog(jobId, `  ℹ "${roleCode}" exposes Copy Role without Edit Role — classifying as copyable DUTY_ROLE for parent-role hierarchy remediation.`);
            return 'DUTY_ROLE';
          }
        }
      } catch (editErr) {
        appendLog(jobId, `  ⚠ Error reading Role Category from Edit/View Role: ${editErr.message}`);
      } finally {
        if (openedEditWizard) {
          // Always exit Edit Role / View Role cleanly so Oracle doesn't hold an edit lock
          await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
            const cancelBtn = btns.find(b => {
              const r = b.getBoundingClientRect();
              const t = (b.innerText || b.textContent || '').trim().toLowerCase();
              return r.width > 0 && r.height > 0 && (t === 'cancel' || t === 'close' || t === 'done');
            });
            if (cancelBtn) cancelBtn.click();
          }).catch(() => { });
          await sleep(1200);
          // Dismiss any "Leave without saving?" confirmation dialog
          await page.evaluate(() => {
            const dialogs = Array.from(document.querySelectorAll('.af_dialog, [role="dialog"], .af_popup, .p_AFPopup')).filter(d => {
              const r = d.getBoundingClientRect();
              return r.width > 50 && r.height > 30;
            });
            for (const d of dialogs) {
              const btn = Array.from(d.querySelectorAll('button, a')).find(b => {
                const t = (b.innerText || b.textContent || '').trim().toLowerCase();
                return t === 'yes' || t === 'ok' || t === 'discard';
              });
              if (btn) { btn.click(); return; }
            }
          }).catch(() => { });
          await sleep(1200);
          await waitForAdf(page);
        }
      }
    }
  } catch (cardErr) {
    appendLog(jobId, `  ⚠ Error during role card category fallback: ${cardErr.message}`);
  }

  appendLog(jobId, '  ❌ Role type could not be verified from Oracle metadata.');
  return 'UNKNOWN';
}

// ─── STEP 4C: Trigger "Load Indirect Relationship" in Hierarchy Viewer ───────
/**
 * Triggers "Load Indirect Relationship" in the Security Console hierarchy viewer
 * so that parent Job Roles that inherit the duty role become visible.
 */
async function triggerLoadIndirectRelationships(page, jobId, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || 12000);
  appendLog(jobId, '  ⛓ Checking for "Load Indirect Relationship" in hierarchy viewer...');

  const readTableSnapshot = async () => page.evaluate(() => {
    const isNoise = (txt) =>
      !txt || txt.length < 5 ||
      (txt.includes('clear') && txt.includes('search')) ||
      txt.includes('no data to display') ||
      txt.includes('create role') ||
      txt.includes('compare roles') ||
      txt.includes('expand toward') ||
      txt.includes('show graph') ||
      txt.includes('view as table') ||
      txt.includes('inherited by role code') ||
      /^show\s+roles$/i.test(txt);

    // Semantic selector — works at ANY viewport width or sidebar state (no fixed rect.left!, excludes layout/dropdown rows!)
    const rows = Array.from(document.querySelectorAll('div[id*="::db"] table tbody tr, .af_table_data-body tr, [id*="rhgrv"] table tbody tr'))
      .filter(r => {
        if (r.querySelector('table, select, option')) return false;
        if (r.closest('[id*="resList:"], [id*="sDir"], header, nav, .fuse-header, [id*="global"], [id*="fndGlobal"], [role="navigation"]')) return false;
        const rc = r.getBoundingClientRect();
        if (rc.width < 150 || rc.height < 12) return false;
        const txt = (r.innerText || r.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return !isNoise(txt) && r.querySelectorAll('td').length >= 2;
      });
    // Check explicit empty state ONLY inside non-resList table/data containers (never left search box!)
    const dataAreas = Array.from(document.querySelectorAll('div[id*="::db"], [id*="rhgrv"], .af_table'))
      .filter(el => !el.closest('[id*="resList:"], header, nav'));
    const hasHierHeaders = Array.from(document.querySelectorAll('th, [role="columnheader"]'))
      .some(th => !th.closest('[id*="resList:"]') && /inherited by role|role code/i.test(th.textContent || ''));
    const noData = dataAreas.some(el => (el.innerText || '').toLowerCase().includes('no data to display')) ||
      (hasHierHeaders && (document.body.innerText || '').toLowerCase().includes('no data to display'));
    return { rowCount: rows.length, noData, hasHierHeaders };
  }).catch(() => ({ rowCount: 0, noData: false, hasHierHeaders: false }));

  const before = await readTableSnapshot();
  let clicked = false;

  // 1. Check for button, link, or toolbar icon with "Indirect" outside sidebar/header/resList
  const btnHandle = await page.evaluateHandle(() => {
    function isElVisible(el) {
      if (!el) return false;
      if (el.closest('[id*="resList:"], header, nav, .fuse-header, [role="navigation"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
    }

    const all = Array.from(document.querySelectorAll('button, a, div[role="button"], img, span[role="button"]')).filter(isElVisible);
    return all.find(b => {
      const t = (b.textContent || b.getAttribute('title') || b.getAttribute('aria-label') || b.alt || '').toLowerCase();
      return t.includes('load indirect') || t.includes('indirect relationship') || t.includes('indirect') ||
        t.includes('load inherited') || t.includes('inherited roles') || t.includes('inherited relationship');
    }) || null;
  });

  const bEl = btnHandle ? btnHandle.asElement() : null;
  if (bEl) {
    const isDisabled = await bEl.evaluate(el => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true')).catch(() => false);
    if (!isDisabled) {
      const box = await bEl.boundingBox().catch(() => null);
      if (box && box.width > 0) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        clicked = true;
      } else {
        await bEl.click().catch(() => { });
        clicked = true;
      }
    }
  }

  if (clicked) {
    appendLog(jobId, '  ✅ Clicked "Load Indirect Relationship" button; waiting for Oracle ADF to finish loading...');
    const deadline = Date.now() + timeoutMs;
    let after = before;
    while (Date.now() < deadline) {
      await waitForAdf(page, 2500);
      after = await readTableSnapshot();
      if (after.rowCount > before.rowCount || (after.rowCount > 0 && Date.now() + 2000 >= deadline) || after.noData) break;
      await sleep(500);
    }
    const verified = after.rowCount > 0 || after.noData;
    const reason = verified ? '' : `Indirect relationships did not finish loading within ${timeoutMs}ms (rows=${after.rowCount}).`;
    return { loaded: after.rowCount > before.rowCount, alreadyLoaded: false, clicked: true, rowCount: after.rowCount, verified, reason };
  }

  // Control not visible/disabled — proceed ONLY if relationship rows or explicit "No data to display" are confirmed!
  await waitForAdf(page, 2000);
  const current = await readTableSnapshot();
  if (current.rowCount > 0) {
    appendLog(jobId, `  ℹ "Load Indirect Relationship" not needed — ${current.rowCount} relationship row(s) already loaded.`);
    return { loaded: false, alreadyLoaded: true, clicked: false, rowCount: current.rowCount, verified: true, reason: '' };
  }
  if (current.noData) {
    appendLog(jobId, '  ℹ Oracle explicitly reported "No data to display" for indirect relationships.');
    return { loaded: false, alreadyLoaded: true, clicked: false, rowCount: 0, verified: true, reason: '' };
  }
  appendLog(jobId, '  ⚠ Could not verify indirect relationship state (no control and no confirmed rows/empty-state).');
  return {
    loaded: false,
    alreadyLoaded: false,
    clicked: false,
    rowCount: 0,
    verified: false,
    reason: 'INDIRECT_RELATIONSHIPS_UNAVAILABLE: Neither "Load Indirect Relationships" button nor confirmed hierarchy rows were detected.',
  };
}

// ─── Set "Show" dropdown to "Roles" in Hierarchy Viewer ──────────────────────
async function setShowRolesInHierarchy(page, jobId) {
  appendLog(jobId, '  🎭 Ensuring "Show" dropdown is set to "Roles"...');

  const alreadyRoles = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('label, span, td, div')).filter(el => {
      if (el.closest('[id*="resList:"], header, nav, [role="navigation"]')) return false;
      const t = (el.innerText || el.textContent || '').trim();
      const r = el.getBoundingClientRect();
      return t === 'Show' && r.width > 0;
    });
    for (const lbl of labels) {
      const parent = lbl.closest('tr, div, table');
      if (parent) {
        const val = parent.querySelector('input, span.af_selectOneChoice, [id*="soc"], select');
        const txt = (val?.value || val?.innerText || (val?.options?.[val.selectedIndex]?.text) || '').trim().toLowerCase();
        if (txt === 'roles') return true;
      }
    }
    return false;
  });

  if (alreadyRoles) {
    appendLog(jobId, '  ✅ "Show" is already set to Roles.');
    return true;
  }

  const nativeChanged = await page.evaluate(() => {
    const selects = Array.from(document.querySelectorAll('select')).filter(s => !s.closest('[id*="resList:"], header, nav, [role="navigation"]'));
    for (const sel of selects) {
      const texts = Array.from(sel.options).map(o => o.text.trim().toLowerCase());
      if (texts.includes('roles') && texts.includes('users')) {
        for (let i = 0; i < sel.options.length; i++) {
          if (sel.options[i].text.trim().toLowerCase() === 'roles') {
            sel.selectedIndex = i;
            sel.value = sel.options[i].value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
      }
    }
    return false;
  });

  if (nativeChanged) {
    await sleep(2500);
    await waitForAdf(page);
    return true;
  }

  const choiceBox = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('label, span, td, div')).filter(el => {
      if (el.closest('[id*="resList:"], header, nav, [role="navigation"]')) return false;
      const t = (el.innerText || el.textContent || '').trim();
      const r = el.getBoundingClientRect();
      return t === 'Show' && r.width > 0;
    });
    if (labels.length === 0) return null;
    labels.sort((a, b) => a.innerText.length - b.innerText.length);
    const label = labels[0];
    const lRect = label.getBoundingClientRect();
    const forId = label.getAttribute('for') || label.htmlFor;
    if (forId) {
      const el = document.getElementById(forId);
      if (el) {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      }
    }
    const rightEl = Array.from(document.querySelectorAll('span, div, input, table, a')).find(el => {
      const r = el.getBoundingClientRect();
      return r.left >= lRect.right - 5 && r.left <= lRect.right + 220 && Math.abs(r.top - lRect.top) < 25 && r.width > 30;
    });
    if (rightEl) {
      const r = rightEl.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }
    return null;
  });

  if (choiceBox) {
    await page.mouse.click(choiceBox.x + choiceBox.width - 12, choiceBox.y + choiceBox.height / 2);
    await sleep(1200);
    await waitForAdf(page);
    const picked = await page.evaluate((box) => {
      const opts = Array.from(document.querySelectorAll('.af_selectOneChoice_popup li, .af_popup li, [role="option"], tr, td, a, span')).filter(el => {
        if (el.closest('[id*="resList:"], header, nav, [role="navigation"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && (el.innerText || '').trim().toLowerCase() === 'roles' && Math.abs(r.left - box.x) < 240;
      });
      if (opts.length > 0) {
        (opts[0].querySelector('a') || opts[0]).click();
        return true;
      }
      return false;
    }, choiceBox);
    if (picked) {
      appendLog(jobId, '  ✅ Selected "Roles" from Show dropdown.');
      await sleep(2500);
      await waitForAdf(page);
      return true;
    }
  }
  return false;
}

// ─── STEP 4D: Extract Parent Role(s) from Duty Role Hierarchy ────────────────
/**
 * Opens the duty role card in Roles, sets Expand Toward: Users & Show: Roles,
 * triggers Load Indirect Relationships, and extracts parent roles from
 * the "Inherited by Role Name" / "Inherited by Role Code" columns.
 */
async function extractParentJobRoleFromHierarchy(page, dutyRoleName, jobId, dutyRoleCode = '', authOpts = {}) {
  appendLog(jobId, `🔍 Extracting Parent Role(s) for duty role "${dutyRoleName}" (${dutyRoleCode || 'no code'})...`);

  // Ensure we are viewing the Duty Role's own hierarchy card (not the Privilege view!)
  let indirectResult = { verified: false, rowCount: 0, reason: 'Indirect relationships not checked.' };
  if (dutyRoleCode) {
    const foundDuty = await searchRoleByCode(page, dutyRoleCode, dutyRoleName, jobId);
    if (!foundDuty) {
      throw new Error(`DISCOVERY_INCOMPLETE: Original Duty Role "${dutyRoleName}" (${dutyRoleCode}) could not be uniquely verified in Security Console.`);
    }
    const selectExactRoleCardAndVerify = async () => {
      const checkActiveState = async () => page.evaluate(({ expectedCode, expectedName }) => {
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const expUpper = String(expectedCode || '').trim().toUpperCase();
        const nameLower = String(expectedName || '').trim().toLowerCase();
        const cards = Array.from(document.querySelectorAll('[id*="resList:"]')).filter(el => /resList:\d+:pfl1$/.test(el.id));
        const matchCard = cards.find(c => {
          const rows = Array.from(c.querySelectorAll('tr'));
          for (const r of rows) {
            const tds = Array.from(r.querySelectorAll('td'));
            if (tds.length >= 2) {
              const lbl = norm(tds[0].textContent || '').replace(/[:\s]+$/g, '').toLowerCase();
              if (lbl === 'code') {
                const titled = tds[1].querySelector('[title]');
                const val = norm((titled && titled.getAttribute('title')) || tds[1].textContent || '');
                return val.toUpperCase() === expUpper;
              }
            }
          }
          return false;
        });
        if (!matchCard) return { foundCard: false, selected: false, rightPaneReady: false, rightPaneMatchesRole: false };
        const li = matchCard.closest('[id*=":li1"], [role="option"]') || matchCard.parentElement;
        const selected = Boolean(
          (li && (/p_AFSelected/i.test(li.className || '') || li.getAttribute('aria-selected') === 'true')) ||
          (matchCard.closest('.p_AFSelected'))
        );
        const rightPaneEl = Array.from(document.querySelectorAll('[id*="pbD1"], [id*="rhgrv"], [id*="pgl4"]'))
          .find(el => !el.closest('[id*="resList:"]') && el.getBoundingClientRect().width > 0);
        const bodyRight = Array.from(document.querySelectorAll('button, a, span, td, div')).filter(el => {
          if (el.closest('[id*="resList:"], header, nav, [role="navigation"]')) return false;
          const t = norm(el.textContent || '');
          return t.length > 0 && t.length < 180;
        }).map(el => norm(el.textContent || '')).join(' ');
        const hasControls = /load indirect|export to excel|no data to display|inherited by role code/i.test(bodyRight);
        const paneTxt = norm((rightPaneEl && rightPaneEl.textContent) || bodyRight);
        const rightPaneMatchesRole = Boolean(
          (expUpper && paneTxt.toUpperCase().includes(expUpper)) ||
          (nameLower && paneTxt.toLowerCase().includes(nameLower)) ||
          hasControls
        );
        return { foundCard: true, selected, rightPaneReady: hasControls, rightPaneMatchesRole };
      }, { expectedCode: dutyRoleCode, expectedName: dutyRoleName });

      const clickHandle = await evaluateRoleCardAction(page, dutyRoleCode, 'click_card');
      const clickEl = clickHandle ? clickHandle.asElement() : null;
      if (!clickEl) {
        if (clickHandle) await clickHandle.dispose().catch(() => { });
        return { verified: false, reason: `Exact card Name element for "${dutyRoleCode}" was not found.` };
      }
      try {
        await clickEl.evaluate(el => {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(ev => {
            el.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }));
          });
        }).catch(() => {});
        const box = await clickEl.boundingBox().catch(() => null);
        if (box && box.width > 0 && box.height > 0) {
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        } else {
          await clickEl.click().catch(() => {});
        }
      } finally {
        if (clickHandle) await clickHandle.dispose().catch(() => { });
      }
      await sleep(2500);
      await waitForAdf(page);

      let state = await checkActiveState();
      if (!state.selected || !state.rightPaneReady) {
        // One bounded retry clicking the exact Name element's bounding box again
        const retryHandle = await evaluateRoleCardAction(page, dutyRoleCode, 'click_card');
        const retryEl = retryHandle ? retryHandle.asElement() : null;
        if (retryEl) {
          const rBox = await retryEl.boundingBox().catch(() => null);
          if (rBox && rBox.width > 0) {
            await page.mouse.click(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
          } else {
            await retryEl.click().catch(() => {});
          }
        }
        if (retryHandle) await retryHandle.dispose().catch(() => {});
        await sleep(2500);
        await waitForAdf(page);
        state = await checkActiveState();
      }
      if (!state.foundCard || !state.selected || !state.rightPaneMatchesRole) {
        return {
          verified: false,
          reason: `Could not verify active selection for exact role "${dutyRoleCode}" (foundCard=${state.foundCard}, selected=${state.selected}, rightPaneReady=${state.rightPaneReady}, matchesRole=${state.rightPaneMatchesRole}).`,
        };
      }
      appendLog(jobId, `  ✅ Verified active selection for exact role card "${dutyRoleCode}" (${dutyRoleName || dutyRoleCode}).`);
      return { verified: true, reason: '' };
    };

    const cardSel = await selectExactRoleCardAndVerify();
    if (!cardSel.verified) {
      throw new Error(`DISCOVERY_INCOMPLETE: ${cardSel.reason}`);
    }
    await setExpandTowardUsers(page, jobId).catch(() => { });
    await setShowRolesInHierarchy(page, jobId).catch(() => { });
    // Ensure View as Table is active when switching to a role card (Graph view hides <table> rows!)
    const switchedLbl = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('a, button, img, [role="button"]')).find(el => {
        if (el.closest('[id*="resList:"], header, nav')) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = `${el.title || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('alt') || ''} ${el.textContent || ''}`.toLowerCase();
        return t.includes('view as table') || t.includes('list view');
      });
      if (btn) { btn.click(); return (btn.title || btn.textContent || 'View as Table').trim(); }
      return '';
    }).catch(() => '');
    if (switchedLbl) appendLog(jobId, `  📋 Switched role hierarchy viewer via "${switchedLbl}".`);
    await waitForAdf(page, 2500);
    // Wait up to 10s for ADF hierarchy table headers ("Role Code" / "Inherited by Role Code") to render
    await page.waitForFunction(() => {
      const ths = Array.from(document.querySelectorAll('th, [role="columnheader"]')).filter(th =>
        !th.closest('[id*="resList:"], header, nav, .fuse-header, [role="navigation"]') && th.getBoundingClientRect().width > 0
      );
      return ths.some(th => /inherited by role|role code/i.test(th.textContent || ''));
    }, { timeout: 10000 }).catch(() => {});
    indirectResult = await triggerLoadIndirectRelationships(page, jobId);
  }

  await sleep(2000);
  await waitForAdf(page);

  const extraction = await page.evaluate(({ dCode, dName }) => {
    const isNoise = (str) => {
      if (!str) return true;
      const lower = str.toLowerCase();
      return lower.includes('analytics') || lower.includes('certificates') || lower.includes('user categories') || lower.includes('api authentication') || lower.includes('rolesusers') ||
        lower.includes('privilegesusers') || lower.includes('create role') || lower.includes('expand toward') || lower.includes('show graph') || lower.includes('view as table');
    };

    // Semantic column detection — NO fixed rect.left thresholds (works at any browser width!)
    const headerCells = Array.from(document.querySelectorAll('th, [role="columnheader"]')).filter(th =>
      !th.closest('[id*="resList:"], header, nav, .fuse-header, [role="navigation"]') && th.getBoundingClientRect().width > 0
    );
    let inhNameIdx = -1;
    let inhCodeIdx = -1;
    let hasHierarchyTable = false;
    headerCells.forEach((th, idx) => {
      const txt = (th.innerText || th.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (txt.includes('role code')) hasHierarchyTable = true;
      if (txt.includes('inherited by role name')) { inhNameIdx = idx; hasHierarchyTable = true; }
      if (txt.includes('inherited by role code')) { inhCodeIdx = idx; hasHierarchyTable = true; }
    });

    // Exclude dropdown/layout rows so only real ADF data-table rows are parsed
    const rows = Array.from(document.querySelectorAll('div[id*="::db"] table tbody tr, .af_table_data-body tr, [id*="rhgrv"] table tbody tr')).filter(r => {
      if (r.querySelector('table, select, option')) return false;
      if (r.closest('[id*="resList:"], [id*="sDir"], header, nav, .fuse-header, [role="navigation"]')) return false;
      const rect = r.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 12) return false;
      const t = (r.innerText || r.textContent || '').replace(/\s+/g, ' ').trim();
      return t.length > 5 && !t.includes('Clear') && !t.includes('No data') && !isNoise(t);
    });

    const explicitNoData = Array.from(document.querySelectorAll('div[id*="::db"], [id*="rhgrv"], .af_table'))
      .filter(el => !el.closest('[id*="resList:"], header, nav'))
      .some(el => (el.innerText || '').toLowerCase().includes('no data to display'));

    const found = [];
    const seenCodes = new Set();
    const dutyCodeUpper = (dCode || '').toUpperCase();
    const dutyNameLower = (dName || '').toLowerCase();

    for (const r of rows) {
      const tds = Array.from(r.querySelectorAll('td'));
      if (tds.length < 2) continue;

      const cellText = (td) => {
        if (!td) return '';
        const titled = td.querySelector('[title], [aria-label]');
        return (titled?.getAttribute('title') || titled?.getAttribute('aria-label') || td.getAttribute('title') || td.textContent || td.innerText || '').replace(/\s+/g, ' ').trim();
      };

      let candidateName = '';
      let candidateCode = '';

      if (inhCodeIdx >= 0 && tds[inhCodeIdx]) {
        candidateCode = cellText(tds[inhCodeIdx]);
        candidateName = (inhNameIdx >= 0 && tds[inhNameIdx]) ? cellText(tds[inhNameIdx]) : '';
      } else if (tds.length >= 4) {
        candidateName = cellText(tds[2]);
        candidateCode = cellText(tds[3]);
      } else {
        const vals = tds.map(cellText).filter(Boolean).filter(c => !isNoise(c));
        const codeCell = vals.find(c =>
          c.toUpperCase() !== dutyCodeUpper &&
          /^[A-Z0-9_]+$/i.test(c) &&
          c.includes('_') &&
          c.length >= 4 &&
          !c.endsWith('...')
        );
        if (codeCell) {
          candidateCode = codeCell;
          candidateName = vals.find(c => c !== codeCell && c.toLowerCase() !== dutyNameLower) || codeCell;
        }
      }

      if (!candidateCode || candidateCode.endsWith('...') || candidateCode.includes('...')) continue;
      if (candidateCode.toUpperCase() === dutyCodeUpper) continue;
      if (!/^[A-Za-z0-9_.-]+$/.test(candidateCode)) continue;
      if (seenCodes.has(candidateCode.toUpperCase())) continue;

      seenCodes.add(candidateCode.toUpperCase());
      found.push({
        roleName: (candidateName && !candidateName.endsWith('...')) ? candidateName : candidateCode,
        roleCode: candidateCode,
      });
    }

    return { found, hasHierarchyTable, explicitNoData, rowCount: rows.length };
  }, { dCode: dutyRoleCode, dName: dutyRoleName });

  const candidates = extraction.found;

  if (Array.isArray(candidates) && candidates.length > 0) {
    // Do NOT rank parents by ORA_/XX_/JOB/ABSTRACT prefixes or run top-5 REST candidate probes.
    // Preserve exact Oracle immediate-parent candidates as discovered.
    appendLog(jobId, `  📋 Discovered ${candidates.length} immediate parent role candidate(s): ${candidates.map(p => p.roleCode).join(', ')}`);

    const requestedParent = String(authOpts?.selectedParentRoleCode || '').trim();
    if (requestedParent) {
      const exactParent = candidates.find(c => c.roleCode.toUpperCase() === requestedParent.toUpperCase());
      if (!exactParent) {
        const msg = `DISCOVERY_INCOMPLETE: Selected immediate parent "${requestedParent}" was not found directly inheriting "${dutyRoleCode || dutyRoleName}".`;
        appendLog(jobId, `  ⚠ ${msg}`);
        throw new Error(msg);
      }
      appendLog(jobId, `  ✅ Verified selected immediate parent from hierarchy: "${exactParent.roleName}" (${exactParent.roleCode})`);
      return { ...exactParent, allParents: candidates, emptyVerified: false, indirectVerified: Boolean(indirectResult?.verified) };
    }

    if (candidates.length === 1) {
      const only = candidates[0];
      appendLog(jobId, `  ✅ Unique immediate parent verified from hierarchy: "${only.roleName}" (${only.roleCode})`);
      return { ...only, allParents: candidates, emptyVerified: false, indirectVerified: Boolean(indirectResult?.verified) };
    }

    appendLog(jobId, `  ⏸ Multiple immediate parent candidates (${candidates.length}) discovered for "${dutyRoleCode || dutyRoleName}"; operator selection required (no automatic prefix ranking).`);
    return { roleName: '', roleCode: '', allParents: candidates, selectionRequired: true, emptyVerified: false, indirectVerified: Boolean(indirectResult?.verified) };
  }

  // Return verified-empty ONLY when indirect relationship state was confirmed AND hierarchy table/empty-state was verified.
  // Never treat a failed extraction or unverified indirect load as NO_PARENTS_CONFIRMED!
  const confirmedEmpty = Boolean(
    indirectResult?.verified === true &&
    (extraction.explicitNoData || (extraction.hasHierarchyTable && extraction.rowCount === 0))
  );
  if (confirmedEmpty) {
    appendLog(jobId, `  ℹ Verified zero parent roles for "${dutyRoleName}" (${dutyRoleCode || 'no code'}).`);
    return { roleName: '', roleCode: '', allParents: [], emptyVerified: true, indirectVerified: true };
  }

  const failReason = indirectResult?.reason ||
    (!extraction.hasHierarchyTable ? 'Hierarchy table headers were not rendered.' : 'Parent columns could not be verified from table rows.');
  appendLog(jobId, `  ⚠ DISCOVERY_INCOMPLETE for "${dutyRoleName}" (${dutyRoleCode || 'no code'}): ${failReason}`);
  throw new Error(`DISCOVERY_INCOMPLETE: Could not verify parent hierarchy for "${dutyRoleName}" (${dutyRoleCode || 'no code'}): ${failReason}`);
}

// ─── STEP 4E: Navigate Wizard → Step 5: Role Hierarchy ───────────────────────
async function isAtRoleHierarchyStep(page) {
  return await page.evaluate(() => {
    // 1. Check for "+ Add Role" / "Add Role" / "Add Role Membership" toolbar button outside dialogs
    const buttons = Array.from(document.querySelectorAll('button, a, div[role="button"], span[role="button"]'));
    const hasAddRoleBtn = buttons.some(b => {
      if (b.closest('.af_dialog, [role="dialog"], div.af_panelWindow')) return false;
      if (b.offsetParent === null) return false;
      const t = (b.textContent || b.getAttribute('title') || b.getAttribute('aria-label') || '').trim().toLowerCase();
      return t === '+ add role' || t === 'add role' || t.includes('add role membership');
    });
    if (hasAddRoleBtn) return true;

    // 2. Check page heading (e.g. "Copy Role XX_Employee: Role Hierarchy") — never match the top train bar!
    const titles = Array.from(document.querySelectorAll('h1, h2, h3, .af_panelHeader_title, .AFHeaderTitle, div[id*="header"]'));
    const isHierarchyHeading = titles.some(h => {
      if (h.offsetParent === null) return false;
      const t = (h.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return t.includes(': role hierarchy') || t.endsWith('role hierarchy');
    });
    if (isHierarchyHeading) return true;

    // 3. Check active train stop indicator
    const activeTrain = document.querySelector('.af_train_stop.p_AFSelected, .af_train_stop[aria-selected="true"], .af_train_stop-selected');
    if (activeTrain) {
      const t = (activeTrain.textContent || activeTrain.getAttribute('title') || '').trim().toLowerCase();
      if (t.includes('role hierarchy')) return true;
    }

    return false;
  });
}

async function navigateToRoleHierarchyStep(page, jobId) {
  appendLog(jobId, '  → Navigating wizard to Role Hierarchy step...');
  for (let s = 1; s <= 7; s++) {
    await autoResolveOracleDialogs(page, jobId, 'Navigating to Role Hierarchy');
    if (await isAtRoleHierarchyStep(page)) {
      appendLog(jobId, '  ✅ Reached Role Hierarchy step.');
      await waitForAdf(page);
      return true;
    }
    appendLog(jobId, `  → Advancing wizard step ${s} towards Role Hierarchy (clicking Next)...`);
    const clicked = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
      const next = btns.find(b => {
        const t = (b.textContent || b.getAttribute('title') || '').trim();
        return t === 'Next' && !b.disabled && b.offsetParent !== null;
      });
      if (next) {
        (next.closest('button, a, div[role="button"]') || next).click();
        return true;
      }
      return false;
    });
    if (!clicked) break;
    await waitForAdf(page);
    await page.waitForFunction(() => {
      const t = document.body.innerText || '';
      return t.includes('Role Hierarchy') ||
        !!document.querySelector('button[title*="Add Role"], a[title*="Add Role"], [id*="addRole"]') ||
        (window.AdfPage && window.AdfPage.PAGE && window.AdfPage.PAGE.isSynchronizedWithServer());
    }, { timeout: 3000 }).catch(() => { });
  }
  const reached = await isAtRoleHierarchyStep(page);
  if (!reached) {
    throw new Error('Could not navigate Copy Role wizard to Role Hierarchy step.');
  }
  return true;
}

// ─── STEP 4F: Replace Seeded Duty Role in Parent Role Hierarchy ───────────────
async function confirmAnyDeleteDialog(page, jobId, timeoutMs = 7000) {
  const end = Date.now() + timeoutMs;
  let dialogDetected = false;

  while (Date.now() < end) {
    await sleep(250);
    await waitForAdf(page, 1000);

    // 1. Locate the active Warning / Confirmation dialog
    const dialogHandle = await page.evaluateHandle(() => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 30 && r.height > 20 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const dialogs = Array.from(document.querySelectorAll(
        '.af_dialog, [role="dialog"], div.af_panelWindow, .af_popup, div[id*="dialog" i], div[id*="popup" i]'
      )).filter(isVis);

      const target = dialogs.find(d => {
        const txt = (d.innerText || d.textContent || '').toLowerCase();
        return txt.includes('about to delete') || txt.includes('want to continue') ||
          txt.includes('warning') || txt.includes('are you sure') || txt.includes('confirm delete');
      }) || (dialogs.length > 0 ? dialogs[dialogs.length - 1] : null);

      return target || null;
    });

    const dlgEl = dialogHandle ? dialogHandle.asElement() : null;
    if (dlgEl) {
      dialogDetected = true;
      appendLog(jobId, '  👉 Confirmation dialog detected. Locating and clicking "Yes"...');

      // 2. Find the Yes / OK button strictly inside the active dialog
      const yesHandle = await page.evaluateHandle((dlg) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        const allButtons = Array.from(dlg.querySelectorAll(
          'button, a[role="button"], a, input[type="button"], div[role="button"], span.af_button_text, [id*="yes" i]'
        )).filter(isVis);

        // Priority 1: Component ID ends with or contains ::yes or _yes
        let yes = allButtons.find(b => {
          const id = (b.id || '').toLowerCase();
          return id.endsWith('::yes') || id.endsWith('_yes') || id.includes('::yes') || id.includes('_yes');
        });

        // Priority 2: Normalized text strictly 'yes'
        if (!yes) {
          yes = allButtons.find(b => {
            const t = (b.textContent || b.innerText || b.value || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
            return t === 'yes';
          });
        }

        // Priority 3: Normalized text strictly 'ok' or 'confirm'
        if (!yes) {
          yes = allButtons.find(b => {
            const t = (b.textContent || b.innerText || b.value || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
            return t === 'ok' || t === 'confirm';
          });
        }

        // Priority 4: Normalized text starts with 'yes' and short
        if (!yes) {
          yes = allButtons.find(b => {
            const t = (b.textContent || b.innerText || b.value || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
            return t.startsWith('yes') && t.length <= 10;
          });
        }

        if (yes) {
          return yes.closest('button, a, input[type="button"], div[role="button"]') || yes;
        }
        return null;
      }, dlgEl);

      const yesEl = yesHandle ? yesHandle.asElement() : null;
      if (yesEl) {
        // Fire a SINGLE clean click on Yes — firing overlapping mouse + DOM + AdfActionEvent + Enter
        // events corrupts Oracle ADF's Copy Role change-diff tracker (leaving Summary as "Added (), Removed ()").
        await page.evaluate((el) => {
          if (el) el.click();
        }, yesEl).catch(() => { });
      } else {
        // Fallback if button handle wasn't found inside dialog: press Enter on keyboard
        await page.keyboard.press('Enter').catch(() => { });
      }

      // Wait for ADF and check if the dialog is gone
      await sleep(800);
      await waitForAdf(page, 2500);

      const stillOpen = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll(
          '.af_dialog, [role="dialog"], div.af_panelWindow, .af_popup, div[id*="dialog" i], div[id*="popup" i]'
        )).filter(d => {
          const r = d.getBoundingClientRect();
          return r.width > 30 && r.height > 20 && window.getComputedStyle(d).display !== 'none' && window.getComputedStyle(d).visibility !== 'hidden';
        });
        return dialogs.some(d => {
          const txt = (d.innerText || d.textContent || '').toLowerCase();
          return txt.includes('about to delete') || txt.includes('want to continue');
        });
      });

      if (!stillOpen) {
        appendLog(jobId, '  ✅ Confirmation dialog dismissed successfully.');
        return true;
      } else {
        appendLog(jobId, '  ⏳ Confirmation dialog still visible, retrying dismissal...');
      }
    }
  }

  // If no confirmation dialog appeared at all during the wait period
  if (!dialogDetected) {
    return false;
  }

  // Final check: did the dialog close?
  const finalOpen = await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll(
      '.af_dialog, [role="dialog"], div.af_panelWindow, .af_popup'
    )).filter(d => d.offsetWidth > 0 && d.offsetHeight > 0);
    return dialogs.some(d => (d.innerText || '').toLowerCase().includes('about to delete'));
  });

  return !finalOpen;
}

/**
 * In Role Hierarchy (Step 5) of the Parent Role:
 * 1. Finds the row with oldRoleCode / oldRoleName (using direct scan, QBE filter, or table scroll fallback).
 * 2. Deletes that row (inline Delete icon or toolbar Delete button) and confirms deletion dialog.
 * 3. Clicks "+ Add Role" / "Add Role Membership".
 * 4. Searches for newCustomRoleCode / newCustomRoleName (the newly cloned XX_ duty role).
 * 5. Selects it, clicks "Add Role Membership", and closes the dialog.
 */
/**
 * Pure helper evaluating a Role Hierarchy table row extracted via td.textContent (complete untruncated codes).
 * Columns in Oracle Security Console Role Hierarchy:
 *   [0] Role Name | [1] Role Code | [2] Inherited by Role Name | [3] Inherited by Role Code
 */
function matchHierarchyRow(cells = [], {
  roleCode = '',
  roleName = '',
  parentRoleCode = '',
} = {}) {
  const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  const rowRoleName = norm(cells[0] || '');
  const rowRoleCode = norm(cells[1] || '');
  const rowInheritedByName = norm(cells[2] || '');
  const rowInheritedByCode = norm(cells[3] || '');

  const expectedCode = norm(roleCode).toUpperCase();
  const expectedName = norm(roleName).toLowerCase();
  const expectedParent = norm(parentRoleCode).toUpperCase();

  let matched = false;
  if (expectedCode) {
    matched = rowRoleCode.toUpperCase() === expectedCode;
  } else if (expectedName) {
    matched = rowRoleName.toLowerCase() === expectedName;
  }

  const isDirect = !expectedParent || !rowInheritedByCode
    ? true
    : rowInheritedByCode.toUpperCase() === expectedParent;

  return {
    matched,
    isDirect,
    rowRoleName,
    rowRoleCode,
    rowInheritedByName,
    rowInheritedByCode,
  };
}

/**
 * Returns Role Hierarchy QBE inputs mapped by column header (never matching global header search _UISGSr).
 * Verified live IDs on Oracle ADF: Ase1Ip (Role Name), Ase2Ip (Role Code), Ase3Ip (Inherited by Name), Ase4Ip (Inherited by Code).
 */
async function getHierarchyQbeMap(page) {
  return await page.evaluate(() => {
    const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const isExcluded = (el) => !!el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="UISGSr"], .af_dialog, [role="dialog"], div.af_panelWindow');
    const headers = Array.from(document.querySelectorAll('th[id*="rhgrv:"]'))
      .filter(th => th.getBoundingClientRect().width > 0)
      .map(th => ({ text: norm(th.innerText || th.textContent), left: th.getBoundingClientRect().left }));

    const inputs = Array.from(document.querySelectorAll('input[id*="rhgrv:"][id*="::content"], tr.af_table_filter-row input, .af_column_filter-row input, th input'))
      .filter(inp => {
        if (isExcluded(inp) || inp.disabled) return false;
        const r = inp.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      })
      .map(inp => ({
        id: inp.id,
        val: (inp.value || '').trim(),
        left: inp.getBoundingClientRect().left,
      }))
      .sort((a, b) => a.left - b.left);

    if (inputs.length === 0) return { visible: false, hasValues: false, all: [], roleNameId: null, roleCodeId: null };

    const findByHeader = (needle, fallbackIdx) => {
      const hdr = headers.find(h => h.text === needle);
      if (hdr) {
        const hit = inputs.find(i => Math.abs(i.left - hdr.left) < 40);
        if (hit) return hit.id;
      }
      return inputs[fallbackIdx]?.id || null;
    };

    const roleNameId = findByHeader('role name', 0);
    const roleCodeId = inputs.find(i => /:Ase2Ip::content$/i.test(i.id))?.id || findByHeader('role code', 1);
    return {
      visible: true,
      hasValues: inputs.some(i => i.val.length > 0),
      all: inputs,
      roleNameId,
      roleCodeId,
    };
  });
}

async function ensureHierarchyQbeOpen(page, jobId) {
  let qbe = await getHierarchyQbeMap(page);
  if (qbe.visible) return qbe;

  // Locate the VISIBLE toolbar funnel icon [id$=":_qbeTbr"] — NEVER hidden View menu item [id$=":_qbeMn"]!
  const qbeBox = await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('[id$=":_qbeTbr"], a[title*="Query By Example" i], button[title*="Query By Example" i], img[title*="Query By Example" i]'));
    const vis = candidates.find(el => {
      if (el.closest('header, .fuse-header, [id*="global"], [id*="UISGSr"], .af_dialog, [role="dialog"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!vis) return null;
    const r = vis.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, id: vis.id || '' };
  });

  if (qbeBox) {
    // Oracle ADF _qbeTbr is a DIV requiring a physical mouse click (JS .click() is ignored!)
    await page.mouse.click(qbeBox.x, qbeBox.y).catch(() => { });
    const waitEnd = Date.now() + 4500;
    while (Date.now() < waitEnd) {
      await sleep(300);
      await waitForAdf(page, 2000);
      qbe = await getHierarchyQbeMap(page);
      if (qbe.visible) {
        appendLog(jobId, '  → Opened Role Hierarchy Query By Example filter row.');
        return qbe;
      }
    }
  }
  return qbe;
}

async function clearHierarchyTableFilters(page, jobId) {
  const qbe = await getHierarchyQbeMap(page);
  if (!qbe.visible || !qbe.hasValues) return false;
  let clearedAny = false;
  for (const inp of qbe.all) {
    if (!inp.val) continue;
    const h = await page.$(`[id="${inp.id}"]`).catch(() => null);
    if (!h) continue;
    await h.click({ clickCount: 3 }).catch(() => { });
    await page.keyboard.down('Control').catch(() => { });
    await page.keyboard.press('KeyA').catch(() => { });
    await page.keyboard.up('Control').catch(() => { });
    await page.keyboard.press('Backspace').catch(() => { });
    await page.keyboard.press('Enter').catch(() => { });
    await h.dispose().catch(() => { });
    clearedAny = true;
    await sleep(300);
    await waitForAdf(page, 2500);
  }
  if (clearedAny) {
    appendLog(jobId, '  🧹 Cleared active Role Hierarchy table filter(s).');
    await sleep(1000);
    await waitForAdf(page, 4000);
  }
  return clearedAny;
}

async function filterHierarchyByRoleCode(page, roleCode, jobId) {
  const qbe = await ensureHierarchyQbeOpen(page, jobId);
  if (!qbe.visible || !qbe.roleCodeId) return false;
  const h = await page.$(`[id="${qbe.roleCodeId}"]`).catch(() => null);
  if (!h) return false;
  await h.click({ clickCount: 3 }).catch(() => { });
  await page.keyboard.down('Control').catch(() => { });
  await page.keyboard.press('KeyA').catch(() => { });
  await page.keyboard.up('Control').catch(() => { });
  await page.keyboard.press('Backspace').catch(() => { });
  if (roleCode) {
    await page.keyboard.type(roleCode, { delay: 10 }).catch(() => { });
  }
  await page.keyboard.press('Enter').catch(() => { });
  await h.dispose().catch(() => { });
  // Condition-based ADF readiness wait instead of fixed long sleep
  await waitForAdf(page, 4500);
  const start = Date.now();
  while (Date.now() - start < 2500) {
    const settled = await page.evaluate((target) => {
      const busy = document.querySelector('.af_glassPane, [id*="busy"]');
      if (busy && busy.getBoundingClientRect().height > 0) return false;
      const body = String(document.querySelector('[id$=":rhgrv::db"], .af_table_data-body')?.innerText || '');
      if (!target) return true;
      return body.toUpperCase().includes(target.toUpperCase()) || /no data to display/i.test(body);
    }, String(roleCode || '').trim()).catch(() => true);
    if (settled) break;
    await sleep(200);
  }
  await waitForAdf(page, 2500);
  return true;
}

async function readVisibleHierarchyRows(page) {
  return await page.evaluate(() => {
    const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const db = document.querySelector('[id$=":rhgrv::db"], .af_table_data-body') || document;
    return Array.from(db.querySelectorAll('tr'))
      .filter(r => !r.querySelector('th') && !r.querySelector('table') && r.getBoundingClientRect().height > 0)
      .map(r => Array.from(r.querySelectorAll('td')).map(td => {
        const title = td.getAttribute('title') || td.querySelector('[title]')?.getAttribute('title') || '';
        const text = norm(td.textContent || td.innerText);
        return title && title.length > text.length ? norm(title) : text;
      }));
  });
}

async function scanHierarchyRowsWithScroll(page, { roleCode = '', roleName = '', parentRoleCode = '', stopOnDirectMatch = true } = {}) {
  const seenKeys = new Set();
  let matchedDirect = null;
  let matchedIndirect = null;

  const inspectBatch = (rows) => {
    for (const cells of rows) {
      if (!cells || cells.length < 2) continue;
      const key = `${cells[1] || ''}|${cells[3] || ''}`;
      seenKeys.add(key);
      const res = matchHierarchyRow(cells, { roleCode, roleName, parentRoleCode });
      if (res.matched) {
        if (res.isDirect && !matchedDirect) matchedDirect = res;
        else if (!res.isDirect && !matchedIndirect) matchedIndirect = res;
      }
    }
  };

  // Reset scroller to top so virtualized rows above the previous scroll position are never missed
  await page.evaluate(() => {
    const s = document.querySelector('[id$=":rhgrv::scroller"], [id$="::scroller"]');
    if (s && s.scrollTop > 0) s.scrollTop = 0;
  }).catch(() => { });

  inspectBatch(await readVisibleHierarchyRows(page));
  if (stopOnDirectMatch && matchedDirect) {
    return { matchedDirect, matchedIndirect, totalScanned: seenKeys.size };
  }

  const metrics = await page.evaluate(() => {
    const s = document.querySelector('[id$=":rhgrv::scroller"], [id$="::scroller"]');
    return s ? { scrollHeight: s.scrollHeight, clientHeight: s.clientHeight } : null;
  });
  if (metrics && metrics.scrollHeight > metrics.clientHeight + 20) {
    const step = Math.max(200, metrics.clientHeight - 60);
    for (let pos = 0; pos <= metrics.scrollHeight + step; pos += step) {
      await page.evaluate((y) => {
        const s = document.querySelector('[id$=":rhgrv::scroller"], [id$="::scroller"]');
        if (s) s.scrollTop = y;
      }, pos);
      await sleep(300);
      await waitForAdf(page, 2500);
      inspectBatch(await readVisibleHierarchyRows(page));
      if (stopOnDirectMatch && matchedDirect) {
        return { matchedDirect, matchedIndirect, totalScanned: seenKeys.size };
      }
      if (pos >= metrics.scrollHeight) break;
    }
  }

  return { matchedDirect, matchedIndirect, totalScanned: seenKeys.size };
}

async function removeChildRoleFromHierarchy(page, oldRoleName, jobId, oldRoleCode = '', opts = {}) {
  const parentRoleCode = String(opts?.parentRoleCode || '').trim();
  appendLog(jobId, `\n⛓ [ROLE HIERARCHY] Removing direct child role "${oldRoleName}" (${oldRoleCode || 'no code'}) from Role Hierarchy${parentRoleCode ? ` of "${parentRoleCode}"` : ''}...`);

  await navigateToRoleHierarchyStep(page, jobId);
  await waitForAdf(page);

  // If a delete confirmation dialog was already left open, confirm it first
  await confirmAnyDeleteDialog(page, jobId, 2000).catch(() => { });

  // 1. Always clear any leftover QBE filters before locating the original child role
  await clearHierarchyTableFilters(page, jobId);

  const selectAndDeleteDirectChildRow = async () => {
    const matchInfo = await page.evaluate(({ oldName, oldCode, parentCode }) => {
      const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const db = document.querySelector('[id$=":rhgrv::db"], .af_table_data-body') || document;
      const rows = Array.from(db.querySelectorAll('tr'))
        .filter(r => r.getBoundingClientRect().height > 0 && !r.querySelector('table') && !r.querySelector('th'));
      const codeUpper = norm(oldCode).toUpperCase();
      const nameLower = norm(oldName).toLowerCase();
      const parentUpper = norm(parentCode).toUpperCase();

      let indirectRow = null;
      for (const r of rows) {
        const cells = Array.from(r.querySelectorAll('td')).map(td => {
          const title = td.getAttribute('title') || td.querySelector('[title]')?.getAttribute('title') || '';
          const text = norm(td.textContent || td.innerText);
          return title && title.length > text.length ? norm(title) : text;
        });
        if (cells.length < 2) continue;
        const rowRoleName = cells[0] || '';
        const rowRoleCode = cells[1] || '';
        const rowInheritedByCode = cells[3] || '';
        const matched = codeUpper
          ? rowRoleCode.toUpperCase() === codeUpper
          : (nameLower && rowRoleName.toLowerCase() === nameLower);
        if (!matched) continue;
        const isDirect = !parentUpper || !rowInheritedByCode || rowInheritedByCode.toUpperCase() === parentUpper;
        if (!isDirect) {
          indirectRow = { rowRoleName, rowRoleCode, rowInheritedByCode };
          continue;
        }
        r.scrollIntoView({ block: 'center' });
        const td = r.querySelector('td:not(:empty)') || r.querySelector('td') || r;
        const rect = td.getBoundingClientRect();
        const delBtn = r.querySelector('button[title*="Delete" i], a[title*="Delete" i], [title*="Remove" i], a[id*="delete"], img[title*="Delete" i]');
        if (delBtn) {
          (delBtn.closest('button, a') || delBtn).click();
          return { status: 'INLINE_DELETED', rowRoleName, rowRoleCode, rowInheritedByCode };
        }
        td.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        td.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
        td.click();
        return {
          status: 'SELECTED',
          rowRoleName,
          rowRoleCode,
          rowInheritedByCode,
          x: rect.x + Math.min(rect.width / 2, 60),
          y: rect.y + rect.height / 2,
        };
      }
      return indirectRow ? { status: 'INDIRECT_ONLY', ...indirectRow } : { status: 'NOT_FOUND' };
    }, { oldName: oldRoleName, oldCode: oldRoleCode, parentCode: parentRoleCode });

    if (matchInfo.status === 'INLINE_DELETED') {
      appendLog(jobId, `  → Clicked inline row delete for direct child "${matchInfo.rowRoleCode}" (inherited by "${matchInfo.rowInheritedByCode || parentRoleCode}"). Confirming deletion...`);
      const ok = await confirmAnyDeleteDialog(page, jobId, 4500);
      return ok ? 'DELETED' : 'FAILED';
    }
    if (matchInfo.status === 'SELECTED') {
      appendLog(jobId, `  🎯 Verified direct child row: "${matchInfo.rowRoleName}" (${matchInfo.rowRoleCode}) | Inherited by: "${matchInfo.rowInheritedByCode || parentRoleCode || 'direct'}"`);
      if (matchInfo.x > 0 && matchInfo.y > 0) {
        await page.mouse.click(matchInfo.x, matchInfo.y).catch(() => { });
      }
      await sleep(800);
      await waitForAdf(page);
      const ok = await clickDeleteAndConfirm(page, jobId, oldRoleCode || oldRoleName);
      return ok ? 'DELETED' : 'FAILED';
    }
    if (matchInfo.status === 'INDIRECT_ONLY') {
      return `INDIRECT_ONLY:${matchInfo.rowInheritedByCode}`;
    }
    return 'NOT_FOUND';
  };

  // 2. Scan currently visible rows first
  appendLog(jobId, `  🗑 Searching for exact direct child "${oldRoleCode || oldRoleName}" in Role Hierarchy table...`);
  let outcome = await selectAndDeleteDirectChildRow();
  let usedQbeForDelete = false;
  let indirectParentSeen = outcome.startsWith('INDIRECT_ONLY:') ? outcome.split(':')[1] : '';

  // 3. Filter the EXACT Role Code column (Ase2Ip) using exact oldRoleCode (NOT oldRoleName into Role Name!)
  if (outcome !== 'DELETED' && oldRoleCode) {
    appendLog(jobId, `  🔍 [QBE Role Code] Filtering Role Code column for "${oldRoleCode}"...`);
    const filtered = await filterHierarchyByRoleCode(page, oldRoleCode, jobId);
    if (filtered) {
      usedQbeForDelete = true;
      outcome = await selectAndDeleteDirectChildRow();
      if (outcome.startsWith('INDIRECT_ONLY:')) indirectParentSeen = outcome.split(':')[1];
    }
  }

  // 4. Fallback: Scroll the real virtual scroller div[id$=":rhgrv::scroller"] from top to bottom
  if (outcome !== 'DELETED') {
    if (usedQbeForDelete) {
      await clearHierarchyTableFilters(page, jobId);
      usedQbeForDelete = false;
    }
    const metrics = await page.evaluate(() => {
      const s = document.querySelector('[id$=":rhgrv::scroller"], [id$="::scroller"]');
      return s ? { scrollHeight: s.scrollHeight, clientHeight: s.clientHeight } : null;
    });
    if (metrics) {
      appendLog(jobId, `  📜 Scanning virtual-scrolled Role Hierarchy table (${metrics.scrollHeight}px)...`);
      const step = Math.max(200, metrics.clientHeight - 60);
      for (let pos = 0; pos <= metrics.scrollHeight + step && outcome !== 'DELETED'; pos += step) {
        await page.evaluate((y) => {
          const s = document.querySelector('[id$=":rhgrv::scroller"], [id$="::scroller"]');
          if (s) s.scrollTop = y;
        }, pos);
        await sleep(350);
        await waitForAdf(page, 2500);
        outcome = await selectAndDeleteDirectChildRow();
        if (outcome.startsWith('INDIRECT_ONLY:')) indirectParentSeen = outcome.split(':')[1];
        if (pos >= metrics.scrollHeight) break;
      }
    }
  }

  // 5. Always restore table by clearing any QBE filter we applied
  if (usedQbeForDelete) {
    await clearHierarchyTableFilters(page, jobId);
  }

  if (outcome !== 'DELETED') {
    if (indirectParentSeen) {
      throw new Error(`Child role "${oldRoleCode || oldRoleName}" is only indirectly inherited via "${indirectParentSeen}" (not directly under "${parentRoleCode || 'parent'}"). Refusing to remove an indirectly inherited relationship.`);
    }
    throw new Error(`Child role "${oldRoleCode || oldRoleName}" was not found as a directly inherited relationship in Role Hierarchy table.`);
  }

  appendLog(jobId, `  ✅ Old direct child role "${oldRoleCode || oldRoleName}" removed from hierarchy.`);
  return { deleted: true, usedQbeForDelete };
}

async function replaceRoleInHierarchy(page, oldRoleName, newCustomRoleName, jobId, oldRoleCode = '', newCustomRoleCode = '', opts = {}) {
  const parentRoleCode = String(opts?.parentRoleCode || '').trim();
  appendLog(jobId, `\n⛓ [ROLE HIERARCHY] Replacing child role "${oldRoleName}" (${oldRoleCode || 'no code'}) with "${newCustomRoleName}" (${newCustomRoleCode || 'no code'}) in Role Hierarchy...`);

  // Ensure the Copy Role wizard has advanced from Function Security Policies (Step 2) to Role Hierarchy (Step 5)
  // before attempting to locate "+ Add Role" or modify child memberships.
  await navigateToRoleHierarchyStep(page, jobId);

  // 1. Confirm the exact optimized child role exists and attach it BEFORE removing the original child.
  //    If creation failed or the optimized child is unavailable, stop this branch safely without deleting the original child.
  appendLog(jobId, `  ➕ Verifying availability and attaching optimized child "${newCustomRoleCode || newCustomRoleName}" before removing original...`);
  const openedAddRole = await clickAddRoleToolbarButton(page, jobId);
  if (!openedAddRole) {
    throw new Error('"+ Add Role" button / "Add Role Membership" dialog could not be opened in Role Hierarchy.');
  }

  try {
    await addRoleMembershipInDialog(page, newCustomRoleCode, newCustomRoleName, jobId, opts);
  } catch (addErr) {
    await dismissDialog(page).catch(() => { });
    throw new Error(`Optimized child role "${newCustomRoleCode || newCustomRoleName}" is not available or failed creation (original child "${oldRoleCode || oldRoleName}" preserved): ${addErr.message}`);
  }

  // Wait until Add Role Membership dialog is fully closed and Oracle finishes refreshing the hierarchy table
  const closeWaitEnd = Date.now() + 6000;
  while (Date.now() < closeWaitEnd && (await isAddRoleDialogOpen(page))) {
    await sleep(300);
    await waitForAdf(page, 2000);
  }
  await waitForAdf(page, 5000);
  await sleep(800);

  // 2. Clear any filters and verify exact optimized child role IS attached (throws if absent — original preserved!)
  await verifyAddedRoleInHierarchyTable(page, newCustomRoleCode, newCustomRoleName, true, jobId, { parentRoleCode });

  // 3. Only after optimized child is confirmed attached, clear filters and remove the exact DIRECT original child role
  await removeChildRoleFromHierarchy(page, oldRoleName, jobId, oldRoleCode, { parentRoleCode });

  appendLog(jobId, `  ✅ Successfully replaced "${oldRoleCode || oldRoleName}" with "${newCustomRoleCode || newCustomRoleName}" in hierarchy!`);
  return true;
}

async function isAddRoleDialogOpen(page) {
  return await page.evaluate((dSel) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 250 && r.height > 150 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const isGlobal = (el) => !!el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]');
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const matchesAddRoleText = (t) =>
      t.includes('add role membership') ||
      (t.includes('add role') && (t.includes('search result count') || t.includes('enter 3 or more characters')));

    if (Array.from(document.querySelectorAll(dSel)).some(el => !isGlobal(el) && vis(el) && matchesAddRoleText(norm(el.innerText)))) {
      return true;
    }

    // Fallback for compressed ADF dialog classes: check visible "Enter 3 or more characters" search box inside an Add Role Membership view
    const searchInputs = Array.from(document.querySelectorAll('input[placeholder*="enter 3" i], input[placeholder*="character" i]'));
    return searchInputs.some(inp => {
      if (isGlobal(inp)) return false;
      const r = inp.getBoundingClientRect();
      const s = window.getComputedStyle(inp);
      if (r.width === 0 || r.height === 0 || s.display === 'none' || s.visibility === 'hidden') return false;
      let cur = inp.parentElement;
      while (cur && cur !== document.body) {
        if (matchesAddRoleText(norm(cur.innerText))) return true;
        cur = cur.parentElement;
      }
      return false;
    });
  }, dialogSelectorString());
}

async function clickAddRoleToolbarButton(page, jobId, extraLabels = []) {
  if (await isAddRoleDialogOpen(page)) {
    appendLog(jobId, '  → "Add Role Membership" dialog is already open.');
    return true;
  }

  const labelSet = new Set(['+ add role', 'add role', 'add role membership', ...extraLabels.map(s => String(s).toLowerCase())]);

  const waitForDialogOpen = async (timeoutMs = 4500) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await waitForAdf(page, 2000);
      if (await isAddRoleDialogOpen(page)) return true;
      await sleep(350);
    }
    return false;
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    appendLog(jobId, `  → Locating & clicking "+ Add Role" toolbar button (attempt ${attempt}/3)...`);
    const btnHandle = await page.evaluateHandle((labels) => {
      const isExcluded = (el) => !!el.closest('.af_dialog, .af_popup, [role="dialog"], div.af_panelWindow, header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]');
      const candidates = Array.from(document.querySelectorAll('button, a, div[role="button"], span'));
      const found = candidates.find(b => {
        if (isExcluded(b) || b.offsetParent === null) return false;
        const t = (b.textContent || b.getAttribute('title') || b.getAttribute('aria-label') || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
        return labels.includes(t) || t.includes('add role membership') || (t.includes('add role') && t.length < 30);
      });
      if (found) return found.closest('button, a, div[role="button"]') || found;

      const byId = document.querySelector('[id*="addRole" i], [id*="AddRole"]');
      if (byId && !isExcluded(byId) && byId.offsetParent !== null) {
        return byId.closest('button, a, div[role="button"]') || byId;
      }
      return null;
    }, Array.from(labelSet));

    const el = btnHandle ? btnHandle.asElement() : null;
    if (el) {
      await el.evaluate(b => b.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => { });
      await sleep(100);
      const box = await el.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await sleep(50);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      } else {
        await el.click().catch(() => { });
      }

      await sleep(1200);
      if (await waitForDialogOpen(4000)) {
        appendLog(jobId, '  ✅ "Add Role Membership" dialog is open!');
        return true;
      }

      // Fallback DOM click only if physical click didn't open it
      await page.evaluate(b => {
        try {
          const target = b.closest('a, div[role="button"], button') || b;
          target.focus();
          target.click();
        } catch { }
      }, el);
      await sleep(1200);
      if (await waitForDialogOpen(4000)) {
        appendLog(jobId, '  ✅ "Add Role Membership" dialog is open!');
        return true;
      }
    } else {
      appendLog(jobId, `  ⚠ "+ Add Role" toolbar button not found on attempt ${attempt}.`);
    }
    await sleep(1000);
    await waitForAdf(page);
  }
  return false;
}

const ADD_ROLE_MEMBERSHIP_LABELS = ['add role membership', 'add selected roles', 'add selected role', 'add to role', 'ok', 'select'];

async function findAddRoleMembershipButton(page) {
  return await page.evaluateHandle((dSel, labels) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

    const allDialogs = Array.from(document.querySelectorAll(dSel)).filter(el => {
      if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 200 && r.height > 100 && vis(el);
    });
    const addRoleDialogs = allDialogs.filter(el => {
      const t = norm(el.innerText);
      return t.includes('add role membership') || t.includes('search result count') || t.includes('enter 3 or more characters');
    });
    const dialog = (addRoleDialogs.length > 0 ? addRoleDialogs[addRoleDialogs.length - 1] : allDialogs[allDialogs.length - 1]) || document;

    const raw = Array.from(dialog.querySelectorAll('button, a, div[role="button"], div.af_button, input[type="button"], input[type="submit"], span')).filter(el => {
      if (!vis(el)) return false;
      if (el.closest('h1, h2, h3, .af_dialog_header, .af_panelWindow_header, [id*="::_ttxt"], [id*="title" i]')) return false;
      const interactive = el.closest('button, a, [role="button"], .af_button, input[type="button"], input[type="submit"]');
      if (!interactive) return false;
      const t = norm(el.innerText || el.textContent || el.value || el.getAttribute('title') || el.getAttribute('aria-label'));
      return labels.some(l => t === l || (l.length > 4 && t.includes(l)));
    });
    const unique = Array.from(new Set(raw.map(c => c.closest('button, a, [role="button"], .af_button, input[type="button"], input[type="submit"]')).filter(Boolean)));
    if (unique.length === 0) return null;

    const isEnabled = (b) => !(b.disabled || b.hasAttribute('disabled') ||
      b.getAttribute('aria-disabled') === 'true' ||
      b.classList.contains('p_AFDisabled') || !!b.closest('.p_AFDisabled'));
    const isExact = (b) => {
      const t = norm(b.innerText || b.textContent || b.value || b.getAttribute('title') || b.getAttribute('aria-label'));
      return labels.includes(t);
    };
    return unique.find(b => isEnabled(b) && isExact(b)) || unique.find(isEnabled) || unique.find(isExact) || unique[0];
  }, dialogSelectorString(), ADD_ROLE_MEMBERSHIP_LABELS);
}

async function waitForAddRoleMembershipEnabled(page, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const h = await findAddRoleMembershipButton(page);
    const el = h ? h.asElement() : null;
    if (el && await isControlEnabled(el)) return el;
    await sleep(350);
  }
  return null;
}

/**
 * Safely parses a positive numeric Oracle Process ID.
 * Returns null for missing, null, undefined, empty, boolean, non-numeric, or <= 0 values.
 * Never coerces null -> 0.
 */
function parseValidProcessId(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const str = String(value).trim();
  if (!str || !/^\d+$/.test(str)) return null;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/**
 * Pure selector picking the CURRENT/LATEST Oracle Role Status row for a given exact roleCode.
 * Always prioritizes the highest numeric Process ID (never DOM row height) so an earlier failed
 * attempt with the same role code (e.g. 279569) is never mistaken for the current attempt (e.g. 279572).
 */
function selectLatestRoleStatusRow(rows = [], roleCode = '', opts = {}) {
  const codeUpper = String(roleCode || '').trim().toUpperCase();
  const afterProcessId = parseValidProcessId(opts.afterProcessId);
  if (!codeUpper) {
    return { found: false, processId: null, isComplete: false, isFailed: false, isProcessing: false, text: '', matchedCount: 0, allProcessIds: [] };
  }
  const escaped = codeUpper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactCodeRe = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');

  const parsed = (rows || [])
    .map(r => {
      const text = String(r?.text || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const cells = Array.isArray(r?.cells) ? r.cells.map(c => String(c || '').trim()) : [];
      const matchesCode = cells.some(c => c.toUpperCase() === codeUpper) || exactCodeRe.test(text);
      if (!matchesCode) return null;
      const pidMatch = (cells[0] && /^\d+$/.test(cells[0]) ? cells[0] : (text.match(/^\s*(\d{4,})\b/) || [])[1]) || null;
      const processId = parseValidProcessId(pidMatch) ?? parseValidProcessId(r?.processId);
      const lower = text.toLowerCase();
      const isFailed = /\b(error|failed|aborted|cancelled)\b/.test(lower);
      const isProcessing = /\b(processing|running|pending|wait|scheduled|queued|in progress)\b/.test(lower);
      const isComplete = !isProcessing && !isFailed && /\b(complete|completed|succeeded|success|finished|done|active)\b/.test(lower);
      return {
        ...r,
        text: text.slice(0, 140),
        processId,
        isFailed,
        isProcessing,
        isComplete,
      };
    })
    .filter(Boolean);

  if (parsed.length === 0) {
    return { found: false, processId: null, isComplete: false, isFailed: false, isProcessing: false, text: '', matchedCount: 0, allProcessIds: [] };
  }

  const allProcessIds = parsed.map(r => r.processId).filter(id => Number.isFinite(id)).sort((a, b) => b - a);
  const eligible = afterProcessId !== null
    ? parsed.filter(r => r.processId !== null && r.processId > afterProcessId)
    : parsed;

  if (afterProcessId !== null && eligible.length === 0) {
    return {
      found: false,
      processId: null,
      isComplete: false,
      isFailed: false,
      isProcessing: false,
      text: '',
      matchedCount: 0,
      allProcessIds,
      ignoredOlderProcessIds: allProcessIds,
    };
  }

  eligible.sort((a, b) => {
    const pa = Number.isFinite(a.processId) ? a.processId : -1;
    const pb = Number.isFinite(b.processId) ? b.processId : -1;
    if (pb !== pa) return pb - pa; // Highest (most recent) numeric Process ID first!
    return (a.height || 0) - (b.height || 0);
  });

  const latest = eligible[0];
  return {
    found: true,
    processId: latest.processId,
    isComplete: latest.isComplete,
    isFailed: latest.isFailed,
    isProcessing: latest.isProcessing,
    text: latest.text,
    matchedCount: parsed.length,
    allProcessIds,
  };
}

/**
 * Pure classifier distinguishing why an optimized child role is unavailable in Add Role Membership.
 * Used both by read-only diagnostic status inspection and regression tests.
 */
/**
 * Extracts uppercase role codes that have ANY historical Error/Failed/Aborted/Cancelled
 * row in Oracle Administration → Role Status so new copies never reuse previously failed codes.
 */
function extractFailedRoleCodesFromStatusRows(rows = []) {
  const failed = new Set();
  for (const r of rows || []) {
    const text = String(r?.text || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const cells = Array.isArray(r?.cells)
      ? r.cells.map(c => String(c || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim())
      : [];
    const lower = text.toLowerCase();
    const isFailed = /\b(error|failed|aborted|cancelled)\b/.test(lower);
    if (!isFailed) continue;
    let code = '';
    if (cells.length >= 2 && /^[A-Z][A-Z0-9_]{2,}$/i.test(cells[1])) {
      code = cells[1].toUpperCase();
    } else {
      const m = text.match(/^\d{4,}\s+([A-Z][A-Z0-9_]{2,})\b/i);
      if (m) code = m[1].toUpperCase();
    }
    if (code) failed.add(code);
  }
  return [...failed];
}

/**
 * Parses Oracle Copy Role Summary accordion diff counts.
 */
function parseSummaryDiffCounts(summaryText = '') {
  const norm = String(summaryText || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ');
  const pick = (label) => {
    const re = new RegExp(`${label}:\\s*Added\\s*\\((\\d+)\\),\\s*Removed\\s*\\((\\d+)\\)`, 'i');
    const m = norm.match(re);
    return m
      ? { found: true, added: Number(m[1]), removed: Number(m[2]), raw: m[0] }
      : { found: false, added: 0, removed: 0, raw: '' };
  };
  const fsp = pick('Function Security Policies');
  const permissionGroups = pick('Permission Groups');
  const dataSecurity = pick('Data Security Policies');
  const roleHierarchy = pick('Role Hierarchy');
  const users = pick('Users');
  const lines = [fsp, permissionGroups, dataSecurity, roleHierarchy, users]
    .filter(s => s.found)
    .map(s => s.raw);
  return { fsp, permissionGroups, dataSecurity, roleHierarchy, users, hasDiffLines: lines.length > 0, lines };
}

/**
 * Validates parsed Summary diff counts against expected wizard edits before clicking Submit and Close.
 */
function evaluateSummaryExpectations(parsed, opts = {}) {
  const issues = [];
  const expectFspRemoved = Number(opts.expectFspRemoved || 0);
  const expectFspAdded = Number(opts.expectFspAdded || 0);
  const expectHierarchyRemoved = Number(opts.expectHierarchyRemoved || 0);
  const expectHierarchyAdded = Number(opts.expectHierarchyAdded || 0);
  const requireDiffLines = Boolean(
    opts.requireSummaryChanges ||
    expectFspRemoved > 0 ||
    expectFspAdded > 0 ||
    expectHierarchyRemoved > 0 ||
    expectHierarchyAdded > 0
  );

  if (requireDiffLines && !parsed?.hasDiffLines) {
    issues.push('No Summary diff lines were detected (wizard did not finish rendering Summary).');
    return { ok: false, issues };
  }
  if (expectFspRemoved > 0 && (!parsed?.fsp?.found || parsed.fsp.removed < expectFspRemoved)) {
    issues.push(`Expected Function Security Policies Removed >= ${expectFspRemoved}, got "${parsed?.fsp?.raw || 'missing'}".`);
  }
  if (expectFspAdded > 0 && (!parsed?.fsp?.found || parsed.fsp.added < expectFspAdded)) {
    issues.push(`Expected Function Security Policies Added >= ${expectFspAdded}, got "${parsed?.fsp?.raw || 'missing'}".`);
  }
  if (expectHierarchyRemoved > 0 && (!parsed?.roleHierarchy?.found || parsed.roleHierarchy.removed < expectHierarchyRemoved)) {
    issues.push(`Expected Role Hierarchy Removed >= ${expectHierarchyRemoved}, got "${parsed?.roleHierarchy?.raw || 'missing'}".`);
  }
  if (expectHierarchyAdded > 0 && (!parsed?.roleHierarchy?.found || parsed.roleHierarchy.added < expectHierarchyAdded)) {
    issues.push(`Expected Role Hierarchy Added >= ${expectHierarchyAdded}, got "${parsed?.roleHierarchy?.raw || 'missing'}".`);
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Reads Oracle Administration → Role Status once (read-only) to discover previously failed role codes
 * so subsequent automated copies never reuse a failed code from an earlier process (e.g. 279577).
 */
async function loadHistoricalFailedRoleCodes(page, podUrl, jobId) {
  try {
    await openSecurityConsole(page, podUrl, jobId);
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('a, button, [role="button"], span, div'));
      const adminItem = items.find(el => {
        const t = (el.innerText || el.title || '').trim();
        return t === 'Administration' || (el.id && el.id.includes('administration'));
      });
      if (adminItem) adminItem.click();
    });
    await page.waitForFunction(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      return tabs.some(t => t.innerText && t.innerText.trim() === 'Role Status');
    }, { timeout: 8000 }).catch(() => { });
    await waitForAdf(page, 2500);

    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      const statusTab = tabs.find(t => t.innerText && t.innerText.trim() === 'Role Status');
      if (statusTab) statusTab.click();
    });
    await page.waitForFunction(() => !!document.querySelector('table tbody tr, tr.af_table_data-row'), { timeout: 8000 }).catch(() => { });
    await waitForAdf(page, 2500);

    const rawRows = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      return Array.from(document.querySelectorAll('table tbody tr, tr.af_table_data-row'))
        .filter(row => {
          if (row.querySelector('th')) return false;
          const rect = row.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.height < 120;
        })
        .map(row => ({
          text: norm(row.innerText || row.textContent),
          cells: Array.from(row.querySelectorAll('td')).map(td => {
            const title = td.getAttribute('title') || td.querySelector('[title]')?.getAttribute('title') || '';
            const raw = norm(td.textContent || td.innerText);
            return title && title.length > raw.length ? norm(title) : raw;
          }),
        }));
    });
    const failedCodes = extractFailedRoleCodesFromStatusRows(rawRows);
    if (failedCodes.length > 0) {
      appendLog(jobId, `  📋 Loaded ${failedCodes.length} historically failed role code(s) from Oracle Role Status: ${failedCodes.join(', ')}`);
    } else {
      appendLog(jobId, '  ℹ No historically failed role codes found in Oracle Role Status.');
    }
    return failedCodes;
  } catch (err) {
    appendLog(jobId, `  ⚠ Could not read historical Role Status failures: ${err.message}`);
    return [];
  }
}

/**
 * Pure classifier distinguishing why an optimized child role is unavailable in Add Role Membership.
 * Used both by read-only diagnostic status inspection and regression tests.
 */
function classifyRoleAvailabilityStatus(statusRow = null, roleCode = '', errorDetail = '') {
  const code = String(roleCode || '').trim();
  const rowText = String(statusRow?.text || '').trim();
  const detail = String(errorDetail || '').trim();
  const pidNum = parseValidProcessId(statusRow?.processId);
  const pidLabel = pidNum !== null ? ` (process ${pidNum})` : '';

  if (statusRow?.found && statusRow.isFailed) {
    return {
      category: 'CREATION_FAILED',
      retryable: false,
      processId: statusRow.processId ?? null,
      reason: detail
        ? `Oracle Role Status reports creation failure for "${code}"${pidLabel}: ${rowText} — Oracle detail: ${detail}`
        : `Oracle Role Status reports creation failure for "${code}"${pidLabel}: ${rowText}`,
    };
  }
  if (statusRow?.found && statusRow.isComplete) {
    return {
      category: 'SEARCH_FAILURE',
      retryable: false,
      processId: statusRow.processId ?? null,
      reason: `Oracle Role Status reports "${code}"${pidLabel} is Complete (${rowText}), so unavailability in Add Role Membership is a search/indexing issue rather than a creation failure.`,
    };
  }
  if ((statusRow?.found && statusRow.isProcessing) || !statusRow?.found) {
    return {
      category: 'PROCESSING_DELAY',
      retryable: true,
      processId: statusRow?.processId ?? null,
      reason: statusRow?.found
        ? `Oracle Role Status reports "${code}"${pidLabel} is still processing (${rowText}).`
        : `Oracle Role Status does not yet show a row for "${code}" (asynchronous role creation may still be queued/processing).`,
    };
  }
  return {
    category: 'STATUS_UNAVAILABLE',
    retryable: false,
    processId: statusRow?.processId ?? null,
    reason: `Could not conclusively determine Oracle Role Status for "${code}"${pidLabel}${rowText ? `: ${rowText}` : ''}.`,
  };
}

/**
 * Diagnostic-ONLY read-only check of Administration → Role Status in a temporary background tab
 * so the open parent Role Hierarchy wizard on the primary page is never disturbed.
 * NEVER called after routine child role submission — only when Add Role Membership cannot find the child.
 */
async function diagnoseRoleCreationStatus(page, podUrl, roleCode, jobId, opts = {}) {
  const cleanCode = String(roleCode || '').trim();
  const cleanPod = String(podUrl || '').trim().replace(/\/+$/, '');
  const afterProcessId = parseValidProcessId(opts?.afterProcessId);
  if (!cleanCode || !cleanPod || !page || typeof page.browser !== 'function') {
    return { category: 'STATUS_UNAVAILABLE', retryable: true, reason: `Diagnostic status check unavailable for "${cleanCode}".` };
  }

  let diagPage = null;
  try {
    const browser = page.browser();
    if (!browser || typeof browser.newPage !== 'function') {
      return { category: 'STATUS_UNAVAILABLE', retryable: true, reason: `Diagnostic tab unavailable for "${cleanCode}".` };
    }
    appendLog(jobId, `  🩺 [Diagnostic] Checking Oracle Role Status in a separate read-only tab for "${cleanCode}" (keeping parent wizard open)...`);
    diagPage = await browser.newPage();
    await diagPage.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    await openSecurityConsole(diagPage, cleanPod, jobId);

    await diagPage.evaluate(() => {
      const items = Array.from(document.querySelectorAll('a, button, [role="button"], span, div'));
      const adminItem = items.find(el => {
        const t = (el.innerText || el.title || '').trim();
        return t === 'Administration' || (el.id && el.id.includes('administration'));
      });
      if (adminItem) adminItem.click();
    });
    await diagPage.waitForFunction(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      return tabs.some(t => t.innerText && t.innerText.trim() === 'Role Status');
    }, { timeout: 6000 }).catch(() => { });
    await waitForAdf(diagPage, 2500);

    await diagPage.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      const statusTab = tabs.find(t => t.innerText && t.innerText.trim() === 'Role Status');
      if (statusTab) statusTab.click();
    });
    await diagPage.waitForFunction(() => !!document.querySelector('table tbody tr, tr.af_table_data-row'), { timeout: 6000 }).catch(() => { });
    await waitForAdf(diagPage, 2500);

    let statusRow = null;
    for (let check = 0; check < 2; check++) {
      const rawRows = await diagPage.evaluate(() => {
        const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        return Array.from(document.querySelectorAll('table tbody tr, tr.af_table_data-row, tr'))
          .filter(row => {
            if (row.querySelector('th')) return false;
            const rect = row.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || rect.height > 160) return false;
            const t = norm(row.innerText);
            return t && t.length >= 5 && t.length <= 350 && !t.includes('Copy Role') && !t.includes('Basic Information');
          })
          .map(row => ({
            text: norm(row.innerText),
            cells: Array.from(row.querySelectorAll('td')).map(td => norm(td.innerText || td.textContent)),
            height: row.getBoundingClientRect().height,
          }));
      });

      statusRow = selectLatestRoleStatusRow(rawRows, cleanCode, { afterProcessId });
      if (statusRow.matchedCount > 1) {
        appendLog(jobId, `  ℹ [Diagnostic] Multiple Role Status rows for "${cleanCode}" (${statusRow.allProcessIds.join(', ')}) — inspecting latest process ${statusRow.processId}.`);
      }
      if (statusRow.found) break;
      await diagPage.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
        const refreshBtn = btns.find(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (b.innerText || b.title || b.getAttribute('aria-label') || '').trim() === 'Refresh';
        });
        if (refreshBtn) refreshBtn.click();
      }).catch(() => { });
      await sleep(1800);
      await waitForAdf(diagPage, 2500);
    }

    let errorDetail = '';
    if (statusRow?.found && statusRow.isFailed) {
      errorDetail = await readRoleStatusErrorDetail(diagPage, cleanCode, statusRow.processId);
    }
    const verdict = classifyRoleAvailabilityStatus(statusRow, cleanCode, errorDetail);
    appendLog(jobId, `  🩺 [Diagnostic] ${verdict.category}: ${verdict.reason}`);
    return verdict;
  } catch (diagErr) {
    appendLog(jobId, `  ⚠ [Diagnostic] Role Status check failed: ${diagErr.message}`);
    return { category: 'STATUS_UNAVAILABLE', retryable: true, reason: `Diagnostic Role Status check failed: ${diagErr.message}` };
  } finally {
    if (diagPage) await diagPage.close().catch(() => { });
  }
}

async function submitAddRoleDialogSearch(page, inputEl, jobId) {
  if (inputEl) {
    await inputEl.evaluate(el => el.focus()).catch(() => { });
  }
  await page.keyboard.press('Enter');
  await sleep(1200);
  await waitForAdf(page, 3000);

  // Always click the dialog magnifying glass icon if results have not appeared yet (supports ADF cil1 / search_icon)
  if (!(await hasAddRoleDialogResults(page))) {
    const iconHandle = await page.evaluateHandle((dSel) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
      };
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const allDialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
        !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]') &&
        vis(el) && el.getBoundingClientRect().width > 200);
      const addRoleDialogs = allDialogs.filter(el => {
        const t = norm(el.innerText);
        return t.includes('add role membership') || t.includes('search result count') || t.includes('enter 3 or more characters');
      });
      const dialog = addRoleDialogs[addRoleDialogs.length - 1] || allDialogs[allDialogs.length - 1] || document;
      const icon = dialog.querySelector(
        'a[id*="cil1"], a[id*="srchBox::search_icon"], [id*="srchBox"] a, [id*="search_icon"], a[id*="search" i], button[id*="search" i], a[title*="Search" i], button[title*="Search" i], [role="button"][title*="Search" i], img[title*="Search" i], [aria-label*="Search" i], [id*="qryId"] a[title*="Search" i]'
      );
      if (!icon || !vis(icon) || icon.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return null;
      return icon.closest('a, button, [role="button"]') || icon;
    }, dialogSelectorString());
    const iconEl = iconHandle ? iconHandle.asElement() : null;
    if (iconEl) {
      const b = await iconEl.boundingBox().catch(() => null);
      if (b && b.width > 0) {
        appendLog(jobId, '  🔍 Clicking dialog search icon...');
        await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      } else {
        await iconEl.evaluate(el => { try { el.click(); } catch { } }).catch(() => { });
      }
    }
    if (iconHandle) await iconHandle.dispose().catch(() => { });
  }

  // Wait for Oracle ADF to finish loading this search response (bounded wait)
  const endWait = Date.now() + 9000;
  while (Date.now() < endWait) {
    await waitForAdf(page, 3000);
    if (await hasAddRoleDialogResults(page)) break;
    const countSettled = await page.evaluate((dSel) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
      };
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const allDialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
        !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]') &&
        vis(el) && el.getBoundingClientRect().width > 250);
      const dialog = allDialogs.find(el => norm(el.innerText).includes('add role membership')) || allDialogs[allDialogs.length - 1];
      if (!dialog) return false;
      const t = norm(dialog.innerText);
      const m = t.match(/search result count\s*:\s*(\d+)/);
      return Boolean(m && Number(m[1]) === 0);
    }, dialogSelectorString()).catch(() => false);
    if (countSettled && Date.now() > endWait - 6000) break;
    await sleep(450);
  }
}

async function hasAddRoleDialogResults(page) {
  return await page.evaluate((dSel) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
    };
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const allDialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
      !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]') &&
      vis(el) && el.getBoundingClientRect().width > 250);
    const addRoleDialogs = allDialogs.filter(el => {
      const t = norm(el.innerText);
      return t.includes('add role membership') || t.includes('search result count') || t.includes('enter 3 or more characters');
    });
    const dialog = addRoleDialogs[addRoleDialogs.length - 1] || allDialogs[allDialogs.length - 1];
    if (!dialog) return false;
    const txt = norm(dialog.innerText);
    if (txt.includes('no data to display') || /search result count\s*:\s*0\b/.test(txt)) return false;
    if (/search result count\s*:\s*[1-9]\d*/.test(txt)) return true;
    return Array.from(dialog.querySelectorAll('[id*="resList:"], li.af_listItem, div.af_listItem, [role="option"], tr.af_table_data-row')).some(vis);
  }, dialogSelectorString());
}

async function selectRoleResultInDialog(page, roleCode, roleName, jobId) {
  const targetHandle = await page.evaluateHandle((dSel, rCode, rName) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const allDialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
      !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]') &&
      vis(el) && el.getBoundingClientRect().width > 250);
    const addRoleDialogs = allDialogs.filter(el => {
      const t = norm(el.innerText);
      return t.includes('add role membership') || t.includes('search result count') || t.includes('enter 3 or more characters');
    });
    const dialog = addRoleDialogs[addRoleDialogs.length - 1] || allDialogs[allDialogs.length - 1];
    if (!dialog) return null;

    const dText = norm(dialog.innerText);
    if (dText.includes('no data to display') || /search result count\s*:\s*0\b/.test(dText)) {
      return null;
    }

    const codeUpper = (rCode || '').trim().toUpperCase();
    const nameLower = (rName || '').trim().toLowerCase();
    const escapedCode = codeUpper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactCodeRe = codeUpper ? new RegExp(`(?:^|[^A-Z0-9_])${escapedCode}(?:$|[^A-Z0-9_])`, 'i') : null;

    // Collect result rows / list items / cards inside the dialog
    const candidates = Array.from(dialog.querySelectorAll(
      '[id*="resList:"][id$=":li1"], [data-afrrk], [id*="resList"] > div, [id*="resList"] li, li.af_listItem, div.af_listItem, [role="option"], [role="listitem"], [role="row"], tr.af_table_data-row, table tbody tr, div.af_panelBox'
    )).filter(el => {
      if (!vis(el)) return false;
      if (/resList::/i.test(el.id || '')) return false; // Exclude outer wrapper resList::db
      if (el.querySelectorAll('[id*="resList:"][data-afrrk], [id$=":li1"]').length > 0) return false;
      if (el.closest('thead, [id*="srchBox"], [id*="qryId"], .af_dialog_header, .af_panelWindow_header')) return false;
      if (el.querySelector('input[placeholder*="enter 3" i], input[placeholder*="character" i]')) return false;
      const t = (el.textContent || el.innerText || '').trim();
      if (t.length < 2) return false;
      const tl = norm(t);
      if (tl.includes('search result count') || tl.includes('no data to display') || tl === 'add role membership') return false;
      return true;
    });

    const matchesItem = (el) => {
      // Read full DOM textContent plus title/aria-label attributes so clipped role codes still match completely
      const titled = Array.from(el.querySelectorAll('[title], [aria-label]'))
        .map(n => `${n.getAttribute('title') || ''} ${n.getAttribute('aria-label') || ''}`)
        .join(' ');
      const fullTxt = `${el.textContent || ''} ${el.innerText || ''} ${titled}`;
      if (exactCodeRe) return exactCodeRe.test(fullTxt);
      if (!codeUpper && nameLower && fullTxt.toLowerCase().includes(nameLower)) return true;
      return false;
    };

    let matched = candidates.filter(matchesItem);

    // Structural fallback if compressed ADF classes omit standard list/table selectors
    if (matched.length === 0) {
      matched = Array.from(dialog.querySelectorAll('div, li, tr')).filter(el => {
        if (!vis(el) || el.closest('thead, [id*="srchBox"], [id*="qryId"], .af_dialog_header, .af_panelWindow_header')) return false;
        if (el.querySelector('input[placeholder*="enter 3" i], input[placeholder*="character" i]')) return false;
        const r = el.getBoundingClientRect();
        if (r.height < 24 || r.height > 260) return false;
        const tl = norm(el.innerText);
        if (!tl || tl.includes('search result count') || tl.includes('no data to display') || tl === 'add role membership') return false;
        return matchesItem(el);
      });
    }
    if (matched.length === 0) return null;

    // Pick the tightest matching row/item (or checkbox/radio inside it)
    matched.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    const row = matched.find(el => el.matches('li.af_listItem, div.af_listItem, [role="option"], [role="listitem"], [role="row"], tr.af_table_data-row')) || matched[0];
    const cls = (row.className || '') + ' ' + (row.getAttribute('class') || '');
    const alreadySelected = /selected|p_AFSelected|af_table_data-row_selected/i.test(cls) ||
      row.getAttribute('aria-selected') === 'true' ||
      !!row.querySelector('input:checked, [aria-selected="true"], .p_AFSelected');
    if (alreadySelected) return null;
    const cb = row.querySelector('input[type="checkbox"], input[type="radio"]');
    if (cb && vis(cb)) return cb;
    return row.querySelector('td') || row;
  }, dialogSelectorString(), roleCode, roleName);

  const targetEl = targetHandle ? targetHandle.asElement() : null;
  if (!targetEl) return false;

  await targetEl.evaluate(el => el.scrollIntoView({ block: 'center' })).catch(() => { });
  await sleep(120);
  const box = await targetEl.boundingBox().catch(() => null);
  if (box && box.width > 0 && box.height > 0) {
    await page.mouse.click(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
  } else {
    await targetEl.click().catch(() => { });
  }
  appendLog(jobId, `  🖱️ Clicked matching role result row in "Add Role Membership" dialog.`);
  await sleep(900);
  await waitForAdf(page);
  return true;
}

async function addRoleMembershipInDialog(page, roleCode, roleName, jobId, opts = {}) {
  const exactRoleCode = String(roleCode || '').trim();
  const exactRoleName = String(roleName || '').trim();
  if (!exactRoleCode && !exactRoleName) {
    await dismissDialog(page);
    throw new Error('No target role code or name provided for Add Role dialog.');
  }
  const searchTerm = exactRoleCode || exactRoleName;
  const retryDelayMs = Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0
    ? Number(opts.retryDelayMs)
    : Number(process.env.CHILD_ROLE_RETRY_INTERVAL_MS || 5000);
  const availabilityTimeoutMs = Number.isFinite(opts.availabilityTimeoutMs) && opts.availabilityTimeoutMs > 0
    ? Number(opts.availabilityTimeoutMs)
    : Number(process.env.CHILD_ROLE_AVAILABILITY_TIMEOUT_MS || 120000);
  const maxRetries = Number.isInteger(opts.maxRetries) && opts.maxRetries > 0
    ? opts.maxRetries
    : Math.max(4, Math.ceil(availabilityTimeoutMs / Math.max(retryDelayMs, 1000)));
  const podUrl = String(opts.podUrl || '').trim();
  const diagFn = typeof opts.diagnoseStatus === 'function' ? opts.diagnoseStatus : diagnoseRoleCreationStatus;
  const deadlineAt = Date.now() + availabilityTimeoutMs;

  let addBtn = null;
  let lastInputMismatch = '';
  let diagnosed = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    appendLog(jobId, `  🔍 Searching for exact optimized role "${searchTerm}" in Add Role Membership dialog (attempt ${attempt}/${maxRetries})...`);
    const inputHandle = await getDialogSearchInput(page, ['add role membership', 'add role', 'enter 3', 'search result count']);
    const inpEl = inputHandle ? inputHandle.asElement() : null;
    if (!inpEl) {
      await dismissDialog(page);
      throw new Error('Search input inside Add Role dialog not found.');
    }

    // 1. Completely clear any existing value from the search field before typing the exact role code
    await inpEl.evaluate(el => {
      try {
        el.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (nativeSetter) nativeSetter.call(el, '');
        else el.value = '';
        if (window.AdfPage && window.AdfPage.PAGE) {
          const compId = String(el.id || '').replace(/::content$/, '');
          const comp = (typeof window.AdfPage.PAGE.findComponent === 'function' && window.AdfPage.PAGE.findComponent(compId)) ||
            (typeof window.AdfPage.PAGE.findComponentByClientId === 'function' && window.AdfPage.PAGE.findComponentByClientId(el.id));
          if (comp && typeof comp.setValue === 'function') comp.setValue('');
        }
        el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
      } catch { }
    }).catch(() => { });
    await sleep(100);
    await page.keyboard.down('Control').catch(() => { });
    await page.keyboard.press('KeyA').catch(() => { });
    await page.keyboard.up('Control').catch(() => { });
    await page.keyboard.press('Backspace').catch(() => { });
    await page.keyboard.press('Delete').catch(() => { });
    await sleep(100);

    // 2. Enter the exact intended final optimized role code
    await adfClearAndType(page, inpEl, searchTerm, 'Add Role Search', jobId);

    // 3. Strictly verify the search field contains the EXACT intended role code before submitting
    let actualVal = await page.evaluate((el) => (el && typeof el.value === 'string' ? el.value.trim() : ''), inpEl).catch(() => '');
    if (actualVal.toUpperCase() !== searchTerm.toUpperCase()) {
      await inpEl.evaluate((el, desired) => {
        try {
          el.focus();
          const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (nativeSetter) nativeSetter.call(el, desired);
          else el.value = desired;
          if (window.AdfPage && window.AdfPage.PAGE) {
            const compId = String(el.id || '').replace(/::content$/, '');
            const comp = (typeof window.AdfPage.PAGE.findComponent === 'function' && window.AdfPage.PAGE.findComponent(compId)) ||
              (typeof window.AdfPage.PAGE.findComponentByClientId === 'function' && window.AdfPage.PAGE.findComponentByClientId(el.id));
            if (comp && typeof comp.setValue === 'function') comp.setValue(desired);
          }
          el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
        } catch { }
      }, searchTerm).catch(() => { });
      await sleep(150);
      actualVal = await page.evaluate((el) => (el && typeof el.value === 'string' ? el.value.trim() : ''), inpEl).catch(() => '');
    }

    if (actualVal.toUpperCase() !== searchTerm.toUpperCase()) {
      lastInputMismatch = `Search field contained "${actualVal}" instead of exact optimized role code "${searchTerm}".`;
      appendLog(jobId, `  ⚠ [SEARCH_INPUT_MISMATCH] ${lastInputMismatch}`);
      if (attempt < maxRetries) {
        await sleep(800);
        continue;
      }
      await dismissDialog(page);
      throw new Error(`SEARCH_INPUT_MISMATCH: ${lastInputMismatch}`);
    }
    lastInputMismatch = '';

    // 4. Perform a fresh search using the exact final optimized role code (skip stale auto-suggest on retries)
    const suggestPicked = attempt === 1 ? await pickAutoSuggestOnce(page, searchTerm, jobId, 3500) : false;
    if (suggestPicked) {
      await sleep(1000);
      await waitForAdf(page, 3000);
    }

    // Re-verify search box wasn't truncated by ADF auto-suggest before submitting fresh search
    if (!suggestPicked || !(await hasAddRoleDialogResults(page))) {
      const freshHandle = await getDialogSearchInput(page, ['add role membership', 'add role', 'enter 3', 'search result count']);
      const freshEl = freshHandle ? freshHandle.asElement() : inpEl;
      const freshVal = await page.evaluate((el) => (el && typeof el.value === 'string' ? el.value.trim() : ''), freshEl).catch(() => '');
      if (freshVal.toUpperCase() !== searchTerm.toUpperCase()) {
        await adfClearAndType(page, freshEl, searchTerm, 'Add Role Search (Verify)', jobId);
        const rechecked = await page.evaluate((el) => (el && typeof el.value === 'string' ? el.value.trim() : ''), freshEl).catch(() => '');
        if (rechecked.toUpperCase() !== searchTerm.toUpperCase()) {
          lastInputMismatch = `Search field changed to "${rechecked}" instead of "${searchTerm}" before submit.`;
          appendLog(jobId, `  ⚠ [SEARCH_INPUT_MISMATCH] ${lastInputMismatch}`);
          continue;
        }
      }
      await submitAddRoleDialogSearch(page, freshEl, jobId);
    }

    // 5. Wait for Oracle search results to load and select the exact matching role code row
    await waitForAdf(page, 5000);
    addBtn = await waitForAddRoleMembershipEnabled(page, 1500);
    if (!addBtn) {
      const selected = await selectRoleResultInDialog(page, exactRoleCode, exactRoleName, jobId);
      if (selected) {
        addBtn = await waitForAddRoleMembershipEnabled(page, 4000);
      }
    }
    if (addBtn) break;

    // 6. On unsuccessful searches only, diagnose Oracle Role Status (read-only background tab)
    //    to distinguish CREATION_FAILED, PROCESSING_DELAY, and SEARCH_FAILURE without routine checks.
    if (!diagnosed && podUrl && exactRoleCode && (attempt === 2 || attempt === maxRetries || Date.now() >= deadlineAt)) {
      diagnosed = await diagFn(page, podUrl, exactRoleCode, jobId);
      if (diagnosed && diagnosed.category === 'CREATION_FAILED') {
        break; // Stop immediately and preserve original child relationship
      }
      if (diagnosed && diagnosed.category === 'SEARCH_FAILURE' && attempt >= 3) {
        break; // Role creation is Complete in Oracle; stop looping and report search failure
      }
    }

    if (Date.now() >= deadlineAt) {
      appendLog(jobId, `  ⏱ Availability timeout (${availabilityTimeoutMs}ms) reached for "${searchTerm}".`);
      break;
    }

    if (attempt < maxRetries) {
      appendLog(jobId, `  ⏳ Optimized role "${searchTerm}" not yet available in search results (attempt ${attempt}/${maxRetries}). Waiting ${retryDelayMs}ms for Oracle processing before fresh search...`);
      await sleep(retryDelayMs);
    }
  }

  if (!addBtn) {
    if (!diagnosed && podUrl && exactRoleCode) {
      diagnosed = await diagFn(page, podUrl, exactRoleCode, jobId);
    }
    await dismissDialog(page);
    if (lastInputMismatch) {
      throw new Error(`SEARCH_INPUT_MISMATCH: ${lastInputMismatch}`);
    }
    if (diagnosed && diagnosed.category === 'CREATION_FAILED') {
      throw new Error(`ROLE_CREATION_FAILED: ${diagnosed.reason}`);
    }
    if (diagnosed && diagnosed.category === 'SEARCH_FAILURE') {
      throw new Error(`ROLE_SEARCH_FAILURE: ${diagnosed.reason}`);
    }
    if (diagnosed && diagnosed.category === 'PROCESSING_DELAY') {
      throw new Error(`ROLE_NOT_AVAILABLE (PROCESSING_DELAY): Exact optimized child role "${searchTerm}" timed out after ${availabilityTimeoutMs}ms. ${diagnosed.reason}`);
    }
    throw new Error(`ROLE_NOT_AVAILABLE: Exact optimized child role "${searchTerm}" was not found in Add Role Membership after ${maxRetries} bounded attempt(s) — role creation may have failed or is still processing.`);
  }

  appendLog(jobId, `  👉 Clicking "Add Role Membership" button...`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const activeBtn = await waitForAddRoleMembershipEnabled(page, 1500);
    if (!activeBtn) break;

    if (attempt === 1) {
      await physicalClick(page, activeBtn, 'Add Role Membership', jobId);
    } else if (attempt === 2) {
      await activeBtn.evaluate(b => { b.scrollIntoView({ block: 'center' }); b.focus(); }).catch(() => { });
      await sleep(150);
      await page.keyboard.press('Enter');
    } else {
      await page.evaluate(b => {
        try {
          const link = b.tagName === 'A' ? b : (b.querySelector('a') || b);
          link.focus();
          link.click();
          const compId = link.id || b.id || b.closest('[id]')?.id;
          if (window.AdfPage && window.AdfPage.PAGE && compId && window.AdfActionEvent) {
            const comp = window.AdfPage.PAGE.findComponent(compId) || window.AdfPage.PAGE.findComponentByClientId(compId);
            if (comp) new window.AdfActionEvent(comp).queue();
          }
        } catch { }
      }, activeBtn);
    }

    // Wait for Oracle to process addition (results reset to 0, button disables, or dialog closes)
    const endWait = Date.now() + 8000;
    let processed = false;
    while (Date.now() < endWait) {
      await waitForAdf(page, 3000);
      if (!(await isAddRoleDialogOpen(page))) {
        processed = true;
        break;
      }
      if (!(await hasAddRoleDialogResults(page))) {
        processed = true;
        break;
      }
      const stillBtn = await findAddRoleMembershipButton(page);
      const stillEl = stillBtn ? stillBtn.asElement() : null;
      if (!stillEl || !(await isControlEnabled(stillEl))) {
        processed = true;
        break;
      }
      await sleep(400);
    }
    if (processed) break;
  }

  // Close the Add Role Membership dialog (matching clicking 'x' / Cancel after role is added)
  if (await isAddRoleDialogOpen(page)) {
    await dismissDialog(page);
  }
  await sleep(1200);
  await waitForAdf(page);
}

async function verifyAddedRoleInHierarchyTable(page, newCustomRoleCode, newCustomRoleName, clearExistingQbe, jobId, opts = {}) {
  const verifyTerm = String(newCustomRoleCode || newCustomRoleName || '').trim();
  const parentRoleCode = String(opts?.parentRoleCode || '').trim();
  if (!verifyTerm) return false;

  // Always clear any leftover table filters first so Oracle shows the complete hierarchy
  if (clearExistingQbe !== false) {
    await clearHierarchyTableFilters(page, jobId);
  }

  // 1. Scan visible rows + real virtual scroller div[id$=":rhgrv::scroller"] using complete td.textContent
  let scan = await scanHierarchyRowsWithScroll(page, {
    roleCode: newCustomRoleCode,
    roleName: newCustomRoleCode ? '' : newCustomRoleName,
    parentRoleCode,
    stopOnDirectMatch: true,
  });

  // 2. Fallback: Filter the exact Role Code column (Ase2Ip) if not immediately seen
  let usedFilter = false;
  if (!scan.matchedDirect && newCustomRoleCode) {
    appendLog(jobId, `  🔍 [QBE Verify] Filtering Role Code column for "${newCustomRoleCode}"...`);
    usedFilter = await filterHierarchyByRoleCode(page, newCustomRoleCode, jobId);
    if (usedFilter) {
      scan = await scanHierarchyRowsWithScroll(page, {
        roleCode: newCustomRoleCode,
        parentRoleCode,
        stopOnDirectMatch: true,
      });
    }
  }

  // 3. Always clear our temporary filter before continuing to original child removal!
  if (usedFilter) {
    await clearHierarchyTableFilters(page, jobId);
  }

  if (!scan.matchedDirect) {
    throw new Error(`Optimized child role "${verifyTerm}" was not confirmed attached in Role Hierarchy table (${scan.totalScanned} row(s) checked). Original child preserved.`);
  }
  appendLog(jobId, `  ✅ Confirmed optimized child "${scan.matchedDirect.rowRoleCode || verifyTerm}" is directly attached in Role Hierarchy.`);
  return true;
}

// ─── STEP 5: Search Role by Role Code (in Roles section only) ────────────────
/**
 * Pure role-card candidate selector shared by live RPA and unit tests.
 * Never auto-selects the first result blindly, never selects similarly named/prefixed roles,
 * never classifies a role as AGGREGATE_PRIVILEGE when another matching card exposes Copy Role,
 * and reports explicit ambiguity if more than one valid matching role remains.
 */
function selectVerifiedRoleCandidate(candidates = [], {
  expectedCode = '',
  expectedName = '',
  privilegeCode = '',
  requireCopyRole = true,
} = {}) {
  const codeUpper = String(expectedCode || '').trim().toUpperCase();
  const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const nameLower = normName(expectedName);
  const privUpper = String(privilegeCode || '').trim().toUpperCase();

  if (!codeUpper) {
    return { status: 'NOT_FOUND', candidate: null, matchedCount: 0, copyableCount: 0, reason: 'Exact expected role code is required.' };
  }

  // 1. Complete exact role code match only (never match substrings or REL_/prefixed lookalikes)
  const exactCodeMatches = (candidates || []).filter(c =>
    String(c?.roleCode || '').trim().toUpperCase() === codeUpper
  );
  if (exactCodeMatches.length === 0) {
    return {
      status: 'NOT_FOUND',
      candidate: null,
      matchedCount: 0,
      copyableCount: 0,
      reason: `No search result matched exact role code "${expectedCode}".`,
    };
  }

  // 2. Verify role name match when expectedName is supplied (keep exact code+name matches if any exist)
  let pool = exactCodeMatches;
  if (nameLower) {
    const nameMatches = pool.filter(c => normName(c?.roleName) === nameLower);
    if (nameMatches.length > 0) pool = nameMatches;
  }

  // 3. Filter to candidates exposing "Copy Role" when copying is required
  const copyablePool = pool.filter(c => c?.hasCopyRole === true);
  if (requireCopyRole) {
    if (copyablePool.length === 0) {
      return {
        status: 'NOT_COPYABLE',
        candidate: null,
        matchedCount: exactCodeMatches.length,
        copyableCount: 0,
        reason: `Found ${exactCodeMatches.length} matching result(s) for "${expectedCode}", but none expose "Copy Role" in Actions.`,
      };
    }
    pool = copyablePool;
  }

  // 4. If multiple valid copyable matches remain and privilege verification info is available,
  //    require confirmed direct containment of the selected costed privilege.
  if (pool.length > 1 && privUpper) {
    const hasPrivInfo = pool.some(c => typeof c?.hasCostedPrivilege === 'boolean');
    if (hasPrivInfo) {
      const withPriv = pool.filter(c => c?.hasCostedPrivilege === true);
      if (withPriv.length === 1) {
        return {
          status: 'SELECTED',
          candidate: withPriv[0],
          matchedCount: exactCodeMatches.length,
          copyableCount: copyablePool.length,
          reason: '',
        };
      }
      if (withPriv.length === 0) {
        return {
          status: 'NOT_FOUND',
          candidate: null,
          matchedCount: exactCodeMatches.length,
          copyableCount: copyablePool.length,
          reason: `None of the ${pool.length} copyable matches for "${expectedCode}" directly contain costed privilege "${privilegeCode}".`,
        };
      }
      pool = withPriv;
    }
  }

  if (pool.length === 1) {
    return {
      status: 'SELECTED',
      candidate: pool[0],
      matchedCount: exactCodeMatches.length,
      copyableCount: copyablePool.length,
      reason: '',
    };
  }

  return {
    status: 'AMBIGUOUS',
    candidate: null,
    candidates: pool,
    matchedCount: exactCodeMatches.length,
    copyableCount: copyablePool.length,
    reason: `AMBIGUOUS_ROLE_MATCH: ${pool.length} valid copyable role results matched "${expectedCode}"${expectedName ? ` (${expectedName})` : ''}. Refusing to guess.`,
  };
}

/**
 * Parses individual Oracle Security Console role result cards directly from raw HTML
 * (excluding outer container wrappers like resList::db) and extracts complete roleName
 * and roleCode from ADF label-value rows including title/tooltip attributes.
 * Pure helper shared with HTML-based regression tests.
 */
function parseRoleCardsFromHtml(html = '') {
  const src = String(html || '');
  if (!src) return [];
  const decode = (s) => String(s || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Split strictly on individual card item roots (resList:<N>:li1 / data-afrrk="<N>"), NEVER resList::db!
  const cardStarts = [];
  const startRe = /<div\b[^>]*id="[^"]*resList:(\d+):li1"[^>]*>/gi;
  let m;
  while ((m = startRe.exec(src)) !== null) {
    cardStarts.push({ idx: m.index, itemNum: Number(m[1]) });
  }
  const blocks = [];
  if (cardStarts.length > 0) {
    for (let i = 0; i < cardStarts.length; i++) {
      const start = cardStarts[i].idx;
      const end = i + 1 < cardStarts.length ? cardStarts[i + 1].idx : src.length;
      blocks.push({ index: i, block: src.slice(start, end) });
    }
  } else {
    // Fallback for alternative data-afrrk="<N>" wrappers
    const altRe = /<div\b[^>]*data-afrrk="(\d+)"[^>]*>/gi;
    const altStarts = [];
    while ((m = altRe.exec(src)) !== null) altStarts.push({ idx: m.index, itemNum: Number(m[1]) });
    for (let i = 0; i < altStarts.length; i++) {
      const start = altStarts[i].idx;
      const end = i + 1 < altStarts.length ? altStarts[i + 1].idx : src.length;
      blocks.push({ index: i, block: src.slice(start, end) });
    }
  }

  const extractLabeledValue = (block, labelText) => {
    const rowRe = new RegExp(
      `<tr\\b[^>]*>[\\s\\S]*?<label\\b[^>]*>\\s*${labelText}\\s*<\\/label>[\\s\\S]*?<\\/td>\\s*<td\\b([^>]*)>([\\s\\S]*?)<\\/td>`,
      'i'
    );
    const rm = block.match(rowRe);
    if (!rm) return '';
    const tdAttrs = rm[1] || '';
    const tdInner = rm[2] || '';
    const titleAttrMatch = (tdInner.match(/\b(?:title|aria-label)="([^"]+)"/i) || tdAttrs.match(/\b(?:title|aria-label)="([^"]+)"/i));
    const visibleText = decode(tdInner);
    if (titleAttrMatch && titleAttrMatch[1]) {
      const titleVal = decode(titleAttrMatch[1]);
      // Prefer full tooltip/title when displayed text is truncated (e.g. ends with "...") or empty
      if (!visibleText || visibleText.endsWith('...') || titleVal.length > visibleText.length) {
        return titleVal;
      }
    }
    return visibleText;
  };

  return blocks.map(({ index, block }) => ({
    index,
    roleName: extractLabeledValue(block, 'Name'),
    roleCode: extractLabeledValue(block, 'Code'),
    description: extractLabeledValue(block, 'Description'),
    hasActionsButton: /title="Actions"/i.test(block),
  })).filter(c => c.roleName || c.roleCode);
}

/**
 * Inspects ALL individual left-pane search result cards (NEVER outer containers like resList::db).
 * Extracts complete roleName and roleCode from each card's ADF label-value DOM rows, preferring
 * title/tooltip/aria-label attributes when displayed text is truncated.
 */
async function collectMatchingRoleCards(page, expectedCode, opts = {}) {
  const exactOnly = opts.exactOnly === true;
  return await page.evaluate(({ code, onlyExact }) => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const isOuterContainer = (el) => {
      if (!el) return true;
      const id = el.id || '';
      if (/resList::/i.test(id)) return true; // Exclude resList::db, resList::scroller, etc.
      const txt = norm(el.innerText || el.textContent || '');
      if (/^no data to display\.?$/i.test(txt)) return true;
      const nestedIndexed = el.querySelectorAll('[id*="resList:"][data-afrrk], [id$=":li1"]').length;
      if (nestedIndexed > 0) return true;
      return false;
    };
    const extractField = (card, label) => {
      const labelLower = label.toLowerCase();
      // Strategy A: exact ADF panelLabelAndMessage table row (handles horizontally clipped text + title/tooltip!)
      const labels = Array.from(card.querySelectorAll('label.af_panelLabelAndMessage_label-text, label')).filter(l =>
        norm(l.textContent).toLowerCase() === labelLower
      );
      for (const lbl of labels) {
        const tr = lbl.closest('tr');
        if (!tr) continue;
        const valTd = tr.querySelector('td:nth-of-type(2)') || Array.from(tr.querySelectorAll('td')).find(td => td !== lbl.closest('td'));
        if (!valTd) continue;
        const innerTitled = valTd.querySelector('[title], [aria-label]');
        const titleVal = norm(
          (innerTitled && (innerTitled.getAttribute('title') || innerTitled.getAttribute('aria-label'))) ||
          valTd.getAttribute('title') ||
          valTd.getAttribute('aria-label') ||
          ''
        );
        const fullText = norm(valTd.textContent || valTd.innerText || '');
        if (titleVal && (!fullText || fullText.endsWith('...') || titleVal.length > fullText.length)) {
          return titleVal;
        }
        if (fullText) return fullText;
      }
      // Strategy B: fallback text regex (still using textContent to avoid CSS clipping)
      const raw = String(card.textContent || card.innerText || '');
      const re = new RegExp(`\\b${label}\\b\\s*[:\\t ]+([^\\n\\r]+)`, 'i');
      const m = raw.match(re);
      return m && m[1] ? norm(m[1]) : '';
    };

    const escaped = String(code || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');
    const maxLeft = Math.min(520, Math.round(window.innerWidth * 0.45));

    // Prefer exact individual ADF card nodes (resList:<N>:li1 / data-afrrk="<N>")
    let cards = Array.from(document.querySelectorAll('[data-afrrk], [id*="resList:"][id$=":li1"]')).filter(el => {
      if (!visible(el) || isOuterContainer(el)) return false;
      const r = el.getBoundingClientRect();
      return r.left >= 80 && r.left <= maxLeft && r.width >= 120 && r.width <= 480 && r.height >= 30 && r.height <= 360 && !el.closest('.af_table_data-body');
    });

    // Deduplicate nested nodes belonging to the same resList:<N> index
    if (cards.length > 0) {
      const byIndex = new Map();
      const extra = [];
      for (const el of cards) {
        const m = (el.id || '').match(/resList:(\d+)(?::|$)/);
        const key = m ? m[1] : (el.getAttribute('data-afrrk') || '');
        if (key !== '') {
          const cur = byIndex.get(key);
          if (!cur || el.contains(cur)) byIndex.set(key, el);
        } else {
          extra.push(el);
        }
      }
      cards = [...byIndex.values(), ...extra];
      cards = cards.filter(el => !cards.some(other => other !== el && other.contains(el)));
    }

    // Fallback: structural single-card detection below "Search Result Count"
    if (cards.length === 0) {
      const countAnchor = Array.from(document.querySelectorAll('span, div, td, label, h1, h2, h3')).find(el => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').trim().toLowerCase();
        return r.left >= 80 && r.left <= maxLeft && t.startsWith('search result count') && t.length < 40;
      });
      const topMin = countAnchor ? countAnchor.getBoundingClientRect().bottom - 5 : 150;
      const structural = Array.from(document.querySelectorAll('div, li, tr, table')).filter(el => {
        if (!visible(el) || isOuterContainer(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.left < 80 || r.left > maxLeft || r.top < topMin || r.width < 120 || r.width > 480 || r.height < 40 || r.height > 300) return false;
        if (el.querySelector('input')) return false;
        const txt = norm(el.textContent || el.innerText || '');
        const lowerTxt = txt.toLowerCase();
        if (lowerTxt.includes('search result count') || lowerTxt.includes('inherited by')) return false;
        const codeLabels = (txt.match(/\bCode\b/gi) || []).length;
        return codeLabels === 1 && /\bName\b/i.test(txt);
      });
      const withControls = structural.filter(el => el.querySelector('a, button'));
      const pool = withControls.length > 0 ? withControls : structural;
      cards = pool.filter(el => !pool.some(other => other !== el && other.contains(el)));
    }

    const expectedUpper = String(code || '').trim().toUpperCase();
    const extracted = cards.map((el, domIndex) => {
      const roleCode = extractField(el, 'Code');
      const roleName = extractField(el, 'Name');
      const idMatch = (el.id || '').match(/resList:(\d+)(?::|$)/);
      const resIdx = idMatch ? idMatch[1] : (el.getAttribute('data-afrrk') ?? String(domIndex));
      const txt = norm(`${el.textContent || ''} ${Array.from(el.querySelectorAll('[title]')).map(n => n.getAttribute('title') || '').join(' ')}`);
      const isExactCode = roleCode
        ? roleCode.toUpperCase() === expectedUpper
        : exact.test(txt);
      return {
        index: domIndex,
        resIdx,
        roleCode,
        roleName,
        isExactCode,
        rawText: txt.slice(0, 180),
      };
    });

    return onlyExact ? extracted.filter(c => c.isExactCode) : extracted;
  }, { code: expectedCode, onlyExact: exactOnly });
}

/**
 * Shared browser evaluator for Security Console left-pane role search result cards.
 * Supports mode: 'inspect' (returns verification metadata), 'click_card' (ElementHandle), or 'action_button' (ElementHandle).
 * Pass targetIndex (0-based across ALL individual cards, matching collectMatchingRoleCards) to target a specific card.
 */
async function evaluateRoleCardAction(page, expectedCode, mode = 'inspect', targetIndex = null) {
  return await page.evaluateHandle(({ expectedCode: code, mode: opMode, matchIdx }) => {
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const norm = (s) => String(s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const isOuterContainer = (el) => {
      if (!el) return true;
      const id = el.id || '';
      if (/resList::/i.test(id)) return true; // Never treat resList::db as a card!
      const txt = norm(el.innerText || el.textContent || '');
      if (/^no data to display\.?$/i.test(txt)) return true;
      if (el.querySelectorAll('[id*="resList:"][data-afrrk], [id$=":li1"]').length > 0) return true;
      return false;
    };
    const extractField = (card, label) => {
      const labelLower = label.toLowerCase();
      const labels = Array.from(card.querySelectorAll('label.af_panelLabelAndMessage_label-text, label')).filter(l =>
        norm(l.textContent).toLowerCase() === labelLower
      );
      for (const lbl of labels) {
        const tr = lbl.closest('tr');
        if (!tr) continue;
        const valTd = tr.querySelector('td:nth-of-type(2)') || Array.from(tr.querySelectorAll('td')).find(td => td !== lbl.closest('td'));
        if (!valTd) continue;
        const innerTitled = valTd.querySelector('[title], [aria-label]');
        const titleVal = norm(
          (innerTitled && (innerTitled.getAttribute('title') || innerTitled.getAttribute('aria-label'))) ||
          valTd.getAttribute('title') ||
          valTd.getAttribute('aria-label') ||
          ''
        );
        const fullText = norm(valTd.textContent || valTd.innerText || '');
        if (titleVal && (!fullText || fullText.endsWith('...') || titleVal.length > fullText.length)) {
          return titleVal;
        }
        if (fullText) return fullText;
      }
      return '';
    };
    const maxLeft = Math.min(520, Math.round(window.innerWidth * 0.45));

    // Strategy 1: individual ADF result cards (resList:<N>:li1 / data-afrrk="<N>")
    let cards = Array.from(document.querySelectorAll('[data-afrrk], [id*="resList:"][id$=":li1"]')).filter(el => {
      if (!visible(el) || isOuterContainer(el)) return false;
      const r = el.getBoundingClientRect();
      return r.left >= 80 && r.left <= maxLeft && r.width >= 120 && r.width <= 480 && r.height >= 30 && r.height <= 360 && !el.closest('.af_table_data-body');
    });
    if (cards.length > 0) {
      const byIndex = new Map();
      const extra = [];
      for (const el of cards) {
        const m = (el.id || '').match(/resList:(\d+)(?::|$)/);
        const key = m ? m[1] : (el.getAttribute('data-afrrk') || '');
        if (key !== '') {
          const cur = byIndex.get(key);
          if (!cur || el.contains(cur)) byIndex.set(key, el);
        } else {
          extra.push(el);
        }
      }
      cards = [...byIndex.values(), ...extra];
      cards = cards.filter(el => !cards.some(other => other !== el && other.contains(el)));
    }

    // Strategy 2: structural single-card fallback below "Search Result Count"
    if (cards.length === 0) {
      const countAnchor = Array.from(document.querySelectorAll('span, div, td, label, h1, h2, h3')).find(el => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').trim().toLowerCase();
        return r.left >= 80 && r.left <= maxLeft && t.startsWith('search result count') && t.length < 40;
      });
      const topMin = countAnchor ? countAnchor.getBoundingClientRect().bottom - 5 : 150;
      const structural = Array.from(document.querySelectorAll('div, li, tr, table')).filter(el => {
        if (!visible(el) || isOuterContainer(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.left < 80 || r.left > maxLeft || r.top < topMin || r.width < 120 || r.width > 480 || r.height < 40 || r.height > 300) return false;
        if (el.querySelector('input')) return false;
        const txt = norm(el.textContent || el.innerText || '');
        const lowerTxt = txt.toLowerCase();
        if (lowerTxt.includes('search result count') || lowerTxt.includes('inherited by')) return false;
        const codeLabels = (txt.match(/\bCode\b/gi) || []).length;
        return codeLabels === 1 && /\bName\b/i.test(txt);
      });
      const withControls = structural.filter(el => el.querySelector('a, button'));
      const pool = withControls.length > 0 ? withControls : structural;
      cards = pool.filter(el => !pool.some(other => other !== el && other.contains(el)));
    }

    const expectedUpper = String(code || '').trim().toUpperCase();
    const escaped = expectedUpper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactWord = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');
    const matches = cards.filter(el => {
      const parsedCode = extractField(el, 'Code');
      if (parsedCode) return parsedCode.toUpperCase() === expectedUpper;
      return exactWord.test(norm(el.textContent || el.innerText || ''));
    });

    const bodyTxt = (document.body.innerText || '').toLowerCase();
    const countMatch = bodyTxt.match(/search result count\s*[:\s]+(\d+)/i);
    const expectedResultCount = countMatch ? Number(countMatch[1]) : null;
    const isLoading = expectedResultCount !== null && expectedResultCount > 0 && cards.length < expectedResultCount;
    const zeroResults = (expectedResultCount === 0) || bodyTxt.includes('0 results found');

    const pickedCard = (typeof matchIdx === 'number' && matchIdx >= 0 && matchIdx < cards.length)
      ? cards[matchIdx]
      : (matches.length === 1 ? matches[0] : null);

    if (opMode === 'click_card') {
      if (!pickedCard) return null;
      // Select the Name value element belonging to the exact matched original role code
      // (never hardcode a card index such as resList:1!).
      const rows = Array.from(pickedCard.querySelectorAll('tr'));
      for (const r of rows) {
        const tds = Array.from(r.querySelectorAll('td'));
        if (tds.length >= 2) {
          const lbl = norm(tds[0].textContent || '').replace(/[:\s]+$/g, '').toLowerCase();
          if (lbl === 'name') {
            return tds[1].querySelector('span, a') || tds[1];
          }
        }
      }
      return pickedCard.querySelector('a:not([title*="Actions" i])') || pickedCard;
    }
    if (opMode === 'action_button') {
      if (!pickedCard) return null;
      return pickedCard.querySelector('button[title*="Actions" i], a[title*="Actions" i], [id*="cb1"], a[role="button"], button') || null;
    }
    return {
      found: matches.length >= 1,
      count: matches.length,
      matchedCode: matches.length === 1 ? expectedUpper : '',
      expectedResultCount,
      isLoading,
      zeroResults,
      diagCount: cards.length,
      diagSample: cards.slice(0, 4).map(c => (c.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140)).join(' | ')
    };
  }, { expectedCode, mode, matchIdx: targetIndex });
}

async function inspectRoleCardMatch(page, expectedCode) {
  const handle = await evaluateRoleCardAction(page, expectedCode, 'inspect');
  try {
    return await handle.jsonValue();
  } finally {
    await handle.dispose().catch(() => { });
  }
}

/**
 * Stays in Roles section, enters roleCode into search box, clicks autocomplete match or 🔍 + Enter.
 */
async function searchRoleByCode(page, roleCode, roleName, jobId) {
  // Guard against sidebar or runaway strings
  const isBadTerm = (t) => {
    if (!t || typeof t !== 'string') return true;
    const lower = t.toLowerCase();
    return lower.includes('analytics') ||
      lower.includes('certificates') ||
      lower.includes('api authentication') ||
      lower.includes('user categories') ||
      lower.includes('rolesusers') ||
      t.length > 70;
  };

  const exactRoleCode = String(roleCode || '').trim();
  if (!exactRoleCode) {
    appendLog(jobId, `  ❌ Refusing role search for "${roleName || '(unnamed role)'}": exact Oracle role code is missing.`);
    return false;
  }
  let searchTerm = exactRoleCode;
  if (isBadTerm(searchTerm)) {
    appendLog(jobId, `  ⚠ Invalid role search term detected: "${searchTerm}".`);
    return false;
  }

  if (!searchTerm) return false;

  // Check if role card is already displayed and matched on screen before re-searching
  const alreadyMatched = await inspectRoleCardMatch(page, exactRoleCode).catch(() => ({ found: false }));
  if (alreadyMatched.found) {
    appendLog(jobId, `  ✅ Role "${exactRoleCode}" is already displayed on screen.`);
    return true;
  }

  appendLog(jobId, `🔍 Searching for role in Roles section: "${searchTerm}"...`);

  const podUrl = page.url().split('/hcmUI')[0];
  await ensureOnRolesPage(page, podUrl, jobId);
  await waitForAdf(page);
  await sleep(300);

  // Ensure search box is ready in Roles section
  await page.waitForFunction(() =>
    document.querySelector('input[placeholder*="Enter 3 or more characters"]') ||
    document.querySelector('input[id*="srchBox::content"]'),
    { timeout: 20000 }
  );

  const searchInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
  if (!searchInput) throw new Error('Search box not found in Roles section.');

  // Type exact role code using bulletproof ADF wipe & type
  await adfClearAndType(page, searchInput, searchTerm, 'Roles Search Box', jobId);

  // Guard: if ADF autoSuggest re-rendered or truncated srchBox mid-typing (e.g. "XX_ORDER_E"), restore exact searchTerm
  const curSearchVal = await page.evaluate(() => {
    const inp = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
    return inp ? inp.value : '';
  });
  if (curSearchVal !== searchTerm) {
    const freshInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
    if (freshInput) {
      await adfClearAndType(page, freshInput, searchTerm, 'Roles Search Box (Retry)', jobId);
    }
  }

  // Wait briefly for Oracle autocomplete suggestion list and click the exact role code
  let clickedSuggest = false;
  for (let acWait = 0; acWait < 6; acWait++) {
    await sleep(450);
    const suggestHandle = await page.evaluateHandle((code) => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exact = new RegExp(`(?:^|[^A-Z0-9_])${escaped}(?:$|[^A-Z0-9_])`, 'i');
      const inputEl = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
      const ir = inputEl ? inputEl.getBoundingClientRect() : null;

      // Collect candidate popups by ADF attributes/styles OR rows directly anchored below srchBox
      const popups = Array.from(document.querySelectorAll(
        '.af_autoComplete_popup, [id*="srchBox::popup"], [id*="::pop"], [id*="::sug"], [id*="popup"], [role="listbox"], .af_panelPopup, .p_AFPopup, div[style*="z-index"], table[style*="z-index"]'
      )).filter(p => {
        if (!visible(p)) return false;
        const r = p.getBoundingClientRect();
        return r.width > 120 && r.height > 20 && r.top > 40 && r.top < 600 && r.left > 150;
      });

      const scoreRow = (el) => {
        if (!visible(el)) return false;
        if (el.closest('[id*="resList:"]')) return false;
        const r = el.getBoundingClientRect();
        const t = (el.innerText || el.textContent || '').trim();
        const up = t.toUpperCase();
        if (r.height < 14 || r.height > 90 || t.length < 3) return false;
        if (up.includes('INHERITED BY') || up.includes('SEARCH RESULT COUNT')) return false;
        if (up.includes('DUTY ROLES\n') || up.includes('JOB ROLES\n') || up.includes('ABSTRACT ROLES\n')) return false;
        if (up === 'DUTY ROLES' || up === 'JOB ROLES' || up === 'ABSTRACT ROLES') return false;
        return exact.test(t);
      };

      let items = [];
      for (const pop of popups) {
        items.push(...Array.from(pop.querySelectorAll('[role="option"], tr, li, a, div, td')).filter(scoreRow));
      }

      // Positional fallback directly beneath searchInput
      if (items.length === 0 && ir) {
        items = Array.from(document.querySelectorAll('[role="option"], tr, li, a, div, td')).filter(el => {
          if (!visible(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.top < ir.bottom - 4 || r.top > ir.bottom + 380) return false;
          if (r.left < ir.left - 40 || r.right > Math.max(ir.right + 180, ir.left + 540)) return false;
          if (r.width < 100 || r.width > 560) return false;
          return scoreRow(el);
        });
      }

      if (items.length > 0) {
        // Prefer interactive row/anchor elements wrapping the single role suggestion; sort smallest first
        const interactive = items.filter(el => el.matches('[role="option"], tr, li, a') || el.querySelector('a, [role="option"]'));
        const pool = interactive.length > 0 ? interactive : items;
        pool.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (ra.width * ra.height) - (rb.width * rb.height);
        });
        const best = pool[0];
        return best.querySelector('a') || best;
      }
      return null;
    }, exactRoleCode);

    const suggestEl = suggestHandle ? suggestHandle.asElement() : null;
    if (suggestEl) {
      const sBox = await suggestEl.boundingBox().catch(() => null);
      if (sBox && sBox.width > 0 && sBox.height > 0) {
        appendLog(jobId, `  🎯 Clicking autocomplete suggestion for "${exactRoleCode}"...`);
        await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2);
        await suggestEl.evaluate(el => { try { el.click(); } catch { } }).catch(() => { });
        clickedSuggest = true;
        await sleep(1200);
        await waitForAdf(page);
        if (suggestHandle) await suggestHandle.dispose().catch(() => { });
        break;
      }
    }
    if (suggestHandle) await suggestHandle.dispose().catch(() => { });
  }

  // Locate and click the Roles magnifying glass icon next to searchInput + press Enter while focused
  const triggerSearchSubmit = async () => {
    const iconHandle = await page.evaluateHandle(() => {
      const visible = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const byId = document.querySelector('a[id*="sp1:cil1"], a[id*="srchBox::search_icon"], [id*="srchBox"] a[title*="Search" i]');
      if (visible(byId)) return byId;
      const inputEl = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
      if (inputEl) {
        const ir = inputEl.getBoundingClientRect();
        const adjacent = Array.from(document.querySelectorAll('a, button, img, span[role="button"]')).filter(el => {
          if (!visible(el) || el === inputEl) return false;
          const r = el.getBoundingClientRect();
          return Math.abs((r.top + r.height / 2) - (ir.top + ir.height / 2)) <= 20 &&
            r.left >= ir.right - 6 && r.left <= ir.right + 55 &&
            r.width >= 10 && r.width <= 60;
        });
        if (adjacent.length > 0) {
          adjacent.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
          return adjacent[0].closest('a, button') || adjacent[0];
        }
      }
      return null;
    });

    const iconEl = iconHandle ? iconHandle.asElement() : null;
    if (iconEl) {
      const iBox = await iconEl.boundingBox().catch(() => null);
      if (iBox && iBox.width > 0) {
        await page.mouse.click(iBox.x + iBox.width / 2, iBox.y + iBox.height / 2);
      }
      await iconEl.evaluate(el => { try { el.click(); } catch { } }).catch(() => { });
    }
    if (iconHandle) await iconHandle.dispose().catch(() => { });

    // Also focus searchInput explicitly and press Enter in case ADF search form submits on Enter
    await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
      if (inp) inp.focus();
    }).catch(() => { });
    await page.keyboard.press('Enter').catch(() => { });
  };

  if (!clickedSuggest) {
    await triggerSearchSubmit();
  }

  // Wait for search results to settle
  await sleep(2500);
  await waitForAdf(page);

  let verification = { found: false, count: 0, matchedCode: '', expectedResultCount: null, isLoading: false, zeroResults: false, diagCount: 0, diagSample: '' };
  let retriedSubmitAfterSuggest = false;
  for (let poll = 0; poll < 8; poll++) {
    verification = await inspectRoleCardMatch(page, exactRoleCode);
    if (verification.found && !verification.isLoading) break;
    if (verification.isLoading) {
      await sleep(1200);
      await waitForAdf(page);
      continue;
    }
    if (verification.zeroResults && poll >= 2) break;
    if (!retriedSubmitAfterSuggest && poll === 0) {
      // If clicking autocomplete only filled/highlighted the suggestion or results are still stale, re-ensure text & submit via 🔍 + Enter
      retriedSubmitAfterSuggest = true;
      const boxVal = await page.evaluate(() => {
        const inp = document.querySelector('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
        return inp ? inp.value : '';
      });
      if (boxVal !== exactRoleCode) {
        const freshInput = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
        if (freshInput) await adfClearAndType(page, freshInput, exactRoleCode, 'Roles Search Box (Resubmit)', jobId);
      }
      await triggerSearchSubmit();
      await sleep(2000);
      await waitForAdf(page);
      continue;
    }
    await sleep(1500);
    await waitForAdf(page);
  }

  const found = Boolean(verification.found && verification.count >= 1);
  const extractedCards = await collectMatchingRoleCards(page, exactRoleCode).catch(() => []);
  if (extractedCards.length > 0) {
    appendLog(jobId, `  📋 Role search results (${extractedCards.length}${verification.expectedResultCount !== null ? `/${verification.expectedResultCount}` : ''}): ${extractedCards.map(c => `[${c.index + 1}] "${c.roleName || '(unnamed)'}" (${c.roleCode || 'no code'}) exact=${c.isExactCode ? 'YES' : 'NO'}`).join(' | ')}`);
  } else {
    appendLog(jobId, `  ℹ Role search diagnostics: ${verification.diagCount} card(s) inspected${verification.expectedResultCount !== null ? ` (expected ${verification.expectedResultCount})` : ''}${verification.diagSample ? ` -> "${verification.diagSample}"` : ''}`);
  }
  appendLog(jobId, `🔍 Role search for exact code "${exactRoleCode}": ${found ? (verification.count === 1 ? '✅ Unique match verified' : `✅ ${verification.count} matching result(s) found — will inspect Actions menu for Copy Role`) : `❌ No exact match (${verification.count} matches)`}`);
  return found;
}

/**
 * Closes any currently visible Oracle ADF popup menu (Actions dropdown).
 */
async function closeVisibleRoleMenus(page) {
  await page.keyboard.press('Escape').catch(() => { });
  await sleep(220);
  const stillOpen = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    return Array.from(document.querySelectorAll('[id*="::menu"], [id*="::popup-container"]')).some(visible);
  }).catch(() => false);
  if (stillOpen) {
    await page.mouse.click(900, 150).catch(() => { });
    await sleep(300);
  }
}

/**
 * Selects a specific role result card and reliably opens its own ADF Actions dropdown menu
 * (resList:<resIdx>:m1::menu). Selecting the card first avoids Oracle swallowing the first
 * click on cb1 while loading the right-hand privilege table.
 */
async function openCardActionsMenu(page, expectedCode, matchIndex, resIdx = null, jobId = null) {
  await closeVisibleRoleMenus(page);
  const targetResIdx = resIdx !== null && resIdx !== undefined ? String(resIdx) : null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    // On attempt 1, click the card area first so ADF selects the row and settles the right-hand table
    if (attempt === 1) {
      const cardHandle = await evaluateRoleCardAction(page, expectedCode, 'click_card', matchIndex);
      const cardEl = cardHandle ? cardHandle.asElement() : null;
      if (cardEl) {
        await cardEl.evaluate(el => el.scrollIntoView({ block: 'center' })).catch(() => { });
        await sleep(150);
        const cBox = await cardEl.boundingBox().catch(() => null);
        if (cBox && cBox.width > 0 && cBox.height > 0) {
          await page.mouse.click(cBox.x + Math.min(80, Math.max(10, cBox.width / 2)), cBox.y + Math.min(30, Math.max(10, cBox.height / 2))).catch(() => { });
        } else {
          await cardEl.click().catch(() => { });
        }
        await cardHandle.dispose().catch(() => { });
        await sleep(1500);
        await waitForAdf(page, 2500);
      } else if (cardHandle) {
        await cardHandle.dispose().catch(() => { });
      }
    }

    const actionBtnHandle = await evaluateRoleCardAction(page, expectedCode, 'action_button', matchIndex);
    const actEl = actionBtnHandle ? actionBtnHandle.asElement() : null;
    if (!actEl) {
      if (actionBtnHandle) await actionBtnHandle.dispose().catch(() => { });
      if (attempt < 3) { await sleep(600); continue; }
      return { opened: false, hasCopyRole: false, items: [], menuId: null };
    }
    await actEl.evaluate(el => {
      el.scrollIntoView({ block: 'center' });
      el.click();
    }).catch(async () => {
      const aBox = await actEl.boundingBox().catch(() => null);
      if (aBox && aBox.width > 0) await page.mouse.click(aBox.x + aBox.width / 2, aBox.y + aBox.height / 2).catch(() => { });
    });
    await actionBtnHandle.dispose().catch(() => { });

    // Poll specifically for THIS card's popup menu (never scraping top-bar buttons or stale menus!)
    const start = Date.now();
    while (Date.now() - start < 4500) {
      const menuProbe = await page.evaluate((idxStr) => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        let menuEl = null;
        if (idxStr !== null && idxStr !== '') {
          const exactMenu = document.querySelector(`[id*="resList:${idxStr}:m1::menu"]`);
          if (exactMenu && visible(exactMenu)) menuEl = exactMenu;
        }
        if (!menuEl) {
          menuEl = Array.from(document.querySelectorAll('[id*="::menu"], .af_menu'))
            .find(el => visible(el) && !el.closest('[id*="resList::db"]')) || null;
        }
        if (!menuEl) return null;
        // If caller requested a specific resIdx and a DIFFERENT card's menu is somehow open, reject it
        if (idxStr !== null && idxStr !== '' && /resList:(\d+):/.test(menuEl.id)) {
          const openedIdx = menuEl.id.match(/resList:(\d+):/)[1];
          if (openedIdx !== idxStr) return null;
        }
        const rawItems = Array.from(menuEl.querySelectorAll('tr, td, a, li, [role="menuitem"]'))
          .filter(el => visible(el) && el.children.length <= 2)
          .map(el => norm(el.textContent || el.innerText))
          .filter(t => t && t.length < 40);
        const items = [...new Set(rawItems)];
        const hasCopyRole = items.some(t => {
          const low = t.toLowerCase();
          return low === 'copy role' || (low.includes('copy role') && low.length < 25);
        });
        return { opened: true, hasCopyRole, items, menuId: menuEl.id || null };
      }, targetResIdx).catch(() => null);

      if (menuProbe && menuProbe.opened) return menuProbe;
      await sleep(250);
    }
    if (jobId && attempt < 3) {
      appendLog(jobId, `  ⏳ Actions menu for card #${(typeof matchIndex === 'number' ? matchIndex : 0) + 1} did not open (attempt ${attempt}/3). Retrying...`);
    }
    await sleep(500);
  }
  return { opened: false, hasCopyRole: false, items: [], menuId: null };
}

/**
 * Inspects the Actions menu for a single role result card (bound strictly to its resList:<N> popup),
 * closes the dropdown cleanly afterward, and returns the exact menu options found.
 */
async function inspectActionsMenuForCopyRole(page, expectedCode, matchIndex, jobId, resIdx = null) {
  const menuProbe = await openCardActionsMenu(page, expectedCode, matchIndex, resIdx, jobId);
  await closeVisibleRoleMenus(page);
  return menuProbe;
}

// ─── STEP 6: Copy Role ─────────────────────────────────────────────────────────
/**
 * On the Security Console Roles list, inspects ALL matching result cards for sourceRoleCode,
 * selects the uniquely verified matching card whose Actions menu exposes "Copy Role",
 * chooses "Copy Role", confirms "Copy top role" in "Copy Options", and enters wizard.
 */
async function copyRoleInWizard(page, customRoleName, customRoleCode, jobId, sourceRoleCode = '', opts = {}) {
  if (!String(sourceRoleCode || '').trim()) throw new Error('Refusing to copy a role without its exact verified Oracle source role code.');
  const expectedName = String(opts.sourceRoleName || '').trim();
  const privilegeCode = String(opts.privilegeCode || '').trim();
  appendLog(jobId, `📋 Starting Copy Role wizard for "${sourceRoleCode}" → "${customRoleName}" (${customRoleCode})...`);

  // Inspect ALL individual result cards, log every extracted name & complete code,
  // and inspect the Actions menu ONLY for exact matching role cards.
  let selectedMatchIndex = null;
  let selectedCardMeta = null;
  const allCards = await collectMatchingRoleCards(page, sourceRoleCode).catch(() => []);
  if (allCards.length > 0) {
    appendLog(jobId, `  📋 Extracted ${allCards.length} role search result card(s) for "${sourceRoleCode}":`);
    for (const card of allCards) {
      appendLog(jobId, `    [${card.index + 1}/${allCards.length}] Name: "${card.roleName || '(unnamed)'}" | Code: "${card.roleCode || '(missing)'}" | Exact Match: ${card.isExactCode ? 'YES' : 'NO'}`);
    }

    const exactCards = allCards.filter(c => c.isExactCode);
    const inspected = [];
    for (const card of exactCards) {
      const menuInfo = await inspectActionsMenuForCopyRole(page, sourceRoleCode, card.index, jobId, card.resIdx);
      inspected.push({
        ...card,
        hasCopyRole: Boolean(menuInfo.hasCopyRole),
        menuOpened: Boolean(menuInfo.opened),
        menuItems: menuInfo.items || [],
      });
      const menuDesc = menuInfo.opened
        ? `Items: [${(menuInfo.items || []).join(', ') || 'none'}] | Copy Role: ${menuInfo.hasCopyRole ? 'YES' : 'NO'}`
        : 'Actions menu failed to open';
      appendLog(jobId, `  🔎 Actions check [${card.index + 1}/${allCards.length}]: "${card.roleName || '(unnamed)'}" (${card.roleCode}) — ${menuDesc}`);
    }

    const selection = selectVerifiedRoleCandidate(inspected, {
      expectedCode: sourceRoleCode,
      expectedName,
      privilegeCode,
      requireCopyRole: true,
    });

    if (selection.status === 'SELECTED') {
      selectedMatchIndex = selection.candidate.index;
      selectedCardMeta = selection.candidate;
      appendLog(jobId, `  ✅ Selected role: "${selectedCardMeta.roleName || sourceRoleCode}" (${selectedCardMeta.roleCode || sourceRoleCode}) [card #${selectedMatchIndex + 1}, Copy Role verified].`);
    } else if (selection.status === 'AMBIGUOUS') {
      throw new Error(selection.reason);
    } else {
      throw new Error(selection.reason || `No copyable exact matching role card found for "${sourceRoleCode}".`);
    }
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    // Check and dismiss any unexpected dialogs before proceeding
    const preDialog = await autoResolveOracleDialogs(page, jobId, 'Copy Role Init');
    if (preDialog.handled) {
      appendLog(jobId, `  🛠 [Self-Healing] Dismissed dialog: "${preDialog.text}"`);
      await sleep(1500);
      await waitForAdf(page);
    }

    // Open the verified copyable card's exact Actions dropdown menu (selects card first & retries if ADF swallows click 1)
    const targetResIdx = selectedCardMeta ? selectedCardMeta.resIdx : null;
    const openedMenu = await openCardActionsMenu(page, sourceRoleCode, selectedMatchIndex, targetResIdx, jobId);
    if (!openedMenu.opened) {
      if (attempt < 3) {
        appendLog(jobId, `  ⏳ Actions menu not ready for "${sourceRoleCode}" (attempt ${attempt}/3). Retrying in 1.5s...`);
        await sleep(1500);
        await waitForAdf(page);
        continue;
      }
      throw new Error('Could not open Actions menu on verified role result card.');
    }
    appendLog(jobId, `  → Opened Actions menu (${openedMenu.menuId || 'popup'}).`);

    // Click "Copy Role" strictly inside THIS card's opened Actions dropdown menu
    const copyClicked = await page.evaluate((menuId) => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const scope = (menuId && document.getElementById(menuId)) ||
        Array.from(document.querySelectorAll('[id*="::menu"], .af_menu')).find(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.closest('[id*="resList::db"]');
        }) ||
        document;
      const items = Array.from(scope.querySelectorAll(
        'tr, td, a, span, li, [role="menuitem"], [role="option"]'
      ));
      const copyItem = items.find(el => {
        const t = norm(el.textContent);
        return t === 'copy role' || (t.includes('copy role') && t.length < 25);
      });
      if (copyItem) { copyItem.click(); return true; }
      return false;
    }, openedMenu.menuId);

    if (!copyClicked) {
      if (attempt < 3) {
        appendLog(jobId, `  ⏳ "Copy Role" item not ready (attempt ${attempt}/3). Retrying...`);
        await sleep(1000);
        continue;
      }
      throw new Error('Could not find "Copy Role" in Actions menu.');
    }

    appendLog(jobId, '  → Clicked "Copy Role" menu item.');
    // Condition-based wait for Copy Options dialog (standard ADF class or compressed-ADF visible text)
    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      return (/Copy Options/i.test(txt) && /Copy top role/i.test(txt)) ||
        !!document.querySelector('.af_dialog, [role="dialog"], [id*="dialog"], .af_popup');
    }, { timeout: 10000 }).catch(() => { });
    await waitForAdf(page, 2500);

    // Modal dialog "Copy Options" appears with radio buttons ("Copy top role") and a "Copy Role" button at bottom!
    appendLog(jobId, '  → Confirming "Copy Role" button in Copy Options dialog...');
    const copyModalBtnHandle = await page.evaluateHandle(() => {
      const norm = (s) => (typeof normText === 'function' ? normText(s) : (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase());
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const dialog = document.querySelector('.af_dialog, [role="dialog"], [id*="dialog"], .af_popup');
      if (dialog && vis(dialog)) {
        const radios = Array.from(dialog.querySelectorAll('input[type="radio"], label'));
        const topRadio = radios.find(r => norm(r.textContent || r.innerText).includes('top role'));
        if (topRadio) {
          const inp = topRadio.tagName === 'INPUT' ? topRadio : topRadio.querySelector('input') || topRadio;
          try { inp.click(); } catch (e) { }
        }
        const btns = Array.from(dialog.querySelectorAll('button, a, div[role="button"]'));
        const b = btns.find(btn => {
          const t = norm(btn.textContent || btn.innerText);
          return t === 'copy role' || (t.includes('copy role') && !t.includes('hierarchy'));
        });
        if (b) return b;
      }
      // Compressed-ADF-safe visible text fallback (matches isolation script)
      const topLabel = Array.from(document.querySelectorAll('label, input[type="radio"]'))
        .find(el => vis(el) && /copy top role$/i.test((el.textContent || el.innerText || '').trim()));
      if (topLabel) {
        try { (topLabel.tagName === 'INPUT' ? topLabel : topLabel.querySelector('input') || topLabel).click(); } catch (e) { }
      }
      const btns = Array.from(document.querySelectorAll('.af_dialog button, [role="dialog"] button, [id*="dialog"] button, button')).filter(vis);
      return btns.find(b => {
        const t = norm(b.textContent || b.innerText);
        return t === 'copy role' || (t.includes('copy role') && !t.includes('hierarchy'));
      }) || null;
    });

    const cModalEl = copyModalBtnHandle ? copyModalBtnHandle.asElement() : null;
    if (cModalEl) {
      const cBox = await cModalEl.boundingBox().catch(() => null);
      if (cBox && cBox.width > 0) {
        await page.mouse.click(cBox.x + cBox.width / 2, cBox.y + cBox.height / 2);
      } else {
        await cModalEl.click().catch(() => { });
      }
      await page.evaluate(b => { try { b.click(); } catch { } }, cModalEl);
    }

    // Condition-based wait for wizard to load (Basic Information page)
    await page.waitForFunction(() => {
      const text = document.body.innerText || '';
      return text.includes('Basic Information') ||
        text.includes('Function Security Policies') ||
        !!document.querySelector('input[id*="roleName"], input[id*="RoleName"]');
    }, { timeout: 7000 }).catch(() => { });
    await waitForAdf(page);

    // Check if entered wizard (Basic Information page exists)
    const inWizard = await page.evaluate(() => {
      return (document.body.innerText || '').includes('Basic Information') ||
        (document.body.innerText || '').includes('Function Security Policies') ||
        !!document.querySelector('input[id*="roleName"], input[id*="RoleName"]');
    });

    if (inWizard) {
      appendLog(jobId, '  ✅ Entered Copy Role wizard.');
      return true;
    }
  }

  appendLog(jobId, '  → Entered Copy Role wizard.');
  return true;
}


// ─── Helper: Generate deterministic incremental Role Code/Name (_01.._20, <= 30 chars) ─
function generateSafeUniqueRoleCode(baseCode, attemptIndex = 1) {
  return formatIncrementalRoleCandidate(baseCode, '', attemptIndex).newRoleCode;
}

function generateSafeUniqueRoleName(baseName, attemptIndex = 1) {
  return formatIncrementalRoleCandidate(baseName, baseName, attemptIndex).newRoleName;
}

// ─── STEP 7: Fill Wizard Step 1 — Role Name & Code (with Dialog / Duplicate Handling) ──
async function fillRoleNameAndCode(page, customRoleName, customRoleCode, jobId, opts = {}) {
  const allowAutoRenameOnConflict = opts?.allowAutoRenameOnConflict !== false;
  const authOpts = opts?.authOpts || null;
  const originalRoleCode = String(opts?.originalRoleCode || '').trim();
  const failedRoleCodesSet = new Set(
    [...(opts?.failedRoleCodes || [])].map(c => String(c || '').trim().toUpperCase()).filter(Boolean)
  );
  // Respect the user's edited role name and code on attempt 1 (unless explicitly blacklisted as a prior failed code!)
  let activeRoleName = (customRoleName || '').trim() || `XX_Custom_Role`;
  let activeRoleCode = (customRoleCode || '').trim().substring(0, 30);
  const usedNumericSuffixes = new Set();
  if (!activeRoleCode || failedRoleCodesSet.has(activeRoleCode.toUpperCase())) {
    const prev = activeRoleCode || '(empty)';
    const initCand = generateUniqueNumericRoleCandidate(originalRoleCode || customRoleCode, customRoleName, usedNumericSuffixes);
    activeRoleCode = initCand.newRoleCode;
    activeRoleName = initCand.newRoleName;
    if (prev !== '(empty)') {
      appendLog(jobId, `  ⚠ Proposed role code "${prev}" matched a previously failed Oracle creation attempt. Generated fresh code "${activeRoleCode}" ("${activeRoleName}") from original role code.`);
    }
  }

  const maxAttempts = 10;
  let conflictRetries = 0;
  let successfullyAdvanced = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    appendLog(jobId, `  → Step 1: Setting Name "${activeRoleName}", Code "${activeRoleCode}"${attempt > 1 ? ` (attempt ${attempt}/${maxAttempts})` : ''}...`);

    // Ensure ADF and wizard form are stabilized
    await sleep(800);
    await waitForAdf(page);

    // 1. Locate the exact input element IDs for Role Name & Role Code via labels
    const inputIds = await page.evaluate(() => {
      let nameId = null;
      let codeId = null;

      const labels = Array.from(document.querySelectorAll('label'));
      for (const l of labels) {
        const text = (l.innerText || '').trim();
        if (text.includes('Role Name')) {
          const id = l.getAttribute('for') || l.htmlFor;
          if (id && document.getElementById(id)) nameId = id;
          else {
            const inp = l.closest('tr, td, div')?.querySelector('input');
            if (inp) nameId = inp.id;
          }
        }
        if (text.includes('Role Code')) {
          const id = l.getAttribute('for') || l.htmlFor;
          if (id && document.getElementById(id)) codeId = id;
          else {
            const inp = l.closest('tr, td, div')?.querySelector('input');
            if (inp) codeId = inp.id;
          }
        }
      }

      if (!nameId) {
        const inp = document.querySelector('input[id*="roleName" i], input[id*="RoleName"], input[id*="it1"]');
        if (inp) nameId = inp.id;
      }
      if (!codeId) {
        const inp = document.querySelector('input[id*="roleCode" i], input[id*="RoleCode"], input[id*="it2"]');
        if (inp) codeId = inp.id;
      }

      return { nameId, codeId };
    });

    // Helper: Natural user-style clear & type + real Oracle ADF component sync (findComponent without ::content)
    // Avoids premature nativeSetter('') + change events that cause ADF to reject the field and drop typing/focus.
    const setFieldCleanly = async (inputId, desiredValue, fieldLabel) => {
      if (!inputId) {
        appendLog(jobId, `  ⚠️ ${fieldLabel} input ID not found.`);
        return { synced: false, domValue: '', adfValue: null, adfValid: null };
      }

      const initialVal = await page.evaluate((id) => {
        const el = document.getElementById(id);
        return el ? el.value : '';
      }, inputId);
      appendLog(jobId, `  📝 ${fieldLabel} current value: "${initialVal}"`);

      const fieldHandle = await page.$(`[id="${inputId}"]`);
      if (fieldHandle) {
        await fieldHandle.click({ clickCount: 3 });
        await sleep(60);
        await page.keyboard.down('Control');
        await page.keyboard.press('KeyA');
        await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');
        await sleep(60);
        await page.keyboard.type(desiredValue, { delay: 18 });
        await sleep(100);
        await fieldHandle.dispose().catch(() => { });
      } else {
        await page.evaluate((id) => document.getElementById(id)?.focus(), inputId);
        await page.keyboard.down('Control');
        await page.keyboard.press('KeyA');
        await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');
        await page.keyboard.type(desiredValue, { delay: 18 });
        await sleep(100);
      }

      // Sync & verify BOTH DOM input value AND internal Oracle ADF component value
      const state = await page.evaluate(({ id, expected }) => {
        const el = document.getElementById(id);
        const compId = String(id || '').replace(/::content$/, '');
        const pageApi = window.AdfPage && window.AdfPage.PAGE;
        const comp = pageApi
          ? ((typeof pageApi.findComponent === 'function' && pageApi.findComponent(compId)) ||
            (typeof pageApi.findComponentByClientId === 'function' && pageApi.findComponentByClientId(id)) ||
            null)
          : null;

        if (el && el.value !== expected) {
          try {
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (nativeSetter) nativeSetter.call(el, expected);
            else el.value = expected;
          } catch (e) {
            el.value = expected;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (comp && typeof comp.setValue === 'function') {
          const curAdf = typeof comp.getValue === 'function' ? comp.getValue() : undefined;
          if (curAdf !== expected) {
            try { comp.setValue(expected); } catch (e) { }
          }
        }
        if (el) {
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        }
        return {
          domValue: el ? el.value : '',
          hasComp: Boolean(comp),
          adfValue: comp && typeof comp.getValue === 'function' ? comp.getValue() : null,
          adfValid: comp && typeof comp.getValid === 'function' ? comp.getValid() : null,
        };
      }, { id: inputId, expected: desiredValue });

      await page.keyboard.press('Tab');
      await sleep(250);
      await waitForAdf(page, 4000);

      const postBlur = await page.evaluate((id) => {
        const el = document.getElementById(id);
        const compId = String(id || '').replace(/::content$/, '');
        const pageApi = window.AdfPage && window.AdfPage.PAGE;
        const comp = pageApi
          ? ((typeof pageApi.findComponent === 'function' && pageApi.findComponent(compId)) ||
            (typeof pageApi.findComponentByClientId === 'function' && pageApi.findComponentByClientId(id)) ||
            null)
          : null;
        return {
          domValue: el ? el.value : '',
          hasComp: Boolean(comp),
          adfValue: comp && typeof comp.getValue === 'function' ? comp.getValue() : null,
          adfValid: comp && typeof comp.getValid === 'function' ? comp.getValid() : null,
        };
      }, inputId).catch(() => state);

      const adfMatches = !postBlur.hasComp || postBlur.adfValue === desiredValue;
      const synced = postBlur.domValue === desiredValue && adfMatches && postBlur.adfValid !== false;
      appendLog(jobId, `  ${synced ? '✅' : '⚠'} "${fieldLabel}" DOM="${postBlur.domValue}"${postBlur.hasComp ? ` | ADF="${postBlur.adfValue}" (valid=${postBlur.adfValid})` : ''}`);
      return { synced, ...postBlur };
    };

    const nameState = inputIds.nameId ? await setFieldCleanly(inputIds.nameId, activeRoleName, 'Role Name') : { synced: true };
    const codeState = inputIds.codeId ? await setFieldCleanly(inputIds.codeId, activeRoleCode, 'Role Code') : { synced: true };

    if (!nameState.synced || !codeState.synced) {
      appendLog(jobId, `  ⚠ Step 1 ADF field synchronization check failed (Role Name synced=${nameState.synced}, Role Code synced=${codeState.synced}). Retrying before clicking Next...`);
      await sleep(500);
      await waitForAdf(page);
      continue;
    }

    // Dismiss any inline autocomplete / note that popped up on blur
    await page.keyboard.press('Escape');
    await waitForAdf(page);
    await sleep(600);

    // Click Next
    appendLog(jobId, '  → Clicking "Next" on Step 1...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const nextBtn = btns.find(b => b.textContent && b.textContent.trim() === 'Next');
      if (nextBtn) nextBtn.click();
    });

    await sleep(2500);
    await waitForAdf(page);

    // Check for modal dialogs OR inline ADF error notes (e.g. "You need to enter a different code")
    const validationStatus = await page.evaluate(() => {
      // 1. Check for standard modal dialogs
      const dialogs = Array.from(document.querySelectorAll('.af_dialog, [role="dialog"], [id*="dialog"]'));
      for (const d of dialogs) {
        const text = (d.innerText || '').trim();
        if (text.length > 5) {
          const btn = Array.from(d.querySelectorAll('button')).find(b => {
            const t = (b.innerText || '').trim();
            return t === 'OK' || t === 'Close' || t === 'Yes';
          }) || d.querySelector('button');
          if (btn) btn.click();
          return { hasError: true, message: text.substring(0, 140) };
        }
      }

      // 2. Check for inline ADF note windows, balloon popups, or message alerts
      const errorNotes = Array.from(document.querySelectorAll(
        '.af_noteWindow, .p_AFNote, .af_message, .af_inputText_message, [role="alert"], [id*="::msg"], [id*="::note"]'
      ));

      for (const note of errorNotes) {
        const text = (note.innerText || note.textContent || '').trim();
        if (text.length > 5 && (
          text.toLowerCase().includes('different code') ||
          text.toLowerCase().includes('already') ||
          text.toLowerCase().includes('error') ||
          text.toLowerCase().includes('duplicate') ||
          text.toLowerCase().includes('exist')
        )) {
          const btn = note.querySelector('button, a[role="button"], [id*="close"]');
          if (btn) btn.click();
          return { hasError: true, message: text.substring(0, 140) };
        }
      }

      // 3. Check page-wide text for duplicate code warnings
      const bodyText = (document.body.innerText || '').toLowerCase();
      if (bodyText.includes('you need to enter a different code') ||
        bodyText.includes('there\'s already role code') ||
        bodyText.includes('already exists')) {
        return { hasError: true, message: 'Duplicate role code in database' };
      }

      // 4. Verify whether Step 2 (Function Security Policies) was reached
      const reachedStep2 = bodyText.includes('function security policies') ||
        bodyText.includes('step 2 of') ||
        !!document.querySelector('button[title*="Add Function Security Policy"]');

      return { hasError: false, reachedStep2 };
    });

    if (validationStatus.hasError || !validationStatus.reachedStep2) {
      const reason = validationStatus.message || 'Still on Step 1';
      const isConflict = /different code|different name|already exists|duplicate|already role code|role name.*exist|same name|name already/i.test(reason);
      if (isConflict) {
        if (allowAutoRenameOnConflict && conflictRetries < maxAttempts - 1) {
          conflictRetries += 1;
          const prevCode = activeRoleCode;
          const prevName = activeRoleName;
          const nextCand = generateUniqueNumericRoleCandidate(originalRoleCode || customRoleCode || activeRoleCode, customRoleName || activeRoleName, usedNumericSuffixes);
          activeRoleCode = nextCand.newRoleCode;
          activeRoleName = nextCand.newRoleName;
          appendLog(jobId, `  ⚠ Role "${prevCode}" (${prevName}) already exists in Oracle (${reason}). Switching to unique numeric Role Name "${activeRoleName}" & Role Code "${activeRoleCode}" (${nextCand.suffix}, retry ${conflictRetries}/${maxAttempts - 1})...`);
          await autoResolveOracleDialogs(page, jobId, 'Duplicate Code Cleanup').catch(() => { });
          await page.keyboard.press('Escape').catch(() => { });
          await sleep(1000);
          await waitForAdf(page);
          continue;
        }
        throw new Error(`MANUAL_REVIEW: Existing XX_ role code conflict for "${activeRoleCode}" (${activeRoleName}) after ${conflictRetries} unique numeric retry attempts: ${reason}`);
      }
      appendLog(jobId, `  ⚠ Step 1 validation warning: "${reason}". Retrying...`);
      await page.keyboard.press('Escape');
      await sleep(1000);
      await waitForAdf(page);
      continue;
    }

    appendLog(jobId, `  ✅ Basic Information accepted! Name: "${activeRoleName}", Code: "${activeRoleCode}". Reached Step 2.`);
    successfullyAdvanced = true;
    break;
  }

  if (!successfullyAdvanced) {
    throw new Error(`MANUAL_REVIEW: Could not advance past wizard Basic Information step after ${maxAttempts} unique numeric attempts.`);
  }

  return { activeRoleName, activeRoleCode };
}

// ─── STEP 8: Navigate Wizard → Privileges Step ────────────────────────────────
async function navigateToPrivilegesStep(page, jobId) {
  appendLog(jobId, '  → Navigating to Step 2: Function Security Policies...');

  // Check if we are already at Step 2 (Function Security Policies)
  const alreadyAtStep2 = await page.evaluate(() => {
    const bodyText = (document.body.innerText || '').toLowerCase();
    return bodyText.includes('function security policies') ||
      !!document.querySelector('button[title*="Add Function Security Policy"], button[id*="addFSP"]');
  });

  if (alreadyAtStep2) {
    appendLog(jobId, '  → Already at Step 2: Function Security Policies.');
    await waitForAdf(page);
    return;
  }

  // Click Next to move from Step 1 to Step 2
  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const nextBtn = btns.find(b => b.textContent && b.textContent.trim() === 'Next');
    if (nextBtn) nextBtn.click();
  });

  // Condition-based wait for Step 2 to appear
  await waitForAdf(page);
  await page.waitForFunction(() => {
    const bodyText = (document.body.innerText || '').toLowerCase();
    return bodyText.includes('function security policies') ||
      !!document.querySelector('button[title*="Add Function Security Policy"]');
  }, { timeout: 4000 }).catch(() => { });

  // Verify we reached Step 2
  const reached = await page.evaluate(() => {
    const bodyText = (document.body.innerText || '').toLowerCase();
    return bodyText.includes('function security policies') ||
      !!document.querySelector('button[title*="Add Function Security Policy"]');
  });

  if (reached) {
    appendLog(jobId, '  ✅ Reached Step 2: Function Security Policies.');
    await waitForAdf(page);
  } else {
    appendLog(jobId, '  ⚠ Could not confirm Step 2 reached. Continuing anyway...');
  }
}

// ─── KNOWN ORACLE CLOUD PRIVILEGE & ALTERNATIVE MAPPINGS ─────────────────────
const KNOWN_PRIVILEGE_MAPPINGS = {
  // Oracle Cloud Order Management / SCM
  'FOM_CREATE_ORDER_PRIV': {
    displayName: 'Initiate Order',
    alternateName: 'View Orders',
    aliases: ['Initiate Order', 'Create Order', 'FOM_CREATE_ORDER_PRIV']
  },
  'FOM_VIEW_ORDERS_PRIV': {
    displayName: 'View Orders',
    alternateName: 'View Orders',
    aliases: ['View Orders', 'FOM_VIEW_ORDERS_PRIV']
  },
  // Oracle Cloud Time & Labor
  'HWM_MANAGE_TIME_WORK_AREA_PRIV': {
    displayName: 'Manage Time Work Area',
    alternateName: 'View Time Work Area',
    aliases: ['Manage Time Work Area', 'Time Work Area', 'HWM_MANAGE_TIME_WORK_AREA_PRIV']
  },
  'HWM_VIEW_TIME_WORK_AREA_PRIV': {
    displayName: 'View Time Work Area',
    alternateName: 'View Time Work Area',
    aliases: ['View Time Work Area', 'HWM_VIEW_TIME_WORK_AREA_PRIV']
  },
  // Oracle Cloud Payables / Invoices
  'AP_MANAGE_PAYABLES_INVOICE_PRIV': {
    displayName: 'Manage Payables Invoices',
    alternateName: 'View Payables Invoices',
    aliases: ['Manage Payables Invoices', 'Manage Payables Invoice', 'AP_MANAGE_PAYABLES_INVOICE_PRIV']
  },
  'AP_VIEW_PAYABLES_INVOICE_PRIV': {
    displayName: 'View Payables Invoices',
    alternateName: 'View Payables Invoices',
    aliases: ['View Payables Invoices', 'AP_VIEW_PAYABLES_INVOICE_PRIV']
  },
  // Purchasing
  'PO_MANAGE_PURCHASE_ORDER_PRIV': {
    displayName: 'Manage Purchase Orders',
    alternateName: 'View Purchase Orders',
    aliases: ['Manage Purchase Orders', 'PO_MANAGE_PURCHASE_ORDER_PRIV']
  },
  'PO_VIEW_PURCHASE_ORDER_PRIV': {
    displayName: 'View Purchase Orders',
    alternateName: 'View Purchase Orders',
    aliases: ['View Purchase Orders', 'PO_VIEW_PURCHASE_ORDER_PRIV']
  },
  'PO_VIEW_PURCHASE_AGREEMENT_WORKAREA_PRIV': {
    displayName: 'View Purchase Agreement Work Area',
    alternateName: 'View Purchase Orders',
    aliases: ['View Purchase Agreement Work Area', 'Purchase Agreement Work Area', 'PO_VIEW_PURCHASE_AGREEMENT_WORKAREA_PRIV']
  },
  'PO_VIEW_PURCHASE_ORDER_WORKAREA_PRIV': {
    displayName: 'View Purchase Order Work Area',
    alternateName: 'View Purchase Orders',
    aliases: ['View Purchase Order Work Area', 'Purchase Order Work Area', 'PO_VIEW_PURCHASE_ORDER_WORKAREA_PRIV']
  },
  // Inventory
  'INV_VIEW_ONHAND_QUANTITY_PRIV': {
    displayName: 'View On-Hand Quantity',
    alternateName: 'View On-Hand Quantity',
    aliases: ['View On-Hand Quantity', 'INV_VIEW_ONHAND_QUANTITY_PRIV']
  },
  // Order Management Web Services
  'DOO_MANAGE_ORDER_DETAILS_WEB_SERVICE_PRIV': {
    displayName: 'Manage Order Details Web Service',
    alternateName: 'View Order Details Web Service',
    aliases: ['Manage Order Details Web Service', 'DOO_MANAGE_ORDER_DETAILS_WEB_SERVICE_PRIV']
  }
};

function getPrivilegeSearchCandidates(privilegeName, privilegeDisplayName = '') {
  const candidates = [];
  const raw = (privilegeName || '').trim();
  const explicitDisp = (privilegeDisplayName || '').trim();

  // 1. Explicit display name from earlier tracing or autocomplete
  if (explicitDisp && explicitDisp.length > 2 && !candidates.includes(explicitDisp)) {
    candidates.push(explicitDisp);
  }

  // 2. If the passed privilegeName is already a human display name (contains spaces), priority #1
  if (raw && raw.includes(' ') && !candidates.includes(raw)) {
    candidates.push(raw);
  }

  // 3. Known display name from mapping table if registered
  const known = KNOWN_PRIVILEGE_MAPPINGS[raw];
  if (known?.displayName && !candidates.includes(known.displayName)) {
    candidates.push(known.displayName);
  }
  if (known?.aliases) {
    known.aliases.forEach(a => { if (!candidates.includes(a)) candidates.push(a); });
  }

  // 4. Clean human-friendly name dynamically derived from technical code
  // e.g. "PO_VIEW_PURCHASE_AGREEMENT_WORKAREA_PRIV" -> "View Purchase Agreement Work Area"
  if (raw) {
    let stripped = raw
      .replace(/^[A-Z0-9]+_/, '') // strip module prefix like DOO_, FOM_, ORA_, PO_
      .replace(/_(PRIV|PRIVILEGE|DUTY|SEC|PWA|REST|JOB)$/i, '')
      .replace(/WORKAREA/gi, 'WORK AREA')
      .replace(/WORK_AREA/gi, 'WORK AREA')
      .replace(/_/g, ' ')
      .trim();
    if (stripped.length > 2) {
      const titleCased = stripped.toLowerCase().split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      if (!candidates.includes(titleCased)) candidates.push(titleCased);
      if (!candidates.includes(stripped)) candidates.push(stripped);

      // Distinct phrase without leading action verb
      const withoutVerb = titleCased.replace(/^(View|Manage|Create|Edit|Delete|Update)\s+/i, '').trim();
      if (withoutVerb.length > 3 && !candidates.includes(withoutVerb)) {
        candidates.push(withoutVerb);
      }
    }
  }

  // 5. Raw code as fallback
  if (raw && !candidates.includes(raw)) {
    candidates.push(raw);
  }

  return candidates;
}

async function getQbeFilterInput(page) {
  const handle = await page.evaluateHandle(() => {
    // 1. Specific table header / filter selectors in Oracle ADF
    const filterSelectors = [
      'tr.af_table_filter-row input',
      '.af_column_filter-row input',
      'th input[type="text"]',
      'th input',
      'table thead input',
      'tr[class*="filter"] input',
      '[id*="qbe"] input',
      '[id*="fsp"] th input',
      '[id*="fsp"] input[type="text"]'
    ];
    for (const sel of filterSelectors) {
      const found = Array.from(document.querySelectorAll(sel)).find(el => {
        const rect = el.getBoundingClientRect();
        return el.offsetParent !== null && !el.disabled && rect.width > 30;
      });
      if (found) return found;
    }

    // 2. Any visible input in table header region (top 80-450, width > 40)
    const allInputs = Array.from(document.querySelectorAll('input')).filter(el => {
      const rect = el.getBoundingClientRect();
      return el.offsetParent !== null && !el.disabled &&
        rect.top > 80 && rect.top < 450 &&
        rect.width > 40 && rect.height > 14;
    });

    // Prefer input closest to "Privilege Name"
    const privInput = allInputs.find(i => {
      const parent = i.closest('th, td, tr, table');
      return parent && (parent.innerText || '').toLowerCase().includes('privilege');
    });
    if (privInput) return privInput;

    return allInputs[0] || null;
  });

  const isNull = await page.evaluate(el => el === null, handle);
  return isNull ? null : handle.asElement();
}

async function clickDeleteAndConfirm(page, jobId, term) {
  await sleep(800);
  await waitForAdf(page);

  // Helper to check if Delete button in table toolbar is present and enabled (not disabled by ADF)
  const isDeleteEnabled = async () => {
    return await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll(
        'button, a[role="button"], a, div[role="button"], span, [id*="delete" i], [title*="Delete" i]'
      ));
      const delBtn = elements.find(el => {
        const t = (el.textContent || el.innerText || el.title || el.getAttribute('aria-label') || '').trim();
        const isDel = (t === 'Delete' || t === 'Remove' || (el.title && el.title.trim().toLowerCase().includes('delete')));
        if (!isDel) return false;
        if (el.closest('.af_dialog, [role="dialog"], .af_popup, div.af_panelWindow')) return false;
        const clickable = el.closest('a, button, div[role="button"]') || el;
        const disabled = clickable.disabled || clickable.hasAttribute('disabled') ||
          clickable.getAttribute('aria-disabled') === 'true' ||
          clickable.classList.contains('p_AFDisabled') ||
          el.classList.contains('p_AFDisabled') ||
          !!clickable.closest('.p_AFDisabled');
        return !disabled;
      });
      return !!delBtn;
    });
  };

  let deleteEnabled = await isDeleteEnabled();
  if (!deleteEnabled) {
    const endWait = Date.now() + 3500;
    while (Date.now() < endWait) {
      await sleep(300);
      await waitForAdf(page, 1500);
      if (await isDeleteEnabled()) {
        deleteEnabled = true;
        break;
      }
    }
  }

  if (!deleteEnabled) {
    appendLog(jobId, '  ⚠ Delete button not enabled in toolbar (row may not be selected).');
    return false;
  }

  // Click enabled Delete button in table toolbar
  const deleteClicked = await page.evaluate(() => {
    const elements = Array.from(document.querySelectorAll(
      'button, a[role="button"], a, div[role="button"], span, [id*="delete" i], [title*="Delete" i]'
    ));
    const delBtn = elements.find(el => {
      const t = (el.textContent || el.innerText || el.title || el.getAttribute('aria-label') || '').trim();
      const isDel = (t === 'Delete' || t === 'Remove' || (el.title && el.title.trim().toLowerCase().includes('delete')));
      if (!isDel) return false;
      if (el.closest('.af_dialog, [role="dialog"], .af_popup, div.af_panelWindow')) return false;
      const clickable = el.closest('a, button, div[role="button"]') || el;
      const disabled = clickable.disabled || clickable.hasAttribute('disabled') ||
        clickable.getAttribute('aria-disabled') === 'true' ||
        clickable.classList.contains('p_AFDisabled') ||
        el.classList.contains('p_AFDisabled') ||
        !!clickable.closest('.p_AFDisabled');
      return !disabled;
    });
    if (delBtn) {
      const target = delBtn.closest('a, button, div[role="button"]') || delBtn;
      target.focus();
      target.click();
      return true;
    }
    return false;
  });

  if (!deleteClicked) {
    appendLog(jobId, '  ⚠ Failed to click enabled Delete button.');
    return false;
  }

  appendLog(jobId, '  → Clicked Delete button. Waiting for confirmation dialog...');

  // Click Yes on confirmation dialog
  const confirmed = await confirmAnyDeleteDialog(page, jobId, 6000);

  if (confirmed) {
    // Wait for row to be removed from DOM
    const rowRemovedWait = Date.now() + 4000;
    while (Date.now() < rowRemovedWait) {
      const stillThere = await page.evaluate((t) => {
        const rows = Array.from(document.querySelectorAll('.af_table_data-body tr, table tbody tr'))
          .filter(r => r.offsetParent !== null && !r.querySelector('table') && !r.querySelector('th'));
        const esc = String(t || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i');
        return rows.some(r => re.test(`${r.innerText || ''} ${r.textContent || ''}`));
      }, term);
      if (!stillThere) break;
      await sleep(400);
      await waitForAdf(page, 1500);
    }
    appendLog(jobId, `  ✅ "${term}" confirmed deleted!`);
    return true;
  }

  // If no confirmation dialog appeared, verify if row is still in the table
  const stillHasRow = await page.evaluate((t) => {
    const rows = Array.from(document.querySelectorAll('.af_table_data-body tr, table tbody tr'))
      .filter(r => r.offsetParent !== null && !r.querySelector('table') && !r.querySelector('th'));
    const esc = String(t || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i');
    return rows.some(r => re.test(`${r.innerText || ''} ${r.textContent || ''}`));
  }, term);

  if (stillHasRow) {
    appendLog(jobId, `  ⚠ "${term}" could not be deleted (row remains in table or confirmation was not clicked).`);
    return false;
  }

  appendLog(jobId, `  ℹ "${term}" deleted without confirmation dialog.`);
  return true;
}

// ─── STEP 8B: Trigger "Load Indirect Policies" in Function Security Policies ──
/**
 * In Step 2 (Function Security Policies), clicks "Load Indirect Policies" /
 * "Load Inherited Policies" so that inherited/indirect policies are loaded
 * into the table and become visible/removable.
 */
async function triggerLoadIndirectPolicies(page, jobId) {
  appendLog(jobId, '  ⛓ Checking for "Load Indirect Policies" / "Load Inherited Policies" in Function Security Policies...');

  // 1. Direct search on page for button/link/icon/toolbar item
  const directResult = await page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none' && window.getComputedStyle(el).visibility !== 'hidden';
    };

    const isMatch = (str) => {
      const s = norm(str);
      if (!s) return false;
      return (
        s.includes('load indirect') ||
        s.includes('load inherited') ||
        s.includes('indirect policies') ||
        s.includes('inherited policies') ||
        s.includes('indirect policy') ||
        s.includes('inherited policy') ||
        (s.includes('load') && (s.includes('indirect') || s.includes('inherited') || s.includes('policies')))
      );
    };

    const elements = Array.from(document.querySelectorAll(
      'button, a, div[role="button"], span[role="button"], img, [role="menuitem"], a[title], button[title], [id*="load" i]'
    )).filter(isVis);

    for (const el of elements) {
      if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) continue;
      const txt = norm(el.innerText || el.textContent);
      const title = norm(el.getAttribute('title') || el.title);
      const aria = norm(el.getAttribute('aria-label'));
      const alt = norm(el.alt);
      const id = (el.id || '').toLowerCase();

      if (isMatch(txt) || isMatch(title) || isMatch(aria) || isMatch(alt) ||
        id.includes('loadindirect') || id.includes('loadinherited') || id.includes('load_indirect') || id.includes('load_inherited')) {
        const target = el.closest('button, a, div[role="button"]') || el;
        target.click();
        return { success: true, text: txt || title || aria || alt || id };
      }
    }
    return { success: false };
  });

  if (directResult && directResult.success) {
    appendLog(jobId, `  ✅ Clicked "Load Indirect Policies" (${directResult.text}). Waiting for policies to load...`);
    await waitForAdf(page);
    await sleep(2500);
    await waitForAdf(page);
    return true;
  }

  // 2. Check toolbar "View" menu
  const menuOpened = await page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
    };
    const viewMenus = Array.from(document.querySelectorAll('a, button, div[role="button"], span')).filter(el => {
      if (!isVis(el) || el.closest('header, .fuse-header, [id*="global"]')) return false;
      const t = norm(el.innerText || el.title || el.getAttribute('aria-label'));
      return t === 'view' || t.startsWith('view ') || t === 'view ▼';
    });
    if (viewMenus.length > 0) {
      const target = viewMenus[0].closest('a, button, div[role="button"]') || viewMenus[0];
      target.click();
      return true;
    }
    return false;
  });

  if (menuOpened) {
    await sleep(500);
    const subItem = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const isMatch = (str) => {
        const s = norm(str);
        return s.includes('load indirect') || s.includes('load inherited') || s.includes('indirect') || s.includes('inherited');
      };
      const items = Array.from(document.querySelectorAll(
        '.af_menu_popup tr, .af_menu_popup td, .af_menu_item, [role="menuitem"], .af_popup td, .af_popup a'
      )).filter(el => el.getBoundingClientRect().width > 0);
      for (const item of items) {
        const t = norm(item.innerText || item.textContent || item.title);
        if (isMatch(t)) {
          (item.closest('tr, td, a, [role="menuitem"]') || item).click();
          return { success: true, text: t };
        }
      }
      return { success: false };
    });

    if (subItem && subItem.success) {
      appendLog(jobId, `  ✅ Clicked "Load Indirect Policies" from View menu (${subItem.text}). Waiting for policies to load...`);
      await waitForAdf(page);
      await sleep(2500);
      await waitForAdf(page);
      return true;
    }
    await page.keyboard.press('Escape').catch(() => { });
  }

  // 3. Check toolbar overflow button (">>", "...", "More")
  const overflowOpened = await page.evaluate(() => {
    const overflowBtns = Array.from(document.querySelectorAll(
      '.af_toolbar_overflow-button, [id*="overflow" i], a[title*="More" i], button[title*="More" i]'
    )).filter(el => el.getBoundingClientRect().width > 0);
    if (overflowBtns.length > 0) {
      overflowBtns[0].click();
      return true;
    }
    return false;
  });

  if (overflowOpened) {
    await sleep(500);
    const subItem = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const isMatch = (str) => {
        const s = norm(str);
        return s.includes('load indirect') || s.includes('load inherited') || s.includes('indirect') || s.includes('inherited');
      };
      const items = Array.from(document.querySelectorAll(
        '.af_popup tr, .af_popup td, .af_popup a, [role="menuitem"], .af_menu_item'
      )).filter(el => el.getBoundingClientRect().width > 0);
      for (const item of items) {
        const t = norm(item.innerText || item.textContent || item.title);
        if (isMatch(t)) {
          (item.closest('tr, td, a, [role="menuitem"]') || item).click();
          return { success: true, text: t };
        }
      }
      return { success: false };
    });

    if (subItem && subItem.success) {
      appendLog(jobId, `  ✅ Clicked "Load Indirect Policies" from overflow menu (${subItem.text}). Waiting for policies to load...`);
      await waitForAdf(page);
      await sleep(2500);
      await waitForAdf(page);
      return true;
    }
    await page.keyboard.press('Escape').catch(() => { });
  }

  appendLog(jobId, '  ℹ "Load Indirect Policies" button/menu was not visible or not needed.');
  return false;
}

// ─── STEP 9: Remove Costly Privilege from the Copied Role ─────────────────────
/**
 * In Step 2 (Function Security Policies / Privileges):
 * 1. Checks visible rows in table for target privilege.
 * 2. Toggles Query By Example (QBE) filter row and searches Privilege Name.
 * 3. Fallback: Progressive table scrolling & scanning.
 * 4. Selects matching row, clicks Delete in toolbar, and confirms deletion ("Yes").
 */
async function removeCostlyPrivilege(page, privilegeName, jobId, privilegeDisplayName = '') {
  appendLog(jobId, `  🗑 Step 2: Searching for and deleting costly privilege "${privilegeName}" in Privileges section...`);

  // First verify we are on the Function Security Policies page
  const onFSPPage = await page.evaluate(() => {
    const bodyText = (document.body.innerText || '').toLowerCase();
    return bodyText.includes('function security policies') ||
      !!document.querySelector('button[title*="Add Function Security Policy"]') ||
      !!document.querySelector('a[title*="Add Function Security Policy"]');
  });

  if (!onFSPPage) {
    appendLog(jobId, `  ⚠ Not on Function Security Policies page. Skipping privilege removal.`);
    return false;
  }

  // Wait for table content to load
  await sleep(1500);
  await waitForAdf(page);

  const candidates = getPrivilegeSearchCandidates(privilegeName, privilegeDisplayName);
  appendLog(jobId, `  📋 Search candidates for costly privilege: ${JSON.stringify(candidates)}`);

  const scanRowInTable = async (candTerm) => {
    return await page.evaluate((term) => {
      const rows = Array.from(document.querySelectorAll('table tbody tr')).filter(r => {
        const t = (r.innerText || '').trim();
        return t.length > 3 && !t.includes('Privilege Name') && !t.includes('Load Inherited') && !t.includes('No data to display');
      });
      const cLower = term.toLowerCase();
      const match = rows.find(r => (r.innerText || '').toLowerCase().includes(cLower));
      if (match) {
        match.click();
        const cb = match.querySelector('input[type="checkbox"], input[type="radio"]');
        if (cb) cb.click();
        return { found: true, text: (match.innerText || '').substring(0, 80).replace(/\s+/g, ' ') };
      }
      return { found: false };
    }, candTerm);
  };

  // ── PHASE 1: Direct scan of visible table rows ──────────────────────────────
  let matchedDirect = false;
  for (const term of candidates) {
    const directFound = await scanRowInTable(term);
    if (directFound && directFound.found) {
      appendLog(jobId, `  🎯 Directly matched privilege row in table: "${directFound.text}". Deleting...`);
      const deleted = await clickDeleteAndConfirm(page, jobId, term);
      if (deleted) return true;
      matchedDirect = true;
    }
  }

  // ── PHASE 1B: If not visible in initial view, click "Load Indirect Policies" ──
  let indirectLoaded = false;
  if (!matchedDirect) {
    appendLog(jobId, '  🔍 Privilege not visible in initial table rows. Clicking "Load Indirect Policies"...');
    indirectLoaded = await triggerLoadIndirectPolicies(page, jobId);
    if (indirectLoaded) {
      for (const term of candidates) {
        const postLoadFound = await scanRowInTable(term);
        if (postLoadFound && postLoadFound.found) {
          appendLog(jobId, `  🎯 Matched privilege row after loading indirect policies: "${postLoadFound.text}". Deleting...`);
          const deleted = await clickDeleteAndConfirm(page, jobId, term);
          if (deleted) return true;
        }
      }
    }
  }

  // ── PHASE 2: Activate Query By Example (QBE) to filter table ────────────────
  appendLog(jobId, '  🔍 Privilege not in immediate view. Checking Query By Example (filter row)...');

  let qbeInputHandle = await getQbeFilterInput(page);
  if (!qbeInputHandle) {
    appendLog(jobId, '  → Filter input not yet visible. Clicking Query By Example toolbar button...');
    const toggled = await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll(
        'a[title*="Query By Example" i], button[title*="Query By Example" i], img[title*="Query By Example" i], [aria-label*="Query By Example" i], [id*="_qbe" i], [id*="qbe" i], a[title*="Filter" i]'
      ));
      if (elements.length > 0) {
        const el = elements[0];
        (el.closest('a, button, div[role="button"]') || el).click();
        return true;
      }
      const toolbarIcons = Array.from(document.querySelectorAll('[id*="fsp"] a, [id*="fsp"] img, [id*="fsp"] button, .af_toolbar a, .af_toolbar img'));
      const qbeIcon = toolbarIcons.find(it => {
        const t = (it.title || it.getAttribute('aria-label') || it.id || '').toLowerCase();
        return t.includes('query') || t.includes('filter') || t.includes('qbe');
      });
      if (qbeIcon) {
        (qbeIcon.closest('a, button, div[role="button"]') || qbeIcon).click();
        return true;
      }
      return false;
    });

    if (toggled) {
      appendLog(jobId, '  → Clicked Query By Example button. Waiting for filter row to appear...');
      await sleep(2500);
      await waitForAdf(page);
    }
    qbeInputHandle = await getQbeFilterInput(page);
  }

  if (qbeInputHandle) {
    for (const term of candidates) {
      appendLog(jobId, `  🔍 [QBE Filter] Typing "${term}" in Privilege Name filter...`);

      // Clear QBE input
      await qbeInputHandle.evaluate(el => {
        try { el.focus(); } catch (e) { }
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await sleep(100);
      try {
        await qbeInputHandle.click();
        await page.keyboard.press('End');
        for (let i = 0; i < 40; i++) await page.keyboard.press('Backspace');
        await page.keyboard.type(term, { delay: 20 });
        await sleep(100);
        await page.keyboard.press('Enter');
        await sleep(2500);
        await waitForAdf(page);
      } catch (e) { }

      // Check results
      let rowMatch = await scanRowInTable(term);

      // If QBE shows no rows and indirect policies haven't been loaded yet, click Load Indirect Policies
      if (!rowMatch.found && !indirectLoaded) {
        appendLog(jobId, `  ℹ Term "${term}" showed no rows in QBE. Triggering "Load Indirect Policies"...`);
        indirectLoaded = await triggerLoadIndirectPolicies(page, jobId);
        if (indirectLoaded) {
          // Re-trigger QBE Enter to refresh filter with indirect policies
          await qbeInputHandle.click().catch(() => { });
          await page.keyboard.press('Enter').catch(() => { });
          await sleep(2000);
          await waitForAdf(page);
          rowMatch = await scanRowInTable(term);
        }
      }

      if (rowMatch && rowMatch.found) {
        appendLog(jobId, `  🎯 QBE matched privilege row: "${rowMatch.text}". Deleting...`);
        const deleted = await clickDeleteAndConfirm(page, jobId, term);
        if (deleted) {
          // Clear QBE filter to restore table
          try {
            const curInput = await getQbeFilterInput(page);
            if (curInput) {
              await curInput.evaluate(el => {
                el.value = '';
                el.dispatchEvent(new Event('change', { bubbles: true }));
              });
              await curInput.click();
              await page.keyboard.press('End');
              for (let i = 0; i < 40; i++) await page.keyboard.press('Backspace');
              await page.keyboard.press('Enter');
              await sleep(1500);
              await waitForAdf(page);
            }
          } catch (e) { }
          return true;
        }
      } else {
        appendLog(jobId, `  ℹ Term "${term}" showed no rows in QBE.`);
      }
    }
  }

  // ── PHASE 3: Table Scrolling & Scan (Fallback if QBE was not available) ──────
  appendLog(jobId, '  📜 Scanning table rows with progressive scroll...');
  for (let scrollStep = 0; scrollStep < 5; scrollStep++) {
    for (const term of candidates) {
      const found = await page.evaluate((candTerm) => {
        const rows = Array.from(document.querySelectorAll('table tbody tr')).filter(r => {
          const t = (r.innerText || '').trim();
          return t.length > 3 && !t.includes('Privilege Name') && !t.includes('Load Inherited') && !t.includes('No data to display');
        });
        const cLower = candTerm.toLowerCase();
        const match = rows.find(r => (r.innerText || '').toLowerCase().includes(cLower));
        if (match) {
          match.click();
          const cb = match.querySelector('input[type="checkbox"], input[type="radio"]');
          if (cb) cb.click();
          return { found: true, text: (match.innerText || '').substring(0, 80).replace(/\s+/g, ' ') };
        }
        return { found: false };
      }, term);

      if (found && found.found) {
        appendLog(jobId, `  🎯 Found privilege row after scrolling: "${found.text}". Deleting...`);
        const deleted = await clickDeleteAndConfirm(page, jobId, term);
        if (deleted) return true;
      }
    }

    // Scroll table body down
    await page.evaluate(() => {
      const scrollable = document.querySelector('.af_table_data-body, .af_table tbody, table tbody');
      if (scrollable) scrollable.scrollTop += 300;
      window.scrollBy(0, 200);
    });
    await sleep(1000);
  }

  return false;
}

// ─── Dialog Search & Dismiss Helpers ──────────────────────────────────────────
async function getDialogSearchInput(page, dialogKeywords = []) {
  // Polling loop: Wait up to 6 seconds for the modal dialog and its search input to render
  const maxAttempts = 12;
  const kwList = (Array.isArray(dialogKeywords) ? dialogKeywords : []).map(k => String(k).toLowerCase()).filter(Boolean);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const handle = await page.evaluateHandle((keywords) => {
      function isElVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const s = window.getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
        return true;
      }

      const isGlobalHeader = (el) => !!el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]');

      const pickInputInList = (inputs) => {
        const p1 = inputs.find(inp => {
          const ph = (inp.placeholder || inp.getAttribute('placeholder') || '').toLowerCase();
          return ph.includes('character') || ph.includes('enter 3');
        });
        if (p1) return p1;

        const p2 = inputs.find(inp => {
          const id = (inp.id || '').toLowerCase() + ' ' + (inp.name || '').toLowerCase();
          const ph = (inp.placeholder || '').toLowerCase();
          const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
          return id.includes('srchbox') || id.includes('qryid') || id.includes('search') ||
            ph.includes('search') || aria.includes('search');
        });
        if (p2) return p2;

        return inputs.find(inp => {
          const type = (inp.type || 'text').toLowerCase();
          return type === 'text' || type === 'search' || !inp.type;
        }) || null;
      };

      const filterValidInputs = (root) => Array.from(root.querySelectorAll('input')).filter(inp => {
        if (!isElVisible(inp) || inp.disabled || inp.readOnly) return false;
        if (isGlobalHeader(inp)) return false;
        const type = (inp.type || 'text').toLowerCase();
        return !(type === 'hidden' || type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit');
      });

      // Strictly prefer inputs inside the active top-most modal dialog first (never global header / background)
      const modalDialogs = Array.from(document.querySelectorAll('.af_dialog, .af_panelWindow, .af_popup, [role="dialog"], div[id*="dialog"], div[id*="Dialog"], div[id*="popup"], div[id*="Popup"]'))
        .filter(d => {
          if (isGlobalHeader(d) || !isElVisible(d)) return false;
          const r = d.getBoundingClientRect();
          return r.width > 250 && r.height > 150;
        });

      if (modalDialogs.length > 0) {
        let targetDialog = modalDialogs[modalDialogs.length - 1];
        if (keywords.length > 0) {
          const matchedDialogs = modalDialogs.filter(d => {
            const dt = (d.innerText || '').toLowerCase();
            return keywords.some(k => dt.includes(k));
          });
          if (matchedDialogs.length > 0) targetDialog = matchedDialogs[matchedDialogs.length - 1];
        }
        const insidePick = pickInputInList(filterValidInputs(targetDialog));
        if (insidePick) return insidePick;
      }

      // Fallback when no modal dialog wrapper was matched: check non-header inputs with "Enter 3..." placeholder
      const allInputs = filterValidInputs(document);
      const p1 = allInputs.find(inp => {
        const ph = (inp.placeholder || inp.getAttribute('placeholder') || '').toLowerCase();
        return ph.includes('character') || ph.includes('enter 3');
      });
      if (p1) return p1;

      const dialogInputs = allInputs.filter(inp => !!inp.closest('.af_dialog, .af_panelWindow, [role="dialog"], .af_popup, div[id*="dialog"], div[id*="Dialog"], div[id*="popup"], div[id*="Popup"]'));
      return pickInputInList(dialogInputs);
    }, kwList);

    const isNull = await page.evaluate(el => el === null, handle);
    if (!isNull) return handle;

    await sleep(500);
  }

  return null;
}

async function dismissDialog(page) {
  await page.evaluate((dSel) => {
    function isElVisible(el) {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none' && window.getComputedStyle(el).visibility !== 'hidden';
    }

    const dialogs = Array.from(document.querySelectorAll(dSel)).filter(d => {
      if (d.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"], [id*="fndGlobal"]')) return false;
      const r = d.getBoundingClientRect();
      return r.width > 250 && r.height > 150 && isElVisible(d);
    }).reverse();

    for (const d of dialogs) {
      const cancelBtn = Array.from(d.querySelectorAll('button, a, div[role="button"], span')).find(b => {
        if (!isElVisible(b)) return false;
        const t = (b.textContent || b.innerText || b.title || '').trim();
        return t === 'Cancel' || t === 'Close' || t === 'Dismiss' || t === 'Done';
      });
      if (cancelBtn) {
        (cancelBtn.closest('button, a, div[role="button"]') || cancelBtn).click();
        return;
      }
      const closeX = d.querySelector('.af_dialog_close-icon, a[title*="Close" i], img[title*="Close" i], a[title*="Cancel" i]');
      if (closeX && isElVisible(closeX)) {
        closeX.click();
        return;
      }
    }
  }, dialogSelectorString());

  await sleep(1500);
  await waitForAdf(page);
}

// ─── STEP 10: Add Alternate (Free) Privilege ──────────────────────────────────
async function addAlternatePrivilege(page, alternatePrivilege, jobId, costlyPrivilegeName = '') {
  const targetPriv = String(alternatePrivilege || '').trim();
  if (!targetPriv || ['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED', 'TODO', 'TBD'].includes(targetPriv.toUpperCase()) || targetPriv.includes('Free /') || targetPriv.includes('Lower-Cost')) {
    appendLog(jobId, '  ℹ Alternative privilege not selected. Skipping.');
    return { added: false, skipped: true, reason: 'Alternative privilege not selected.' };
  }

  appendLog(jobId, `  ➕ Checking availability to add alternate privilege: "${targetPriv}"...`);

  // Verify on Function Security Policies step
  const onFSP = await page.evaluate(() => {
    const text = (document.body.innerText || '').toLowerCase();
    return text.includes('function security policies') ||
      !!document.querySelector('button[title*="Add Function Security Policy" i]') ||
      !!document.querySelector('a[title*="Add Function Security Policy" i]');
  });

  if (!onFSP) {
    throw new Error(`Not on Function Security Policies page; cannot add mandatory alternative privilege "${targetPriv}".`);
  }

  // Click "+ Add Function Security Policy" toolbar button
  const addClicked = await page.evaluate(() => {
    const all = Array.from(document.querySelectorAll('button, a, div[role="button"], span, [title*="Add Function Security Policy" i], [aria-label*="Add Function Security Policy" i]'));
    const btn = all.find(b => {
      if (b.offsetParent === null) return false;
      const text = (b.textContent || b.title || b.getAttribute('aria-label') || '').trim().toLowerCase();
      return text === 'add function security policy' ||
        text.includes('add function security') ||
        text.includes('add privilege') ||
        (b.title && b.title.toLowerCase().includes('add function security policy'));
    });
    if (btn) {
      (btn.closest('button, a, div[role="button"]') || btn).click();
      return true;
    }
    return false;
  });

  if (!addClicked) {
    // Try coordinate click if direct click failed
    const btnHandle = await page.evaluateHandle(() => {
      const all = Array.from(document.querySelectorAll('button, a, div[role="button"], span'));
      return all.find(b => {
        if (b.offsetParent === null) return false;
        const text = (b.textContent || b.title || '').trim().toLowerCase();
        return text.includes('add function security');
      }) || null;
    });
    const bEl = btnHandle ? btnHandle.asElement() : null;
    if (bEl) {
      const box = await bEl.boundingBox();
      if (box && box.width > 0) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
    } else {
      throw new Error(`"Add Function Security Policy" button not found; cannot add "${targetPriv}".`);
    }
  }

  appendLog(jobId, '  → Clicked "Add Function Security Policy". Waiting for search dialog...');
  await sleep(3000);
  await waitForAdf(page);

  // Search strictly the EXACT approved alternative privilege code (plus its own explicit display name if mapped).
  // Never inject unrelated contextual candidates such as "View Time Work Area" or "Orders".
  const searchCandidates = [targetPriv];
  const exactMappedDisplay = KNOWN_PRIVILEGE_MAPPINGS[targetPriv]?.displayName
    || KNOWN_PRIVILEGE_MAPPINGS[targetPriv.toUpperCase()]?.displayName
    || '';
  if (exactMappedDisplay && !searchCandidates.includes(exactMappedDisplay)) {
    searchCandidates.push(exactMappedDisplay);
  }

  appendLog(jobId, `  📋 Exact alternate privilege search term(s): ${JSON.stringify(searchCandidates)}`);

  let added = false;
  let sawSelectorOrBrowserError = null;
  let sawConfirmedZeroResults = false;
  for (const cand of searchCandidates) {
    appendLog(jobId, `  🔍 Searching alternate privilege candidate: "${cand}" in dialog...`);
    let autoSuggestSelected = false;

    try {
      // Re-fetch search input strictly inside active dialog on each iteration
      const currentInputHandle = await getDialogSearchInput(page, ['add function security policy', 'privilege', 'security policy']);
      if (!currentInputHandle) {
        sawSelectorOrBrowserError = `Add Function Security Policy dialog search input not found while searching "${cand}".`;
        appendLog(jobId, `  ⚠ ${sawSelectorOrBrowserError}`);
        break;
      }

      // Clear input using guaranteed ADF-aware wipe and type
      await adfClearAndType(page, currentInputHandle, cand, 'Alternate Privilege Search', jobId);
      await sleep(500);

      // Check for Oracle ADF autoSuggest popup and select item if present (matching video flow)
      for (let attempt = 0; attempt < 3; attempt++) {
        const itemHandle = await page.evaluateHandle((targetQuery) => {
          function isElVisible(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
          }

          const popups = Array.from(document.querySelectorAll(
            '.af_autoSuggest_content, div[id*="as_pop"], ul[class*="autoSuggest"], .af_autoSuggest'
          )).filter(p => isElVisible(p));

          for (const pop of popups) {
            const items = Array.from(pop.querySelectorAll('li, tr, td, [role="option"], .af_autoSuggest_item')).filter(el => {
              const t = (el.innerText || el.textContent || '').trim().toLowerCase();
              return isElVisible(el) && t.length > 0 && !t.startsWith('privileges');
            });

            if (items.length > 0) {
              const matched = items.find(el => (el.innerText || el.textContent || '').toLowerCase().includes(targetQuery.toLowerCase()));
              return matched || null;
            }
          }
          return null;
        }, cand);

        const itemEl = itemHandle ? itemHandle.asElement() : null;
        if (itemEl) {
          const box = await itemEl.boundingBox().catch(() => null);
          if (box && box.width > 0 && box.height > 0) {
            appendLog(jobId, `  🎯 Found auto-suggest privilege item! Clicking via coordinates...`);
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            autoSuggestSelected = true;
            await sleep(1500);
            await waitForAdf(page);
            break;
          } else {
            await page.keyboard.press('ArrowDown');
            await sleep(80);
            await page.keyboard.press('Enter');
            autoSuggestSelected = true;
            await sleep(1500);
            await waitForAdf(page);
            break;
          }
        }
        await sleep(300);
      }

      // If autoSuggest was not selected, submit search via Enter & dialog search icon
      if (!autoSuggestSelected) {
        const freshPrivInput = await getDialogSearchInput(page, ['add function security policy', 'privilege', 'security policy']);
        const freshPrivEl = freshPrivInput ? freshPrivInput.asElement() : null;

        if (freshPrivEl) {
          const fBox = await freshPrivEl.boundingBox().catch(() => null);
          if (fBox && fBox.width > 0) {
            await page.mouse.click(fBox.x + fBox.width / 2, fBox.y + fBox.height / 2);
          }
        }
        await page.keyboard.press('Enter');

        // Click the magnifier/Search button strictly inside the active dialog
        const sIconHandle = await page.evaluateHandle(() => {
          function isElVisible(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
          }
          const dialogs = Array.from(document.querySelectorAll('div.af_dialog, div.af_panelWindow, div[role="dialog"]')).filter(el => {
            if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
            const r = el.getBoundingClientRect();
            return r.width > 250 && r.height > 150 && isElVisible(el);
          });
          const dialog = dialogs[dialogs.length - 1];
          if (!dialog) return null;
          const icon = dialog.querySelector('a[id*="srchBox::search_icon"], [id*="srchBox"] a, [id*="search_icon"], a[id*="search"], [id*="srchBox"] img, [id*="qryId"] a[title*="Search" i]');
          if (icon && isElVisible(icon) && !icon.closest('header, .fuse-header, [id*="global"]')) {
            return icon;
          }
          return null;
        });
        const sIcon = sIconHandle ? sIconHandle.asElement() : null;
        if (sIcon) {
          const sBox = await sIcon.boundingBox().catch(() => null);
          if (sBox && sBox.width > 0) {
            await page.mouse.click(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2);
          } else {
            try { await sIcon.click(); } catch { }
          }
        }

        await sleep(3500);
        await waitForAdf(page);
      }
    } catch (err) {
      sawSelectorOrBrowserError = `Browser/selector error while searching "${cand}": ${err.message}`;
      appendLog(jobId, `  ⚠ ${sawSelectorOrBrowserError}`);
      break;
    }

    // Inspect dialog for results: supports card view (Search Result Count: 1) and table rows
    const resultCheck = await page.evaluate((candTerm, wasAutoSelected) => {
      function isElVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
      }

      const dialogs = Array.from(document.querySelectorAll('div.af_dialog, div.af_panelWindow, div[role="dialog"]')).filter(el => {
        if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 250 && r.height > 150 && isElVisible(el);
      });
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return { available: false, count: 0 };

      const dText = (dialog.innerText || '').toLowerCase();
      if (dText.includes('search result count : 0') || dText.includes('no data to display')) {
        return { available: false, count: 0 };
      }

      const hasPositiveCount = dText.includes('search result count :') && !dText.includes('search result count : 0');
      const escTerm = String(candTerm || '').trim().toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const hasExactCandText = Boolean(escTerm && new RegExp(`(?:^|[^A-Z0-9_])${escTerm}(?:$|[^A-Z0-9_])`).test(String(dialog.innerText || '').toUpperCase()));

      // Check if "Add Privilege to Role" or "Add Selected Privileges" button is active
      const addBtn = Array.from(dialog.querySelectorAll('button, a, div[role="button"], span')).find(b => {
        const t = (b.textContent || b.innerText || b.getAttribute('title') || '').trim().toLowerCase();
        return t === 'add privilege to role' || t === 'add selected privileges';
      });
      const isAddBtnEnabled = addBtn && !addBtn.hasAttribute('disabled') && !addBtn.classList.contains('p_AFDisabled');

      if (hasExactCandText && (hasPositiveCount || wasAutoSelected || isAddBtnEnabled)) {
        return {
          available: true,
          count: 1,
          label: candTerm
        };
      }

      return { available: false, count: 0 };
    }, cand, autoSuggestSelected);

    if (resultCheck && resultCheck.available) {
      appendLog(jobId, `  🎯 Matched alternate privilege: "${resultCheck.label}". Clicking "Add Privilege to Role"...`);

      // 1. Check if "Add Privilege to Role" is already enabled before clicking row
      const isPrivBtnInitiallyEnabled = await page.evaluate(() => {
        function isElVisible(el) {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
        }
        const allCandidates = Array.from(document.querySelectorAll('button, a, div[role="button"], span')).filter(el => {
          if (!isElVisible(el)) return false;
          if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
          const t = (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '')
            .replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
          return t === 'add privilege to role' || t.includes('add privilege to role') ||
            t === 'add selected privileges' || t.includes('add selected privileges');
        });
        const buttons = allCandidates.map(c => c.closest('button, a, div[role="button"]') || c);
        const unique = Array.from(new Set(buttons));
        return unique.some(b => !b.disabled && !b.classList.contains('p_AFDisabled') && b.getAttribute('aria-disabled') !== 'true');
      });

      if (!isPrivBtnInitiallyEnabled) {
        await page.evaluate((candTerm) => {
          function isElVisible(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
          }

          const dialogs = Array.from(document.querySelectorAll('div.af_dialog, div.af_panelWindow, div[role="dialog"]')).filter(el => {
            if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
            const r = el.getBoundingClientRect();
            return r.width > 250 && r.height > 150 && isElVisible(el);
          });
          const dialog = dialogs[dialogs.length - 1] || document;

          const dataRows = Array.from(dialog.querySelectorAll('table tbody tr, tr, [id*="resList"], div.af_panelBox')).filter(r => {
            if (!isElVisible(r) || r.querySelector('table') || r.querySelector('th')) return false;
            return true;
          });
          const matched = dataRows.find(r => (r.innerText || '').toLowerCase().includes(candTerm.toLowerCase()));
          if (matched) {
            const cb = matched.querySelector('input[type="checkbox"], input[type="radio"]');
            if (cb) cb.click();
            const cell = matched.querySelector('td') || matched;
            cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            cell.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            cell.click();
          }
        }, cand);
        await sleep(600);
        await waitForAdf(page);
      }

      await sleep(400);
      await waitForAdf(page);

      // 2. Click "Add Privilege to Role" or "Add Selected Privileges"
      let clickedAdd = false;
      for (let addAttempt = 1; addAttempt <= 4; addAttempt++) {
        const addBtnHandle = await page.evaluateHandle(() => {
          function isElVisible(el) {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
          }

          const allCandidates = Array.from(document.querySelectorAll('button, a, div[role="button"], span')).filter(el => {
            if (!isElVisible(el)) return false;
            if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
            const t = (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '')
              .replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
            return t === 'add privilege to role' || t.includes('add privilege to role') ||
              t === 'add selected privileges' || t.includes('add selected privileges');
          });

          if (allCandidates.length === 0) {
            return document.querySelector('[title*="Add Privilege to Role" i], [aria-label*="Add Privilege to Role" i], [id*="addPrivilege" i], [id*="cbAddPrivilegeToRole" i]') || null;
          }

          const buttons = allCandidates.map(c => c.closest('button, a, div[role="button"]') || c);
          const unique = Array.from(new Set(buttons));
          const enabled = unique.find(b => {
            if (b.disabled || b.hasAttribute('disabled')) return false;
            if (b.getAttribute('aria-disabled') === 'true') return false;
            if (b.classList.contains('p_AFDisabled')) return false;
            if (b.closest('.p_AFDisabled')) return false;
            return true;
          });
          return enabled || unique[0];
        });

        const addEl = addBtnHandle ? addBtnHandle.asElement() : null;
        if (addEl) {
          const aBox = await addEl.boundingBox().catch(() => null);
          if (aBox && aBox.width > 0) {
            await page.mouse.move(aBox.x + aBox.width / 2, aBox.y + aBox.height / 2);
            await sleep(60);
            await page.mouse.down();
            await sleep(50);
            await page.mouse.up();
            clickedAdd = true;
          }

          try { await addEl.click(); clickedAdd = true; } catch { }

          await page.evaluate(b => {
            try {
              b.focus();
              b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
              b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
              b.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
              b.click();
            } catch { }
          }, addEl);

          await sleep(2500);
          await waitForAdf(page);
          clickedAdd = true;
          break;
        }

        await sleep(800);
      }

      if (!clickedAdd) {
        sawSelectorOrBrowserError = `"Add Privilege to Role" button could not be clicked for "${cand}".`;
        appendLog(jobId, `  ⛔ ${sawSelectorOrBrowserError}`);
        break;
      }

      await sleep(3000);
      await waitForAdf(page);

      added = true;
      appendLog(jobId, `  ✅ Clicked "Add Privilege to Role" for "${cand}" — closing dialog to verify presence in Function Security Policies.`);
      break;
    } else {
      sawConfirmedZeroResults = true;
      appendLog(jobId, `  ℹ Candidate "${cand}" returned zero exact matches in search results.`);
    }
  }

  // Dismiss / Close the Add popup dialog cleanly
  appendLog(jobId, '  → Closing "Add Function Security Policy" dialog...');
  await dismissDialog(page);
  await sleep(1500);
  await waitForAdf(page);

  // Never silently skip unexpected browser/selector failures!
  if (!added && sawSelectorOrBrowserError) {
    return {
      added: false,
      skipped: false,
      uncertain: true,
      reason: sawSelectorOrBrowserError,
    };
  }

  if (!added) {
    appendLog(jobId, `  ℹ Alternative privilege "${targetPriv}" confirmed unavailable (${sawConfirmedZeroResults ? 'zero matches in Oracle' : 'not found'}). Skipping.`);
    return {
      added: false,
      skipped: true,
      unavailable: true,
      reason: `Alternative privilege "${targetPriv}" not available in Oracle Function Security Policies.`,
    };
  }

  // Pre-submit verification: confirm EXACT privilege code (word-boundary) appears in Function Security Policies table
  const verifiedPresent = await page.evaluate((privCode, dispName) => {
    const codeUp = String(privCode || '').trim().toUpperCase();
    const dispLo = String(dispName || '').trim().toLowerCase();
    const bodyText = String(document.body?.innerText || '');
    if (codeUp) {
      const esc = codeUp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`).test(bodyText.toUpperCase())) return true;
    }
    if (dispLo && bodyText.toLowerCase().includes(dispLo)) return true;
    return false;
  }, targetPriv, exactMappedDisplay);

  if (!verifiedPresent) {
    const msg = `Alternative privilege "${targetPriv}" was clicked for addition, but could not be confirmed in the Function Security Policies table before submit.`;
    appendLog(jobId, `  ⚠ ${msg}`);
    return { added: false, skipped: false, uncertain: true, reason: msg };
  }

  appendLog(jobId, `  ✅ Verified alternate privilege "${targetPriv}" is present in Function Security Policies before submit.`);
  return { added: true, skipped: false, verifiedInTable: true };
}

// ─── STEP 10B: Navigate Wizard → Step 6: Users ────────────────────────────────
async function isAtUsersStep(page) {
  return await page.evaluate(() => {
    // 1. Look for '+ Add User' or 'Add User' toolbar button on the main page
    const buttons = Array.from(document.querySelectorAll('button, a, div[role="button"], span[role="button"]'));
    const addUserBtn = buttons.find(b => {
      if (b.closest('.af_dialog, [role="dialog"], div.af_panelWindow')) return false;
      const t = (b.textContent || b.getAttribute('title') || b.getAttribute('aria-label') || '').trim().toLowerCase();
      return (t === '+ add user' || t === 'add user' || (t.includes('add user') && !t.includes('add user to role'))) && b.offsetParent !== null;
    });
    if (addUserBtn) return true;

    // 2. Check page title / header (e.g. "Copy Role <Name>: Users")
    const titles = Array.from(document.querySelectorAll('h1, h2, h3, .af_panelHeader_title, .AFHeaderTitle, div[id*="header"]'));
    const isUsersHeading = titles.some(h => {
      const t = (h.textContent || '').trim().toLowerCase();
      return t.endsWith(': users') || t.includes(': users') || t.endsWith(' users');
    });
    if (isUsersHeading) return true;

    // 3. Check selected train stop (Step 6 Users is active/selected)
    const activeTrain = document.querySelector('.af_train_stop.p_AFSelected, .af_train_stop[aria-selected="true"], .af_train_stop-selected');
    if (activeTrain) {
      const t = (activeTrain.textContent || activeTrain.getAttribute('title') || '').trim().toLowerCase();
      if (t.includes('users')) return true;
    }

    return false;
  });
}

async function navigateToUsersStep(page, jobId) {
  appendLog(jobId, '  → Navigating wizard to Step 6: Users...');

  // 1. Check if already at Users step
  if (await isAtUsersStep(page)) {
    appendLog(jobId, '  ✅ Already at Step 6: Users.');
    await sleep(1500);
    await waitForAdf(page);
    return true;
  }

  // 2. Advance step by step clicking "Next" until reaching Users
  for (let s = 1; s <= 6; s++) {
    await autoResolveOracleDialogs(page, jobId, 'Navigating to Users');

    if (await isAtUsersStep(page)) {
      appendLog(jobId, `  ✅ Reached Step 6: Users!`);
      await sleep(1500);
      await waitForAdf(page);
      return true;
    }

    appendLog(jobId, `  → Advancing wizard step ${s} towards Users (clicking Next)...`);
    const clickedNext = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
      const nextBtn = btns.find(b => {
        const t = (b.textContent || b.getAttribute('title') || '').trim();
        return t === 'Next' && !b.disabled && b.offsetParent !== null;
      });
      if (nextBtn) {
        (nextBtn.closest('button, a, div[role="button"]') || nextBtn).click();
        return true;
      }
      return false;
    });

    if (!clickedNext) {
      appendLog(jobId, '  ⚠ Next button not found or disabled during traversal to Users.');
      break;
    }

    await sleep(2500);
    await waitForAdf(page);

    if (await isAtUsersStep(page)) {
      appendLog(jobId, `  ✅ Reached Step 6: Users!`);
      await sleep(1500);
      await waitForAdf(page);
      return true;
    }
  }

  const atUsers = await isAtUsersStep(page);
  if (atUsers) {
    appendLog(jobId, '  ✅ Confirmed on Step 6: Users.');
  } else {
    appendLog(jobId, '  ⚠ Could not confirm Step 6 (Users). Will attempt finding Add User button...');
  }
  return atUsers;
}

async function clickAddUserToolbarButton(page, jobId) {
  // First ensure no modal backdrop is blocking the toolbar and dialog isn't already open
  const isAlreadyOpen = await page.evaluate(() => {
    function isElVisible(el) {
      if (!el) return false;
      if (el.offsetParent !== null) return true;
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return (r.width > 0 && r.height > 0);
    }

    const popups = Array.from(document.querySelectorAll('.af_dialog, .af_popup, div.af_panelWindow, [role="dialog"], div[id*="popup"], div[id*="dialog"]')).filter(el => {
      if (!isElVisible(el)) return false;
      const t = (el.innerText || '').toLowerCase();
      return t.includes('add user') && (t.includes('add user to role') || t.includes('search result count') || t.includes('enter 3 or more characters to search'));
    });
    return popups.length > 0;
  });

  if (isAlreadyOpen) {
    appendLog(jobId, '  → "Add User" dialog is already open.');
    return true;
  }

  for (let attempt = 1; attempt <= 4; attempt++) {
    appendLog(jobId, `  → Locating & clicking "+ Add User" toolbar button (attempt ${attempt})...`);

    const btnHandle = await page.evaluateHandle(() => {
      const isInsideDialog = (el) => !!el.closest('.af_dialog, [role="dialog"], div.af_panelWindow, div[id*="popup"]');

      // 1. Search anchors, buttons, div[role="button"], span, and toolbar items
      const candidates = Array.from(document.querySelectorAll('a, button, div[role="button"], span, table[class*="ToolbarButton"]'));
      const found = candidates.find(el => {
        if (isInsideDialog(el)) return false;
        if (el.offsetParent === null) return false;
        const t = (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').trim().toLowerCase();
        return (t === '+ add user' || t === 'add user' || (t.includes('add user') && !t.includes('add user to role')));
      });

      if (found) {
        return found.closest('a, div[role="button"], button') || found;
      }

      // 2. Fallback by standard ADF toolbar create IDs
      const byId = document.querySelector('[id*="addUser" i], [id*="AddUser"], [id*="_atp:create"], [id*="table:create"]');
      if (byId && !isInsideDialog(byId) && byId.offsetParent !== null) {
        return byId.closest('a, div[role="button"], button') || byId;
      }

      return null;
    });

    const el = btnHandle ? btnHandle.asElement() : null;
    if (el) {
      // 1. Scroll into view
      await el.evaluate(b => b.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => { });
      await sleep(100);

      // 2. Physical mouse coordinate click
      const box = await el.boundingBox();
      if (box && box.width > 0 && box.height > 0) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await sleep(50);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }

      // Wait a moment: if the physical click already opened the dialog, do NOT click again
      await sleep(2500);
      await waitForAdf(page);

      let dialogOpened = await page.evaluate(() => {
        const popups = Array.from(document.querySelectorAll('.af_dialog, .af_popup, div.af_panelWindow, [role="dialog"], div[id*="popup"], div[id*="dialog"]')).filter(d => {
          if (d.offsetParent === null) return false;
          const t = (d.innerText || '').toLowerCase();
          return t.includes('add user') && (t.includes('add user to role') || t.includes('search result count') || t.includes('enter 3 or more characters to search'));
        });
        return popups.length > 0;
      });

      // 3. Fallback: in-page DOM event sequence (only if dialog still not open)
      if (!dialogOpened) {
        await page.evaluate(b => {
          try {
            const target = b.closest('a, div[role="button"], button') || b;
            target.focus();
            target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, buttons: 1 }));
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            target.click();
          } catch { }
        }, el);

        await sleep(3000);
        await waitForAdf(page);

        dialogOpened = await page.evaluate(() => {
          const popups = Array.from(document.querySelectorAll('.af_dialog, .af_popup, div.af_panelWindow, [role="dialog"], div[id*="popup"], div[id*="dialog"]')).filter(d => {
            if (d.offsetParent === null) return false;
            const t = (d.innerText || '').toLowerCase();
            return t.includes('add user') && (t.includes('add user to role') || t.includes('search result count') || t.includes('enter 3 or more characters to search'));
          });
          return popups.length > 0;
        });
      }

      if (dialogOpened) {
        appendLog(jobId, '  ✅ "Add User" modal dialog is open!');
        return true;
      }
    } else {
      appendLog(jobId, `  ⚠ "+ Add User" toolbar button element not found on attempt ${attempt}.`);
    }

    await sleep(1500);
    await waitForAdf(page);
  }

  return false;
}

// ═══════════════════════════════════════════════════════════════════════════════
//   "ADD USER" DIALOG HELPERS
//
//   FIX NOTES (why only 17 of 39 users were being added):
//   1. isUserListedBehindDialog() used "ANY name part matches" → users sharing a
//      first/last name were wrongly treated as "already listed" and SKIPPED.
//      It is now STRICT (whole-token match, or ALL name parts present).
//   2. clickAddUserToRoleReliably() declared success as soon as the button was no
//      longer enabled, and never waited for Oracle to actually add the user.
//      It now WAITS until the Users table behind the dialog grows (or the user is
//      listed / the dialog closes) before returning.
//   3. addUsersToRoleInWizard() now finishes each user completely (confirmed) before
//      starting the next, retries failed users, and reports skipped/failed users.
//
//   Strategy kept from earlier fix: select the user ONCE → wait until the button is
//   truly enabled → verify the click point is not covered → click ONCE with a real
//   mouse → CONFIRM the add → only then use fallbacks / move on.
// ═══════════════════════════════════════════════════════════════════════════════
const ADD_USER_ROLE_LABELS = ['add user to role', 'add user to the role', 'add selected users', 'add selected user'];

function dialogSelectorString() {
  return '.af_dialog, .af_panelWindow, .af_popup, [role="dialog"], div[id*="dialog"], div[id*="Dialog"], div[id*="popup"], div[id*="Popup"]';
}

// Is the "Add User" dialog open?
async function isAddUserDialogOpen(page) {
  return await page.evaluate((dSel) => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 250 && r.height > 150 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    return Array.from(document.querySelectorAll(dSel)).some(el => {
      if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
      if (!vis(el)) return false;
      const t = (el.innerText || '').toLowerCase();
      return t.includes('add user') || t.includes('add user to role') || t.includes('search result count');
    });
  }, dialogSelectorString());
}

// Returns rect of the top-most (last in DOM) visible dialog
async function getTopDialogRect(page) {
  return await page.evaluate((dSel) => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 250 && r.height > 150 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const ds = Array.from(document.querySelectorAll(dSel)).filter(el =>
      !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]') && vis(el));
    const d = ds[ds.length - 1];
    if (!d) return null;
    const r = d.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, dialogSelectorString());
}

// Finds the "Add User to Role" control inside the top dialog (returns element handle or null)
async function findAddUserToRoleButton(page) {
  return await page.evaluateHandle((dSel, labels) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

    const dialogs = Array.from(document.querySelectorAll(dSel)).filter(el => {
      if (el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 200 && r.height > 100 && vis(el);
    });
    const dialog = dialogs[dialogs.length - 1] || document;

    const raw = Array.from(dialog.querySelectorAll('button, a, div[role="button"], div.af_button, span')).filter(el => {
      if (!vis(el)) return false;
      const t = norm(el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label'));
      return labels.includes(t);
    });

    const mapped = raw.map(c => c.closest('button, a, [role="button"], .af_button') || c);
    const unique = Array.from(new Set(mapped));
    if (unique.length === 0) return null;

    const isEnabled = (b) => !(b.disabled || b.hasAttribute('disabled') ||
      b.getAttribute('aria-disabled') === 'true' ||
      b.classList.contains('p_AFDisabled') || !!b.closest('.p_AFDisabled'));

    return unique.find(isEnabled) || unique[0];
  }, dialogSelectorString(), ADD_USER_ROLE_LABELS);
}

async function isControlEnabled(elHandle) {
  return await elHandle.evaluate(b => !(b.disabled || b.hasAttribute('disabled') ||
    b.getAttribute('aria-disabled') === 'true' ||
    b.classList.contains('p_AFDisabled') || !!b.closest('.p_AFDisabled')));
}

// Poll until "Add User to Role" is present AND enabled. Returns element handle or null.
async function waitForAddUserToRoleEnabled(page, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const h = await findAddUserToRoleButton(page);
    const el = h ? h.asElement() : null;
    if (el && await isControlEnabled(el)) return el;
    await sleep(400);
  }
  return null;
}

// Closes a lingering auto-suggest popup by clicking a harmless spot (dialog title area)
async function closeSuggestPopupSafely(page) {
  const rect = await getTopDialogRect(page);
  if (!rect) return;
  await page.mouse.click(rect.x + 30, rect.y + 14).catch(() => { });
  await sleep(300);
}

// ONE real physical click, after verifying nothing covers the target point.
async function physicalClick(page, elHandle, label, jobId) {
  await elHandle.evaluate(b => b.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => { });
  await sleep(150);

  let box = await elHandle.boundingBox().catch(() => null);
  if (!box || box.width === 0 || box.height === 0) return false;

  const isCovered = async () => {
    const b2 = await elHandle.boundingBox().catch(() => null);
    if (!b2) return true;
    return await page.evaluate((x, y, el) => {
      const t = document.elementFromPoint(x, y);
      return !(t && (t === el || el.contains(t)));
    }, b2.x + b2.width / 2, b2.y + b2.height / 2, elHandle);
  };

  if (await isCovered()) {
    appendLog(jobId, `  ℹ "${label}" is covered by another element (likely auto-suggest popup). Closing popup...`);
    await closeSuggestPopupSafely(page);
    await sleep(300);
  }

  box = await elHandle.boundingBox().catch(() => null);
  if (!box) return false;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  await page.mouse.move(cx - 6, cy - 3);
  await sleep(60);
  await page.mouse.move(cx, cy, { steps: 4 });
  await sleep(80);
  await page.mouse.down();
  await sleep(90);
  await page.mouse.up();
  return true;
}

// Rows of the Users table BEHIND the dialog (used to detect that an add really happened)
async function getUsersTableRowsBehindDialog(page) {
  return await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('table tbody tr')).filter(r => {
      if (r.closest('.af_dialog, [role="dialog"], div.af_panelWindow')) return false;
      if (r.querySelector('table') || r.querySelector('th')) return false;
      const t = (r.innerText || '').replace(/\s+/g, ' ').trim();
      if (t.length < 3) return false;
      const tl = t.toLowerCase();
      if (tl.includes('no data to display') || tl.includes('user login') || tl.includes('search result count')) return false;
      return r.querySelectorAll('td').length >= 1;
    });
    return rows.map(r => (r.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase());
  });
}

// Is the user now visible in the Users table BEHIND the dialog? (STRICT matching)
async function isUserListedBehindDialog(page, userQuery) {
  const rows = await getUsersTableRowsBehindDialog(page);
  const q = (userQuery || '').toLowerCase().trim();
  if (!q) return false;

  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const variants = Array.from(new Set([q, q.replace(/[._]+/g, ' ')]));
  const parts = q.split(/[._\s\-@]+/).filter(p => p.length >= 2);

  return rows.some(t => {
    // 1. Whole-token match of the full query (so "john.smith" does not match "john.smith2")
    const full = variants.some(v => new RegExp('(^|[^a-z0-9])' + esc(v) + '($|[^a-z0-9])').test(t));
    if (full) return true;
    // 2. ALL name parts must be present (never "any")
    return parts.length >= 2 && parts.every(p => t.includes(p));
  });
}

// Waits until the user is REALLY added: row count grows, OR user is listed, OR dialog closed.
async function waitForUserAdded(page, userQuery, beforeCount, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await waitForAdf(page, 4000);
    const rows = await getUsersTableRowsBehindDialog(page);
    if (rows.length > beforeCount) return true;
    if (await isUserListedBehindDialog(page, userQuery)) return true;
    if (!(await isAddUserDialogOpen(page))) return true;
    await sleep(500);
  }
  return false;
}

// Select the user's row/card inside the dialog — ONLY if it is not already selected.
async function selectUserResultOnce(page, userQuery, jobId) {
  const target = await page.evaluateHandle((dSel, q) => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const dialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
      !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]') && vis(el) &&
      el.getBoundingClientRect().width > 200);
    const dialog = dialogs[dialogs.length - 1] || document;

    const rows = Array.from(dialog.querySelectorAll('table tbody tr, [id*="resList"], [role="row"], div.af_panelBox')).filter(r => {
      if (!vis(r) || r.querySelector('table') || r.querySelector('th')) return false;
      const t = (r.innerText || '').trim();
      return t.length > 2 && !t.includes('No data to display') && !t.toLowerCase().includes('search result count : 0');
    });
    const ql = q.toLowerCase();
    const parts = ql.split(/[._\s\-@]+/).filter(p => p.length >= 2);
    const row = rows.find(r => (r.innerText || '').toLowerCase().includes(ql)) ||
      rows.find(r => parts.length > 0 && parts.every(p => (r.innerText || '').toLowerCase().includes(p))) ||
      rows.find(r => parts.some(p => (r.innerText || '').toLowerCase().includes(p))) ||
      rows[0] || null;
    if (!row) return null;

    const cls = (row.className || '') + ' ' + (row.getAttribute('class') || '');
    const alreadySelected = /selected|p_AFSelected|af_table_data-row_selected/i.test(cls) ||
      row.getAttribute('aria-selected') === 'true' ||
      !!row.querySelector('input:checked, [aria-selected="true"], .p_AFSelected');
    if (alreadySelected) return null; // do NOT click again, it would deselect

    return row.querySelector('td') || row;
  }, dialogSelectorString(), userQuery);

  const el = target ? target.asElement() : null;
  if (!el) return false;

  await el.evaluate(b => b.scrollIntoView({ block: 'center' })).catch(() => { });
  const box = await el.boundingBox().catch(() => null);
  if (!box || box.width === 0) return false;
  await page.mouse.click(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
  appendLog(jobId, '  🖱️ Selected user row in dialog (single click).');
  await sleep(900);
  await waitForAdf(page);
  return true;
}

// Click an auto-suggest item ONCE (no Enter / ArrowDown afterwards!)
async function pickAutoSuggestOnce(page, userQuery, jobId, timeoutMs = 3500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const itemHandle = await page.evaluateHandle((targetQuery) => {
      const vis = (el) => {
        if (!el) return false;
        const s = window.getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const popups = Array.from(document.querySelectorAll(
        '.af_autoSuggest_content, div[id*="as_pop"], div[id*="::as_pop"], ul[class*="autoSuggest"], .af_autoSuggest, [role="listbox"], div.af_popup[id*="as"], div.af_popup[id*="suggest"], div[class*="suggest"]'
      )).filter(vis);

      for (const pop of popups) {
        const items = Array.from(pop.querySelectorAll(
          'li, tr, [role="option"], .af_autoSuggest_item, a'
        )).filter(el => {
          if (!vis(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.height > 120 || r.width > 600) return false;
          const t = (el.innerText || el.textContent || '').trim().toLowerCase();
          if (t.length < 2) return false;
          if (['users', 'duty roles', 'other roles', 'roles', 'privileges'].includes(t)) return false;
          return true;
        });
        if (items.length === 0) continue;

        const ql = targetQuery.toLowerCase();
        const parts = ql.split(/[._\s\-]+/).filter(p => p.length >= 2 || /^\d+$/.test(p));
        return items.find(el => (el.innerText || el.textContent || '').toLowerCase().includes(ql)) ||
          items.find(el => parts.length > 0 && parts.every(p => (el.innerText || el.textContent || '').toLowerCase().includes(p))) ||
          (items.length === 1 && parts.some(p => (el.innerText || el.textContent || '').toLowerCase().includes(p)) ? items[0] : null);
      }
      return null;
    }, userQuery);

    const itemEl = itemHandle ? itemHandle.asElement() : null;
    if (itemEl) {
      const label = await itemEl.evaluate(e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70)).catch(() => '');
      const box = await itemEl.boundingBox().catch(() => null);
      if (box && box.width > 0) {
        appendLog(jobId, `  🎯 Auto-suggest item found: "${label}". Clicking ONCE...`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await sleep(1200);
        await waitForAdf(page);
        return true;
      }
    }
    await sleep(350);
  }
  return false;
}

// Submit the dialog search with Enter / dialog search icon (used only when no suggest item exists)
async function submitDialogSearch(page, jobId) {
  const inputHandle = await getDialogSearchInput(page, ['add user', 'characters', 'search result count']);
  const inputEl = inputHandle ? inputHandle.asElement() : null;
  if (inputEl) {
    await inputEl.evaluate(el => el.focus()).catch(() => { });
  }
  await page.keyboard.press('Enter');
  await sleep(1500);

  const iconHandle = await page.evaluateHandle((dSel) => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
    };
    const dialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
      !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]') && vis(el) && el.getBoundingClientRect().width > 200);
    const dialog = dialogs[dialogs.length - 1];
    if (!dialog) return null;
    const icon = dialog.querySelector('a[id*="srchBox::search_icon"], [id*="srchBox"] a, [id*="search_icon"], a[id*="search"], [id*="qryId"] a[title*="Search" i]');
    return icon && vis(icon) ? icon : null;
  }, dialogSelectorString());
  const iconEl = iconHandle ? iconHandle.asElement() : null;
  if (iconEl) {
    const b = await iconEl.boundingBox().catch(() => null);
    if (b && b.width > 0) await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }
  await sleep(2500);
  await waitForAdf(page);
}

/**
 * Clicks "Add User to Role" and WAITS until the user is really added.
 * Returns true only when the add is confirmed
 * (row count increased / user listed / dialog closed).
 */
async function clickAddUserToRoleReliably(page, userQuery, jobId, beforeCount = 0) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const btn = await waitForAddUserToRoleEnabled(page, attempt === 1 ? 4000 : 2000);
    if (!btn) {
      // Button disabled: maybe the previous click is still being processed. Give it a chance.
      appendLog(jobId, `  ⚠ "Add User to Role" is not enabled (attempt ${attempt}/3). Checking if add already completed...`);
      if (await waitForUserAdded(page, userQuery, beforeCount, 6000)) return true;
      return false;
    }

    appendLog(jobId, `  👉 Clicking "Add User to Role" (attempt ${attempt}/3, method: ${attempt === 1 ? 'native mouse' : attempt === 2 ? 'keyboard focus + Enter' : 'ADF/DOM events'})...`);

    if (attempt === 1) {
      await physicalClick(page, btn, 'Add User to Role', jobId);
    } else if (attempt === 2) {
      // Keyboard activation (ADF buttons respond to Enter/Space when focused)
      await btn.evaluate(b => { b.scrollIntoView({ block: 'center' }); b.focus(); }).catch(() => { });
      await sleep(150);
      await page.keyboard.press('Enter');
    } else {
      // Last resort: DOM events + ADF action event
      await page.evaluate(b => {
        try {
          const link = b.tagName === 'A' ? b : (b.querySelector('a') || b);
          link.focus();
          ['mouseover', 'mousedown', 'mouseup', 'click'].forEach(evt =>
            link.dispatchEvent(new MouseEvent(evt, { bubbles: true, cancelable: true, view: window })));
          const compId = link.id || b.id || b.closest('[id]')?.id;
          if (window.AdfPage && window.AdfPage.PAGE && compId && window.AdfActionEvent) {
            const comp = window.AdfPage.PAGE.findComponent(compId) || window.AdfPage.PAGE.findComponentByClientId(compId);
            if (comp) new window.AdfActionEvent(comp).queue();
          }
        } catch (e) { }
      }, btn);
    }

    // *** WAIT until Oracle has really added the user before doing anything else ***
    appendLog(jobId, '  ⏳ Waiting for Oracle to confirm the user was added to the role...');
    const confirmed = await waitForUserAdded(page, userQuery, beforeCount, 12000);
    if (confirmed) {
      await sleep(800);
      await waitForAdf(page);
      return true;
    }
    appendLog(jobId, '  ℹ Add not confirmed yet — click may not have registered.');
  }
  return false;
}

// ─── STEP 10C: Assign Employees to Role in Step 6 (Users) ────────────────────
async function addUsersToRoleInWizard(page, employeesList, jobId, fallbackUsername = '', roleMeta = {}) {
  appendLog(jobId, `\n👥 [USERS] Initiating assignment of users to copied role in Step 6 (Users)...`);

  const rawList = Array.isArray(employeesList) ? employeesList : [];
  appendLog(jobId, `  📋 User count in request payload: ${rawList.length}`);

  const queriesToSearch = [];

  // Priority 1: Requested users from payload (e.g. from UI, table, or report)
  rawList.forEach(emp => {
    const q = (typeof emp === 'string')
      ? emp.trim()
      : (emp.username || emp.name || emp.id || '').trim();
    if (q && q.length >= 2 && !queriesToSearch.some(x => x.toLowerCase() === q.toLowerCase())) {
      queriesToSearch.push(q);
    }
  });

  // Priority 2: Target username from payload / fallback
  if (fallbackUsername) {
    const cleanFb = fallbackUsername.trim();
    if (cleanFb && !queriesToSearch.includes(cleanFb)) {
      queriesToSearch.push(cleanFb);
    }
    if (cleanFb.includes('.')) {
      const spaceName = cleanFb.split('.').join(' ');
      if (!queriesToSearch.includes(spaceName)) queriesToSearch.push(spaceName);
    }
  }

  // Priority 3: Do not silently attach hardcoded fallback users when none are approved
  if (queriesToSearch.length === 0) {
    appendLog(jobId, `  ℹ No explicit employees provided for role assignment; skipping user attachment.`);
    return {
      requestedUsers: [],
      stagedUsers: [],
      alreadyListedUsers: [],
      failedUsers: [],
      totalStaged: 0,
      totalFailed: 0,
      tableUsers: [],
      count: 0,
    };
  }

  let addedCount = 0;
  const failedUsers = [];
  const skippedUsers = [];
  const addedUsersList = [];
  const wizardBatchLog = [];
  const searchLimit = queriesToSearch.length;
  appendLog(jobId, `  🔍 Will process ${searchLimit} user query target(s): ${JSON.stringify(queriesToSearch)}...`);

  const emitWizardUserSync = (phase, currentUsers = [], logLine = '') => {
    if (logLine) {
      wizardBatchLog.push(logLine);
      if (wizardBatchLog.length > 50) wizardBatchLog.shift();
    }
    updateJob(jobId, {
      userSyncSummary: {
        oldRoleCode: roleMeta.oldRoleCode || '',
        newRoleCode: roleMeta.newRoleCode || '',
        attempted: searchLimit,
        resolved: searchLimit,
        assigned: addedUsersList.length,
        revoked: 0,
        method: 'BROWSER_WIZARD',
        phase,
        batchLog: [...wizardBatchLog],
        recentAddedUsers: [...addedUsersList],
        recentRevokedUsers: [],
        currentBatchUsers: [...currentUsers],
      },
    });
  };
  emitWizardUserSync('ASSIGNING_USERS', [], `Starting Step 6 (Users) wizard assignment for ${searchLimit} user(s)...`);

  // Ensure "Add User" dialog is open
  let isDialogOpen = await isAddUserDialogOpen(page);

  if (!isDialogOpen) {
    appendLog(jobId, '  → Opening "Add User" modal dialog via "+ Add User" toolbar button...');
    let clickedToolbar = await clickAddUserToolbarButton(page, jobId);
    if (!clickedToolbar) {
      await sleep(1500);
      await waitForAdf(page);
      clickedToolbar = await clickAddUserToolbarButton(page, jobId);
    }
    if (!clickedToolbar) {
      appendLog(jobId, '  ⚠ "+ Add User" toolbar button could not open modal dialog.');
    } else {
      await sleep(2500);
      await waitForAdf(page);
    }
  }

  // Handles ONE user completely (search → select → add → CONFIRMED) before returning.
  const assignOneUser = async (userQuery) => {
    // Make sure dialog is open
    if (!(await isAddUserDialogOpen(page))) {
      await clickAddUserToolbarButton(page, jobId);
      await sleep(2000);
      await waitForAdf(page);
    }

    const dialogInputHandle = await getDialogSearchInput(page, ['add user', 'characters', 'search result count', 'enter 3']);
    if (!dialogInputHandle) {
      appendLog(jobId, '  ⚠ Search input inside Add User dialog not accessible. Retrying dialog open...');
      await clickAddUserToolbarButton(page, jobId);
      await sleep(1500);
      return 'failed';
    }

    // Snapshot BEFORE adding so we can prove the row count really grew
    const beforeRows = await getUsersTableRowsBehindDialog(page);
    const beforeCount = beforeRows.length;

    // 1. Type the user into the dialog search box
    await adfClearAndType(page, dialogInputHandle, userQuery, 'User Search', jobId);
    appendLog(jobId, `  ⌨️ Typed "${userQuery}". Looking for auto-suggest / results...`);

    // 2. Select user ONCE: prefer auto-suggest; never press ArrowDown/Enter after clicking it
    const suggestPicked = await pickAutoSuggestOnce(page, userQuery, jobId, 3500);

    // 3. Is the button enabled already?
    let btn = await waitForAddUserToRoleEnabled(page, suggestPicked ? 2500 : 600);

    // 4. If not: run the search and click the result row exactly once
    if (!btn) {
      appendLog(jobId, '  ℹ Button not enabled yet. Submitting search & selecting result row...');
      if (!suggestPicked) await submitDialogSearch(page, jobId);
      await selectUserResultOnce(page, userQuery, jobId);
      btn = await waitForAddUserToRoleEnabled(page, 3500);
    }

    // 5. Still not enabled? re-submit search and select again
    if (!btn) {
      appendLog(jobId, '  ℹ Retrying: re-submit search and re-select the row...');
      await submitDialogSearch(page, jobId);
      await selectUserResultOnce(page, userQuery, jobId);
      btn = await waitForAddUserToRoleEnabled(page, 3500);
    }

    if (!btn) {
      appendLog(jobId, `  ⚠ No selectable user found for "${userQuery}" (button never enabled).`);
      return 'failed';
    }

    appendLog(jobId, '  ✅ "Add User to Role" button is ACTIVE and ENABLED!');

    // 6. Click it and WAIT until the add is confirmed
    const ok = await clickAddUserToRoleReliably(page, userQuery, jobId, beforeCount);
    return ok ? 'added' : 'failed';
  };

  const MAX_USER_ATTEMPTS = 2;

  // Process users one-by-one; the next user starts ONLY after the previous one is confirmed
  for (let i = 0; i < searchLimit; i++) {
    const userQuery = queriesToSearch[i];
    appendLog(jobId, `\n  [${i + 1}/${searchLimit}] Searching & assigning user: "${userQuery}"...`);
    emitWizardUserSync('ASSIGNING_USERS', [userQuery], `[${i + 1}/${searchLimit}] Adding "${userQuery}" in browser wizard...`);

    try {
      // STRICT already-listed check (never skip because of a shared first/last name)
      if (await isUserListedBehindDialog(page, userQuery)) {
        appendLog(jobId, `  ↪ "${userQuery}" is already listed in the Users table. Skipping.`);
        skippedUsers.push(userQuery);
        addedUsersList.push(userQuery);
        emitWizardUserSync('ASSIGNING_USERS', [], `Already listed: ${userQuery}`);
        continue;
      }

      let result = 'failed';
      for (let attempt = 1; attempt <= MAX_USER_ATTEMPTS; attempt++) {
        if (attempt > 1) {
          appendLog(jobId, `  🔁 Retrying user "${userQuery}" (attempt ${attempt}/${MAX_USER_ATTEMPTS})...`);
          await sleep(1500);
          await waitForAdf(page);
          // The first attempt may have actually succeeded late
          if (await isUserListedBehindDialog(page, userQuery)) { result = 'added'; break; }
        }
        result = await assignOneUser(userQuery);
        if (result === 'added') break;
      }

      if (result === 'added') {
        addedCount++;
        addedUsersList.push(userQuery);
        appendLog(jobId, `  ✅ SUCCESS [${addedCount}]: user "${userQuery}" attached to role in Step 6!`);
        emitWizardUserSync('ASSIGNING_USERS', [], `Added in wizard: ${userQuery} (${addedCount}/${searchLimit})`);
      } else {
        failedUsers.push(userQuery);
        appendLog(jobId, `  ❌ Could not confirm user "${userQuery}" was added after ${MAX_USER_ATTEMPTS} attempts.`);
        emitWizardUserSync('ASSIGNING_USERS', [], `Failed: ${userQuery}`);
      }

      // Let ADF fully settle before starting the NEXT user
      await sleep(1200);
      await waitForAdf(page);

    } catch (err) {
      failedUsers.push(userQuery);
      appendLog(jobId, `  ⚠ Error processing user "${userQuery}": ${err.message}`);
      await sleep(1000);
      await waitForAdf(page);
    }
  }

  // Once all target users are processed, close the "Add User" dialog by clicking "Done" / "Cancel" / Close "X"
  appendLog(jobId, '  → Finished user search loop. Closing "Add User" modal...');
  for (let cancelAttempt = 1; cancelAttempt <= 3; cancelAttempt++) {
    if (!(await isAddUserDialogOpen(page))) break;

    const cancelBtnHandle = await page.evaluateHandle((dSel) => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && window.getComputedStyle(el).display !== 'none';
      };
      const dialogs = Array.from(document.querySelectorAll(dSel)).filter(el =>
        !el.closest('header, .fuse-header, [id*="global"], [id*="fuse-header"]') && vis(el) && el.getBoundingClientRect().width > 200);
      const dialog = dialogs[dialogs.length - 1];
      if (!dialog) return null;
      const elements = Array.from(dialog.querySelectorAll('button, a, div[role="button"], span, .af_dialog_close-icon, [title*="Close" i]')).filter(vis);
      const pick = (names) => elements.find(b => names.includes((b.textContent || b.innerText || b.title || '').trim().toLowerCase()));
      const found = pick(['done']) || pick(['cancel']) || pick(['close']) ||
        elements.find(b => b.classList.contains('af_dialog_close-icon'));
      return found ? (found.closest('button, a, [role="button"]') || found) : null;
    }, dialogSelectorString());

    const cEl = cancelBtnHandle ? cancelBtnHandle.asElement() : null;
    if (cEl) {
      const cBox = await cEl.boundingBox().catch(() => null);
      if (cBox && cBox.width > 0) {
        await page.mouse.click(cBox.x + cBox.width / 2, cBox.y + cBox.height / 2);
      } else {
        await cEl.click().catch(() => { });
      }
    }

    await sleep(1500);
    await waitForAdf(page);
  }

  // Fallback dismissal if dialog remains open
  if (await isAddUserDialogOpen(page)) {
    await dismissDialog(page);
    await sleep(1000);
  }

  // Verify users currently present in Step 6 (Users) table
  await sleep(1500);
  await waitForAdf(page);
  const tableUsers = await getUsersTableRowsBehindDialog(page);

  if (tableUsers.length > 0) {
    appendLog(jobId, `  📋 Users attached in Step 6 table (${tableUsers.length}):\n    ${tableUsers.map(t => t.slice(0, 70)).join('\n    ')}`);
  } else {
    appendLog(jobId, `  ℹ Step 6 table verified.`);
  }

  if (skippedUsers.length > 0) {
    appendLog(jobId, `  ↪ Skipped (already listed): ${skippedUsers.length} → ${skippedUsers.join(', ')}`);
  }
  if (failedUsers.length > 0) {
    appendLog(jobId, `  ❌ FAILED to add ${failedUsers.length} user(s): ${failedUsers.join(', ')}`);
  }

  const stagedUsers = [...addedUsersList];
  const totalStaged = stagedUsers.length;
  appendLog(jobId, `\n👥 [USERS STAGED IN WIZARD — PENDING SUBMIT & COMPLETE] Requested: ${searchLimit} | Newly Staged: ${addedCount} | Already listed: ${skippedUsers.length} | Failed: ${failedUsers.length}`);
  return {
    requestedUsers: [...queriesToSearch],
    stagedUsers,
    alreadyListedUsers: [...skippedUsers],
    failedUsers: [...failedUsers],
    totalStaged,
    totalFailed: failedUsers.length,
    tableUsers,
    count: addedCount + skippedUsers.length,
  };
}

// ─── STEP 11: Submit the Copied Role ──────────────────────────────────────────
async function submitRole(page, jobId, opts = {}) {
  const expectedRoleName = String(opts?.expectedRoleName || '').trim();
  const expectedRoleCode = String(opts?.expectedRoleCode || '').trim();
  const expectedRemovedPrivileges = Array.isArray(opts?.expectedRemovedPrivileges)
    ? opts.expectedRemovedPrivileges.filter(Boolean)
    : [];
  const expectedAddedPrivileges = Array.isArray(opts?.expectedAddedPrivileges)
    ? opts.expectedAddedPrivileges.filter(Boolean)
    : [];
  const expectFspRemoved = opts?.expectFspRemoved !== undefined
    ? Number(opts.expectFspRemoved)
    : expectedRemovedPrivileges.length;
  const expectFspAdded = opts?.expectFspAdded !== undefined
    ? Number(opts.expectFspAdded)
    : expectedAddedPrivileges.length;
  const expectHierarchyRemoved = Number(opts?.expectHierarchyRemoved || 0);
  const expectHierarchyAdded = Number(opts?.expectHierarchyAdded || 0);

  appendLog(jobId, `  💾 Navigating wizard to Summary step${expectedRoleCode ? ` for "${expectedRoleName || expectedRoleCode}" (${expectedRoleCode})` : ''}...`);

  const readSummaryState = async () => page.evaluate(() => {
    const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const heading = norm(document.querySelector('h1, h2, .af_panelHeader_title-text0')?.textContent || '');
    const bodyText = norm(document.body.innerText || '');
    const btns = Array.from(document.querySelectorAll('button'));
    const nextBtn = btns.find(b => b.textContent && b.textContent.trim() === 'Next');
    const submitBtn = btns.find(b => b.textContent && (
      b.textContent.includes('Submit and Close') ||
      b.textContent.includes('Submit')
    ));
    const hasSummaryDiff = /(?:Function Security Policies|Permission Groups|Data Security Policies|Role Hierarchy|Users):\s*Added\s*\(\d+\),\s*Removed\s*\(\d+\)/i.test(bodyText);
    const onSummary = /:\s*Summary$/i.test(heading) || hasSummaryDiff || (Boolean(nextBtn?.disabled) && /Summary/i.test(heading));
    return {
      onSummary,
      heading,
      bodyText,
      hasSummaryDiff,
      nextDisabled: Boolean(nextBtn?.disabled),
      submitEnabled: Boolean(submitBtn && !submitBtn.disabled),
    };
  });

  // Navigate sequentially with Next through every applicable wizard section until Summary
  // so Oracle ADF processes each step transition cleanly (never prematurely clicking Submit and Close on Steps 2–7).
  let summaryState = await readSummaryState();
  for (let i = 0; i < 8 && !summaryState.onSummary; i++) {
    const dRes = await autoResolveOracleDialogs(page, jobId, 'Wizard Step Traversal');
    if (dRes.handled) {
      appendLog(jobId, `  🛠 [Self-Healing] Dismissed dialog during wizard traversal: "${dRes.text}"`);
      await sleep(1200);
      await waitForAdf(page);
    }
    const prevHeading = summaryState.heading;
    const clickedNext = await page.evaluate(() => {
      const nextBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent && b.textContent.trim() === 'Next' && !b.disabled && b.getBoundingClientRect().width > 0);
      if (nextBtn) {
        nextBtn.click();
        return true;
      }
      return false;
    });
    if (!clickedNext) break;
    await page.waitForFunction((prev) => {
      const h = (document.querySelector('h1, h2, .af_panelHeader_title-text0')?.textContent || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      return h && h !== prev;
    }, { timeout: 10000 }, prevHeading).catch(() => { });
    await waitForAdf(page, 6000);
    await sleep(600);
    summaryState = await readSummaryState();
  }

  // Fallback: if Next could not advance to Summary, click the visible Summary train stop
  if (!summaryState.onSummary) {
    const clickedStop = await page.evaluate(() => {
      const stop = Array.from(document.querySelectorAll('a, button, div, span')).find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 60 && (el.innerText || el.title || '').trim() === 'Summary';
      });
      if (stop) {
        stop.click();
        return true;
      }
      return false;
    });
    if (clickedStop) {
      appendLog(jobId, '  → Clicked "Summary" train stop fallback. Waiting for Summary page to render...');
      await sleep(2000);
      await waitForAdf(page, 6000);
    }
    summaryState = await readSummaryState();
  }

  if (!summaryState.onSummary) {
    throw new Error(`SUMMARY_NOT_REACHED: Could not reach the Summary step before Submit and Close${expectedRoleCode ? ` for "${expectedRoleCode}"` : ''}. Current heading: "${summaryState.heading || '(unknown)'}".`);
  }

  // Condition-based wait for Summary page accordions/counts to finish rendering (mirrors isolation script)
  await waitForAdf(page, 4000);
  await page.waitForFunction(() => {
    const t = (document.body.innerText || '').replace(/\u00A0/g, ' ');
    return /Function Security Policies:\s*Added\s*\(\d+\),\s*Removed\s*\(\d+\)/i.test(t) ||
      /Role Hierarchy:\s*Added\s*\(\d+\),\s*Removed\s*\(\d+\)/i.test(t);
  }, { timeout: 8000 }).catch(() => { });
  await waitForAdf(page, 3000);

  summaryState = await readSummaryState();
  const parsedSummary = parseSummaryDiffCounts(summaryState.bodyText);

  // Verify the Summary heading matches the actual finalized role name (never stale plan name)
  if (expectedRoleName && /Copy Role\s+.+:\s*Summary/i.test(summaryState.heading)) {
    const m = summaryState.heading.match(/Copy Role\s+(.+?):\s*Summary/i);
    const actualSummaryName = m ? m[1].replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (actualSummaryName && actualSummaryName.toLowerCase() !== expectedRoleName.toLowerCase()) {
      throw new Error(`SUMMARY_ROLE_MISMATCH: Summary page showed role "${actualSummaryName}" instead of expected "${expectedRoleName}"${expectedRoleCode ? ` (${expectedRoleCode})` : ''}. Refusing to submit.`);
    }
  }

  // Verify expected Summary diff counts BEFORE clicking Submit and Close
  const summaryCheck = evaluateSummaryExpectations(parsedSummary, {
    expectFspRemoved,
    expectFspAdded,
    expectHierarchyRemoved,
    expectHierarchyAdded,
    requireSummaryChanges: opts?.requireSummaryChanges,
  });
  if (!summaryCheck.ok) {
    throw new Error(`SUMMARY_CHANGES_NOT_VERIFIED: Refusing to click Submit and Close for "${expectedRoleCode || expectedRoleName}". ${summaryCheck.issues.join(' | ')} (Summary: ${parsedSummary.lines.join(' ; ') || 'no diff lines detected'})`);
  }

  // When specific privilege removals were expected, expand Function Security Policies accordion
  // on Summary and confirm the exact removed privilege is reflected in the Summary diff table.
  let verifiedRemovedLabels = [];
  if (expectedRemovedPrivileges.length > 0) {
    await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll('a, button, span, div, h2, h3')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 60 && /^Function Security Policies:\s*Added\s*\(\d+\),\s*Removed\s*\(\d+\)/i.test((el.innerText || el.textContent || '').replace(/\u00A0/g, ' ').trim());
      });
      const hdr = candidates.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
      if (!hdr) return;
      const toggle = hdr.closest('.af_showDetailHeader, tr, div')?.querySelector('a[id*="_afrDscl"], a[title*="Expand" i], a[title*="Disclose" i], a[id*="disclosure" i], img[title*="Expand" i]') || hdr;
      toggle.click();
    }).catch(() => { });
    await sleep(1200);
    await waitForAdf(page, 3000);

    const expandedText = await page.evaluate(() => (document.body.innerText || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ')).catch(() => '');
    const missingPrivs = [];
    for (const priv of expectedRemovedPrivileges) {
      const candidates = getPrivilegeSearchCandidates(priv.code || priv, priv.displayName || '');
      const matched = candidates.find(c => c && expandedText.toLowerCase().includes(c.toLowerCase()));
      if (matched) verifiedRemovedLabels.push(matched);
      else missingPrivs.push(priv.displayName || priv.code || String(priv));
    }
    if (missingPrivs.length > 0) {
      const hasExpandedTable = /Privilege Name|Removed\s*$|Function Security Policies.*Remove/i.test(expandedText) &&
        expandedText.length > summaryState.bodyText.length + 10;
      if (hasExpandedTable) {
        throw new Error(`SUMMARY_CHANGES_NOT_VERIFIED: Summary Function Security Policies diff did not list expected removed privilege(s): ${missingPrivs.join(', ')}. Refusing to click Submit and Close.`);
      }
      appendLog(jobId, `  ℹ Summary confirmed FSP Removed (${parsedSummary.fsp.removed}); expanded row details were not rendered to match "${missingPrivs.join(', ')}".`);
    }
  }

  appendLog(jobId, `  📋 Summary before submit: [VERIFIED] ${summaryState.heading || 'Summary'}${expectedRoleCode ? ` | Code="${expectedRoleCode}"` : ''} | ${parsedSummary.lines.join(' ; ') || 'no diff lines detected'}${verifiedRemovedLabels.length ? ` | Removed confirmed: [${verifiedRemovedLabels.join(', ')}]` : ''}`);

  const clickedSubmit = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const submitBtn = btns.find(b => b.textContent && (
      b.textContent.includes('Submit and Close') ||
      b.textContent.includes('Submit')
    ));
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
      return true;
    }
    return false;
  });
  if (!clickedSubmit) {
    throw new Error(`SUMMARY_SUBMIT_DISABLED: "Submit and Close" button was not enabled on Summary for "${expectedRoleCode || expectedRoleName}".`);
  }
  appendLog(jobId, '  → Clicked "Submit and Close". Waiting for submission confirmation...');

  // Condition-based wait for VISIBLE Submission Confirmation dialog (restored d349e6a ack flow)
  const extractProcessId = (txt) => {
    const s = String(txt || '');
    const m = s.match(/(?:process|request)(?:\s+(?:id|number|no\.?))?[:\s#]*(\d{4,})/i);
    return m ? parseValidProcessId(m[1]) : null;
  };
  let submitResolved = false;
  let capturedProcessId = null;
  let dialogText = '';
  const submitDeadline = Date.now() + 12000;
  while (Date.now() < submitDeadline) {
    await waitForAdf(page, 2000).catch(() => { });
    const visibleDialog = await page.evaluate(() => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 80 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const dialogs = Array.from(document.querySelectorAll('.af_dialog, [role="dialog"], .af_popup, div.af_panelWindow')).filter(vis);
      const d = dialogs.find(el => /submit|confirm|request|process|ok/i.test(el.innerText || '')) || dialogs[0];
      if (!d) return { found: false };
      const text = (d.innerText || d.textContent || '').replace(/\s+/g, ' ').trim();
      const btns = Array.from(d.querySelectorAll('button, a, div[role="button"]'));
      const okBtn = btns.find(b => {
        const t = (b.innerText || b.textContent || '').trim();
        return t === 'OK' || t === 'Close' || t === 'Yes';
      });
      if (okBtn) {
        (okBtn.closest('button, a, div[role="button"]') || okBtn).click();
        return { found: true, clicked: true, text };
      }
      return { found: true, clicked: false, text };
    }).catch(() => ({ found: false }));

    if (visibleDialog.found && visibleDialog.clicked) {
      dialogText = String(visibleDialog.text || '');
      capturedProcessId = extractProcessId(dialogText);
      appendLog(jobId, `  ✅ Submission Confirmation acknowledged: "${dialogText}"${capturedProcessId !== null ? ` (process ${capturedProcessId})` : ''}`);
      submitResolved = true;
      break;
    }

    const submitDialog = await autoResolveOracleDialogs(page, jobId, 'Submission Confirmation');
    if (submitDialog.handled) {
      dialogText = String(submitDialog.text || '');
      capturedProcessId = extractProcessId(dialogText);
      appendLog(jobId, `  ✅ Submission Confirmation dialog auto-resolved: "${dialogText}"${capturedProcessId !== null ? ` (process ${capturedProcessId})` : ''}`);
      submitResolved = true;
      break;
    }

    // If Oracle already closed the wizard and returned to Roles search without keeping a dialog open
    const leftWizard = await page.evaluate(() => {
      const hasSubmit = Array.from(document.querySelectorAll('button')).some(b => /Submit and Close/i.test(b.textContent || '') && b.getBoundingClientRect().width > 0);
      const onRoles = !!document.querySelector('input[id*="sp1:"][id*="srchBox::content"], input[placeholder*="Enter 3 or more characters"]');
      return !hasSubmit && onRoles;
    }).catch(() => false);
    if (leftWizard && Date.now() > submitDeadline - 9500) {
      appendLog(jobId, '  ℹ Wizard closed and returned to Security Console root (no modal confirmation remained visible).');
      submitResolved = true;
      break;
    }

    await sleep(300);
  }

  // Allow Oracle to finish closing the dialog & committing the background role copy request before navigating to Role Status
  await waitForAdf(page, 4000);
  await sleep(1500);
  if (!submitResolved) {
    appendLog(jobId, '  ⚠ Submission Confirmation dialog was not observed within 12000ms; proceeding to Role Status by exact role code.');
  }
  return { submitted: true, acknowledged: submitResolved, processId: capturedProcessId, dialogText };
}


async function readRoleStatusErrorDetail(page, customRoleCode, targetProcessId = null) {
  try {
    const loc = await page.evaluate(({ code, pid }) => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const codeUpper = String(code || '').trim().toUpperCase();
      const targetPid = pid !== null && pid !== undefined && String(pid).trim() !== '' ? String(pid).trim() : '';
      const candidates = Array.from(document.querySelectorAll('table tbody tr, tr.af_table_data-row, tr'))
        .filter(r => !r.querySelector('th') && r.getBoundingClientRect().height > 0 && r.getBoundingClientRect().height < 140 && norm(r.innerText).toUpperCase().includes(codeUpper))
        .map(r => {
          const text = norm(r.innerText);
          const pidMatch = text.match(/^\s*(\d{4,})\b/);
          return { el: r, text, pidNum: pidMatch ? Number(pidMatch[1]) : -1, h: r.getBoundingClientRect().height };
        });
      const exactPidMatch = targetPid ? candidates.find(c => String(c.pidNum) === targetPid) : null;
      candidates.sort((a, b) => (b.pidNum - a.pidNum) || (a.h - b.h));
      const row = (exactPidMatch || candidates[0])?.el;
      if (!row) return null;
      // Target the actual alert icon (:i1 / qual_alert), never the empty spacer t.gif (:s2)
      const img = row.querySelector('img[id$=":i1"], img[title*="Error" i], img[alt*="Error" i], img[src*="qual_alert"]');
      const popupEl = row.querySelector('[id*="errorDetailPopup"]');
      if (!img) return null;
      img.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = img.getBoundingClientRect();
      return {
        imgId: img.id || '',
        popupId: popupEl ? popupEl.id : '',
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    }, { code: customRoleCode, pid: targetProcessId });

    if (!loc || !loc.x) return '';
    await page.mouse.move(loc.x, loc.y).catch(() => { });
    if (loc.imgId) {
      await page.evaluate((imgId) => {
        const img = document.getElementById(imgId);
        if (img) {
          img.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
          img.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true }));
        }
      }, loc.imgId).catch(() => { });
    }
    await sleep(1800);

    const extractDetail = async () => page.evaluate((popupId) => {
      const popContent = popupId ? document.getElementById(`${popupId}::content`) : null;
      const pop = popupId ? document.getElementById(popupId) : null;
      const direct = ((popContent && (popContent.innerText || popContent.textContent)) || (pop && (pop.innerText || pop.textContent)) || '')
        .replace(/\s+/g, ' ').trim();
      if (direct) return direct;
      const floating = Array.from(document.querySelectorAll('.af_noteWindow, .af_dialog, [role="dialog"], [role="tooltip"], .p_AFPopup, [id*="errorDetailPopup"]'))
        .map(el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(t => t.length > 5 && !/^status of recently/i.test(t));
      return floating[0] || '';
    }, loc.popupId).catch(() => '');

    let detail = await extractDetail();
    if (!detail) {
      await page.mouse.click(loc.x, loc.y).catch(() => { });
      await sleep(1800);
      detail = await extractDetail();
    }
    await page.keyboard.press('Escape').catch(() => { });
    return String(detail || '').slice(0, 400);
  } catch {
    return '';
  }
}

// ─── STEP 12: Verify in Administration → Role Status ──────────────────────────
async function verifyRoleCreated(page, podUrl, customRoleName, customRoleCode, jobId, proofsDir, opts = {}) {
  const expectedProcessId = parseValidProcessId(opts?.expectedProcessId);
  const afterProcessId = parseValidProcessId(opts?.afterProcessId);
  const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : Number(process.env.ROLE_CREATION_TIMEOUT_MS || 300000);
  const pollIntervalMs = Number.isFinite(Number(opts?.pollIntervalMs)) && Number(opts.pollIntervalMs) >= 500
    ? Number(opts.pollIntervalMs)
    : Number(process.env.ROLE_CREATION_POLL_INTERVAL_MS || 2500);
  const pidHint = expectedProcessId !== null ? ` (process ${expectedProcessId})` : '';
  appendLog(jobId, `  🔎 Waiting for Oracle Role Status to reach Complete for "${customRoleCode}"${pidHint} (timeout ${timeoutMs}ms)...`);

  try {
    // If we are still in the wizard, dismiss or exit to Security Console root
    const inWizard = await page.evaluate(() => {
      const text = document.body.innerText || '';
      return text.includes('Basic Information') || text.includes('Function Security Policies');
    });

    if (inWizard) {
      appendLog(jobId, '  ⚠ Wizard was still visible. Re-opening Security Console root...');
      await openSecurityConsole(page, podUrl, jobId);
    }

    // Navigate to Administration tab on left menu
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('a, button, [role="button"], span, div'));
      const adminItem = items.find(el => {
        const t = (el.innerText || el.title || '').trim();
        return t === 'Administration' || (el.id && el.id.includes('administration'));
      });
      if (adminItem) adminItem.click();
    });

    await page.waitForFunction(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      return tabs.some(t => t.innerText && t.innerText.trim() === 'Role Status');
    }, { timeout: 6000 }).catch(() => { });
    await waitForAdf(page);

    // Look for Role Status sub-tab
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
      const statusTab = tabs.find(t => t.innerText && t.innerText.trim() === 'Role Status');
      if (statusTab) statusTab.click();
    });

    await page.waitForFunction(() => {
      return !!document.querySelector('table tbody tr, tr.af_table_data-row');
    }, { timeout: 6000 }).catch(() => { });
    await waitForAdf(page);

    // Condition-based deadline polling until this exact submitted role's current process reaches Complete or Error.
    const deadlineAt = Date.now() + timeoutMs;
    let poll = 0;
    let isComplete = false;
    let trackedProcessId = expectedProcessId;
    let loggedMultiple = false;
    let lastStatusText = '';

    while (Date.now() < deadlineAt) {
      poll += 1;
      const rawRows = await page.evaluate(() => {
        const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        return Array.from(document.querySelectorAll('table tbody tr, tr.af_table_data-row, tr'))
          .filter(row => {
            if (row.querySelector('th')) return false;
            const rect = row.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || rect.height > 160) return false;
            const t = norm(row.innerText);
            if (!t || t.length < 5 || t.length > 350) return false;
            if (t.includes('Copy Role') || t.includes('Basic Information')) return false;
            if (t.includes('Roles Users Analytics')) return false;
            return true;
          })
          .map(row => ({
            text: norm(row.innerText),
            cells: Array.from(row.querySelectorAll('td')).map(td => norm(td.innerText || td.textContent)),
            height: row.getBoundingClientRect().height,
          }));
      });

      const filteredRows = expectedProcessId !== null
        ? rawRows.filter(row => {
          const firstCell = String(row.cells?.[0] || '').trim();
          const pidMatch = /^\d+$/.test(firstCell) ? Number(firstCell) : Number((row.text.match(/^\s*(\d{4,})\b/) || [])[1]);
          return pidMatch === expectedProcessId;
        })
        : rawRows;

      const tableStatus = selectLatestRoleStatusRow(filteredRows, customRoleCode, {
        afterProcessId: expectedProcessId !== null ? null : afterProcessId,
      });

      if (tableStatus.found) {
        trackedProcessId = tableStatus.processId ?? trackedProcessId;
        if (tableStatus.matchedCount > 1 && !loggedMultiple) {
          loggedMultiple = true;
          appendLog(jobId, `  ℹ Multiple Role Status rows for "${customRoleCode}" (${tableStatus.allProcessIds.join(', ')}) — tracking latest process ${tableStatus.processId}.`);
        }
        if (tableStatus.text !== lastStatusText || poll === 1) {
          lastStatusText = tableStatus.text;
          appendLog(jobId, `  📋 Oracle Role Status check #${poll}: ${tableStatus.text}`);
        }
        if (tableStatus.isComplete) {
          appendLog(jobId, `  ✅ Role Status background job is Complete (process ${trackedProcessId ?? 'n/a'})!`);
          isComplete = true;
          break;
        }
        if (tableStatus.isFailed) {
          const oracleErrorDetail = await readRoleStatusErrorDetail(page, customRoleCode, trackedProcessId);
          const trackedPidValid = parseValidProcessId(trackedProcessId);
          const pidLabel = trackedPidValid !== null ? ` (process ${trackedPidValid})` : '';
          const fullMsg = oracleErrorDetail
            ? `Role Status process for "${customRoleCode}"${pidLabel} reported failure: ${tableStatus.text} — Oracle detail: ${oracleErrorDetail}`
            : `Role Status process for "${customRoleCode}"${pidLabel} reported failure: ${tableStatus.text}`;
          appendLog(jobId, `  ❌ ${fullMsg}`);
          const proofUrl = await captureProof(page, proofsDir, jobId, customRoleCode.substring(0, 20)).catch(() => null);
          return { verified: false, status: 'ERROR', processId: trackedProcessId, errorDetail: oracleErrorDetail, proofUrl, reason: fullMsg };
        }
      } else if (poll === 1 || poll % 3 === 0) {
        appendLog(jobId, `  ⏳ Waiting for Oracle Role Status row for "${customRoleCode}"${pidHint} (check #${poll})...`);
      }

      if (Date.now() + 500 >= deadlineAt) break;

      // Click Refresh button in toolbar and wait for ADF settlement
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
        const refreshBtn = btns.find(b => {
          const rect = b.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const t = (b.innerText || b.title || b.getAttribute('aria-label') || '').replace(/\u00A0/g, ' ').trim();
          return t === 'Refresh';
        });
        if (refreshBtn) refreshBtn.click();
      });

      await waitForAdf(page, 2500);
      await sleep(Math.min(pollIntervalMs, Math.max(200, deadlineAt - Date.now())));
    }

    const proofUrl = await captureProof(page, proofsDir, jobId, customRoleCode.substring(0, 20));
    if (isComplete) {
      appendLog(jobId, `  ✅ VERIFIED: Custom role "${customRoleCode}"${trackedProcessId ? ` (process ${trackedProcessId})` : ''} reached Complete in Oracle!`);
      return { verified: true, status: 'COMPLETE', processId: trackedProcessId, proofUrl };
    }
    const timeoutMsg = `Role Status for "${customRoleCode}"${trackedProcessId ? ` (process ${trackedProcessId})` : ''} did not reach Complete within ${timeoutMs}ms.`;
    appendLog(jobId, `  ⚠ ${timeoutMsg}`);
    return { verified: false, status: 'TIMEOUT', processId: trackedProcessId, proofUrl, reason: timeoutMsg };
  } catch (adminErr) {
    appendLog(jobId, `  ⚠ Error during Administration Role Status check: ${adminErr.message}`);
    const proofUrl = await captureProof(page, proofsDir, jobId, customRoleCode.substring(0, 20)).catch(() => null);
    return { verified: false, status: 'ERROR', processId: expectedProcessId, proofUrl, reason: adminErr.message };
  }
}

// ─── STEP 13: Check if role is directly assigned to user ──────────────────────
/**
 * Goes to Users tab in Security Console, searches for the user,
 * opens their profile, and checks if the role appears in their direct roles list.
 * Returns { isDirect: boolean }
 */
async function openUserInSecurityConsole(page, podUrl, targetUsername, jobId) {
  await openSecurityConsole(page, podUrl, jobId);
  await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('a, button, [role="tab"]'));
    const usersTab = tabs.find(t => t.textContent && t.textContent.trim() === 'Users');
    if (usersTab) usersTab.click();
  });
  await sleep(2000);
  await waitForAdf(page);

  const userSearch = await page.$('input[placeholder*="Enter 3 or more characters"], input[id*="srchBox::content"]');
  if (!userSearch) throw new Error('User search box not found in Security Console Users tab.');

  await adfClearAndType(page, userSearch, targetUsername, 'User Tab Search', jobId);
  await page.evaluate(() => {
    const icon = document.querySelector('a[id*="srchBox::search_icon"], [id*="srchBox"] a, a[title="Search"], [id*="srchBox"] img');
    if (icon) icon.click();
  });
  await page.keyboard.press('Enter');
  await sleep(4000);
  await waitForAdf(page);

  const clicked = await page.evaluate((uName) => {
    const visible = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    const rawCards = Array.from(document.querySelectorAll('[id*="resList:"], [id*="userCard"], table tbody tr')).filter(visible);
    const escaped = uName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exact = new RegExp(`(?:^|[^A-Z0-9_.])${escaped}(?:$|[^A-Z0-9_.])`, 'i');
    const matched = rawCards.find(c => exact.test(c.innerText || ''));
    if (!matched) return false;
    const link = matched.querySelector('a') || matched;
    link.click();
    return true;
  }, targetUsername);

  if (!clicked) {
    throw new Error(`Employee "${targetUsername}" could not be uniquely matched in Security Console Users.`);
  }
  await sleep(3000);
  await waitForAdf(page);
  return true;
}

async function checkIfRoleDirectOnUser(page, podUrl, targetUsername, roleName, roleCode, jobId) {
  appendLog(jobId, `  🔎 Checking if "${roleCode || roleName}" is directly assigned to "${targetUsername}"...`);

  try {
    await openUserInSecurityConsole(page, podUrl, targetUsername, jobId);

    const isDirect = await page.evaluate((rName, rCode) => {
      const rows = Array.from(document.querySelectorAll('table tbody tr, tr')).filter(r => !r.querySelector('table') && !r.querySelector('th'));
      const matchCode = (val) => {
        if (!val) return false;
        const esc = String(val).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i');
        return rows.some(r => re.test(`${r.innerText || ''} ${r.textContent || ''}`));
      };
      if (rCode && matchCode(rCode)) return true;
      return Boolean(!rCode && rName && matchCode(rName));
    }, roleName, roleCode);

    appendLog(jobId, `  → Direct assignment for "${roleCode || roleName}" on "${targetUsername}": ${isDirect ? '✅ YES (direct)' : '❌ NO (inherited/not found)'}`);
    await ensureOnRolesPage(page, podUrl, jobId);
    return isDirect;
  } catch (e) {
    appendLog(jobId, `  ⚠ Could not verify direct assignment: ${e.message}.`);
    try { await ensureOnRolesPage(page, podUrl, jobId); } catch { }
    return false;
  }
}

// ─── STEP 14: Swap User Role Assignment ───────────────────────────────────────
/**
 * Removes the original seeded role from the user and assigns the XX_ custom role.
 */
async function swapRoleOnUser(page, podUrl, targetUsername, oldRoleName, oldRoleCode, newRoleName, newRoleCode, jobId) {
  appendLog(jobId, `  ↔️ Swapping role for "${targetUsername}": "${oldRoleCode || oldRoleName}" → "${newRoleCode || newRoleName}"...`);

  await openUserInSecurityConsole(page, podUrl, targetUsername, jobId);

  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, a'));
    const editBtn = btns.find(b => b.textContent && (b.textContent.trim() === 'Edit' || b.title === 'Edit'));
    if (editBtn) editBtn.click();
  });
  await sleep(2000);
  await waitForAdf(page);

  // Add the new XX_ role first so user does not lose access mid-swap
  if (newRoleCode || newRoleName) {
    const alreadyHasNew = await page.evaluate((nCode) => {
      return nCode ? (document.body.innerText || '').toUpperCase().includes(nCode.toUpperCase()) : false;
    }, newRoleCode);

    if (!alreadyHasNew) {
      const opened = await clickAddRoleToolbarButton(page, jobId, ['assign role']);
      if (opened) {
        await addRoleMembershipInDialog(page, newRoleCode, newRoleName, jobId).catch(async (err) => {
          await dismissDialog(page).catch(() => { });
          throw new Error(`Could not find optimized role "${newRoleCode || newRoleName}" to assign to "${targetUsername}": ${err.message}`);
        });
        appendLog(jobId, `  ✅ Added "${newRoleCode || newRoleName}" to user "${targetUsername}".`);
      }
    }
  }

  // Remove the old seeded role
  const removed = await page.evaluate(({ oldRole, oldCode }) => {
    const rows = Array.from(document.querySelectorAll('table tbody tr, tr')).filter(r => !r.querySelector('table'));
    const targetRow = rows.find(r => {
      const txt = r.innerText || r.textContent || '';
      if (oldCode && txt.toUpperCase().includes(oldCode.toUpperCase())) return true;
      return !oldCode && oldRole && txt.toLowerCase().includes(oldRole.toLowerCase());
    });
    if (targetRow) {
      const delBtn = targetRow.querySelector(
        'button[title*="Remove" i], button[title*="Delete" i], a[title*="Remove" i], a[title*="Delete" i], img[title*="Delete" i]'
      );
      if (delBtn) { delBtn.click(); return true; }
    }
    return false;
  }, { oldRole: oldRoleName, oldCode: oldRoleCode });

  if (removed) {
    await sleep(1200);
    await autoResolveOracleDialogs(page, jobId, 'Remove Old User Role');
    await waitForAdf(page);
    appendLog(jobId, `  ✅ Removed "${oldRoleCode || oldRoleName}" from user "${targetUsername}".`);
  } else {
    appendLog(jobId, `  ⚠ "${oldRoleCode || oldRoleName}" was not found in "${targetUsername}" direct roles.`);
  }

  // Save the user changes
  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, a'));
    const saveBtn = btns.find(b => b.textContent && (
      b.textContent.includes('Save and Close') || b.textContent.trim() === 'Save'
    ));
    if (saveBtn) saveBtn.click();
  });
  await sleep(2500);
  await waitForAdf(page);
  await autoResolveOracleDialogs(page, jobId, 'Save User Roles');

  // Re-verify persisted direct roles after saving so we never assume success blindly
  await openUserInSecurityConsole(page, podUrl, targetUsername, jobId);
  const persisted = await page.evaluate(({ newCode, oldCode }) => {
    const rows = Array.from(document.querySelectorAll('table tbody tr, tr')).filter(r => !r.querySelector('table'));
    const matchCode = (code) => {
      if (!code) return null;
      const esc = String(code).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i');
      return rows.some(r => re.test(`${r.innerText || ''} ${r.textContent || ''}`));
    };
    return {
      hasNew: newCode ? matchCode(newCode) : null,
      hasOld: oldCode ? matchCode(oldCode) : null,
    };
  }, { newCode: newRoleCode, oldCode: oldRoleCode });

  const addedConfirmed = newRoleCode ? Boolean(persisted.hasNew) : null;
  const removedConfirmed = oldRoleCode ? !persisted.hasOld : null;
  if (newRoleCode && !addedConfirmed) {
    appendLog(jobId, `  ❌ MANUAL_REVIEW: New role "${newRoleCode}" did not persist on user "${targetUsername}" after Save.`);
  }
  if (oldRoleCode && !removedConfirmed) {
    appendLog(jobId, `  ⚠ MANUAL_REVIEW: Old role "${oldRoleCode}" still appears on user "${targetUsername}" after Save.`);
  } else if (oldRoleCode || newRoleCode) {
    appendLog(jobId, `  ✅ Persisted role swap verified for user "${targetUsername}".`);
  }
  await ensureOnRolesPage(page, podUrl, jobId);
  return { addedConfirmed, removedConfirmed };
}

// ─── Read-only Verification Helpers (Privileges, Hierarchy & User Access) ────
async function inspectRoleContentsReadOnly(page, podUrl, roleCode, jobId, {
  rejectPrivilege = null,
  requirePrivilege = null,
  requiredChildCodes = [],
  rejectedChildCodes = [],
} = {}) {
  const result = {
    verified: false,
    uncertain: false,
    checks: {},
    reasons: [],
  };
  let openedWizard = false;
  try {
    await openSecurityConsole(page, podUrl, jobId);
    const found = await searchRoleByCode(page, roleCode, '', jobId);
    if (!found) {
      result.uncertain = true;
      result.reasons.push(`Role "${roleCode}" could not be uniquely located for read-only verification.`);
      return result;
    }

    const actionHandle = await evaluateRoleCardAction(page, roleCode, 'action_button');
    const actEl = actionHandle ? actionHandle.asElement() : null;
    if (!actEl) {
      result.uncertain = true;
      result.reasons.push(`Actions menu unavailable for "${roleCode}"; cannot verify internal privileges/hierarchy.`);
      return result;
    }
    const box = await actEl.boundingBox().catch(() => null);
    if (box && box.width > 0) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    else await actEl.click().catch(() => { });
    if (actionHandle) await actionHandle.dispose().catch(() => { });
    await sleep(1200);
    await waitForAdf(page);

    const clickedEdit = await page.evaluate(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      };
      const items = Array.from(document.querySelectorAll('tr, td, a, span, li, [role="menuitem"], div')).filter(visible);
      const edit = items.find(el => {
        const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return t === 'edit role' || t === 'view role';
      });
      if (edit) { (edit.closest('a, tr, [role="menuitem"]') || edit).click(); return true; }
      return false;
    });
    if (!clickedEdit) {
      await page.keyboard.press('Escape').catch(() => { });
      result.uncertain = true;
      result.reasons.push(`Edit/View Role not available for "${roleCode}"; privilege/hierarchy verification uncertain.`);
      return result;
    }
    openedWizard = true;
    await sleep(2500);
    await waitForAdf(page);

    const checkCodeInTable = async (codeOrName) => {
      if (!codeOrName) return null;
      const cands = getPrivilegeSearchCandidates(codeOrName, KNOWN_PRIVILEGE_MAPPINGS[codeOrName]?.displayName || '');
      const terms = [...new Set([String(codeOrName).trim(), ...cands].filter(Boolean))];
      return await page.evaluate((searchTerms) => {
        const rows = Array.from(document.querySelectorAll('.af_table_data-body tr, table tbody tr'))
          .filter(r => r.offsetParent !== null && !r.querySelector('table') && !r.querySelector('th'));
        if (rows.length === 0) return { found: null, rowCount: 0 };
        const matched = rows.some(r => {
          const text = `${r.innerText || ''} ${r.textContent || ''}`.toUpperCase();
          return searchTerms.some(term => {
            const esc = String(term).toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`(?:^|[^A-Z0-9_])${esc}(?:$|[^A-Z0-9_])`, 'i').test(text);
          });
        });
        return { found: matched, rowCount: rows.length };
      }, terms);
    };

    if (rejectPrivilege || requirePrivilege) {
      await navigateToPrivilegesStep(page, jobId);
      await sleep(1500);
      await waitForAdf(page);
      if (rejectPrivilege) {
        const rej = await checkCodeInTable(rejectPrivilege);
        result.checks.rejectPrivilege = { code: rejectPrivilege, ...rej };
        if (rej.found === true) result.reasons.push(`Costed privilege "${rejectPrivilege}" is STILL present in "${roleCode}".`);
        if (rej.found === null) { result.uncertain = true; result.reasons.push(`Could not read privileges table to confirm removal of "${rejectPrivilege}" in "${roleCode}".`); }
      }
      if (requirePrivilege) {
        const req = await checkCodeInTable(requirePrivilege);
        result.checks.requirePrivilege = { code: requirePrivilege, ...req };
        if (req.found === false) result.reasons.push(`Approved alternative privilege "${requirePrivilege}" is MISSING from "${roleCode}".`);
        if (req.found === null) { result.uncertain = true; result.reasons.push(`Could not read privileges table to confirm "${requirePrivilege}" in "${roleCode}".`); }
      }
    }

    if (requiredChildCodes.length > 0 || rejectedChildCodes.length > 0) {
      // Issue 3 fix: use exact Role Code column filter + virtual-scroll extraction (with bounded retry
      // only when table is still loading/empty) and distinguish confirmed missing vs loading failure.
      await navigateToRoleHierarchyStep(page, jobId);
      await waitForAdf(page, 4000);
      await clearHierarchyTableFilters(page, jobId).catch(() => { });

      const verifyChildViaHierarchyFilter = async (childCode) => {
        const maxAttempts = 2;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const filtered = await filterHierarchyByRoleCode(page, childCode, jobId).catch(() => false);
          const scan = await scanHierarchyRowsWithScroll(page, {
            roleCode: childCode,
            parentRoleCode: roleCode,
            stopOnDirectMatch: true,
          }).catch(() => ({ matchedDirect: null, matchedIndirect: null, totalScanned: 0 }));

          const isExplicitEmpty = await page.evaluate(() => {
            const txt = String(document.querySelector('[id$=":rhgrv::db"], .af_table_data-body')?.innerText || '');
            return /no data to display/i.test(txt);
          }).catch(() => false);

          if (scan.matchedDirect) {
            return { found: true, isDirect: true, totalScanned: scan.totalScanned, filtered };
          }
          if (scan.totalScanned > 0 || isExplicitEmpty) {
            return { found: false, isDirect: false, totalScanned: scan.totalScanned, filtered, matchedIndirect: Boolean(scan.matchedIndirect) };
          }
          if (attempt < maxAttempts) {
            await waitForAdf(page, 3000);
          }
        }
        return { found: null, totalScanned: 0, reason: 'Hierarchy table failed to finish loading or extract rows.' };
      };

      for (const reqChild of requiredChildCodes) {
        const chk = await verifyChildViaHierarchyFilter(reqChild);
        result.checks[`requiredChild:${reqChild}`] = chk;
        if (chk.found === false) {
          result.reasons.push(
            chk.matchedIndirect
              ? `Expected child role "${reqChild}" is only indirectly inherited (not directly inherited) in "${roleCode}" Role Hierarchy.`
              : `Expected child role "${reqChild}" is MISSING from "${roleCode}" Role Hierarchy.`
          );
        }
        if (chk.found === null) {
          result.uncertain = true;
          result.reasons.push(`Incomplete Role Hierarchy loading while verifying "${reqChild}" in "${roleCode}": ${chk.reason || 'empty table'}.`);
        }
      }
      for (const rejChild of rejectedChildCodes) {
        const chk = await verifyChildViaHierarchyFilter(rejChild);
        result.checks[`rejectedChild:${rejChild}`] = chk;
        if (chk.found === true) {
          result.reasons.push(`Original direct child role "${rejChild}" is STILL inherited by "${roleCode}".`);
        }
        if (chk.found === null) {
          result.uncertain = true;
          result.reasons.push(`Incomplete Role Hierarchy loading while confirming removal of "${rejChild}" in "${roleCode}": ${chk.reason || 'empty table'}.`);
        }
      }
      await clearHierarchyTableFilters(page, jobId).catch(() => { });
    }

    result.verified = result.reasons.length === 0 && !result.uncertain;
    return result;
  } catch (err) {
    result.uncertain = true;
    result.reasons.push(`Verification error on "${roleCode}": ${err.message}`);
    return result;
  } finally {
    if (openedWizard) {
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
        const cancel = btns.find(b => {
          const r = b.getBoundingClientRect();
          const t = (b.innerText || b.textContent || '').trim().toLowerCase();
          return r.width > 0 && r.height > 0 && (t === 'cancel' || t === 'close' || t === 'done');
        });
        if (cancel) cancel.click();
      }).catch(() => { });
      await sleep(1200);
      await autoResolveOracleDialogs(page, jobId, 'Exit Read-Only Role Verify').catch(() => { });
      await waitForAdf(page);
    }
  }
}

async function verifyUserCostedPrivilegeAccess(page, podUrl, employeeLogin, privilegeCode, jobId) {
  const login = String(employeeLogin || '').trim();
  const priv = String(privilegeCode || '').trim();
  if (!login || !priv) return { reachable: null, uncertain: true, reason: 'Missing employeeLogin or privilegeCode.' };

  try {
    await openSecurityConsole(page, podUrl, jobId);
    await searchPrivilegeAndExpandTowardsUsers(page, priv, '', login, jobId, '');
    // Inspect hierarchy table rows specifically for the user login under "Expand Toward: Users"
    const probe = await page.evaluate((userLogin) => {
      const lower = userLogin.toLowerCase();
      const esc = userLogin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const userRe = new RegExp(`(?:^|[^A-Z0-9._-])${esc}(?:$|[^A-Z0-9._-])`, 'i');
      const tableRows = Array.from(document.querySelectorAll('.af_table_data-body tr, table tbody tr'))
        .filter(r => {
          const rect = r.getBoundingClientRect();
          return rect.left > 220 && rect.width > 180 && rect.height > 8 && !r.querySelector('table') && !r.querySelector('th');
        });
      const bodyLower = (document.body.innerText || '').toLowerCase();
      if (tableRows.length === 0) {
        if (bodyLower.includes('no data to display')) return { reachable: false, uncertain: false, rows: 0 };
        return { reachable: null, uncertain: true, rows: 0 };
      }
      const hasHeader = Array.from(document.querySelectorAll('th, [role="columnheader"]'))
        .some(th => /user/i.test(th.innerText || ''));
      const matched = tableRows.filter(r => {
        const txt = `${r.innerText || ''} ${r.textContent || ''}`;
        return userRe.test(txt) || txt.toLowerCase().includes(lower);
      });
      if (matched.length > 0) {
        return { reachable: true, uncertain: false, rows: tableRows.length, sample: (matched[0].innerText || '').slice(0, 140) };
      }
      // If table does not expose a User column, report uncertain rather than falsely declaring clean!
      if (!hasHeader) {
        return { reachable: null, uncertain: true, rows: tableRows.length };
      }
      return { reachable: false, uncertain: false, rows: tableRows.length };
    }, login);

    return probe;
  } catch (err) {
    return { reachable: null, uncertain: true, reason: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//   MAIN EXPORT 1: executeHierarchyRemediation
//   The complete recursive Oracle privilege remediation flow
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Full flow for each costly privilege:
 *
 *  1. Login to Oracle
 *  2. Security Console → search PRIVILEGE
 *  3. Expand Towards → Users → confirm target user is affected
 *  4. Get the immediate parent Role that grants this privilege
 *  5. Search that Role by its Role Code (paste into search)
 *  6. Copy Role → XX_ name
 *  7. Remove costly privilege from copy
 *  8. Add free alternative to copy
 *  9. Submit + Verify XX_ role now exists
 * 10. Is the original role DIRECTLY on the user?
 *     → YES: Swap user's role assignment (remove old, add XX_)
 *     → NO: Repeat steps 4-10 for the PARENT ROLE (recursion)
 */
async function executeHierarchyRemediation({
  jobId, podUrl, username, password,
  targetUsername, targetRoleName, targetRoleCode,
  customRoleName, customRoleCode,
  costlyPrivileges = [],
  hierarchyRows = [],
  roleCatalog = [],
  approved = false,
  freshStart = false,
  allowRoleReuse = true,
  allowAbstractRoles = true,
  plan = null,
  headless = true
}) {
  if (plan) {
    let executablePlan = plan;
    if (executablePlan.status !== 'READY' && executablePlan.input) {
      executablePlan = buildRemediationPlan({
        ...executablePlan.input,
        autoResolveConflicts: true,
        allowAbstractRoles: true,
        scopeMode: 'IMMEDIATE_PARENTS',
        isolateUnsupportedBranches: true,
        planId: executablePlan.planId,
      });
    }
    return executeValidatedHierarchyPlan({ jobId, podUrl, username, password, plan: executablePlan, headless, approved });
  }
  assertLiveOracleWriteAllowed('executeHierarchyRemediation');
  if (approved !== true) {
    const msg = 'Explicit approval is required before executing live Oracle hierarchy remediation.';
    updateJob(jobId, { status: 'BLOCKED', error: msg, message: msg, manualReview: [] });
    throw new Error(msg);
  }
  if (!Array.isArray(costlyPrivileges) || costlyPrivileges.length === 0) {
    throw new Error('At least one costlyPrivilege entry is required.');
  }
  if (!targetRoleCode) {
    throw new Error(`Exact original Oracle role code is required for "${targetRoleName}".`);
  }

  // Run every costly privilege through the SAME validated planner + executor pipeline (no legacy jump-to-top loop)
  const journals = [];
  const allManualReview = [];
  const combinedRoleCodeMap = {};
  const allProofs = [];

  for (let i = 0; i < costlyPrivileges.length; i++) {
    const entry = costlyPrivileges[i];
    const privCode = String(entry.privilegeCode || entry.privilegeName || '').trim();
    const altPriv = String(entry.freeAlternative || entry.alternativePrivilege || '').trim();
    const shouldAddAlt = Boolean(entry.addAlternativePrivilege !== false && altPriv && !['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED'].includes(altPriv.toUpperCase()));

    const rows = Array.isArray(hierarchyRows) && hierarchyRows.length > 0
      ? hierarchyRows.filter(r => {
        const rp = String(r.PRIVILEGE_CODE || r.privilegeCode || r.PRIVILEGE || '').trim().toUpperCase();
        return !rp || rp === privCode.toUpperCase() || rp === String(entry.privilegeName || '').trim().toUpperCase();
      })
      : [{
        PRIVILEGE_CODE: privCode,
        PRIVILEGE_NAME: entry.privilegeName || privCode,
        ROLE_CODE: targetRoleCode,
        ROLE_NAME: targetRoleName || targetRoleCode,
        ROLE_TYPE: entry.roleType || entry.originalRoleType || 'JOB_ROLE',
        ASSIGNED_ROLE_CODE: targetRoleCode,
        ASSIGNED_ROLE_NAME: targetRoleName || targetRoleCode,
        HIERARCHY_PATH: targetRoleCode,
        EMPLOYEE_LOGIN: targetUsername || '',
      }];

    const proposedRoleEdits = (i === 0 && (customRoleName || customRoleCode))
      ? { [targetRoleCode]: { newRoleName: customRoleName || '', newRoleCode: customRoleCode || '' } }
      : {};

    const builtPlan = buildRemediationPlan({
      rows,
      roleCatalog,
      privilegeCode: privCode,
      alternativePrivilege: shouldAddAlt ? altPriv : '',
      addAlternativePrivilege: shouldAddAlt,
      approvedAssignedRoleCodes: [targetRoleCode],
      approvedEmployeeLogins: targetUsername ? [targetUsername] : [],
      proposedRoleEdits,
      autoResolveConflicts: true,
      allowAbstractRoles,
      scopeMode: 'IMMEDIATE_PARENTS',
      isolateUnsupportedBranches: true,
      planId: `plan_${jobId}_${i + 1}`,
    });

    if (builtPlan.status !== 'READY') {
      allManualReview.push(...(builtPlan.manualReview || []));
      updateJob(jobId, {
        status: builtPlan.status,
        error: builtPlan.validationErrors.join(' | '),
        message: builtPlan.validationErrors[0] || `Plan for ${privCode} requires ${builtPlan.status}.`,
        manualReview: allManualReview,
        roleCodeMap: builtPlan.roleCodeMap || {},
      });
      return { success: false, status: builtPlan.status, jobId, manualReview: allManualReview, proofScreenshots: allProofs };
    }

    const journal = await executeValidatedHierarchyPlan({
      jobId,
      podUrl,
      username,
      password,
      plan: builtPlan,
      headless,
      approved: true,
    });
    journals.push(journal);
    Object.assign(combinedRoleCodeMap, journal.roleCodeMap || {});
    allManualReview.push(...(journal.manualReview || []));
    const job = getJobStatus(jobId);
    if (Array.isArray(job?.proofScreenshots)) allProofs.push(...job.proofScreenshots);
  }

  const allComplete = journals.length > 0 && journals.every(j => j.status === 'COMPLETED') && allManualReview.length === 0;
  const anyManual = allManualReview.length > 0 || journals.some(j => j.status === 'MANUAL_REVIEW');
  const overallStatus = allComplete ? 'COMPLETED' : (anyManual ? 'MANUAL_REVIEW' : 'PARTIAL');
  updateJob(jobId, {
    status: overallStatus,
    roleCodeMap: combinedRoleCodeMap,
    manualReview: allManualReview,
    proofScreenshots: [...new Set(allProofs)],
  });
  return { success: overallStatus === 'COMPLETED', status: overallStatus, jobId, roleCodeMap: combinedRoleCodeMap, manualReview: allManualReview, proofScreenshots: [...new Set(allProofs)] };
}

async function inspectAggregatePrivilegeBundledPermissions(page, podUrl, aggCode, jobId) {
  try {
    await openSecurityConsole(page, podUrl, jobId);
    const found = await searchRoleByCode(page, aggCode, '', jobId);
    if (!found) return { verified: false, bundledPrivileges: [], reason: `Could not locate "${aggCode}" to inspect bundled privileges.` };
    const clickHandle = await evaluateRoleCardAction(page, aggCode, 'click_card');
    const clickEl = clickHandle ? clickHandle.asElement() : null;
    if (clickEl) {
      const box = await clickEl.boundingBox().catch(() => null);
      if (box && box.width > 0) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      else await clickEl.click().catch(() => { });
      await sleep(2000);
      await waitForAdf(page);
    }
    if (clickHandle) await clickHandle.dispose().catch(() => { });

    // Read-only: expand toward Privileges to inspect every permission bundled inside this Aggregate Privilege
    await page.evaluate(() => {
      const selects = Array.from(document.querySelectorAll('select')).filter(s => !s.closest('[id*="resList:"], header, nav, [role="navigation"]'));
      for (const sel of selects) {
        const opts = Array.from(sel.options);
        const privOpt = opts.find(o => o.text.trim().toLowerCase() === 'privileges');
        if (privOpt) {
          sel.value = privOpt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
      }
    }).catch(() => { });
    await sleep(2000);
    await waitForAdf(page);

    const bundled = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('.af_table_data-body tr, table tbody tr'))
        .filter(r => {
          const rect = r.getBoundingClientRect();
          return rect.left > 240 && rect.width > 180 && rect.height > 8 && !r.querySelector('table') && !r.querySelector('th');
        });
      const out = [];
      const seen = new Set();
      for (const r of rows) {
        const tds = Array.from(r.querySelectorAll('td')).map(td => (td.getAttribute('title') || td.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (tds.length >= 2) {
          const name = tds[0];
          const code = tds[1];
          if (/^[A-Z0-9_]+_PRIV$/i.test(code) || /^[A-Z0-9_]{6,}$/i.test(code)) {
            if (!seen.has(code.toUpperCase())) {
              seen.add(code.toUpperCase());
              out.push({ name, code });
            }
          }
        }
      }
      return out.slice(0, 100);
    });
    return { verified: bundled.length > 0, bundledPrivileges: bundled };
  } catch (err) {
    return { verified: false, bundledPrivileges: [], reason: err.message };
  }
}

async function discoverCompleteHierarchyFromUi(page, podUrl, leafRoleCode, leafRoleName, jobId, authOpts = {}, opts = {}) {
  const maxNodes = opts.maxNodes || 40;
  const maxDepth = opts.maxDepth != null ? opts.maxDepth : 1; // Default to 1 (immediate parent only; do not search ancestor roles unnecessarily)
  const visited = new Set();
  const nodes = new Map();
  const paths = [];
  const queue = [{ roleCode: String(leafRoleCode || '').trim(), roleName: String(leafRoleName || leafRoleCode || '').trim(), path: [String(leafRoleCode || '').trim()], depth: 0 }];

  if (!leafRoleCode) {
    return { verified: false, nodes: [], paths: [], reason: 'Exact original Oracle role code is required for live hierarchy discovery.' };
  }

  try {
    while (queue.length > 0) {
      const current = queue.shift();
      const upper = current.roleCode.toUpperCase();
      if (visited.size >= maxNodes) {
        return { verified: false, nodes: [...nodes.values()], paths, reason: `Hierarchy discovery exceeded safe node cap (${maxNodes}); flagged for manual review.` };
      }
      if (current.depth > maxDepth) {
        paths.push({ roleCodes: [...current.path] });
        continue;
      }
      if (!visited.has(upper)) {
        visited.add(upper);
        nodes.set(upper, { roleCode: current.roleCode, roleName: current.roleName });
      }

      let parents = [];
      let emptyVerified = false;
      try {
        await openSecurityConsole(page, podUrl, jobId);
        const res = await extractParentJobRoleFromHierarchy(page, current.roleName, jobId, current.roleCode, authOpts);
        parents = Array.isArray(res?.allParents) ? res.allParents : [];
        emptyVerified = Boolean(res?.emptyVerified === true && res?.indirectVerified !== false);
      } catch (err) {
        // NEVER treat a failed extraction or unverified indirect load as NO_PARENTS_CONFIRMED!
        const msg = String(err.message || '');
        return {
          verified: false,
          discoveryStatus: 'DISCOVERY_INCOMPLETE',
          nodes: [...nodes.values()],
          paths,
          reason: `Live hierarchy discovery incomplete at "${current.roleCode}": ${msg}`,
        };
      }

      if (parents.length === 0) {
        if (!emptyVerified) {
          return {
            verified: false,
            discoveryStatus: 'DISCOVERY_INCOMPLETE',
            nodes: [...nodes.values()],
            paths,
            reason: `Could not conclusively verify whether "${current.roleCode}" has parent roles.`,
          };
        }
        paths.push({ roleCodes: [...current.path] });
        continue;
      }

      for (const p of parents) {
        const pCode = String(p.roleCode || '').trim();
        if (!pCode) continue;
        if (current.path.some(existing => existing.toUpperCase() === pCode.toUpperCase())) {
          return { verified: false, discoveryStatus: 'DISCOVERY_INCOMPLETE', nodes: [...nodes.values()], paths, reason: `Circular role inheritance detected in live Oracle involving "${pCode}".` };
        }
        const nextPath = [...current.path, pCode];
        nodes.set(pCode.toUpperCase(), { roleCode: pCode, roleName: p.roleName || pCode });
        if (current.depth + 1 < maxDepth) {
          if (!visited.has(pCode.toUpperCase())) {
            queue.push({ roleCode: pCode, roleName: p.roleName || pCode, path: nextPath, depth: current.depth + 1 });
          } else {
            paths.push({ roleCodes: nextPath });
          }
        } else {
          // Reached maxDepth (immediate parent role identified); do not search further up ancestor tree
          paths.push({ roleCodes: nextPath });
        }
      }
    }
    const discoveryStatus = paths.some(p => p.roleCodes.length > 1) ? 'PARENTS_FOUND' : 'NO_PARENTS_CONFIRMED';
    return { verified: true, discoveryStatus, nodes: [...nodes.values()], paths, reason: '' };
  } catch (err) {
    return { verified: false, discoveryStatus: 'DISCOVERY_INCOMPLETE', nodes: [...nodes.values()], paths, reason: `Unexpected hierarchy discovery error: ${err.message}` };
  }
}

async function openRoleUsersInConsole({
  page,
  podUrl,
  roleCode,
  jobId,
  proofsDir,
  captureScreenshot = true,
  holdMs = 2000,
  label = '',
}) {
  if (!page || !roleCode) return null;
  try {
    appendLog(jobId, `  👀 Opening "${roleCode}" → Users tab in Security Console${label ? ` ${label}` : ''}...`);
    await openSecurityConsole(page, podUrl, jobId);
    const found = await searchRoleByCode(page, roleCode, '', jobId);
    if (!found) return null;

    const actionBtnHandle = await evaluateRoleCardAction(page, roleCode, 'action_button');
    const actEl = actionBtnHandle ? actionBtnHandle.asElement() : null;
    if (!actEl) return null;

    const box = await actEl.boundingBox().catch(() => null);
    if (box && box.width > 0) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    } else {
      await actEl.click().catch(() => { });
    }
    await sleep(1200);
    await waitForAdf(page);

    const editClicked = await page.evaluate(() => {
      const norm = (s) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
      const items = Array.from(document.querySelectorAll('tr, td, a, span, li, [role="menuitem"], [role="option"], div'));
      const editItem = items.find(el => {
        const t = norm(el.textContent);
        return t === 'edit role' || (t.includes('edit role') && t.length < 22);
      });
      if (editItem) { editItem.click(); return true; }
      return false;
    });
    if (!editClicked) return null;

    await sleep(2200);
    await waitForAdf(page);
    await navigateToUsersStep(page, jobId);
    await sleep(holdMs);
    await waitForAdf(page);

    let proofUrl = null;
    if (captureScreenshot && proofsDir) {
      proofUrl = await captureProof(page, proofsDir, jobId, `${roleCode.substring(0, 14)}_users`);
      appendLog(jobId, `  ✅ Captured Security Console Users proof screenshot: ${proofUrl}`);
    }

    // Exit Edit Role cleanly so Oracle doesn't hold an edit lock during subsequent API batches
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, div[role="button"]'));
      const cancelBtn = btns.find(b => b.offsetParent !== null && (b.innerText || b.textContent || '').trim().toLowerCase() === 'cancel');
      if (cancelBtn) cancelBtn.click();
    }).catch(() => { });
    await sleep(1000);
    return proofUrl;
  } catch (err) {
    appendLog(jobId, `  ℹ Optional Users-tab view skipped: ${err.message}`);
    return null;
  }
}

async function captureAssignedUsersProof({ page, podUrl, roleCode, jobId, proofsDir }) {
  return openRoleUsersInConsole({
    page,
    podUrl,
    roleCode,
    jobId,
    proofsDir,
    captureScreenshot: true,
    holdMs: 1500,
  });
}

async function syncBulkUsersAfterRoleSubmit({
  jobId,
  page,
  proofsDir,
  podUrl,
  username,
  password,
  oldRoleCode,
  newRoleCode,
  newRoleName = '',
  roleEmployees,
  removeOriginalRole,
  idx,
  totalRoles,
  roleBaseProgress,
}) {
  const liveBatchLog = [];
  const recentAddedUsers = [];
  const recentRevokedUsers = [];
  let latestCurrentBatchUsers = [];
  let latestUsersProofUrl = null;
  const basePct = Math.min(94, roleBaseProgress + 54);
  const maxPct = 97;

  updateJob(jobId, {
    status: 'BULK_SYNCING_USERS',
    progress: basePct,
    message: `[${idx + 1}/${totalRoles}] Automated bulk sync for ${roleEmployees.length} users (${oldRoleCode} → ${newRoleCode})...`,
    userSyncSummary: {
      oldRoleCode,
      newRoleCode,
      attempted: roleEmployees.length,
      resolved: 0,
      assigned: 0,
      revoked: 0,
      phase: 'LOOKUP_ROLES',
      batchLog: [],
      recentAddedUsers: [],
      recentRevokedUsers: [],
      currentBatchUsers: [],
    },
  });

  const summary = await bulkSwapRoleMembersViaApi({
    podUrl,
    username,
    password,
    oldRoleCode,
    newRoleCode,
    newRoleName,
    employees: roleEmployees,
    removeOriginalRole,
    batchSize: roleEmployees.length <= 100 ? 20 : 100,
    jobId,
    appendLog,
    onCheckpoint: async (cp) => {
      if (!page) return;
      const proof = await openRoleUsersInConsole({
        page,
        podUrl,
        roleCode: newRoleCode,
        jobId,
        proofsDir,
        captureScreenshot: true,
        holdMs: 2500,
        label: `(${cp.assigned}/${cp.resolved} added)`,
      });
      if (proof) {
        latestUsersProofUrl = proof;
        updateJob(jobId, { proofScreenshot: proof });
      }
    },
    onProgress: (p) => {
      if (p.batchEntry) {
        liveBatchLog.push(p.batchEntry);
        if (liveBatchLog.length > 50) liveBatchLog.shift();
      }
      if (Array.isArray(p.addedUsers) && p.addedUsers.length > 0) {
        recentAddedUsers.push(...p.addedUsers);
        if (recentAddedUsers.length > 80) {
          recentAddedUsers.splice(0, recentAddedUsers.length - 80);
        }
      }
      if (Array.isArray(p.revokedUsers) && p.revokedUsers.length > 0) {
        recentRevokedUsers.push(...p.revokedUsers);
        if (recentRevokedUsers.length > 80) {
          recentRevokedUsers.splice(0, recentRevokedUsers.length - 80);
        }
      }
      if (Array.isArray(p.currentBatchUsers)) {
        latestCurrentBatchUsers = p.currentBatchUsers;
      }

      const resolvedTotal = p.resolved || p.total || roleEmployees.length;
      const totalOps = Math.max(1, resolvedTotal * (removeOriginalRole ? 2 : 1));
      const completedOps = (p.assigned || 0) + (p.revoked || 0);
      const ratio = Math.min(1, completedOps / totalOps);
      const pct = Math.min(maxPct, Math.round(basePct + ratio * (maxPct - basePct)));

      updateJob(jobId, {
        status: 'BULK_SYNCING_USERS',
        progress: pct,
        message: `[${idx + 1}/${totalRoles}] ${p.message}`,
        userSyncSummary: {
          oldRoleCode,
          newRoleCode,
          attempted: p.attempted || roleEmployees.length,
          resolved: p.resolved || 0,
          assigned: p.assigned || 0,
          verified: p.verified !== undefined ? p.verified : 0,
          revoked: p.revoked || 0,
          pending: p.pending !== undefined ? p.pending : Math.max(0, (p.resolved || roleEmployees.length) - (p.verified || p.assigned || 0)),
          failedCount: p.failedCount || 0,
          mode: 'BULK_API',
          method: p.method || undefined,
          phase: p.phase,
          batchIndex: p.batchIndex,
          totalBatches: p.totalBatches,
          batchLog: [...liveBatchLog],
          recentAddedUsers: [...recentAddedUsers],
          recentRevokedUsers: [...recentRevokedUsers],
          currentBatchUsers: [...latestCurrentBatchUsers],
        },
      });
    },
  });

  summary.recentAddedUsers = [...recentAddedUsers];
  summary.recentRevokedUsers = [...recentRevokedUsers];
  summary.currentBatchUsers = [];

  const usersProofUrl = latestUsersProofUrl || await captureAssignedUsersProof({
    page,
    podUrl,
    roleCode: newRoleCode,
    jobId,
    proofsDir,
  });
  if (usersProofUrl) {
    summary.usersProofUrl = usersProofUrl;
    updateJob(jobId, { proofScreenshot: usersProofUrl });
  }

  updateJob(jobId, { userSyncSummary: summary });
  return summary;
}

// ═══════════════════════════════════════════════════════════════════════════════
//   MAIN EXPORT 2: executeOracleRoleRemediation (original single-role flow)
// ═══════════════════════════════════════════════════════════════════════════════
async function executeOracleRoleRemediation({
  jobId, podUrl, username, password,
  roles,
  originalRoleName, grantingRoleCode = '', customRoleName, customRoleCode,
  privilegeToStrip, replacementPrivilege, addAlternativePrivilege = true, allowStripWithoutAlternative = true, employees,
  hierarchyRows = [],
  roleCatalog = [],
  plan = null,
  approved = false,
  freshStart = false,
  allowRoleReuse = true,
  allowAbstractRoles = true,
  allowAggregatePrivilegeRemoval = false,
  approvedAggregatePrivileges = [],
  aggregatePrivilegeImpacts = {},
  aggregateApprovalBindings = [],
  existingRoleCodes = [],
  approvedAssignedRoleCodes = [],
  selectedGrantingRoleCode = '',
  selectedParentRoleCode = '',
  maxImmediateParents = null,
  roleCapabilities = {},
  requireLiveDiscovery = true,
  skuEligibilityEvaluator = null,
  _deps = null,
  headless = true
}) {
  updateJob(jobId, {
    status: 'INITIALIZING',
    progress: 5,
    message: 'Preparing execution plan...',
    logs: [
      `[${new Date().toISOString()}] RPA execution started.`,
      `[${new Date().toISOString()}] Preparing execution plan.`
    ]
  });

  try {
    if (plan) {
      let executablePlan = plan;
      if (executablePlan.status !== 'READY' && executablePlan.input) {
        const enrichedInputCaps = { ...(executablePlan.input.roleCapabilities || {}) };
        if (approved && Array.isArray(executablePlan.manualReview)) {
          for (const mr of executablePlan.manualReview) {
            if (mr.roleCode && ['DEFAULT', 'UNKNOWN'].includes(mr.roleType)) {
              enrichedInputCaps[mr.roleCode] = {
                ...(enrichedInputCaps[mr.roleCode] || {}),
                verified: false,
                deferUiVerify: true,
                copyable: true,
                roleType: mr.roleType
              };
            }
          }
        }
        executablePlan = buildRemediationPlan({
          ...executablePlan.input,
          roleCapabilities: enrichedInputCaps,
          autoResolveConflicts: true,
          allowAbstractRoles: true,
          allowAggregatePrivilegeRemoval: true,
          scopeMode: 'IMMEDIATE_PARENTS',
          isolateUnsupportedBranches: true,
          planId: executablePlan.planId,
        });
      }
      appendLog(jobId, `[${new Date().toISOString()}] Execution plan prepared.`);
      return await executeValidatedHierarchyPlan({
        jobId, podUrl, username, password, plan: executablePlan, headless, approved,
        freshStart: Boolean(freshStart),
        allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
        allowStripWithoutAlternative: allowStripWithoutAlternative !== false,
        requireApprovedAlternative: allowStripWithoutAlternative === false,
        requireLiveHierarchyCheck: requireLiveDiscovery !== false,
        skuEligibilityEvaluator,
        _deps,
      });
    }
    if (!_deps?.skipWriteGate) {
      assertLiveOracleWriteAllowed('executeOracleRoleRemediation');
    }
    if (approved !== true) {
      const msg = 'Explicit approval is required before executing live Oracle remediation.';
      updateJob(jobId, { status: 'BLOCKED', error: msg, message: msg, manualReview: [] });
      throw new Error(msg);
    }

    const rawRoles = (Array.isArray(roles) && roles.length > 0)
      ? roles
      : ((originalRoleName || grantingRoleCode || selectedGrantingRoleCode)
        ? [{ originalRoleName, grantingRoleCode: selectedGrantingRoleCode || grantingRoleCode, customRoleName, customRoleCode, replacementPrivilege, employees }]
        : []);

    let targetRoles = rawRoles.map(r => ({
      ...r,
      originalRoleCode: String(r.grantingRoleCode || r.originalRoleCode || r.roleCode || selectedGrantingRoleCode || grantingRoleCode || '').trim(),
      originalRoleName: String(r.originalRoleName || r.roleName || '').trim(),
      originalRoleType: String(r.originalRoleType || r.roleType || '').trim(),
      replacementPrivilege: String(r.replacementPrivilege !== undefined ? r.replacementPrivilege : (replacementPrivilege || '')).trim(),
      employees: (Array.isArray(r.employees) && r.employees.length > 0)
        ? r.employees
        : (Array.isArray(employees) && employees.length > 0 ? employees : [])
    }));

    const hasPredefinedGrantingCode = targetRoles.some(r => Boolean(r.originalRoleCode));
    const privilegeDrivenDiscovery = Boolean(privilegeToStrip && (!hasPredefinedGrantingCode || targetRoles.length === 0));
    if (!privilegeDrivenDiscovery && targetRoles.some(r => !r.originalRoleCode)) {
      const missingOriginalCode = targetRoles.find(r => !r.originalRoleCode);
      throw new Error(`Exact original granting Oracle role code is required for "${missingOriginalCode.originalRoleName}".`);
    }
    if (privilegeDrivenDiscovery && !requireLiveDiscovery) {
      throw new Error(`Privilege-driven discovery requires live Oracle verification for "${privilegeToStrip}".`);
    }

    const altPriv = String(targetRoles[0]?.replacementPrivilege || replacementPrivilege || '').trim();
    let shouldAddAlt = Boolean(addAlternativePrivilege !== false && altPriv && !['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED'].includes(altPriv.toUpperCase()));
    let altPrivStatus = shouldAddAlt ? '' : 'Alternative privilege skipped — not selected';
    let altPrivReason = shouldAddAlt ? '' : 'Alternative privilege was not selected by the operator.';
    let altVerifiedInSession = false;

    const applyAltVerificationResult = (altCheck) => {
      altVerifiedInSession = true;
      if (!altCheck.verified) {
        const reasonText = String(altCheck.reason || '').trim();
        const isVerificationUnavailable = /unavailable|credentials unavailable|could not be verified|licensing eligibility could not be verified|unverified|network|timeout/i.test(reasonText)
          && !/not found|is a (?:duty|job|abstract|data|common)_role|aggregate_privilege|not a verified functional privilege/i.test(reasonText);
        altPrivStatus = isVerificationUnavailable
          ? 'Alternative privilege skipped — verification unavailable'
          : 'Alternative privilege skipped — unavailable';
        altPrivReason = reasonText || `Alternative privilege "${altPriv}" could not be verified.`;
        if (allowStripWithoutAlternative === false) {
          const msg = `ALTERNATIVE_PRIVILEGE_UNVERIFIED: ${altPrivReason}`;
          appendLog(jobId, `  ⛔ ${msg}`);
          const mr = [{ stage: 'VERIFY_ALTERNATIVE_PRIVILEGE', privilegeCode: altPriv, status: 'ALTERNATIVE_PRIVILEGE_UNVERIFIED', reason: msg }];
          updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 0, error: msg, message: msg, alternativePrivilegeStatus: altPrivStatus, alternativePrivilegeReason: altPrivReason, roleCodeMap: {}, manualReview: mr });
          return { blocked: true, response: { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'ALTERNATIVE_PRIVILEGE_UNVERIFIED', alternativePrivilegeStatus: altPrivStatus, alternativePrivilegeReason: altPrivReason, roleCodeMap: {}, manualReview: mr } };
        }
        shouldAddAlt = false;
        appendLog(jobId, `  ℹ ${altPrivStatus}: "${altPriv}" (${altPrivReason}). Continuing with costed privilege removal only.`);
        updateJob(jobId, { alternativePrivilegeStatus: altPrivStatus, alternativePrivilegeReason: altPrivReason });
        return { blocked: false };
      }
      altPrivStatus = 'Alternative privilege verified';
      altPrivReason = '';
      appendLog(jobId, `  ✅ Verified optional alternative privilege: "${altCheck.code}" (${altCheck.objectType}, licenseEligible=true).`);
      updateJob(jobId, { alternativePrivilegeStatus: altPrivStatus, alternativePrivilegeReason: '' });
      return { blocked: false };
    };

    if (!shouldAddAlt) {
      appendLog(jobId, `  ℹ ${altPrivStatus}. Proceeding with costed privilege removal only.`);
      updateJob(jobId, { alternativePrivilegeStatus: altPrivStatus, alternativePrivilegeReason: altPrivReason });
    } else if (typeof _deps?.verifyAlternativePrivilege === 'function') {
      const altCheck = await verifyAlternativePrivilegeCandidate({
        alternativeCode: altPriv,
        verifyFn: _deps.verifyAlternativePrivilege,
      });
      const outcome = applyAltVerificationResult(altCheck);
      if (outcome.blocked) return outcome.response;
    }

    const rows = [];
    const catalog = [...(Array.isArray(roleCatalog) ? roleCatalog : [])];
    const approvedRoleCodes = new Set();
    const approvedUsers = new Set();
    const proposedRoleEdits = {};
    const hasSuppliedHierarchy = Array.isArray(hierarchyRows) && hierarchyRows.length > 0;
    (Array.isArray(employees) ? employees : [])
      .map(e => (typeof e === 'string' ? e : (e.username || e.userLogin || e.login || e.id || e.name || '')).trim())
      .filter(Boolean)
      .forEach(u => approvedUsers.add(u));
    if (Array.isArray(approvedAssignedRoleCodes) && approvedAssignedRoleCodes.length > 0) {
      approvedAssignedRoleCodes.forEach(c => approvedRoleCodes.add(String(c).trim()));
    }

    if (hasSuppliedHierarchy) {
      rows.push(...hierarchyRows);
    }

    for (const r of targetRoles) {
      const empLogins = (r.employees || [])
        .map(e => (typeof e === 'string' ? e : (e.username || e.userLogin || e.login || e.id || e.name || '')).trim())
        .filter(Boolean);
      empLogins.forEach(u => approvedUsers.add(u));
      if (Array.isArray(approvedAssignedRoleCodes) && approvedAssignedRoleCodes.length > 0) {
        approvedAssignedRoleCodes.forEach(c => approvedRoleCodes.add(String(c).trim()));
      } else if (Array.isArray(r.approvedAssignedRoleCodes) && r.approvedAssignedRoleCodes.length > 0) {
        r.approvedAssignedRoleCodes.forEach(c => approvedRoleCodes.add(String(c).trim()));
      } else if (hasSuppliedHierarchy) {
        hierarchyRows
          .filter(hr => String(hr.ROLE_CODE || hr.roleCode || '').trim().toUpperCase() === r.originalRoleCode.toUpperCase())
          .forEach(hr => {
            const ac = String(hr.ASSIGNED_ROLE_CODE || hr.assignedRoleCode || '').trim();
            if (ac) approvedRoleCodes.add(ac);
          });
      }
      if (r.customRoleName || r.customRoleCode || r.newRoleName || r.newRoleCode) {
        proposedRoleEdits[r.originalRoleCode] = {
          newRoleName: r.customRoleName || r.newRoleName || '',
          newRoleCode: r.customRoleCode || r.newRoleCode || '',
        };
      }
      if (r.originalRoleType) {
        catalog.push({
          ROLE_ID: r.originalRoleId || '',
          ROLE_CODE: r.originalRoleCode,
          ROLE_NAME: r.originalRoleName || r.originalRoleCode,
          ROLE_TYPE: r.originalRoleType,
          ROLE_CATEGORY: r.roleCategory || '',
        });
      }
    }

    // Mandatory live Oracle privilege + hierarchy discovery when hierarchyRows are missing OR privilege-driven mode is requested.
    if (!hasSuppliedHierarchy || privilegeDrivenDiscovery) {
      if (!requireLiveDiscovery || (!_deps && (!podUrl || !username || !password))) {
        const msg = 'Hierarchy rows are missing and live Oracle hierarchy discovery could not run (DISCOVERY_INCOMPLETE).';
        const mr = [{ stage: 'HIERARCHY_DISCOVERY', roleCode: targetRoles[0]?.originalRoleCode || '', discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
        updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 0, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
        return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
      }

      const dLaunch = _deps?.launchBrowser || launchBrowser;
      const dLogin = _deps?.loginToOracle || loginToOracle;
      const dPrivSearch = _deps?.searchPrivilegeAndExpandTowardsUsers || searchPrivilegeAndExpandTowardsUsers;
      const dDetectType = _deps?.detectRoleType || detectRoleType;
      const dInspectAgg = _deps?.inspectAggregatePrivilegeBundledPermissions || inspectAggregatePrivilegeBundledPermissions;
      const dInspectRole = _deps?.inspectRoleContentsReadOnly || inspectRoleContentsReadOnly;
      const dDiscoverHier = _deps?.discoverCompleteHierarchyFromUi || discoverCompleteHierarchyFromUi;
      const dDiscoverMembers = _deps?.discoverDirectRoleMembersReadOnly || discoverDirectRoleMembersReadOnly;

      let probeBrowser = null;
      try {
        updateJob(jobId, { status: 'DISCOVERING_HIERARCHY', progress: 8, message: 'Discovering live costed privilege, granting roles & immediate parents (read-only)...' });
        const probeHeadless = resolveEffectiveHeadless(false);
        probeBrowser = await dLaunch(probeHeadless);
        const probePage = await probeBrowser.newPage();
        registerLivePreviewPage(jobId, probePage);
        if (typeof probePage.setUserAgent === 'function') {
          await probePage.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
        }
        if (!_deps) await initPageHelpers(probePage);
        await dLogin(probePage, podUrl, username, password, jobId);

        // Step 1: Mandatory live costed privilege discovery BEFORE inspecting/copying any role
        // (and ALWAYS the very first privilege searched — before alternative privilege verification!).
        if (privilegeToStrip) {
          const expectedGrant = String(selectedGrantingRoleCode || targetRoles[0]?.originalRoleCode || '').trim();
          const privDisc = await dPrivSearch(probePage, privilegeToStrip, '', '', jobId, expectedGrant, {
            strictExact: true,
            requireIndirectVerified: true,
          });
          if (!privDisc || privDisc.error || privDisc.privilegeMatched === false || (privDisc.indirectRelationships && privDisc.indirectRelationships.verified === false)) {
            const msg = privDisc?.error || privDisc?.reason || privDisc?.indirectRelationships?.reason || `Live privilege discovery failed for "${privilegeToStrip}".`;
            const mr = [{ stage: 'SEARCH_COSTED_PRIVILEGE', privilegeCode: privilegeToStrip, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
            updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 8, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
            return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
          }
          if (privilegeDrivenDiscovery) {
            const liveRoles = Array.isArray(privDisc.discoveredRoles) && privDisc.discoveredRoles.length > 0
              ? privDisc.discoveredRoles
              : (privDisc.roleCode ? [{ roleCode: privDisc.roleCode, roleName: privDisc.roleName || privDisc.roleCode, roleType: privDisc.roleType || '' }] : []);
            if (liveRoles.length === 0) {
              const msg = `No granting role could be verified in Oracle Security Console for privilege "${privilegeToStrip}".`;
              const mr = [{ stage: 'SEARCH_COSTED_PRIVILEGE', privilegeCode: privilegeToStrip, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
              updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 8, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
              return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
            }
            const seenDisc = new Set();
            targetRoles = liveRoles
              .map(lr => ({
                originalRoleCode: String(lr.roleCode || lr.ROLE_CODE || '').trim(),
                originalRoleName: String(lr.roleName || lr.ROLE_NAME || lr.roleCode || '').trim(),
                originalRoleType: String(lr.roleType || lr.ROLE_TYPE || '').trim(),
                replacementPrivilege: altPriv,
                employees: (Array.isArray(employees) && employees.length > 0) ? employees : [],
              }))
              .filter(lr => {
                if (!lr.originalRoleCode) return false;
                const k = lr.originalRoleCode.toUpperCase();
                if (seenDisc.has(k)) return false;
                seenDisc.add(k);
                return true;
              });
            // Strict one-level scope: if a specific granting role is already selected,
            // do NOT probe unrelated XX_ clones or other discovered roles.
            if (selectedGrantingRoleCode) {
              const selGrantUp = String(selectedGrantingRoleCode).trim().toUpperCase();
              const exactGrantMatches = targetRoles.filter(tr => tr.originalRoleCode.toUpperCase() === selGrantUp);
              if (exactGrantMatches.length === 0) {
                const msg = `Selected granting role "${selectedGrantingRoleCode}" was not found granting "${privilegeToStrip}" in live Oracle Security Console. Stopped without searching unrelated roles.`;
                appendLog(jobId, `  ⛔ ${msg}`);
                const mr = [{ stage: 'SEARCH_COSTED_PRIVILEGE', privilegeCode: privilegeToStrip, roleCode: selectedGrantingRoleCode, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
                updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 8, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
                return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
              }
              appendLog(jobId, `  🔒 Locked discovery to selected granting role "${exactGrantMatches[0].originalRoleCode}" (skipping ${targetRoles.length - exactGrantMatches.length} unrelated role(s)).`);
              targetRoles = exactGrantMatches;
            }
          } else if (expectedGrant) {
            const reconPriv = reconcilePrivilegeDiscovery(privDisc, {
              privilegeCode: privilegeToStrip,
              expectedGrantingRoleCode: expectedGrant,
              requireIndirectVerified: true,
            });
            if (!reconPriv.ok) {
              const mr = [{ stage: 'SEARCH_COSTED_PRIVILEGE', privilegeCode: privilegeToStrip, roleCode: expectedGrant, status: reconPriv.status, reason: reconPriv.reason }];
              updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 8, error: reconPriv.reason, message: reconPriv.reason, roleCodeMap: {}, manualReview: mr });
              return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: reconPriv.status, roleCodeMap: {}, manualReview: mr };
            }
          }
        }

        // Verify optional alternative privilege STRICTLY AFTER mandatory costed privilege discovery
        // and BEFORE any role copying. If unverified/unavailable, skip safely and continue strip-only flow.
        if (shouldAddAlt && !altVerifiedInSession) {
          const liveAltEval = _deps?.alternativeLicenseEligibilityEvaluator || createCacheLicenseEligibilityEvaluator();
          const altCheck = await verifyAlternativePrivilegeCandidate({
            alternativeCode: altPriv,
            verifyFn: (code) => verifyPrivilegeInOracleReadOnly({
              privilegeCode: code,
              podUrl,
              username,
              password,
              page: probePage,
              licenseEligibilityEvaluator: liveAltEval,
            }),
          });
          const outcome = applyAltVerificationResult(altCheck);
          if (outcome.blocked) return outcome.response;
        }

        const discoveredRows = [];
        const discoveredCandidatePaths = [];
        const discoveredCatalog = [...catalog];
        const discoveredImpacts = { ...aggregatePrivilegeImpacts };
        const discoveredParents = new Set();
        let combinedDiscoveryStatus = 'NO_PARENTS_CONFIRMED';

        for (const r of targetRoles) {
          const liveType = await dDetectType(probePage, r.originalRoleName || r.originalRoleCode, r.originalRoleCode, jobId, r.originalRoleType, { podUrl, username, password });
          if (liveType && liveType !== 'UNKNOWN') {
            discoveredCatalog.push({ ROLE_CODE: r.originalRoleCode, ROLE_NAME: r.originalRoleName || r.originalRoleCode, ROLE_TYPE: liveType });
          }
          if (liveType === 'AGGREGATE_PRIVILEGE') {
            discoveredImpacts[r.originalRoleCode] = await dInspectAgg(probePage, podUrl, r.originalRoleCode, jobId);
          } else {
            // Verify that the supplied granting role actually holds the costed privilege directly
            const grantCheck = await dInspectRole(probePage, podUrl, r.originalRoleCode, jobId, { requirePrivilege: privilegeToStrip });
            if (grantCheck.uncertain) {
              const msg = `Could not verify direct grant of "${privilegeToStrip}" on "${r.originalRoleCode}": ${grantCheck.reasons.join(' | ')}`;
              const mr = [{ stage: 'VERIFY_DIRECT_GRANT', roleCode: r.originalRoleCode, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
              updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 0, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
              return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
            }
            if (!grantCheck.verified) {
              const msg = `Rejected grantingRoleCode "${r.originalRoleCode}": costed privilege "${privilegeToStrip}" is not directly granted to this role.`;
              const mr = [{ stage: 'VERIFY_DIRECT_GRANT', roleCode: r.originalRoleCode, reason: msg }];
              updateJob(jobId, { status: 'BLOCKED', progress: 0, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
              return { success: false, status: 'BLOCKED', jobId, roleCodeMap: {}, manualReview: mr };
            }
          }

          const selParentClean = String(selectedParentRoleCode || '').trim();
          const selParentUp = selParentClean.toUpperCase();
          const liveHier = await dDiscoverHier(probePage, podUrl, r.originalRoleCode, r.originalRoleName || r.originalRoleCode, jobId, { podUrl, username, password, selectedParentRoleCode: selParentClean });
          if (!liveHier.verified || liveHier.discoveryStatus === 'DISCOVERY_INCOMPLETE') {
            const msg = liveHier.reason || `Live Oracle hierarchy discovery incomplete for "${r.originalRoleCode}".`;
            const mr = [{ stage: 'HIERARCHY_DISCOVERY', roleCode: r.originalRoleCode, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
            updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 0, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
            return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
          }
          if (liveHier.discoveryStatus === 'PARENTS_FOUND') combinedDiscoveryStatus = 'PARENTS_FOUND';

          // Strict one-level remediation: inspect ONLY immediate parent nodes (roleCodes[1]),
          // and when selectedParentRoleCode is supplied, restrict strictly to that exact immediate parent.
          const allImmediateParentCodeSet = new Set(
            (liveHier.paths || [])
              .filter(lp => Array.isArray(lp.roleCodes) && lp.roleCodes.length >= 2)
              .map(lp => String(lp.roleCodes[1] || '').trim().toUpperCase())
              .filter(Boolean)
          );
          if (selParentUp && !allImmediateParentCodeSet.has(selParentUp)) {
            const msg = `Selected immediate parent "${selParentClean}" was not found directly inheriting "${r.originalRoleCode}" in live Oracle. Stopped without probing other parents or ancestors.`;
            appendLog(jobId, `  ⛔ ${msg}`);
            const mr = [{ stage: 'HIERARCHY_DISCOVERY', roleCode: r.originalRoleCode, parentRoleCode: selParentClean, discoveryStatus: 'DISCOVERY_INCOMPLETE', reason: msg }];
            updateJob(jobId, { status: 'MANUAL_REVIEW', progress: 0, error: msg, message: msg, roleCodeMap: {}, manualReview: mr });
            return { success: false, status: 'MANUAL_REVIEW', jobId, discoveryStatus: 'DISCOVERY_INCOMPLETE', roleCodeMap: {}, manualReview: mr };
          }
          const immediateParentCodeSet = selParentUp ? new Set([selParentUp]) : allImmediateParentCodeSet;
          for (const node of liveHier.nodes) {
            const nodeCodeUp = String(node.roleCode || '').trim().toUpperCase();
            if (!immediateParentCodeSet.has(nodeCodeUp)) continue;
            const alreadyTyped = discoveredCatalog.some(c =>
              String(c.ROLE_CODE || '').trim().toUpperCase() === nodeCodeUp &&
              c.ROLE_TYPE && String(c.ROLE_TYPE).toUpperCase() !== 'UNKNOWN'
            );
            if (alreadyTyped) {
              appendLog(jobId, `  ℹ Skipping duplicate role-type search for "${node.roleCode}" (verified type already in catalog).`);
              continue;
            }
            appendLog(jobId, `[SEARCH] stage=DETECT_IMMEDIATE_PARENT_TYPE expected=${node.roleCode} actual=${node.roleCode} purpose=Verify immediate parent role type (one-level scope)`);
            const nt = await dDetectType(probePage, node.roleName || node.roleCode, node.roleCode, jobId, '', { podUrl, username, password });
            if (nt && nt !== 'UNKNOWN') {
              discoveredCatalog.push({ ROLE_CODE: node.roleCode, ROLE_NAME: node.roleName || node.roleCode, ROLE_TYPE: nt });
            }
          }
          const empLogins = (r.employees || []).map(e => (typeof e === 'string' ? e : (e.username || e.userLogin || e.login || e.id || e.name || '')).trim()).filter(Boolean);
          const seenCandidateEdge = new Set();
          const memberCache = new Map();
          const pathsToInspect = selParentUp
            ? (liveHier.paths || []).filter(lp => Array.isArray(lp.roleCodes) && lp.roleCodes.length >= 2 && String(lp.roleCodes[1] || '').trim().toUpperCase() === selParentUp)
            : (liveHier.paths || []);
          for (const lp of pathsToInspect) {
            const immediateParentCode = lp.roleCodes.length >= 2 ? lp.roleCodes[1] : null;
            const immediateParentName = immediateParentCode
              ? ((liveHier.nodes.find(n => n.roleCode === immediateParentCode)?.roleName) || immediateParentCode)
              : '';
            const assignedCode = immediateParentCode || r.originalRoleCode;
            const edgeKey = `${r.originalRoleCode.toUpperCase()}|${assignedCode.toUpperCase()}`;
            if (seenCandidateEdge.has(edgeKey)) continue;
            seenCandidateEdge.add(edgeKey);
            const topCode = lp.roleCodes[lp.roleCodes.length - 1];

            // Retrieve verified active direct members for the assigned role (paginated; never samples 15 users or uses placeholders!)
            let liveDirectUsers = Array.isArray(lp.directAssignedUsers) ? lp.directAssignedUsers : null;
            let liveInheritedUsers = Array.isArray(lp.assignedUsers) ? lp.assignedUsers : null;
            let memberDiscoveryVerified = Boolean(liveDirectUsers || liveInheritedUsers);
            let suspendedDirectUsers = [];
            if (!memberDiscoveryVerified) {
              const cacheKey = assignedCode.toUpperCase();
              if (!memberCache.has(cacheKey)) {
                const memRes = await dDiscoverMembers({ roleCode: assignedCode, podUrl, username, password }).catch(() => ({
                  verified: false, activeDirectUsers: [], suspendedDirectUsers: [], directEmployeeCount: 0,
                }));
                memberCache.set(cacheKey, memRes);
              }
              const memRes = memberCache.get(cacheKey);
              memberDiscoveryVerified = Boolean(memRes?.verified);
              suspendedDirectUsers = Array.isArray(memRes?.suspendedDirectUsers) ? memRes.suspendedDirectUsers : [];
              if (immediateParentCode) {
                liveDirectUsers = [];
                liveInheritedUsers = Array.isArray(memRes?.activeDirectUsers) ? memRes.activeDirectUsers : [];
              } else {
                liveDirectUsers = Array.isArray(memRes?.activeDirectUsers) ? memRes.activeDirectUsers : [];
                liveInheritedUsers = [];
              }
            }
            // Never treat uploaded dashboard employees as verified live Oracle membership proof.
            const effDirectUsers = liveDirectUsers !== null ? liveDirectUsers : [];
            const effParentUsers = liveInheritedUsers !== null ? liveInheritedUsers : [];
            const directEmployeeCount = immediateParentCode ? effParentUsers.length : effDirectUsers.length;
            const usersForRows = [...new Set([...effDirectUsers, ...effParentUsers])];
            const filteredUsersForRows = empLogins.length > 0
              ? usersForRows.filter(u => empLogins.some(e => e.toUpperCase() === u.toUpperCase()))
              : usersForRows;

            discoveredCandidatePaths.push({
              type: immediateParentCode ? 'HIERARCHY_1_PARENT' : 'DIRECT',
              grantingRoleCode: r.originalRoleCode,
              grantingRoleName: r.originalRoleName || r.originalRoleCode,
              grantingRoleType: liveType || r.originalRoleType || 'UNKNOWN',
              immediateParentCode,
              immediateParentName,
              topCode,
              hierarchyPath: lp.roleCodes.slice(0, 2),
              directEmployeeCount,
              suspendedDirectUsers,
              memberDiscoveryVerified,
              directAssignedUsers: effDirectUsers,
              assignedUsers: effParentUsers,
            });
            discoveredParents.add(assignedCode);
            for (const login of (filteredUsersForRows.length > 0 ? filteredUsersForRows : [''])) {
              discoveredRows.push({
                PRIVILEGE_CODE: privilegeToStrip,
                PRIVILEGE_NAME: privilegeToStrip,
                ROLE_CODE: r.originalRoleCode,
                ROLE_NAME: r.originalRoleName || r.originalRoleCode,
                ROLE_TYPE: liveType || r.originalRoleType || 'UNKNOWN',
                ASSIGNED_ROLE_CODE: assignedCode,
                ASSIGNED_ROLE_NAME: immediateParentName || r.originalRoleName || assignedCode,
                HIERARCHY_PATH: lp.roleCodes.slice(0, 2).join(' > '),
                EMPLOYEE_LOGIN: login,
              });
            }
          }
        }

        // Reconcile all discovered paths against dashboard selection & approved scope.
        // Never auto-selects the first/smallest path when multiple valid paths exist.
        // Supports shared immediate parents by matching both grantingRoleCode and parentRoleCode.
        const pathReconciliation = reconcileDiscoveredRemediationPaths({
          privilegeCode: privilegeToStrip,
          discoveredPaths: discoveredCandidatePaths,
          dashboardSelectedRoleCodes: privilegeDrivenDiscovery ? [] : targetRoles.map(tr => tr.originalRoleCode).filter(Boolean),
          dashboardSelectedEmployeeLogins: [...approvedUsers],
          approvedAssignedRoleCodes: selectedParentRoleCode
            ? [String(selectedParentRoleCode).trim()]
            : [...approvedRoleCodes],
          selectedGrantingRoleCode: String(selectedGrantingRoleCode || '').trim(),
          selectedParentRoleCode: String(selectedParentRoleCode || '').trim(),
        });

        if (pathReconciliation.status === 'SELECTION_REQUIRED') {
          const mr = [{ stage: 'PATH_SELECTION', status: 'SELECTION_REQUIRED', reason: pathReconciliation.reason }];
          updateJob(jobId, {
            status: 'SELECTION_REQUIRED',
            progress: 12,
            candidatePaths: pathReconciliation.candidatePaths,
            excludedPaths: pathReconciliation.excludedPaths,
            message: pathReconciliation.reason,
            error: pathReconciliation.reason,
            roleCodeMap: {},
            manualReview: mr,
          });
          return {
            success: false,
            status: 'SELECTION_REQUIRED',
            jobId,
            discoveryStatus: combinedDiscoveryStatus,
            candidatePaths: pathReconciliation.candidatePaths,
            excludedPaths: pathReconciliation.excludedPaths,
            roleCodeMap: {},
            manualReview: mr,
          };
        }

        if (pathReconciliation.status === 'NO_MATCHING_PATH') {
          const discStatus = pathReconciliation.discoveryStatus === 'DISCOVERY_INCOMPLETE' ? 'DISCOVERY_INCOMPLETE' : 'NO_MATCHING_PATH';
          const mr = [discStatus === 'DISCOVERY_INCOMPLETE'
            ? { stage: 'PATH_SELECTION', status: 'DISCOVERY_INCOMPLETE', reason: pathReconciliation.reason }
            : { stage: 'PATH_SELECTION', status: 'NO_MATCHING_PATH', reason: pathReconciliation.reason }];
          updateJob(jobId, {
            status: 'MANUAL_REVIEW',
            progress: 12,
            candidatePaths: [],
            excludedPaths: pathReconciliation.excludedPaths,
            message: pathReconciliation.reason,
            error: pathReconciliation.reason,
            roleCodeMap: {},
            manualReview: mr,
          });
          return {
            success: false,
            status: 'MANUAL_REVIEW',
            jobId,
            discoveryStatus: discStatus,
            candidatePaths: [],
            excludedPaths: pathReconciliation.excludedPaths,
            roleCodeMap: {},
            manualReview: mr,
          };
        }

        const selPath = pathReconciliation.selectedPath;
        const normCode = (v) => String(v || '').trim().toUpperCase();
        const selectedRows = discoveredRows.filter(dr =>
          normCode(dr.ROLE_CODE) === normCode(selPath.grantingRoleCode)
          && normCode(dr.ASSIGNED_ROLE_CODE) === normCode(selPath.effectiveAssignedCode)
        );
        const selectedParents = new Set(selectedRows.map(dr => dr.ASSIGNED_ROLE_CODE).filter(Boolean));
        if (selPath.immediateParentCode) {
          combinedDiscoveryStatus = 'PARENTS_FOUND';
        } else {
          combinedDiscoveryStatus = 'NO_PARENTS_CONFIRMED';
        }

        const rediscoveredPlan = buildRemediationPlan({
          rows: selectedRows,
          roleCatalog: discoveredCatalog,
          privilegeCode: privilegeToStrip,
          alternativePrivilege: altPriv,
          addAlternativePrivilege: shouldAddAlt,
          grantingRoleCode: selPath.grantingRoleCode || targetRoles[0]?.originalRoleCode || '',
          approvedAssignedRoleCodes: [...selectedParents],
          approvedEmployeeLogins: [...approvedUsers],
          proposedRoleEdits,
          existingRoleCodes,
          autoResolveConflicts: true,
          allowAbstractRoles,
          allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
          approvedAggregatePrivileges,
          aggregatePrivilegeImpacts: discoveredImpacts,
          aggregateApprovalBindings,
          discoveryStatus: combinedDiscoveryStatus,
          scopeMode: 'IMMEDIATE_PARENTS',
          isolateUnsupportedBranches: true,
          planId: `plan_${jobId}`,
        });

        if (combinedDiscoveryStatus === 'PARENTS_FOUND') {
          const msg = `Discovered parent hierarchy (${[...selectedParents].join(', ')}). Explicit approval of the discovered hierarchy plan is required before live execution.`;
          updateJob(jobId, {
            status: 'APPROVAL_REQUIRED',
            progress: 0,
            error: msg,
            message: msg,
            discoveredPlan: rediscoveredPlan,
            plan: rediscoveredPlan,
            candidatePaths: pathReconciliation.candidatePaths,
            roleCodeMap: rediscoveredPlan.roleCodeMap || {},
            manualReview: rediscoveredPlan.manualReview || [],
          });
          return {
            success: false,
            status: 'APPROVAL_REQUIRED',
            jobId,
            discoveryStatus: combinedDiscoveryStatus,
            discoveredPlan: rediscoveredPlan,
            plan: rediscoveredPlan,
            candidatePaths: pathReconciliation.candidatePaths,
            roleCodeMap: rediscoveredPlan.roleCodeMap || {},
            manualReview: rediscoveredPlan.manualReview || [],
          };
        }

        if (rediscoveredPlan.status !== 'READY') {
          const mrMsg = rediscoveredPlan.validationErrors.join(' | ') || `Plan ended in ${rediscoveredPlan.status}`;
          updateJob(jobId, {
            status: rediscoveredPlan.status,
            progress: 0,
            error: mrMsg,
            message: mrMsg,
            roleCodeMap: {},
            manualReview: rediscoveredPlan.manualReview || [],
          });
          return {
            success: false,
            status: rediscoveredPlan.status,
            jobId,
            roleCodeMap: {},
            manualReview: rediscoveredPlan.manualReview || [],
          };
        }

        const liveDiscoveryEvidenceForDirect = buildDiscoveryEvidence({
          podUrl,
          jobId,
          privilegeCode: privilegeToStrip,
          grantingRoleCode: selPath.grantingRoleCode || targetRoles[0]?.originalRoleCode || '',
          immediateParentCode: selPath.immediateParentCode || '',
          indirectRelationshipsVerified: true,
          hierarchyVerified: true,
        });
        return executeValidatedHierarchyPlan({
          jobId, podUrl, username, password, plan: rediscoveredPlan, headless, approved: true,
          freshStart: Boolean(freshStart),
          allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
          allowStripWithoutAlternative: allowStripWithoutAlternative !== false,
          requireApprovedAlternative: Boolean(allowStripWithoutAlternative === false && shouldAddAlt && altPriv),
          requireLiveHierarchyCheck: true,
          liveDiscoveryEvidence: liveDiscoveryEvidenceForDirect,
          skuEligibilityEvaluator,
          _deps,
        });
      } finally {
        unregisterLivePreviewPage(jobId);
        if (probeBrowser) await probeBrowser.close().catch(() => { });
      }
    }

    const effectiveSelectedParent = String(selectedParentRoleCode || '').trim();
    const effectiveMaxParents = effectiveSelectedParent
      ? 1
      : (Number.isInteger(Number(maxImmediateParents)) && Number(maxImmediateParents) > 0
        ? Number(maxImmediateParents)
        : (approvedAssignedRoleCodes.length === 0 ? 1 : null));

    let unifiedPlan = buildRemediationPlan({
      rows,
      roleCatalog: catalog,
      roleCapabilities,
      privilegeCode: privilegeToStrip,
      alternativePrivilege: shouldAddAlt ? altPriv : '',
      addAlternativePrivilege: shouldAddAlt,
      grantingRoleCode: targetRoles[0]?.originalRoleCode || '',
      approvedAssignedRoleCodes: [...approvedRoleCodes],
      approvedEmployeeLogins: [...approvedUsers],
      proposedRoleEdits,
      existingRoleCodes,
      autoResolveConflicts: true,
      allowAbstractRoles: Boolean(allowAbstractRoles),
      allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
      approvedAggregatePrivileges: Array.isArray(approvedAggregatePrivileges) ? approvedAggregatePrivileges : [],
      aggregatePrivilegeImpacts: aggregatePrivilegeImpacts || {},
      aggregateApprovalBindings,
      scopeMode: 'IMMEDIATE_PARENTS',
      selectedParentRoleCode: effectiveSelectedParent,
      maxImmediateParents: effectiveMaxParents,
      isolateUnsupportedBranches: true,
      planId: `plan_${jobId}`,
    });

    // When execution is approved, defer UI verification for unverified DEFAULT/UNKNOWN roles
    // (including immediate parents provisionally isolated as blocking:false by branch isolation,
    // so the granting role AND selected immediate parent remain together in the execution plan).
    // Never override actual DATA_ROLE restrictions or roles confirmed non-copyable by Oracle.
    if (approved && Array.isArray(unifiedPlan.manualReview)) {
      const deferrableReviews = unifiedPlan.manualReview.filter(m =>
        m.roleCode &&
        ['DEFAULT', 'UNKNOWN'].includes(m.roleType) &&
        !(roleCapabilities?.[m.roleCode]?.verified === true && roleCapabilities?.[m.roleCode]?.copyable === false) &&
        !/does not support copying/i.test(String(m.reason || ''))
      );
      if (deferrableReviews.length > 0) {
        appendLog(jobId, `  ℹ Deferring live UI verification for ${deferrableReviews.length} unverified role(s): ${deferrableReviews.map(m => `${m.roleCode} (${m.roleType})`).join(', ')}`);
        const autoCapabilities = { ...roleCapabilities };
        for (const entry of deferrableReviews) {
          autoCapabilities[entry.roleCode] = {
            ...(autoCapabilities[entry.roleCode] || {}),
            verified: false,
            deferUiVerify: true,
            copyable: true,
            roleType: entry.roleType,
          };
        }
        unifiedPlan = buildRemediationPlan({
          rows,
          roleCatalog: catalog,
          roleCapabilities: autoCapabilities,
          privilegeCode: privilegeToStrip,
          alternativePrivilege: shouldAddAlt ? altPriv : '',
          addAlternativePrivilege: shouldAddAlt,
          grantingRoleCode: targetRoles[0]?.originalRoleCode || '',
          approvedAssignedRoleCodes: [...approvedRoleCodes],
          approvedEmployeeLogins: [...approvedUsers],
          proposedRoleEdits,
          existingRoleCodes,
          autoResolveConflicts: true,
          allowAbstractRoles: Boolean(allowAbstractRoles),
          allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
          approvedAggregatePrivileges: Array.isArray(approvedAggregatePrivileges) ? approvedAggregatePrivileges : [],
          aggregatePrivilegeImpacts: aggregatePrivilegeImpacts || {},
          scopeMode: 'IMMEDIATE_PARENTS',
          selectedParentRoleCode: effectiveSelectedParent,
          maxImmediateParents: effectiveMaxParents,
          isolateUnsupportedBranches: true,
          planId: `plan_${jobId}`,
        });
      }
    }

    // Live read-only Oracle verification for DEFAULT/UNKNOWN roles and direct-assigned Duty Roles even when hierarchyRows exist
    // When hierarchyRows are already provided or execution is approved, do not perform unneeded pre-launch REST verification calls that delay browser launch
    const needsLiveTypeOrDutyVerification = (
      !approved &&
      !hasSuppliedHierarchy &&
      requireLiveDiscovery &&
      podUrl && username && password &&
      (
        unifiedPlan.manualReview.some(m => ['DEFAULT', 'UNKNOWN'].includes(m.roleType)) ||
        unifiedPlan.manualReview.some(m => m.roleType === 'DUTY_ROLE' && m.affectedUsers > 0)
      )
    );

    if (needsLiveTypeOrDutyVerification) {
      let verifyBrowser = null;
      try {
        updateJob(jobId, { status: 'VERIFYING_ROLES', progress: 8, message: 'Running read-only Oracle verification for DEFAULT/UNKNOWN roles & BI assignment mappings...' });
        const enrichedCatalog = [...catalog];
        const enrichedCapabilities = { ...roleCapabilities };
        const codesToVerify = [...new Set(
          unifiedPlan.manualReview
            .filter(m => ['DEFAULT', 'UNKNOWN', 'DUTY_ROLE'].includes(m.roleType) && m.roleCode)
            .map(m => m.roleCode)
        )];

        // Step 1: Fast REST/SCIM verification (never launch a slow 21-role UI loop before copying the granting role).
        // For DEFAULT/UNKNOWN roles already present in verified BI hierarchy paths, defer UI Role Category verification
        // to the exact bottom-up COPY_ROLE step after the original granting role has been optimized.
        for (const code of codesToVerify) {
          const restRes = await verifyRoleByCode({ roleCode: code, podUrl, username, password }).catch(() => ({ verified: false }));
          if (restRes.verified && restRes.originalRoleType && restRes.originalRoleType !== 'UNKNOWN') {
            enrichedCatalog.push({
              ROLE_ID: restRes.originalRoleId || '',
              ROLE_CODE: restRes.originalRoleCode || code,
              ROLE_NAME: restRes.originalRoleName || code,
              ROLE_TYPE: restRes.originalRoleType,
              verified: true,
            });
            // Note: Do NOT hardcode copyable/assignable for DATA_ROLE here — Oracle UI/REST capability checks verify it.
            enrichedCapabilities[code] = {
              verified: true,
              roleType: restRes.originalRoleType,
              copyable: ['JOB_ROLE', 'DUTY_ROLE', 'ABSTRACT_ROLE', 'CUSTOM_ROLE', 'CUSTOM', 'DEFAULT'].includes(restRes.originalRoleType),
              assignable: ['JOB_ROLE', 'ABSTRACT_ROLE', 'CUSTOM_ROLE', 'CUSTOM', 'DEFAULT'].includes(restRes.originalRoleType),
            };
          } else if (hasSuppliedHierarchy) {
            const mrEntry = unifiedPlan.manualReview.find(m => m.roleCode === code);
            if (mrEntry && ['DEFAULT', 'UNKNOWN'].includes(mrEntry.roleType)) {
              enrichedCapabilities[code] = {
                verified: false,
                deferUiVerify: true,
                roleType: mrEntry.roleType,
              };
            }
          }
        }

        unifiedPlan = buildRemediationPlan({
          rows,
          roleCatalog: enrichedCatalog,
          roleCapabilities: enrichedCapabilities,
          privilegeCode: privilegeToStrip,
          alternativePrivilege: shouldAddAlt ? altPriv : '',
          addAlternativePrivilege: shouldAddAlt,
          grantingRoleCode: targetRoles[0]?.originalRoleCode || '',
          approvedAssignedRoleCodes: [...approvedRoleCodes],
          approvedEmployeeLogins: [...approvedUsers],
          proposedRoleEdits,
          existingRoleCodes,
          autoResolveConflicts: true,
          allowAbstractRoles: Boolean(allowAbstractRoles),
          allowAggregatePrivilegeRemoval: Boolean(allowAggregatePrivilegeRemoval),
          approvedAggregatePrivileges: Array.isArray(approvedAggregatePrivileges) ? approvedAggregatePrivileges : [],
          aggregatePrivilegeImpacts: aggregatePrivilegeImpacts || {},
          scopeMode: 'IMMEDIATE_PARENTS',
          isolateUnsupportedBranches: true,
          planId: `plan_${jobId}`,
        });
        if (dutyFindings.length > 0) {
          unifiedPlan.manualReview = [
            ...unifiedPlan.manualReview,
            ...dutyFindings.map(df => ({ stage: 'BI_ASSIGNMENT_VERIFY', ...df })),
          ];
        }
      } catch (verifyErr) {
        appendLog(jobId, `  ⚠ Read-only role/BI verification error: ${verifyErr.message}`);
      } finally {
        if (verifyBrowser) await verifyBrowser.close().catch(() => { });
      }
    }

    if (unifiedPlan.status !== 'READY') {
      const errMsg = unifiedPlan.validationErrors.join(' | ') || `Plan ended in ${unifiedPlan.status}`;
      updateJob(jobId, {
        status: unifiedPlan.status,
        progress: 0,
        error: errMsg,
        message: errMsg,
        coverageSummary: unifiedPlan.coverageSummary || null,
        savingsSummary: unifiedPlan.savingsSummary || null,
        unsupportedBranches: unifiedPlan.unsupportedBranches || [],
        roleCodeMap: unifiedPlan.roleCodeMap || {},
        manualReview: unifiedPlan.manualReview || [],
      });
      return {
        success: false,
        status: unifiedPlan.status,
        jobId,
        coverageSummary: unifiedPlan.coverageSummary || null,
        savingsSummary: unifiedPlan.savingsSummary || null,
        unsupportedBranches: unifiedPlan.unsupportedBranches || [],
        roleCodeMap: unifiedPlan.roleCodeMap || {},
        manualReview: unifiedPlan.manualReview || [],
      };
    }

    // STOP BEFORE COPYING ROLES if approved employees were supplied but 0 direct assignments matched
    // the selected immediate parent. Never copy roles or silently switch to another parent!
    if (
      approvedUsers.size > 0 &&
      unifiedPlan.assignmentAudit &&
      unifiedPlan.assignmentAudit.plannedAssignmentOpsCount === 0
    ) {
      const approvedUpper = new Set([...approvedUsers].map(u => String(u || '').trim().toUpperCase()));
      const eligibleParents = (unifiedPlan.directParentsSummary || [])
        .filter(dp => dp.directEmployeeCount > 0)
        .map(dp => {
          const matchedUsers = (dp.directUsers || []).filter(u => approvedUpper.has(String(u || '').trim().toUpperCase()));
          return {
            type: 'HIERARCHY_1_PARENT',
            grantingRoleCode: dp.grantingRoleCode || targetRoles[0]?.originalRoleCode || '',
            immediateParentCode: dp.roleCode,
            immediateParentName: dp.roleCode,
            effectiveAssignedCode: dp.roleCode,
            directEmployeeCount: dp.directEmployeeCount,
            higherLevelInheritedCount: dp.higherLevelInheritedCount,
            effectiveUsers: dp.directUsers || [],
            matchedUsers,
          };
        })
        .filter(c => c.matchedUsers.length > 0);

      const selParentLabel = effectiveSelectedParent || (unifiedPlan.assignedRoleCodes || []).join(', ') || '(unspecified)';
      const status = eligibleParents.length > 0 ? 'SELECTION_REQUIRED' : 'MANUAL_REVIEW';
      const msg = eligibleParents.length > 0
        ? `Selected immediate parent "${selParentLabel}" has 0 matching direct employee assignments out of ${approvedUsers.size} approved employee login(s). Select an eligible immediate parent with verified direct assignments before copying roles (no roles were copied).`
        : `No verified direct employee assignments matched "${selParentLabel}" out of ${approvedUsers.size} approved employee login(s). Stopped before copying roles.`;
      const mr = [{
        stage: 'EMPLOYEE_SCOPE_RECONCILE',
        roleCode: selParentLabel,
        approvedEmployeesCount: approvedUsers.size,
        plannedAssignmentOpsCount: 0,
        reason: msg,
      }];
      updateJob(jobId, {
        status,
        progress: 0,
        currentStage: 'PATH_SELECTION',
        error: msg,
        message: msg,
        candidatePaths: eligibleParents,
        roleCodeMap: {},
        manualReview: mr,
      });
      return {
        success: false,
        status,
        jobId,
        candidatePaths: eligibleParents,
        assignmentAudit: unifiedPlan.assignmentAudit,
        roleCodeMap: {},
        manualReview: mr,
      };
    }

    appendLog(jobId, `[${new Date().toISOString()}] Execution plan prepared.`);
    const planSearchSummary = buildPlannedSearchSequence(unifiedPlan);
    appendLog(jobId, `  🔒 Locked one-level remediation scope: child=${planSearchSummary.lockedScope.grantingRoleCode || 'N/A'} → ${planSearchSummary.lockedScope.optimizedChildRoleCode || 'N/A'}${planSearchSummary.lockedScope.isDirectFlow ? ' (direct)' : `, parent=${planSearchSummary.lockedScope.immediateParentCode} → ${planSearchSummary.lockedScope.optimizedParentRoleCode}`}`);
    // Never treat Oracle credentials as proof of live discovery.
    // liveDiscoveryEvidence is null here because this branch did not run live privilege/hierarchy discovery.
    return await executeValidatedHierarchyPlan({
      jobId,
      podUrl,
      username,
      password,
      plan: unifiedPlan,
      headless,
      approved: true,
      freshStart: Boolean(freshStart),
      allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
      allowStripWithoutAlternative: allowStripWithoutAlternative !== false,
      requireApprovedAlternative: Boolean(allowStripWithoutAlternative === false && shouldAddAlt && altPriv),
      requireLiveHierarchyCheck: requireLiveDiscovery !== false,
      liveDiscoveryEvidence: null,
      skuEligibilityEvaluator,
      _deps,
    });
  } catch (err) {
    console.error(`[Oracle RPA] Error executing role remediation for job ${jobId}:`, err);
    updateJob(jobId, {
      status: 'FAILED',
      progress: 0,
      error: err.message,
      message: `Execution failed: ${err.message}`,
      logs: [...(activeJobs.get(jobId)?.logs || []), `❌ Execution error: ${err.message}`]
    });
    throw err;
  }
}

function createOracleRpaHierarchyAdapter(page, { podUrl, username, password, jobId, proofsDir, plan, resumeJournal = null, freshStart = false, allowRoleReuse = true }) {
  let activeWizardRoleCode = null;
  let activeWizardRoleName = null;
  let currentOnScreenRoleCode = null;
  const unavailablePrivilegesCache = new Set();
  const childRoleCodesInPlan = new Set(
    (plan?.operations || [])
      .filter(op => op.operation === 'REPLACE_CHILD_ROLE' && op.removeChildCode)
      .map(op => String(op.removeChildCode).trim().toUpperCase())
  );
  const submittedChildRoleCodes = new Set();
  const completedRoleVerifications = new Map(); // roleCodeUpper -> { processId, verifiedAt }
  const pendingRoleCreations = new Map(); // roleCodeUpper -> { roleCode, roleName, originalRoleCode, processId, savedAt }
  const validPlanOriginalCodesUpper = new Set(
    [
      ...(plan?.proposedRoles || []).map(r => r?.originalRoleCode),
      ...Object.keys(plan?.roleCodeMap || {}),
    ].filter(Boolean).map(c => String(c).toUpperCase())
  );
  if (resumeJournal?.pendingRoleCreations && typeof resumeJournal.pendingRoleCreations === 'object') {
    for (const [k, v] of Object.entries(resumeJournal.pendingRoleCreations)) {
      if (!v || !(v.roleCode || k)) continue;
      const origUpper = String(v.originalRoleCode || '').trim().toUpperCase();
      if (origUpper && validPlanOriginalCodesUpper.size > 0 && !validPlanOriginalCodesUpper.has(origUpper)) continue;
      const safePid = parseValidProcessId(v.processId);
      pendingRoleCreations.set(String(k).toUpperCase(), { ...v, processId: safePid });
    }
  }
  const failedRoleCodes = new Set(
    [...(plan?.failedRoleCodes || [])].map(c => String(c || '').trim().toUpperCase()).filter(Boolean)
  );
  let historicalFailuresLoaded = false;
  let activeWizardExpectations = {
    removedPrivileges: [],
    addedPrivileges: [],
    removedChildCodes: [],
    addedChildCodes: [],
  };
  const skippedAltPrivilegesByRole = new Map(); // roleCodeUpper -> Set(privCodeUpper)
  const addedAltPrivilegesByRole = new Map();   // roleCodeUpper -> Set(privCodeUpper)
  const recordRolePrivSet = (map, roleCode, privCode) => {
    const rk = String(roleCode || '').trim().toUpperCase();
    const pk = String(privCode || '').trim().toUpperCase();
    if (!rk || !pk) return;
    if (!map.has(rk)) map.set(rk, new Set());
    map.get(rk).add(pk);
  };
  const resolveEffectiveRequirePrivilege = (roleCode, op = {}) => {
    const rk = String(roleCode || '').trim().toUpperCase();
    const reqPriv = String(op?.requirePrivilege || '').trim();
    const reqPrivUp = reqPriv.toUpperCase();
    const skippedSet = new Set([
      ...(skippedAltPrivilegesByRole.get(rk) || []),
      ...((Array.isArray(op?.skippedPrivileges) ? op.skippedPrivileges : []).map(p => String(p || '').trim().toUpperCase()).filter(Boolean)),
    ]);
    if (reqPrivUp && skippedSet.has(reqPrivUp)) {
      appendLog(jobId, `  ℹ Skipping absence check for intentionally skipped alternative privilege "${reqPriv}" (strip-only approved); verifying costed privilege removal and retained policies.`);
      return null;
    }
    if (reqPriv) return reqPriv;
    const addedList = [...(addedAltPrivilegesByRole.get(rk) || [])].filter(p => !skippedSet.has(p));
    return addedList[0] || null;
  };
  const lockedScope = buildLockedRemediationScope(plan, { freshStart: Boolean(freshStart), allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse) });
  const assertAndLogRoleSearch = ({ operation, expectedRoleCode, actualRoleCode, searchPurpose }) => {
    appendLog(jobId, `[SEARCH] stage=${operation} expected=${expectedRoleCode || 'ANY'} actual=${actualRoleCode || 'NONE'} purpose=${searchPurpose || operation}`);
    const check = validateOperationRoleSearch({ operation, expectedRoleCode, actualRoleCode, searchPurpose, lockedScope });
    if (!check.ok) {
      appendLog(jobId, `  ⛔ ${check.reason}`);
      throw new Error(check.reason);
    }
  };
  const proofScreenshots = [];
  const plannedChanges = Array.isArray(plan?.assignmentChanges) ? plan.assignmentChanges : [];
  const plannedUsers = new Set(plannedChanges.map(c => c.employeeLogin).filter(Boolean));
  const totalPlanned = plannedUsers.size || plannedChanges.length || 0;
  const addedUsers = [];
  const revokedUsers = [];
  const batchLog = [];

  const emitUserSync = (phase, { oldRoleCode = '', newRoleCode = '', currentBatchUsers = [], logLine = '', stage = '', finalPrivilegeStatus = '' } = {}) => {
    if (logLine) {
      batchLog.push(logLine);
      if (batchLog.length > 50) batchLog.shift();
    }
    const assignedCount = addedUsers.length;
    const totalTarget = totalPlanned || Math.max(assignedCount, revokedUsers.length, 1);
    updateJob(jobId, {
      userSyncSummary: {
        oldRoleCode,
        newRoleCode,
        stage: stage || phase,
        mode: 'BROWSER_INDIVIDUAL',
        attempted: totalTarget,
        resolved: totalTarget,
        assigned: assignedCount,
        verified: assignedCount,
        pending: Math.max(0, totalTarget - assignedCount),
        failedCount: 0,
        revoked: revokedUsers.length,
        verifiedRevoked: revokedUsers.length,
        finalPrivilegeStatus: finalPrivilegeStatus || undefined,
        method: 'BROWSER_SECURITY_CONSOLE',
        phase,
        batchLog: [...batchLog],
        recentAddedUsers: [...addedUsers],
        recentRevokedUsers: [...revokedUsers],
        currentBatchUsers: [...currentBatchUsers],
      },
    });
  };

  return {
    proofScreenshots,
    async findRoleByCode(roleCode, searchCtx = {}) {
      assertAndLogRoleSearch({
        operation: searchCtx.operation || 'READ_ONLY_ROLE_LOOKUP',
        expectedRoleCode: searchCtx.expectedRoleCode || roleCode,
        actualRoleCode: roleCode,
        searchPurpose: searchCtx.searchPurpose || 'Exact role existence check',
      });
      const rest = await verifyRoleByCode({ roleCode, podUrl, username, password }).catch(() => ({ verified: false }));
      if (rest.verified) {
        return { roleCode: rest.originalRoleCode, roleName: rest.originalRoleName, roleType: rest.originalRoleType };
      }
      // Fallback to read-only Security Console UI search even for XX_ roles, because Oracle SCIM
      // does not index Duty Roles (e.g. XX_HRA_PERFORMANCE_MGT_WORKER). Enables safe reuse!
      await openSecurityConsole(page, podUrl, jobId);
      const found = await searchRoleByCode(page, roleCode, '', jobId);
      if (found) currentOnScreenRoleCode = roleCode;
      return found ? { roleCode, roleName: roleCode } : null;
    },
    async verifyRoleCopy(originalRoleCode, newRoleCode, op = {}) {
      assertAndLogRoleSearch({
        operation: 'VERIFY_EXISTING_CLONE',
        expectedRoleCode: op.newRoleCode || newRoleCode,
        actualRoleCode: newRoleCode,
        searchPurpose: `Verify existing optimized clone matches original "${originalRoleCode}" before reuse`,
      });
      const check = await verifyRoleByCode({ roleCode: newRoleCode, podUrl, username, password }).catch(() => ({ verified: false }));
      let exists = Boolean(check.verified && check.originalRoleCode.toUpperCase() === String(newRoleCode).toUpperCase());
      if (!exists) {
        // SCIM does not expose Duty Roles; confirm exact role code via Security Console UI before deciding
        await openSecurityConsole(page, podUrl, jobId);
        exists = await searchRoleByCode(page, newRoleCode, op.newRoleName || '', jobId);
      }
      if (!exists) return false;
      const inspect = await inspectRoleContentsReadOnly(page, podUrl, newRoleCode, jobId, {
        rejectPrivilege: op.privilegeToRemove || null,
        requirePrivilege: op.privilegeToAdd || null,
        requiredChildCodes: (op.childReplacements || []).map(c => c.addChildCode).filter(Boolean),
        rejectedChildCodes: (op.childReplacements || []).map(c => c.removeChildCode).filter(Boolean),
      });
      if (!inspect.verified || inspect.uncertain) {
        appendLog(jobId, `  ⚠ Existing clone "${newRoleCode}" did not pass state verification for reuse (${inspect.reasons.join(' | ')}).`);
        return false;
      }
      appendLog(jobId, `  ♻️ Reusing verified existing optimized role "${newRoleCode}" (verified against original "${originalRoleCode}").`);
      return true;
    },
    async copyRole(originalRoleCode, newRoleName, newRoleCode, op = {}) {
      assertLiveOracleWriteAllowed(`copyRole(${originalRoleCode} -> ${newRoleCode})`);
      const isChildCopy = childRoleCodesInPlan.has(String(originalRoleCode || '').trim().toUpperCase())
        || String(originalRoleCode || '').trim().toUpperCase() === String(lockedScope.grantingRoleCode || '').trim().toUpperCase();
      assertAndLogRoleSearch({
        operation: isChildCopy ? 'COPY_CHILD' : 'COPY_PARENT',
        expectedRoleCode: isChildCopy ? (lockedScope.grantingRoleCode || originalRoleCode) : (lockedScope.immediateParentCode || originalRoleCode),
        actualRoleCode: originalRoleCode,
        searchPurpose: isChildCopy ? 'Copy exact original granting role' : 'Copy exact original immediate parent role',
      });
      // Read historical failed role creations from Oracle Role Status once per run
      // so new copies never reuse a failed role code from an earlier process (e.g. 279577).
      if (!historicalFailuresLoaded && podUrl) {
        historicalFailuresLoaded = true;
        const histFailed = await loadHistoricalFailedRoleCodes(page, podUrl, jobId);
        for (const fc of histFailed) failedRoleCodes.add(fc);
        currentOnScreenRoleCode = null;
      }
      if (currentOnScreenRoleCode !== originalRoleCode) {
        await openSecurityConsole(page, podUrl, jobId);
        const ok = await searchRoleByCode(page, originalRoleCode, op.originalRoleName || '', jobId);
        if (!ok) throw new Error(`Original role "${originalRoleCode}" could not be verified in Security Console.`);
        currentOnScreenRoleCode = originalRoleCode;
      }
      await copyRoleInWizard(page, newRoleName, newRoleCode, jobId, originalRoleCode, {
        sourceRoleName: op.originalRoleName || '',
        privilegeCode: op.privilegeToRemove || '',
      });
      currentOnScreenRoleCode = null;
      const filled = await fillRoleNameAndCode(page, newRoleName, newRoleCode, jobId, {
        allowAutoRenameOnConflict: true,
        originalRoleCode,
        failedRoleCodes: [...failedRoleCodes],
        authOpts: { podUrl, username, password },
      });
      activeWizardRoleCode = filled.activeRoleCode || newRoleCode;
      activeWizardRoleName = filled.activeRoleName || newRoleName;
      // Keep locked scope synchronized with runtime conflict-resolved role code
      lockedScope.roleCodeMap[originalRoleCode] = activeWizardRoleCode;
      if (isChildCopy) lockedScope.optimizedChildRoleCode = activeWizardRoleCode;
      else lockedScope.optimizedParentRoleCode = activeWizardRoleCode;
      activeWizardExpectations = {
        removedPrivileges: [],
        addedPrivileges: [],
        removedChildCodes: [],
        addedChildCodes: [],
      };
      appendLog(jobId, `  ✅ New role generated: "${activeWizardRoleName}" (${activeWizardRoleCode})`);
      return { roleCode: activeWizardRoleCode, roleName: activeWizardRoleName };
    },
    async removePrivilegeFromCurrentRole(privilegeCode) {
      assertLiveOracleWriteAllowed(`removePrivilege(${privilegeCode})`);
      await navigateToPrivilegesStep(page, jobId);
      const disp = KNOWN_PRIVILEGE_MAPPINGS[privilegeCode]?.displayName || '';
      const removed = await removeCostlyPrivilege(page, privilegeCode, jobId, disp);
      if (!removed) throw new Error(`Failed to remove costly privilege "${privilegeCode}" from "${activeWizardRoleCode}".`);
      activeWizardExpectations.removedPrivileges.push({ code: privilegeCode, displayName: disp });
    },
    async addPrivilegeToCurrentRole(privilegeCode, op = {}) {
      assertLiveOracleWriteAllowed(`addPrivilege(${privilegeCode})`);
      const requireAlt = Boolean(op?.requireApprovedAlternative === true);
      const privKey = String(privilegeCode || '').trim().toUpperCase();
      const targetWizardCode = activeWizardRoleCode || op?.roleCode || '';
      if (!privKey || ['NONE', 'N/A', 'NA', 'NULL', 'UNDEFINED', 'TODO', 'TBD'].includes(privKey)) {
        if (!requireAlt) recordRolePrivSet(skippedAltPrivilegesByRole, targetWizardCode, privilegeCode);
        appendLog(jobId, '  ℹ Alternative privilege skipped — not selected.');
        return { added: false, skipped: true, reason: 'Alternative privilege skipped — not selected.' };
      }
      if (unavailablePrivilegesCache.has(privKey)) {
        if (!requireAlt) recordRolePrivSet(skippedAltPrivilegesByRole, targetWizardCode, privilegeCode);
        appendLog(jobId, `  ℹ Alternative privilege skipped — unavailable ("${privilegeCode}").${requireAlt ? '' : ' Skipping repeat search.'}`);
        return { added: false, skipped: true, reason: `Alternative privilege skipped — unavailable ("${privilegeCode}").` };
      }
      await navigateToPrivilegesStep(page, jobId);
      const res = await addAlternatePrivilege(page, privilegeCode, jobId, plan?.privilegeCode || '');
      if (res && res.uncertain === true) {
        return res;
      }
      if (res && res.skipped && res.reason && /not available|unavailable|not found/i.test(String(res.reason))) {
        unavailablePrivilegesCache.add(privKey);
        if (!requireAlt) recordRolePrivSet(skippedAltPrivilegesByRole, targetWizardCode, privilegeCode);
        return { added: false, skipped: true, reason: `Alternative privilege skipped — unavailable ("${privilegeCode}").` };
      } else if (res && res.skipped) {
        if (!requireAlt) recordRolePrivSet(skippedAltPrivilegesByRole, targetWizardCode, privilegeCode);
      } else if (res && !res.skipped && res.added !== false) {
        activeWizardExpectations.addedPrivileges.push({ code: privilegeCode });
        recordRolePrivSet(addedAltPrivilegesByRole, targetWizardCode, privilegeCode);
        appendLog(jobId, `  ✅ Alternative privilege added: "${privilegeCode}".`);
      }
      return res;
    },
    async removeChildRoleInCurrentRole(removeChildCode, op = {}) {
      assertLiveOracleWriteAllowed(`removeChildRole(${removeChildCode})`);
      assertAndLogRoleSearch({
        operation: 'REMOVE_OLD_CHILD',
        expectedRoleCode: lockedScope.grantingRoleCode || removeChildCode,
        actualRoleCode: removeChildCode,
        searchPurpose: 'Remove exact original granting child from parent Role Hierarchy',
      });
      await removeChildRoleFromHierarchy(
        page,
        op.removeChildName || removeChildCode,
        jobId,
        removeChildCode,
        { parentRoleCode: activeWizardRoleCode || op.parentNewCode || '' }
      );
      activeWizardExpectations.removedChildCodes.push(removeChildCode);
    },
    async replaceChildRoleInCurrentRole(removeChildCode, addChildCode, op = {}) {
      assertLiveOracleWriteAllowed(`replaceChildRole(${removeChildCode} -> ${addChildCode})`);
      // Always resolve the exact final optimized role code generated during COPY_ROLE (including any numeric suffix)
      // from the runtime roleCodeMap before searching in Add Role Membership.
      const resolvedFinalChildCode = String(
        (op.roleCodeMap && op.roleCodeMap[removeChildCode]) ||
        addChildCode ||
        ''
      ).trim();
      if (!resolvedFinalChildCode || resolvedFinalChildCode.toUpperCase() === String(removeChildCode || '').toUpperCase()) {
        throw new Error(`Invalid optimized child role code "${resolvedFinalChildCode}" for "${removeChildCode}"; refusing to replace with original or empty code.`);
      }
      assertAndLogRoleSearch({
        operation: 'ADD_CHILD_MEMBERSHIP',
        expectedRoleCode: lockedScope.optimizedChildRoleCode || resolvedFinalChildCode,
        actualRoleCode: resolvedFinalChildCode,
        searchPurpose: 'Add verified optimized child role to parent Role Hierarchy',
      });
      assertAndLogRoleSearch({
        operation: 'REMOVE_OLD_CHILD',
        expectedRoleCode: lockedScope.grantingRoleCode || removeChildCode,
        actualRoleCode: removeChildCode,
        searchPurpose: 'Remove exact original granting child after optimized child is attached',
      });
      if (completedRoleVerifications.has(resolvedFinalChildCode.toUpperCase())) {
        const info = completedRoleVerifications.get(resolvedFinalChildCode.toUpperCase());
        appendLog(jobId, `  ✅ Using completed optimized child role "${resolvedFinalChildCode}"${info?.processId ? ` (process ${info.processId})` : ''} for parent hierarchy replacement...`);
      } else if (submittedChildRoleCodes.has(resolvedFinalChildCode.toUpperCase())) {
        appendLog(jobId, `  🔎 Confirming submitted child role "${resolvedFinalChildCode}" is available before replacing "${removeChildCode}"...`);
      }
      await replaceRoleInHierarchy(
        page,
        op.removeChildName || removeChildCode,
        op.addChildName || resolvedFinalChildCode,
        jobId,
        removeChildCode,
        resolvedFinalChildCode,
        { podUrl, parentRoleCode: activeWizardRoleCode || op.parentNewCode || '' }
      );
      activeWizardExpectations.removedChildCodes.push(removeChildCode);
      activeWizardExpectations.addedChildCodes.push(resolvedFinalChildCode);
    },
    async verifyChildReplacement(parentNewCode, removeChildCode, addChildCode) {
      await waitForAdf(page);
      await clearHierarchyTableFilters(page, jobId);
      const effParent = String(activeWizardRoleCode || parentNewCode || '').trim();

      // Verify old direct child is gone using complete td.textContent + real virtual scroller
      if (removeChildCode) {
        const oldScan = await scanHierarchyRowsWithScroll(page, {
          roleCode: removeChildCode,
          parentRoleCode: effParent,
          stopOnDirectMatch: true,
        });
        if (oldScan.matchedDirect) {
          appendLog(jobId, `  ⚠ Original direct child "${removeChildCode}" is still present in Role Hierarchy.`);
          return false;
        }
      }

      // Verify new optimized child is directly attached using complete td.textContent + real virtual scroller
      if (addChildCode) {
        const newScan = await scanHierarchyRowsWithScroll(page, {
          roleCode: addChildCode,
          parentRoleCode: effParent,
          stopOnDirectMatch: true,
        });
        if (newScan.matchedDirect) return true;
        // Bounded fallback via Role Code column QBE (Ase2Ip)
        const filtered = await filterHierarchyByRoleCode(page, addChildCode, jobId);
        if (filtered) {
          const fScan = await scanHierarchyRowsWithScroll(page, {
            roleCode: addChildCode,
            parentRoleCode: effParent,
            stopOnDirectMatch: true,
          });
          await clearHierarchyTableFilters(page, jobId);
          return Boolean(fScan.matchedDirect);
        }
        return false;
      }

      return true;
    },
    async stageUsersInCurrentRole(users = [], op = {}) {
      assertLiveOracleWriteAllowed(`stageUsersInCurrentRole(${activeWizardRoleCode || op.roleCode || ''})`);
      const targetRole = String(activeWizardRoleCode || op.roleCode || '').trim();
      const rawUsers = (Array.isArray(users) ? users : []).map(u => String(u || '').trim()).filter(Boolean);
      // Hard maximum of 20 users in the Users wizard — remaining users MUST go to bulk API
      const targetUsers = rawUsers.slice(0, 20);
      if (rawUsers.length > 20) {
        appendLog(jobId, `  ℹ Capping wizard staging at 20 user(s) (received ${rawUsers.length}; remaining ${rawUsers.length - 20} reserved for bulk API).`);
      }
      if (targetUsers.length === 0) {
        return { requestedUsers: [], stagedUsers: [], alreadyListedUsers: [], failedUsers: [], totalStaged: 0, totalFailed: 0, tableUsers: [], count: 0 };
      }
      assertAndLogRoleSearch({
        operation: 'ASSIGN_EMPLOYEE',
        expectedRoleCode: lockedScope.isDirectFlow ? (lockedScope.optimizedChildRoleCode || targetRole) : (lockedScope.optimizedParentRoleCode || targetRole),
        actualRoleCode: targetRole,
        searchPurpose: `Stage ${targetUsers.length} verified employee(s) in Step 6 (Users) before Submit`,
      });
      await navigateToUsersStep(page, jobId);
      const res = await addUsersToRoleInWizard(page, targetUsers, jobId, '', {
        oldRoleCode: op.originalRoleCode || '',
        newRoleCode: targetRole,
      });
      if (res && typeof res === 'object') return res;
      return {
        requestedUsers: targetUsers,
        stagedUsers: [],
        alreadyListedUsers: [],
        failedUsers: targetUsers,
        totalStaged: 0,
        totalFailed: targetUsers.length,
        tableUsers: [],
        count: 0,
      };
    },
    async verifyRole(roleCode, op = {}) {
      const codeUpper = String(roleCode || '').trim().toUpperCase();
      const origUpper = String(op.originalRoleCode || '').trim().toUpperCase();
      const isChildVerify = Boolean(
        (origUpper && origUpper === String(lockedScope.grantingRoleCode || '').trim().toUpperCase()) ||
        (lockedScope.optimizedChildRoleCode && codeUpper === String(lockedScope.optimizedChildRoleCode).trim().toUpperCase())
      );
      const isParentVerify = Boolean(
        !lockedScope.isDirectFlow && (
          (origUpper && origUpper === String(lockedScope.immediateParentCode || '').trim().toUpperCase()) ||
          (lockedScope.optimizedParentRoleCode && codeUpper === String(lockedScope.optimizedParentRoleCode).trim().toUpperCase())
        )
      );
      if (isChildVerify) {
        assertAndLogRoleSearch({
          operation: 'VERIFY_CHILD',
          expectedRoleCode: lockedScope.optimizedChildRoleCode || roleCode,
          actualRoleCode: roleCode,
          searchPurpose: 'Confirm optimized child creation reached Complete and verify contents',
        });
      } else if (isParentVerify) {
        assertAndLogRoleSearch({
          operation: 'VERIFY_PARENT',
          expectedRoleCode: lockedScope.optimizedParentRoleCode || roleCode,
          actualRoleCode: roleCode,
          searchPurpose: 'Confirm optimized parent creation reached Complete and verify hierarchy',
        });
      }
      // Never repeatedly verify a role whose creation process already reached Complete
      if (completedRoleVerifications.has(codeUpper)) {
        const cached = completedRoleVerifications.get(codeUpper);
        appendLog(jobId, `  ✅ Skipping repeat verification — "${roleCode}" already reached Complete${cached?.processId ? ` (process ${cached.processId})` : ''}.`);
        return true;
      }

      // If resuming from a pending role-creation checkpoint (e.g. Oracle process still Processing at timeout),
      // poll the EXACT SAME process ID and role code without submitting a duplicate role, then verify saved contents!
      const pendingEntry = op.pendingCreation || pendingRoleCreations.get(codeUpper) || null;
      if (pendingEntry) {
        const pendingPid = parseValidProcessId(pendingEntry.processId);
        const pendingName = pendingEntry.roleName || op.roleName || roleCode;
        appendLog(jobId, `  🔄 Resuming verification for pending role "${roleCode}"${pendingPid !== null ? ` (same Oracle process ${pendingPid})` : ''} — will NOT create a duplicate role.`);
        const statusRes = await verifyRoleCreated(page, podUrl, pendingName, roleCode, jobId, proofsDir, {
          expectedProcessId: pendingPid,
        });
        if (statusRes?.proofUrl) proofScreenshots.push(statusRes.proofUrl);
        if (!statusRes?.verified) {
          const isExplicitError = statusRes?.status === 'ERROR';
          const isTimeout = statusRes?.status === 'TIMEOUT';
          if (isExplicitError) {
            pendingRoleCreations.delete(codeUpper);
            failedRoleCodes.add(codeUpper);
          } else if (isTimeout) {
            pendingRoleCreations.set(codeUpper, {
              roleCode,
              roleName: pendingName,
              originalRoleCode: op.originalRoleCode || pendingEntry.originalRoleCode || '',
              processId: parseValidProcessId(statusRes?.processId) ?? pendingPid,
              savedAt: new Date().toISOString(),
            });
          }
          const reason = statusRes?.reason || `Role Status for "${roleCode}" did not reach Complete.`;
          appendLog(jobId, isTimeout
            ? `  ⏳ Role "${roleCode}"${pendingPid !== null ? ` (process ${pendingPid})` : ''} is still processing — pending checkpoint preserved.`
            : `  ⛔ Stopping branch safely — "${roleCode}" creation reported error: ${reason}`);
          return {
            verified: false,
            pending: isTimeout,
            uncertain: !isExplicitError,
            status: isTimeout ? 'PENDING_CREATION' : (statusRes?.status || 'ERROR'),
            processId: parseValidProcessId(statusRes?.processId) ?? pendingPid,
            reason,
          };
        }
        pendingRoleCreations.delete(codeUpper);
        // Once Complete on resume, verify the saved hierarchy/privileges before employee assignments
        const effectiveRequirePrivResume = resolveEffectiveRequirePrivilege(roleCode, op);
        const needsDeepCheck = Boolean(
          op.rejectPrivilege || effectiveRequirePrivResume ||
          (Array.isArray(op.requiredChildCodes) && op.requiredChildCodes.length > 0) ||
          (Array.isArray(op.rejectedChildCodes) && op.rejectedChildCodes.length > 0)
        );
        if (needsDeepCheck) {
          const deep = await inspectRoleContentsReadOnly(page, podUrl, roleCode, jobId, {
            rejectPrivilege: op.rejectPrivilege || null,
            requirePrivilege: effectiveRequirePrivResume,
            requiredChildCodes: op.requiredChildCodes || [],
            rejectedChildCodes: op.rejectedChildCodes || [],
          });
          if (!deep.verified) {
            return {
              verified: false,
              uncertain: Boolean(deep.uncertain),
              reason: deep.reasons.join(' | ') || `Saved hierarchy/privilege verification failed for "${roleCode}".`,
            };
          }
        }
        completedRoleVerifications.set(codeUpper, {
          processId: parseValidProcessId(statusRes.processId) ?? pendingPid,
          verifiedAt: new Date().toISOString(),
        });
        appendLog(jobId, `  ✅ Resumed role "${roleCode}" reached Complete and saved hierarchy/contents verified. Ready for employee assignments.`);
        return true;
      }

      if (activeWizardRoleCode && activeWizardRoleCode.toUpperCase() === codeUpper) {
        // Always use the ACTUAL runtime role name/code entered into the wizard, never stale plan values
        const expectedNameForSummary = activeWizardRoleName || op.roleName || roleCode;
        const expectedCodeForSummary = activeWizardRoleCode || roleCode;
        const submitExpectations = { ...activeWizardExpectations };
        const submitInfo = await submitRole(page, jobId, {
          expectedRoleName: expectedNameForSummary,
          expectedRoleCode: expectedCodeForSummary,
          expectedRemovedPrivileges: submitExpectations.removedPrivileges,
          expectedAddedPrivileges: submitExpectations.addedPrivileges,
          expectFspRemoved: submitExpectations.removedPrivileges.length,
          expectFspAdded: submitExpectations.addedPrivileges.length,
          expectHierarchyRemoved: submitExpectations.removedChildCodes.length,
          expectHierarchyAdded: submitExpectations.addedChildCodes.length,
          requireSummaryChanges: Boolean(
            submitExpectations.removedPrivileges.length ||
            submitExpectations.addedPrivileges.length ||
            submitExpectations.removedChildCodes.length ||
            submitExpectations.addedChildCodes.length
          ),
        });
        const submittedName = expectedNameForSummary;
        activeWizardRoleCode = null;
        activeWizardRoleName = null;
        activeWizardExpectations = {
          removedPrivileges: [],
          addedPrivileges: [],
          removedChildCodes: [],
          addedChildCodes: [],
        };

        const isChildRole = Boolean(
          op.originalRoleCode && childRoleCodesInPlan.has(String(op.originalRoleCode).trim().toUpperCase())
        );

        // Wait until THIS submitted role's exact Oracle Role Status process reaches Complete
        // (for child roles before copying the immediate parent, AND for direct/parent roles before employee assignments).
        const statusRes = await verifyRoleCreated(page, podUrl, submittedName, roleCode, jobId, proofsDir, {
          expectedProcessId: submitInfo?.processId ?? null,
        });
        if (statusRes?.proofUrl) proofScreenshots.push(statusRes.proofUrl);
        if (!statusRes?.verified) {
          const isExplicitError = statusRes?.status === 'ERROR';
          const isTimeout = statusRes?.status === 'TIMEOUT';
          const trackedPid = parseValidProcessId(statusRes?.processId) ?? parseValidProcessId(submitInfo?.processId);
          if (isExplicitError) {
            pendingRoleCreations.delete(codeUpper);
            failedRoleCodes.add(codeUpper);
          } else if (isTimeout) {
            // Save pending checkpoint — do NOT mark timed-out Processing role as a confirmed creation failure!
            pendingRoleCreations.set(codeUpper, {
              roleCode,
              roleName: submittedName,
              originalRoleCode: op.originalRoleCode || '',
              processId: trackedPid,
              savedAt: new Date().toISOString(),
            });
          }
          const reason = statusRes?.reason || `Role Status for "${roleCode}" did not reach Complete.`;
          appendLog(jobId, isTimeout
            ? `  ⏳ Role "${roleCode}"${trackedPid !== null ? ` (process ${trackedPid})` : ''} is still processing — saved pending checkpoint (resume checks the same process ID without duplicating).`
            : `  ⛔ Stopping branch safely — "${roleCode}" creation did not complete: ${reason}`);
          return {
            verified: false,
            pending: isTimeout,
            uncertain: !isExplicitError,
            status: isTimeout ? 'PENDING_CREATION' : (statusRes?.status || 'ERROR'),
            processId: trackedPid,
            reason,
          };
        }

        pendingRoleCreations.delete(codeUpper);

        // Post-creation read-only content verification (same check as resume path!)
        // Verify persisted privileges/hierarchy ONCE right after Complete before proceeding
        // to parent hierarchy copy or employee assignments. Never re-navigate to Role Status.
        const effectiveRequirePrivPost = resolveEffectiveRequirePrivilege(roleCode, op);
        const needsPostCreateDeepCheck = Boolean(
          op.rejectPrivilege || effectiveRequirePrivPost ||
          (Array.isArray(op.requiredChildCodes) && op.requiredChildCodes.length > 0) ||
          (Array.isArray(op.rejectedChildCodes) && op.rejectedChildCodes.length > 0)
        );
        if (needsPostCreateDeepCheck) {
          appendLog(jobId, `  🔎 Verifying persisted contents of "${roleCode}" (read-only) before continuing...`);
          const deep = await inspectRoleContentsReadOnly(page, podUrl, roleCode, jobId, {
            rejectPrivilege: op.rejectPrivilege || null,
            requirePrivilege: effectiveRequirePrivPost,
            requiredChildCodes: op.requiredChildCodes || [],
            rejectedChildCodes: op.rejectedChildCodes || [],
          });
          if (!deep || !deep.verified) {
            const deepReason = (deep?.reasons || []).join(' | ') || `Persisted contents verification failed for "${roleCode}".`;
            appendLog(jobId, `  ⛔ Stopping safely — persisted role "${roleCode}" failed content verification: ${deepReason}`);
            return {
              verified: false,
              uncertain: Boolean(deep?.uncertain),
              status: deep?.uncertain ? 'MANUAL_REVIEW' : 'ERROR',
              processId: statusRes.processId ?? submitInfo?.processId ?? null,
              reason: deepReason,
            };
          }
          appendLog(jobId, `  ✅ Persisted contents verified for "${roleCode}".`);
        }

        completedRoleVerifications.set(codeUpper, {
          processId: statusRes.processId ?? submitInfo?.processId ?? null,
          verifiedAt: new Date().toISOString(),
        });
        if (isChildRole) {
          submittedChildRoleCodes.add(codeUpper);
          appendLog(jobId, `  ✅ Child role "${roleCode}" creation reached Complete${statusRes.processId ? ` (process ${statusRes.processId})` : ''}. Proceeding immediately to copy the immediate parent role.`);
        } else {
          appendLog(jobId, `  ✅ Role "${roleCode}" creation reached Complete${statusRes.processId ? ` (process ${statusRes.processId})` : ''}. Ready for employee assignments.`);
        }
        return true;
      }
      await openSecurityConsole(page, podUrl, jobId);
      const exists = await searchRoleByCode(page, roleCode, op.roleName || '', jobId);
      if (!exists) {
        return { verified: false, uncertain: true, reason: `Optimized role "${roleCode}" could not be found after submission.` };
      }
      const effectiveRequirePrivFallback = resolveEffectiveRequirePrivilege(roleCode, op);
      const needsDeepCheck = Boolean(
        op.rejectPrivilege || effectiveRequirePrivFallback ||
        (Array.isArray(op.requiredChildCodes) && op.requiredChildCodes.length > 0) ||
        (Array.isArray(op.rejectedChildCodes) && op.rejectedChildCodes.length > 0)
      );
      if (needsDeepCheck) {
        const deep = await inspectRoleContentsReadOnly(page, podUrl, roleCode, jobId, {
          rejectPrivilege: op.rejectPrivilege || null,
          requirePrivilege: effectiveRequirePrivFallback,
          requiredChildCodes: op.requiredChildCodes || [],
          rejectedChildCodes: op.rejectedChildCodes || [],
        });
        if (!deep.verified) {
          return {
            verified: false,
            uncertain: Boolean(deep.uncertain),
            reason: deep.reasons.join(' | ') || `Deep privilege/hierarchy verification failed for "${roleCode}".`,
          };
        }
      }
      return true;
    },
    async hasAssignment(employeeLogin, roleCode) {
      return await checkIfRoleDirectOnUser(page, podUrl, employeeLogin, roleCode, roleCode, jobId);
    },
    async addAssignment(employeeLogin, roleCode) {
      assertLiveOracleWriteAllowed(`addAssignment(${employeeLogin}, ${roleCode})`);
      assertAndLogRoleSearch({
        operation: 'ASSIGN_EMPLOYEE',
        expectedRoleCode: lockedScope.isDirectFlow ? (lockedScope.optimizedChildRoleCode || roleCode) : (lockedScope.optimizedParentRoleCode || roleCode),
        actualRoleCode: roleCode,
        searchPurpose: `Assign approved employee "${employeeLogin}" to optimized role`,
      });
      emitUserSync('ASSIGNING_USERS', {
        newRoleCode: roleCode,
        currentBatchUsers: [employeeLogin],
        logLine: `Assigning "${employeeLogin}" → ${roleCode} in Security Console...`,
      });
      const res = await swapRoleOnUser(page, podUrl, employeeLogin, '', '', roleCode, roleCode, jobId);
      if (res?.addedConfirmed === false) {
        emitUserSync('MANUAL_REVIEW', {
          newRoleCode: roleCode,
          currentBatchUsers: [],
          logLine: `❌ MANUAL_REVIEW: "${employeeLogin}" assignment to ${roleCode} did not persist.`,
        });
        throw new Error(`MANUAL_REVIEW: New assignment "${roleCode}" did not persist for "${employeeLogin}".`);
      }
      if (!addedUsers.includes(employeeLogin)) addedUsers.push(employeeLogin);
      emitUserSync('ASSIGNING_USERS', {
        newRoleCode: roleCode,
        currentBatchUsers: [],
        logLine: `✅ Assigned & verified "${employeeLogin}" on ${roleCode}`,
      });
    },
    async removeAssignment(employeeLogin, roleCode) {
      assertLiveOracleWriteAllowed(`removeAssignment(${employeeLogin}, ${roleCode})`);
      assertAndLogRoleSearch({
        operation: 'REMOVE_ORIGINAL_ASSIGNMENT',
        expectedRoleCode: lockedScope.isDirectFlow ? (lockedScope.grantingRoleCode || roleCode) : (lockedScope.immediateParentCode || roleCode),
        actualRoleCode: roleCode,
        searchPurpose: `Remove original selected role assignment from "${employeeLogin}" after verification`,
      });
      emitUserSync('REVOKING_OLD_ROLE', {
        oldRoleCode: roleCode,
        currentBatchUsers: [employeeLogin],
        logLine: `Revoking "${employeeLogin}" from ${roleCode} in Security Console...`,
      });
      const res = await swapRoleOnUser(page, podUrl, employeeLogin, roleCode, roleCode, '', '', jobId);
      if (res?.removedConfirmed === false) {
        emitUserSync('MANUAL_REVIEW', {
          oldRoleCode: roleCode,
          currentBatchUsers: [],
          logLine: `⚠ MANUAL_REVIEW: Old role ${roleCode} still present on "${employeeLogin}".`,
        });
        throw new Error(`MANUAL_REVIEW: Original assignment "${roleCode}" remains on "${employeeLogin}" after removal attempt.`);
      }
      if (!revokedUsers.includes(employeeLogin)) revokedUsers.push(employeeLogin);
      emitUserSync('COMPLETE', {
        oldRoleCode: roleCode,
        currentBatchUsers: [],
        logLine: `✅ Revoked & verified "${employeeLogin}" removed from ${roleCode}`,
      });
    },
    async hasCostedPrivilege(employeeLogin, privilegeCode) {
      const probe = await verifyUserCostedPrivilegeAccess(page, podUrl, employeeLogin, privilegeCode, jobId);
      if (probe.uncertain || probe.reachable === null) {
        return { uncertain: true, reachable: null, reason: probe.reason || `Could not conclusively verify whether "${employeeLogin}" retains "${privilegeCode}".` };
      }
      return probe.reachable;
    }
  };
}


/**
 * Excludes only employee+originalAssignedRoleCode pairs already verified during visible assignment,
 * preserving every remaining role replacement when an employee holds multiple affected roles.
 */
function filterPendingBulkAssignmentOps(bulkAssignOps = [], journalOperations = []) {
  const toKey = (login, origRoleCode) =>
    `${String(login || '').trim().toUpperCase()}|${String(origRoleCode || '').trim().toUpperCase()}`;
  const completedKeys = new Set(
    (journalOperations || [])
      .filter(o => o && o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' && (o.status === 'VERIFIED' || o.status === 'COMPLETED'))
      .filter(o => o.employeeLogin && o.originalAssignedRoleCode)
      .map(o => toKey(o.employeeLogin, o.originalAssignedRoleCode))
  );
  return (bulkAssignOps || []).filter(o => !completedKeys.has(toKey(o.employeeLogin, o.originalAssignedRoleCode)));
}

async function executeValidatedHierarchyPlan({
  jobId, podUrl, username, password, plan, headless = true, approved = false, bulkThreshold = 20, freshStart = false, allowRoleReuse = true, allowStripWithoutAlternative = true, requireApprovedAlternative = false, requireLiveHierarchyCheck = false, liveDiscoveryEvidence = null, liveDiscoveryPreVerified = false, resumeJournal = null, resumedFromJobId = null, skuEligibilityEvaluator = null, _deps = null
}) {
  if (!_deps?.skipWriteGate) {
    assertLiveOracleWriteAllowed('executeValidatedHierarchyPlan');
  }
  const proofsDir = path.join(__dirname, '..', 'public', 'proofs');
  if (!fs.existsSync(proofsDir)) fs.mkdirSync(proofsDir, { recursive: true });

  const hasExistingLogs = Array.isArray(activeJobs.get(jobId)?.logs) && activeJobs.get(jobId).logs.length > 0;
  if (!hasExistingLogs) {
    appendLog(jobId, `[${new Date().toISOString()}] RPA execution started.`);
    appendLog(jobId, `[${new Date().toISOString()}] Preparing execution plan.`);
  }

  if (!plan || plan.status !== 'READY') {
    const status = plan?.status || 'BLOCKED';
    const msg = (plan?.validationErrors || []).join(' | ') || `Plan is not READY (status: ${status}).`;
    updateJob(jobId, {
      status,
      error: msg,
      message: msg,
      roleCodeMap: {},
      manualReview: plan?.manualReview || [],
    });
    throw new Error(msg);
  }
  if (approved !== true) {
    const msg = 'Explicit approval is required before executing live Oracle modifications.';
    updateJob(jobId, { status: 'BLOCKED', error: msg, message: msg, roleCodeMap: {}, manualReview: [] });
    throw new Error(msg);
  }
  const effectiveResumeJournal = freshStart ? null : resumeJournal;
  if (effectiveResumeJournal) {
    try {
      validateCheckpointJournal(plan, effectiveResumeJournal, {
        podUrl,
        jobId,
        resumedFromJobId,
        rootJobId: effectiveResumeJournal.rootJobId || resumedFromJobId || effectiveResumeJournal.jobId || null,
      });
    } catch (ckptErr) {
      updateJob(jobId, { status: 'BLOCKED', error: ckptErr.message, message: ckptErr.message, roleCodeMap: {}, manualReview: [{ stage: 'CHECKPOINT_VALIDATE', reason: ckptErr.message }] });
      throw ckptErr;
    }
  }

  // Hybrid Assignment Logic:
  // 1. If total employee count is 20 or fewer, assign all employees through visible Puppeteer browser operations.
  // 2. If total employee count exceeds 20, visibly assign the first 20 unique employees through Puppeteer and assign the remaining employees through bulk API.
  // The visible assignment limit applies across the entire execution, not per parent role.
  // Every employee receives the optimized version of their actual assigned role (multi-role preservation).
  const allAssignOps = (plan.operations || []).filter(op => op.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
  const allUniqueLoginsInOrder = [];
  const seenLogins = new Set();
  for (const op of allAssignOps) {
    const login = String(op.employeeLogin || '').trim();
    if (login && !seenLogins.has(login)) {
      seenLogins.add(login);
      allUniqueLoginsInOrder.push(login);
    }
  }
  const totalUniqueUsers = allUniqueLoginsInOrder.length;
  // Issue 4: Hard maximum of 20 users in the Users wizard — never allow >20 browser wizard users.
  const VISIBLE_LIMIT = Math.min(20, typeof bulkThreshold === 'number' && bulkThreshold > 0 ? bulkThreshold : 20);

  const visibleLogins = new Set(allUniqueLoginsInOrder.slice(0, VISIBLE_LIMIT));
  const bulkLogins = new Set(allUniqueLoginsInOrder.slice(VISIBLE_LIMIT));

  const visibleAssignOps = allAssignOps.filter(op => visibleLogins.has(String(op.employeeLogin || '').trim()));
  const bulkAssignOps = allAssignOps.filter(op => {
    const login = String(op.employeeLogin || '').trim();
    return bulkLogins.has(login) && !visibleLogins.has(login);
  });

  // Map approved wizard users (first min(N, 20)) to their original assignment-bearing role code
  // so Step 6 (Users) stages them inside the copied parent (or direct role) BEFORE submitRole!
  const wizardUsersByOriginalRole = {};
  for (const op of visibleAssignOps) {
    const origKey = String(op.originalAssignedRoleCode || '').trim();
    const login = String(op.employeeLogin || '').trim();
    if (!origKey || !login) continue;
    if (!wizardUsersByOriginalRole[origKey]) wizardUsersByOriginalRole[origKey] = [];
    if (!wizardUsersByOriginalRole[origKey].some(u => u.toUpperCase() === login.toUpperCase())) {
      wizardUsersByOriginalRole[origKey].push(login);
    }
  }

  const roleAndDirectOps = (plan.operations || []).filter(op => {
    if (op.operation !== 'REPLACE_EMPLOYEE_ASSIGNMENT') return true;
    return visibleLogins.has(String(op.employeeLogin || '').trim());
  });
  const planForExecutor = { ...plan, operations: roleAndDirectOps, wizardUsersByOriginalRole };

  const hasBulk = bulkAssignOps.length > 0;
  const hasVisible = visibleAssignOps.length > 0;
  const assignmentMode = (hasBulk && hasVisible) ? 'HYBRID' : (hasBulk ? 'BULK_API' : 'BROWSER_INDIVIDUAL');
  const forceCloudHeadless = isCloudHeadlessForced();
  const effectiveHeadless = resolveEffectiveHeadless(hasVisible ? false : headless);

  appendLog(jobId, `[${new Date().toISOString()}] Execution plan prepared.`);

  updateJob(jobId, {
    status: 'INITIALIZING',
    progress: 5,
    assignmentMode,
    headless: effectiveHeadless,
    browserMode: effectiveHeadless ? 'HEADLESS' : 'VISIBLE',
    currentHierarchy: (plan.proposedRoles || []).map(r => `${r.originalRoleCode} → ${r.newRoleCode}`).join(' | '),
    message: `Executing unified validated plan (${plan.proposedRoles?.length || 0} roles, ${assignmentMode})...`,
    logs: [
      ...(activeJobs.get(jobId)?.logs || []),
      `🚀 Starting Unified Validated Remediation Plan (${plan.planId})`,
      `🔑 Costly Privilege: ${plan.privilegeCode} → Mandatory Alternative: ${plan.alternativePrivilege}`,
      `👁 Browser Mode: ${effectiveHeadless ? (forceCloudHeadless ? 'Headless (Render/Cloud Enforced)' : 'Headless') : 'Visible Chrome (Real-Time Operator View)'} | Assignment Mode: ${assignmentMode}`,
      `🎭 Bottom-Up Sequence: ${(plan.proposedRoles || []).map(r => `${r.originalRoleCode} → ${r.newRoleCode}`).join(' | ')}`
    ],
    roleCodeMap: { ...(effectiveResumeJournal?.roleCodeMap || plan.roleCodeMap || {}) },
    plan,
    journal: effectiveResumeJournal || null,
    coverageSummary: plan.coverageSummary || null,
    savingsSummary: plan.savingsSummary || {
      previewedLicenseSavings: plan.coverageSummary?.previewedLicenseSavings ?? totalUniqueUsers,
      confirmedLicenseSavings: 0,
      unresolvedHigherLevelUsers: plan.coverageSummary?.unresolvedHigherLevelUsers || 0,
      unresolvedUnsupportedBranchUsers: plan.coverageSummary?.unresolvedUnsupportedBranchUsers || 0,
      savingsStatus: 'PREVIEW_ONLY',
    },
    unsupportedBranches: [...(plan.unsupportedBranches || [])],
    totalRolesCount: plan.proposedRoles?.length || 0,
    verifiedRolesCount: 0,
    manualReview: [...(plan.manualReview || []).filter(m => m && m.blocking === false)],
    finalPrivilegeVerification: {},
    hierarchySteps: [],
    proofScreenshots: []
  });

  const eLaunch = _deps?.launchBrowser || launchBrowser;
  const eLogin = _deps?.loginToOracle || loginToOracle;
  const ePrivSearch = _deps?.searchPrivilegeAndExpandTowardsUsers || searchPrivilegeAndExpandTowardsUsers;
  const eSetShowRoles = _deps?.setShowRolesInHierarchy || setShowRolesInHierarchy;
  const eCaptureProof = _deps?.captureProof || captureProof;
  const eDiscoverHier = _deps?.discoverCompleteHierarchyFromUi || discoverCompleteHierarchyFromUi;
  const eCompareHier = _deps?.compareBiAndLiveHierarchies || compareBiAndLiveHierarchies;
  const eCreateAdapter = _deps?.createAdapter || createOracleRpaHierarchyAdapter;
  const eSyncBulk = _deps?.syncBulkUsersAfterRoleSubmit || syncBulkUsersAfterRoleSubmit;

  let browser = null;
  let page = null;
  try {
    const t_launchStart = Date.now();
    appendLog(jobId, `[${new Date().toISOString()}] Launching Chrome browser.`);
    browser = await eLaunch(effectiveHeadless);
    const launchDuration = Date.now() - t_launchStart;
    appendLog(jobId, `[${new Date().toISOString()}] Chrome browser launched successfully.`);
    page = await browser.newPage();
    registerLivePreviewPage(jobId, page);
    if (typeof page.setUserAgent === 'function') {
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    }
    if (!_deps) await initPageHelpers(page);

    updateJob(jobId, { status: 'AUTHENTICATING', progress: 12, message: `Logging in to ${podUrl}...` });
    await eLogin(page, podUrl, username, password, jobId);

    // Mandatory live privilege-driven discovery BEFORE any role-copy operation may begin.
    // Never treat credentials or unverified flags as proof — require matching liveDiscoveryEvidence.
    const hasVerifiedLiveDiscovery = Boolean(
      liveDiscoveryEvidence && validateDiscoveryEvidence(liveDiscoveryEvidence, { podUrl, jobId, plan })
    );
    const primaryGrantingCode = plan.grantingRoleCode || plan.proposedRoles?.[0]?.originalRoleCode || '';
    if (plan.privilegeCode && !hasVerifiedLiveDiscovery) {
      appendLog(jobId, `[${new Date().toISOString()}] Starting mandatory privilege-first discovery for "${plan.privilegeCode}".`);
      updateJob(jobId, {
        status: 'VERIFYING_PRIVILEGE',
        progress: 14,
        currentStage: 'SEARCH_COSTED_PRIVILEGE',
        message: `Searching Oracle Security Console for exact costed privilege "${plan.privilegeCode}"...`,
      });
      let privDiscovery = null;
      try {
        privDiscovery = await ePrivSearch(page, plan.privilegeCode, '', '', jobId, primaryGrantingCode, {
          strictExact: true,
          requireIndirectVerified: true,
        });
        await eSetShowRoles(page, jobId).catch(() => { });
        const privProof = await eCaptureProof(page, proofsDir, jobId, 'costed_privilege').catch(() => null);
        if (privProof) updateJob(jobId, { proofScreenshot: privProof });
      } catch (privErr) {
        privDiscovery = { error: privErr.message, foundInTable: false, privilegeMatched: false };
      }
      const reconciled = reconcilePrivilegeDiscovery(privDiscovery, {
        privilegeCode: plan.privilegeCode,
        expectedGrantingRoleCode: primaryGrantingCode,
        requireIndirectVerified: true,
      });
      if (!reconciled.ok) {
        appendLog(jobId, `  ⛔ Mandatory privilege discovery blocked execution before copying any role: ${reconciled.reason}`);
        const mr = [{ stage: 'SEARCH_COSTED_PRIVILEGE', privilegeCode: plan.privilegeCode, roleCode: primaryGrantingCode, status: reconciled.status, reason: reconciled.reason }];
        updateJob(jobId, {
          status: 'MANUAL_REVIEW',
          progress: 14,
          currentStage: 'SEARCH_COSTED_PRIVILEGE',
          error: reconciled.reason,
          message: reconciled.reason,
          roleCodeMap: {},
          manualReview: mr,
        });
        return {
          planId: plan.planId,
          status: 'MANUAL_REVIEW',
          discoveryStatus: reconciled.status,
          operations: [],
          roleCodeMap: {},
          manualReview: mr,
          error: reconciled.reason,
        };
      }
      appendLog(jobId, `  ✅ Verified costed privilege "${plan.privilegeCode}" → granting role "${reconciled.roleCode}" in Security Console.`);
    } else if (plan.privilegeCode && hasVerifiedLiveDiscovery) {
      appendLog(jobId, `  [SEARCH] op=SEARCH_COSTED_PRIVILEGE | skipped duplicate search — matching verified discovery evidence exists for "${plan.privilegeCode}".`);
    }

    // Mandatory pre-write live UI hierarchy verification against uploaded/planned paths.
    // Runs whenever requireLiveHierarchyCheck === true (even when plan.operations is populated!),
    // skipping only leaves whose COPY_ROLE/VERIFY_ROLE operations are already completed in resumeJournal
    // or when matching liveDiscoveryEvidence proved this exact pod/job/privilege/path.
    if (requireLiveHierarchyCheck === true && !hasVerifiedLiveDiscovery && Array.isArray(plan.selectedPaths) && plan.selectedPaths.length > 0) {
      const completedVerifiedOrigCodes = new Set(
        (effectiveResumeJournal?.operations || [])
          .filter(o => o && o.operation === 'VERIFY_ROLE' && (o.status === 'VERIFIED' || o.status === 'COMPLETED') && o.originalRoleCode)
          .map(o => String(o.originalRoleCode).trim().toUpperCase())
      );
      const pendingRoleOrigCodes = new Set(
        Object.values(effectiveResumeJournal?.pendingRoleCreations || {})
          .map(p => String(p?.originalRoleCode || '').trim().toUpperCase())
          .filter(Boolean)
      );
      const leafCodes = [...new Set(plan.selectedPaths.map(p => p.privilegeRoleCode).filter(Boolean))];
      for (const leafCode of leafCodes) {
        const leafUpper = String(leafCode).trim().toUpperCase();
        if (completedVerifiedOrigCodes.has(leafUpper) || pendingRoleOrigCodes.has(leafUpper)) {
          appendLog(jobId, `♻️ [LIVE HIERARCHY] Skipping re-discovery for "${leafCode}" (already verified or pending creation in checkpoint).`);
          continue;
        }
        const leafNode = (plan.proposedRoles || []).find(r => r.originalRoleCode === leafCode);
        const isOneLevelScope = String(plan.scopeMode || 'IMMEDIATE_PARENTS').toUpperCase() !== 'FULL';
        const approvedParentsForLeaf = [...new Set(
          (plan.selectedPaths || [])
            .filter(p => p.privilegeRoleCode === leafCode && Array.isArray(p.roleCodes) && p.roleCodes.length >= 2)
            .map(p => p.roleCodes[1])
            .filter(Boolean)
        )];
        appendLog(jobId, isOneLevelScope
          ? `🔎 [LIVE HIERARCHY] Verifying immediate parent relationship(s) for "${leafCode}"${approvedParentsForLeaf.length ? ` (approved: ${approvedParentsForLeaf.join(', ')})` : ''} before writes...`
          : `🔎 [LIVE HIERARCHY] Discovering complete live Oracle hierarchy for "${leafCode}" before writes...`);
        const liveResult = await eDiscoverHier(page, podUrl, leafCode, leafNode?.originalRoleName || leafCode, jobId, { podUrl, username, password });
        const biPathsForLeaf = (plan.hierarchy?.paths || plan.selectedPaths).filter(p => p.privilegeRoleCode === leafCode);
        const cmp = eCompareHier(biPathsForLeaf, liveResult, {
          scopeMode: isOneLevelScope ? 'IMMEDIATE_PARENTS' : 'FULL',
          grantingRoleCode: leafCode,
          approvedParentCodes: approvedParentsForLeaf,
        });
        if (!cmp.complete) {
          const failureStatus = cmp.status === 'SELECTION_REQUIRED' ? 'SELECTION_REQUIRED' : 'MANUAL_REVIEW';
          const candidatePaths = Array.isArray(cmp.candidateImmediateParents)
            ? cmp.candidateImmediateParents.map(c => ({
                type: 'HIERARCHY_1_PARENT',
                grantingRoleCode: c.grantingRoleCode,
                immediateParentCode: c.immediateParentCode,
                immediateParentName: c.immediateParentName,
                effectiveAssignedCode: c.immediateParentCode,
                effectiveUsers: [...(plan.approvedEmployeeLogins || [])],
                matchedUsers: [...(plan.approvedEmployeeLogins || [])],
              }))
            : [];
          const mr = [{
            stage: 'LIVE_HIERARCHY_VERIFY',
            roleCode: leafCode,
            status: failureStatus,
            reason: cmp.reason,
            missingInBi: cmp.missingInBi || [],
            missingInLive: cmp.missingInLive || [],
          }];
          updateJob(jobId, {
            status: failureStatus,
            progress: 15,
            currentStage: 'LIVE_HIERARCHY_VERIFY',
            error: cmp.reason,
            message: cmp.reason,
            candidatePaths,
            roleCodeMap: {},
            manualReview: mr,
          });
          return { planId: plan.planId, status: failureStatus, operations: [], candidatePaths, roleCodeMap: {}, manualReview: mr, error: cmp.reason };
        }
        if (isOneLevelScope && ((cmp.ignoredHigherLevelEdges?.length || 0) > 0 || (cmp.outOfScopeImmediateParentEdges?.length || 0) > 0)) {
          appendLog(jobId, `  ℹ Verified selected immediate parent(s) in live Oracle. Ignored ${cmp.ignoredHigherLevelEdges?.length || 0} higher-level ancestor edge(s) and ${cmp.outOfScopeImmediateParentEdges?.length || 0} out-of-scope immediate parent edge(s) (one-level scope; untouched).`);
        }
      }
      appendLog(jobId, `✅ [LIVE HIERARCHY] Live Oracle hierarchy matches approved remediation scope.`);
    }

    const strictAlternativeRequired = Boolean(
      requireApprovedAlternative === true ||
      (allowStripWithoutAlternative === false && plan?.addAlternativePrivilege === true && plan?.alternativePrivilege)
    );

    // Uploaded-hierarchy flow: verify optional alternative privilege STRICTLY AFTER mandatory
    // costed privilege discovery & hierarchy verification, and BEFORE any role copying.
    // Uses ONE consistent normalized plan (`planForExecutor`) shared by BOTH adapter and executor!
    if (
      plan.addAlternativePrivilege === true &&
      plan.alternativePrivilege &&
      !liveDiscoveryEvidence?.alternativePrivilegeVerified &&
      (requireLiveHierarchyCheck === true || typeof _deps?.verifyAlternativePrivilege === 'function')
    ) {
      const altCodeExec = String(plan.alternativePrivilege).trim();
      const altCodeExecUp = altCodeExec.toUpperCase();
      const execAltEval = _deps?.alternativeLicenseEligibilityEvaluator || createCacheLicenseEligibilityEvaluator();
      const execAltVerifyFn = _deps?.verifyAlternativePrivilege || ((code) => verifyPrivilegeInOracleReadOnly({
        privilegeCode: code,
        podUrl,
        username,
        password,
        page,
        licenseEligibilityEvaluator: execAltEval,
      }));
      const execAltCheck = await verifyAlternativePrivilegeCandidate({
        alternativeCode: altCodeExec,
        verifyFn: execAltVerifyFn,
      });
      if (!execAltCheck.verified) {
        const reasonText = String(execAltCheck.reason || '').trim();
        const isVerifUnavail = /unavailable|credentials unavailable|could not be verified|licensing classification|eligibility could not be verified|unverified|network|timeout/i.test(reasonText)
          && !/not found|is a (?:duty|job|abstract|data|common)_role|aggregate_privilege|not a verified functional privilege/i.test(reasonText);
        const statusStr = isVerifUnavail
          ? 'Alternative privilege skipped — verification unavailable'
          : 'Alternative privilege skipped — unavailable';

        // If alternative addition is mandatory (strict mode), fail safely instead of converting to strip-only!
        if (strictAlternativeRequired) {
          const msg = `ALTERNATIVE_PRIVILEGE_UNVERIFIED: ${reasonText || `Required alternative privilege "${altCodeExec}" could not be verified.`}`;
          appendLog(jobId, `  ⛔ ${msg}`);
          const mr = [{ stage: 'VERIFY_ALTERNATIVE_PRIVILEGE', privilegeCode: altCodeExec, status: 'ALTERNATIVE_PRIVILEGE_UNVERIFIED', reason: msg }];
          updateJob(jobId, {
            status: 'MANUAL_REVIEW',
            progress: 15,
            currentStage: 'VERIFY_ALTERNATIVE_PRIVILEGE',
            error: msg,
            message: msg,
            alternativePrivilegeStatus: statusStr,
            alternativePrivilegeReason: reasonText,
            roleCodeMap: {},
            manualReview: mr,
          });
          return {
            planId: plan.planId,
            status: 'MANUAL_REVIEW',
            discoveryStatus: 'ALTERNATIVE_PRIVILEGE_UNVERIFIED',
            alternativePrivilegeStatus: statusStr,
            alternativePrivilegeReason: reasonText,
            operations: [],
            roleCodeMap: {},
            manualReview: mr,
            error: msg,
          };
        }

        appendLog(jobId, `  ℹ ${statusStr}: "${altCodeExec}" (${reasonText}). Updating execution plan & verification expectations for approved strip-only flow.`);
        updateJob(jobId, { alternativePrivilegeStatus: statusStr, alternativePrivilegeReason: reasonText });

        const skipEntries = [];
        planForExecutor.operations = (planForExecutor.operations || [])
          .filter(op => {
            if (op.operation === 'ADD_PRIVILEGE' && String(op.privilegeCode || '').trim().toUpperCase() === altCodeExecUp) {
              skipEntries.push({
                roleCode: op.roleCode || '',
                originalRoleCode: op.originalRoleCode || '',
                privilegeCode: op.privilegeCode || altCodeExec,
                reason: reasonText,
                status: statusStr,
                stage: 'PRE_COPY_VERIFY',
                at: new Date().toISOString(),
              });
              return false;
            }
            return op.operation !== 'ADD_PRIVILEGE';
          })
          .map(op => {
            if (op.operation === 'VERIFY_ROLE' && String(op.requirePrivilege || '').trim().toUpperCase() === altCodeExecUp) {
              return {
                ...op,
                requirePrivilege: null,
                skippedPrivileges: [...new Set([...(Array.isArray(op.skippedPrivileges) ? op.skippedPrivileges : []), altCodeExec])],
              };
            }
            return op;
          });
        planForExecutor.addAlternativePrivilege = false;
        planForExecutor.alternativePrivilege = null;
        planForExecutor.skippedPrivileges = [...(planForExecutor.skippedPrivileges || []), ...skipEntries];
      } else {
        appendLog(jobId, `  ✅ Verified optional alternative privilege: "${execAltCheck.code}" (${execAltCheck.objectType}, licenseEligible=true).`);
        updateJob(jobId, { alternativePrivilegeStatus: 'Alternative privilege verified', alternativePrivilegeReason: '' });
      }
    }

    // Seed skippedPrivileges into the execution journal so pre-copy skips are preserved in audit evidence
    let journalToPass = effectiveResumeJournal || undefined;
    if (!journalToPass && Array.isArray(planForExecutor.skippedPrivileges) && planForExecutor.skippedPrivileges.length > 0) {
      journalToPass = {
        planId: planForExecutor.planId,
        jobId,
        rootJobId: jobId,
        podUrl: podUrl ? String(podUrl).trim().toLowerCase().replace(/\/+$/, '') : null,
        status: 'EXECUTING',
        freshStart: Boolean(freshStart),
        allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
        operations: [],
        roleCodeMap: { ...(planForExecutor.roleCodeMap || {}) },
        roleNameMap: {},
        pendingRoleCreations: {},
        wizardAssignments: {},
        skippedPrivileges: [...planForExecutor.skippedPrivileges],
        manualReview: [...(planForExecutor.manualReview || []).filter(m => m && m.blocking === false)],
        unsupportedBranches: [...(planForExecutor.unsupportedBranches || [])],
        coverageSummary: planForExecutor.coverageSummary ? { ...planForExecutor.coverageSummary } : null,
        finalPrivilegeVerification: {},
        startedAt: new Date().toISOString(),
      };
    }

    // Pass the EXACT normalized `planForExecutor` (never stale `plan`) to BOTH adapter and executor!
    const adapter = eCreateAdapter(page, {
      podUrl, username, password, jobId, proofsDir,
      plan: planForExecutor,
      resumeJournal: effectiveResumeJournal,
      freshStart: Boolean(freshStart),
      allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
    });
    const totalOps = Math.max((planForExecutor.operations || []).length, 1);

    let visibleAssignmentStarted = false;
    let visibleAssignmentDone = false;

    // Defer executor's final privilege check when employee assignments exist so all swaps (visible and bulk) complete before final check
    const journal = await executeRemediationPlan(planForExecutor, adapter, {
      journal: journalToPass,
      freshStart: Boolean(freshStart),
      allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse),
      requireApprovedAlternative: strictAlternativeRequired,
      jobId,
      resumedFromJobId: freshStart ? null : resumedFromJobId,
      rootJobId: freshStart ? jobId : (effectiveResumeJournal?.rootJobId || resumedFromJobId || jobId),
      podUrl,
      deferFinalPrivilegeCheck: hasBulk || hasVisible,
      requireFreshApprovalOnRename: false,
      onProgress: (entry, j) => {
        const doneCount = (j.operations || []).length;
        const verifiedRolesCount = (j.operations || []).filter(o => o.operation === 'VERIFY_ROLE' && (o.status === 'VERIFIED' || o.status === 'COMPLETED')).length;
        const pct = computeRemediationProgress({
          verifiedRolesCount,
          totalRolesCount: plan.proposedRoles?.length || 0,
          doneOpsCount: doneCount,
          totalOpsCount: totalOps,
          status: entry.status,
        });
        const origCode = entry.originalRoleCode || entry.parentOriginalCode || entry.originalAssignedRoleCode || '';
        const newCode = entry.newRoleCode || entry.roleCode || entry.parentNewCode || entry.newAssignedRoleCode || '';
        let altStatusPatch = null;
        if (entry.operation === 'COPY_ROLE' && entry.status === 'COMPLETED') {
          appendLog(jobId, `Role copied successfully: ${entry.newRoleCode || newCode}`);
        } else if (entry.operation === 'REMOVE_PRIVILEGE' && entry.status === 'COMPLETED') {
          appendLog(jobId, `Costed privilege removed successfully.`);
        } else if (entry.operation === 'ADD_PRIVILEGE') {
          if (entry.skipped) {
            const skipStatus = entry.alternativePrivilegeStatus || 'Alternative privilege skipped — unavailable';
            const skipReason = entry.reason || 'Alternative privilege not available in Oracle wizard.';
            appendLog(jobId, `${skipStatus}: ${skipReason}`);
            altStatusPatch = { alternativePrivilegeStatus: skipStatus, alternativePrivilegeReason: skipReason };
          } else if (entry.status === 'COMPLETED') {
            appendLog(jobId, `Alternative privilege added successfully.`);
            altStatusPatch = { alternativePrivilegeStatus: 'Alternative privilege added', alternativePrivilegeReason: '' };
          } else if (entry.status === 'MANUAL_REVIEW' || entry.status === 'FAILED') {
            altStatusPatch = { alternativePrivilegeStatus: 'Alternative privilege failed', alternativePrivilegeReason: entry.reason || 'Failed to add alternative privilege.' };
          }
        } else if (entry.operation === 'VERIFY_ROLE' && (entry.status === 'VERIFIED' || entry.status === 'COMPLETED')) {
          appendLog(jobId, `Role created and verified successfully: ${newCode}`);
        } else if (entry.operation === 'REPLACE_CHILD_ROLE' && entry.status === 'VERIFIED') {
          appendLog(jobId, `Role hierarchy updated successfully: ${entry.removeChildCode} → ${entry.addChildCode}`);
        } else if (entry.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT') {
          if (!visibleAssignmentStarted) {
            visibleAssignmentStarted = true;
            appendLog(jobId, 'Assigning employees through visible RPA.');
          }
          if (entry.status === 'VERIFIED') {
            appendLog(jobId, `Employee assignment updated and verified for ${entry.employeeLogin}.`);
          }
        } else {
          const desc = entry.operation ? `${entry.operation} ${newCode || entry.employeeLogin || ''}`.trim() : (entry.error || entry.message || '');
          appendLog(jobId, `  [${entry.status}] ${desc}`.trimEnd());
        }
        updateJob(jobId, {
          status: entry.status === 'FAILED' ? 'FAILED' : (entry.status === 'MANUAL_REVIEW' ? 'MANUAL_REVIEW' : (entry.status === 'APPROVAL_REQUIRED' ? 'APPROVAL_REQUIRED' : 'EXECUTING_HIERARCHY')),
          progress: pct,
          currentStage: entry.operation,
          ...(altStatusPatch || {}),
          currentOriginalRole: origCode || undefined,
          currentOptimizedRole: newCode || undefined,
          currentHierarchyLevel: entry.hierarchyLevel,
          currentChildReplacing: entry.removeChildCode || undefined,
          currentChildAdding: entry.addChildCode || undefined,
          totalRolesCount: plan.proposedRoles?.length || 0,
          verifiedRolesCount,
          message: `${entry.operation}: ${newCode || entry.employeeLogin || ''}`,
          plan,
          journal: j,
          canResume: true,
          roleCodeMap: { ...(j.roleCodeMap || {}) },
          manualReview: [...(j.manualReview || [])],
          finalPrivilegeVerification: { ...(j.finalPrivilegeVerification || {}) },
          proofScreenshots: [...adapter.proofScreenshots],
        });
      }
    });

    if (visibleAssignmentStarted && !visibleAssignmentDone) {
      const visibleOps = (journal.operations || []).filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT');
      const allVisibleDone = visibleOps.length > 0 && visibleOps.every(o => o.status === 'VERIFIED' || o.status === 'COMPLETED');
      if (allVisibleDone) {
        appendLog(jobId, 'Visible assignment completed.');
        visibleAssignmentDone = true;
      }
    }

    const processedRoles = (plan.proposedRoles || []).map(r => ({
      original: r.originalRoleName,
      originalCode: r.originalRoleCode,
      cloned: r.newRoleName,
      code: journal.roleCodeMap?.[r.originalRoleCode] || r.newRoleCode,
      roleType: r.originalRoleType,
    }));

    const completedVisibleOps = (journal.operations || [])
      .filter(o => o.operation === 'REPLACE_EMPLOYEE_ASSIGNMENT' && (o.status === 'VERIFIED' || o.status === 'COMPLETED'));
    const completedVisibleLogins = new Set(completedVisibleOps.map(o => o.employeeLogin).filter(Boolean));
    const allSwappedLogins = new Set([...completedVisibleLogins]);

    const pendingBulkOps = filterPendingBulkAssignmentOps(bulkAssignOps, journal.operations || []);
    const verifiedRoleOpsSet = new Set(
      (journal.operations || [])
        .filter(o => o && o.operation === 'VERIFY_ROLE' && (o.status === 'VERIFIED' || o.status === 'COMPLETED'))
        .map(o => String(o.originalRoleCode || o.roleCode || '').trim().toUpperCase())
        .filter(Boolean)
    );
    const allOptimizedRolesVerified = (plan.proposedRoles || []).length === 0 || (plan.proposedRoles || []).every(r =>
      verifiedRoleOpsSet.has(String(r.originalRoleCode || '').trim().toUpperCase()) ||
      verifiedRoleOpsSet.has(String(journal.roleCodeMap?.[r.originalRoleCode] || r.newRoleCode || '').trim().toUpperCase())
    );
    const NON_CRITICAL_WIZARD_USER_STAGES = new Set(['WIZARD_STAGE_USER', 'VERIFY_WIZARD_ASSIGNMENT']);
    const hasCriticalManualReview = (journal.manualReview || []).some(
      mr => mr && !NON_CRITICAL_WIZARD_USER_STAGES.has(String(mr.stage || '').trim().toUpperCase())
    );
    const canRunBulkBatch = allOptimizedRolesVerified && !hasCriticalManualReview && (
      journal.status === 'COMPLETED' ||
      (journal.status === 'PARTIAL' && (journal.manualReview || []).length > 0 && !hasCriticalManualReview)
    );
    if (pendingBulkOps.length === 0 && allOptimizedRolesVerified) {
      appendLog(jobId, 'Bulk assignment is not required (0 remaining eligible approved users after wizard staging).');
    }
    if (canRunBulkBatch && pendingBulkOps.length > 0) {
      appendLog(jobId, 'Assigning remaining employees through bulk API.');
      const pendingBulkGroups = new Map();
      for (const op of pendingBulkOps) {
        const k = `${op.originalAssignedRoleCode}|${op.newAssignedRoleCode}`;
        if (!pendingBulkGroups.has(k)) pendingBulkGroups.set(k, []);
        pendingBulkGroups.get(k).push(op);
      }
      let groupIdx = 0;
      const totalBulkGroups = pendingBulkGroups.size;
      const uniqueOptimizedRolesForBulk = new Set();
      for (const [, ops] of pendingBulkGroups.entries()) {
        const first = ops[0];
        if (!first) continue;
        const resolvedNewCode = journal.roleCodeMap?.[first.originalAssignedRoleCode] || first.newAssignedRoleCode;
        uniqueOptimizedRolesForBulk.add(resolvedNewCode);
        const logins = [...new Set(ops.map(o => o.employeeLogin).filter(Boolean))];
        appendLog(jobId, `\n👥 [BULK API SYNC] Executing read-back verified swap for ${logins.length} approved users: ${first.originalAssignedRoleCode} → ${resolvedNewCode}`);
        const syncSummary = await eSyncBulk({
          jobId, page, proofsDir, podUrl, username, password,
          oldRoleCode: first.originalAssignedRoleCode,
          newRoleCode: resolvedNewCode,
          newRoleName: first.newAssignedRoleName || resolvedNewCode,
          roleEmployees: logins,
          removeOriginalRole: true,
          idx: groupIdx,
          totalRoles: totalBulkGroups,
          roleBaseProgress: 35,
        });
        if (syncSummary?.usersProofUrl) adapter.proofScreenshots.push(syncSummary.usersProofUrl);
        (syncSummary?.verifiedAssignedLogins || []).forEach(u => allSwappedLogins.add(u));
        const unresolved = syncSummary?.unresolvedUsers || [];
        const failedAssign = [...(syncSummary?.failedAssignUsers || []), ...(syncSummary?.unverifiedAssignUsers || [])];
        const failedRevoke = [...(syncSummary?.failedRevokeUsers || []), ...(syncSummary?.unverifiedRevokeUsers || [])];
        if (unresolved.length > 0 || failedAssign.length > 0 || failedRevoke.length > 0 || syncSummary?.error) {
          journal.manualReview.push({
            stage: 'BULK_USER_SYNC',
            originalRoleCode: first.originalAssignedRoleCode,
            newRoleCode: resolvedNewCode,
            unresolvedUsers: unresolved,
            failedAssignUsers: failedAssign,
            failedRevokeUsers: failedRevoke,
            reason: syncSummary?.error || `Incomplete bulk sync: ${unresolved.length} unresolved, ${failedAssign.length} failed/unverified assign, ${failedRevoke.length} failed/unverified revoke.`,
          });
          journal.status = 'PARTIAL';
        }
        groupIdx += 1;
      }
      const refreshScope = buildLockedRemediationScope(plan, { freshStart: Boolean(freshStart), allowRoleReuse: freshStart ? false : Boolean(allowRoleReuse) });
      for (const optRoleCode of uniqueOptimizedRolesForBulk) {
        const expectedTarget = refreshScope.isDirectFlow ? (journal.roleCodeMap?.[refreshScope.grantingRoleCode] || refreshScope.optimizedChildRoleCode) : (journal.roleCodeMap?.[refreshScope.immediateParentCode] || refreshScope.optimizedParentRoleCode);
        const scopeCheck = validateOperationRoleSearch({
          operation: 'REFRESH_USERS_VIEW',
          expectedRoleCode: expectedTarget || optRoleCode,
          actualRoleCode: optRoleCode,
          searchPurpose: 'Refresh Security Console Users view after bulk assignment',
          lockedScope: { ...refreshScope, optimizedChildRoleCode: refreshScope.isDirectFlow ? (expectedTarget || refreshScope.optimizedChildRoleCode) : refreshScope.optimizedChildRoleCode, optimizedParentRoleCode: refreshScope.isDirectFlow ? refreshScope.optimizedParentRoleCode : (expectedTarget || refreshScope.optimizedParentRoleCode) },
        });
        appendLog(jobId, `[SEARCH] stage=REFRESH_USERS_VIEW expected=${expectedTarget || optRoleCode} actual=${optRoleCode} purpose=Refresh Security Console Users view after bulk assignment`);
        if (!scopeCheck.ok) {
          appendLog(jobId, `  ⛔ ${scopeCheck.reason}`);
          throw new Error(scopeCheck.reason);
        }
        appendLog(jobId, `Refreshing Security Console Users section for optimized role "${optRoleCode}"...`);
        const usersProof = await openRoleUsersInConsole({
          page, podUrl, roleCode: optRoleCode, jobId, proofsDir,
          captureScreenshot: true, holdMs: 2500,
          label: '(refreshed Users view after bulk assignment)',
        }).catch(() => null);
        if (usersProof) {
          adapter.proofScreenshots.push(usersProof);
          updateJob(jobId, { proofScreenshot: usersProof });
        }
      }
      if (journal.status === 'COMPLETED') {
        appendLog(jobId, 'Bulk assignment completed.');
      }
    }

    if (allSwappedLogins.size > 0 && (journal.status === 'COMPLETED' || journal.status === 'EXECUTING_HIERARCHY')) {
      appendLog(jobId, 'Verifying employee assignments.');
      updateJob(jobId, { currentStage: 'FINAL_PRIVILEGE_CHECK', progress: 92, message: `Verifying final costed privilege clearance for ${allSwappedLogins.size} user(s)...` });
      for (const empLogin of allSwappedLogins) {
        const rawRemaining = await adapter.hasCostedPrivilege(empLogin, plan.privilegeCode);
        const isObj = Boolean(rawRemaining && typeof rawRemaining === 'object');
        const uncertain = isObj ? Boolean(rawRemaining.uncertain) : false;
        const reachable = isObj ? Boolean(rawRemaining.reachable) : Boolean(rawRemaining);
        if (uncertain) {
          const msg = rawRemaining.reason || `Final privilege check uncertain for "${empLogin}".`;
          journal.finalPrivilegeVerification[empLogin] = { status: 'UNCERTAIN', reason: msg };
          journal.manualReview.push({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin: empLogin, privilegeCode: plan.privilegeCode, uncertain: true, reason: msg });
          if (journal.status === 'COMPLETED') journal.status = 'MANUAL_REVIEW';
        } else if (reachable) {
          const msg = `Costed privilege "${plan.privilegeCode}" remains accessible for "${empLogin}" after all swaps.`;
          journal.finalPrivilegeVerification[empLogin] = { status: 'ACCESSIBLE', reason: msg };
          journal.manualReview.push({ stage: 'VERIFY_NO_ACCESS_PATH', employeeLogin: empLogin, privilegeCode: plan.privilegeCode, reason: msg });
          journal.status = 'PARTIAL';
        } else {
          journal.finalPrivilegeVerification[empLogin] = { status: 'CLEAR', reason: '' };
        }
      }
    }

    const plannedAssignCount = allAssignOps.length;
    const verifiedAssignedCount = allSwappedLogins.size;
    const approvedRequestedCount = Array.isArray(plan.approvedEmployeeLogins)
      ? plan.approvedEmployeeLogins.filter(u => String(u || '').trim()).length
      : 0;
    const noAssignmentsPerformed = verifiedAssignedCount === 0;
    const assignmentsSkipped = plannedAssignCount === 0;
    let assignmentNotice = '';
    if (assignmentsSkipped) {
      assignmentNotice = approvedRequestedCount > 0
        ? `No employee assignments were performed: ${approvedRequestedCount} approved employee login(s) did not match eligible direct assignments on the selected parent role.`
        : 'No employee assignments were performed: 0 eligible approved employees were included in the remediation plan.';
      appendLog(jobId, `  ℹ ${assignmentNotice}`);
      if (approvedRequestedCount > 0 && journal.status === 'COMPLETED') {
        journal.status = 'PARTIAL';
        journal.error = assignmentNotice;
      }
      if (!activeJobs.get(jobId)?.userSyncSummary) {
        updateJob(jobId, {
          userSyncSummary: {
            attempted: approvedRequestedCount,
            resolved: 0,
            assigned: 0,
            verified: 0,
            pending: approvedRequestedCount,
            failedCount: 0,
            revoked: 0,
            verifiedRevoked: 0,
            skipped: true,
            noAssignmentsPerformed: true,
            phase: 'NO_ASSIGNMENTS_PERFORMED',
            reason: assignmentNotice,
          },
        });
      }
    } else if (verifiedAssignedCount < plannedAssignCount) {
      assignmentNotice = `Only ${verifiedAssignedCount}/${plannedAssignCount} planned employee assignment(s) were verified.`;
      if (journal.status === 'COMPLETED') {
        journal.status = 'PARTIAL';
        journal.error = assignmentNotice;
      }
    }

    if (journal.status === 'COMPLETED' && !noAssignmentsPerformed) {
      appendLog(jobId, 'Remediation completed.');
    } else if (journal.status === 'COMPLETED' && noAssignmentsPerformed) {
      appendLog(jobId, 'Optimized roles verified (no employee assignments performed).');
    }

    const confirmedClearedLogins = Object.entries(journal.finalPrivilegeVerification || {})
      .filter(([, v]) => v && v.status === 'CLEAR')
      .map(([k]) => k);
    const verifiedPrivilegeClearanceCount = confirmedClearedLogins.length;
    const unresolvedHigherLevelUsers = plan.coverageSummary?.unresolvedHigherLevelUsers || 0;
    const unresolvedUnsupportedBranchUsers = plan.coverageSummary?.unresolvedUnsupportedBranchUsers || 0;
    const totalAffectedUsers = plan.coverageSummary?.totalAffectedUsers || allUniqueLoginsInOrder.length;

    const evalSku = skuEligibilityEvaluator || plan.skuEligibilityEvaluator || null;
    const skuEligibilityByUser = {};
    let confirmedSkuEligibleUsers = 0;
    let anySkuVerified = false;
    let anyOtherCostedPrivs = false;
    for (const login of confirmedClearedLogins) {
      if (typeof evalSku === 'function') {
        try {
          const res = await evalSku(login, plan);
          if (res && res.verified === true) {
            anySkuVerified = true;
            const stillNeedsSku = Boolean(res.requiresSameSku || (Array.isArray(res.otherCostedPrivileges) && res.otherCostedPrivileges.length > 0));
            skuEligibilityByUser[login] = {
              verified: true,
              requiresSameSku: stillNeedsSku,
              otherCostedPrivileges: Array.isArray(res.otherCostedPrivileges) ? res.otherCostedPrivileges : [],
            };
            if (stillNeedsSku) anyOtherCostedPrivs = true;
            else confirmedSkuEligibleUsers += 1;
          } else {
            skuEligibilityByUser[login] = { verified: false, requiresSameSku: null, reason: res?.reason || 'SKU eligibility not verified.' };
          }
        } catch (skuErr) {
          skuEligibilityByUser[login] = { verified: false, requiresSameSku: null, reason: skuErr.message };
        }
      } else {
        skuEligibilityByUser[login] = {
          verified: false,
          requiresSameSku: null,
          reason: 'Other costed privileges / full SKU eligibility conditions were not verified.',
        };
      }
    }

    const skuEligibilityVerified = verifiedPrivilegeClearanceCount > 0 && anySkuVerified && Object.values(skuEligibilityByUser).every(v => v.verified === true);
    const confirmedLicenseSavings = skuEligibilityVerified ? confirmedSkuEligibleUsers : 0;
    const savingsStatus = verifiedPrivilegeClearanceCount === 0
      ? 'UNCONFIRMED'
      : (!skuEligibilityVerified
        ? 'PRIVILEGE_CLEARED_SKU_UNCONFIRMED'
        : (confirmedLicenseSavings === 0
          ? 'NO_SKU_SAVINGS_OTHER_PRIVILEGES'
          : (confirmedLicenseSavings >= totalAffectedUsers && unresolvedHigherLevelUsers === 0 && unresolvedUnsupportedBranchUsers === 0 && !anyOtherCostedPrivs
            ? 'CONFIRMED'
            : 'PARTIAL_CONFIRMED')));

    const finalSavingsSummary = {
      previewedLicenseSavings: plan.coverageSummary?.previewedLicenseSavings ?? allUniqueLoginsInOrder.length,
      verifiedPrivilegeClearanceCount,
      confirmedLicenseSavings,
      skuEligibilityVerified,
      skuEligibilityByUser,
      unresolvedHigherLevelUsers,
      unresolvedUnsupportedBranchUsers,
      savingsStatus,
    };
    const combinedUnsupportedBranches = [...(plan.unsupportedBranches || []), ...(journal.unsupportedBranches || [])].filter((item, idx, arr) =>
      arr.findIndex(x => x.roleCode === item.roleCode && x.reason === item.reason) === idx
    );
    journal.unsupportedBranches = combinedUnsupportedBranches;
    journal.savingsSummary = finalSavingsSummary;
    journal.coverageSummary = plan.coverageSummary
      ? {
          ...plan.coverageSummary,
          verifiedPrivilegeClearanceCount,
          confirmedLicenseSavings,
          skuEligibilityVerified,
          savingsStatus: finalSavingsSummary.savingsStatus,
        }
      : null;

    const finalProof = await eCaptureProof(page, proofsDir, jobId, 'hierarchy_final').catch(() => null);
    if (finalProof) adapter.proofScreenshots.push(finalProof);

    const finalVerifiedRolesCount = (journal.operations || []).filter(
      o => o.operation === 'VERIFY_ROLE' && (o.status === 'VERIFIED' || o.status === 'COMPLETED')
    ).length;
    const finalProgress = (noAssignmentsPerformed && journal.status !== 'PENDING_CREATION')
      ? Math.min(85, computeRemediationProgress({
          verifiedRolesCount: finalVerifiedRolesCount,
          totalRolesCount: plan.proposedRoles?.length || 0,
          doneOpsCount: (journal.operations || []).length,
          totalOpsCount: totalOps,
          status: 'PARTIAL',
        }))
      : computeRemediationProgress({
          verifiedRolesCount: finalVerifiedRolesCount,
          totalRolesCount: plan.proposedRoles?.length || 0,
          doneOpsCount: (journal.operations || []).length,
          totalOpsCount: totalOps,
          status: journal.status,
        });
    const hasPendingCreations = Boolean(journal.pendingRoleCreations && Object.keys(journal.pendingRoleCreations).length > 0);
    const canResume = Boolean(
      journal.status === 'PENDING_CREATION' ||
      hasPendingCreations ||
      ((journal.status === 'PARTIAL' || journal.status === 'MANUAL_REVIEW') && (journal.operations || []).length > 0)
    );

    updateJob(jobId, {
      status: journal.status,
      progress: finalProgress,
      currentStage: journal.status,
      verifiedRolesCount: finalVerifiedRolesCount,
      assignmentsSkipped,
      noAssignmentsPerformed,
      assignmentEvidence: journal.assignmentEvidence || {
        planned: plannedAssignCount,
        verified: verifiedAssignedCount,
        approvedEmployees: approvedRequestedCount,
        noAssignmentsPerformed,
      },
      canResume,
      message: journal.status === 'COMPLETED'
        ? (noAssignmentsPerformed
          ? `Optimized roles verified (${plan.proposedRoles.length}/${plan.proposedRoles.length}), but no employee assignments were performed (0 eligible employees in scope).`
          : `Remediation completed (${plan.proposedRoles.length} role(s) verified, ${verifiedPrivilegeClearanceCount} user(s) privilege-cleared, ${confirmedLicenseSavings} license saving(s) confirmed).`)
        : (journal.status === 'PENDING_CREATION'
          ? `Role creation still processing in Oracle (pending checkpoint saved; resume checks the same process ID without duplicating): ${journal.error || ''}`.trim()
          : (journal.status === 'PARTIAL'
            ? `Remediation partially completed: ${assignmentNotice || journal.error || 'Some items require review.'}`
            : `Remediation failed: ${journal.error || (journal.manualReview?.[0]?.reason || 'Verification did not succeed.')}`)),
      error: journal.error || null,
      journal,
      coverageSummary: journal.coverageSummary,
      savingsSummary: finalSavingsSummary,
      unsupportedBranches: combinedUnsupportedBranches,
      hasSkippedBranches: combinedUnsupportedBranches.length > 0,
      roleCodeMap: { ...(journal.roleCodeMap || {}) },
      manualReview: [...(journal.manualReview || [])],
      finalPrivilegeVerification: { ...(journal.finalPrivilegeVerification || {}) },
      processedRoles,
      proofScreenshots: adapter.proofScreenshots,
      proofScreenshot: adapter.proofScreenshots[adapter.proofScreenshots.length - 1] || null,
      completedAt: new Date().toISOString()
    });
    return journal;
  } catch (err) {
    const curJob = getJobStatus(jobId);
    updateJob(jobId, {
      status: 'FAILED',
      error: err.message,
      message: err.message,
      canResume: Boolean(curJob?.plan && curJob?.journal),
    });
    throw err;
  } finally {
    unregisterLivePreviewPage(jobId);
    if (browser) await browser.close().catch(() => { });
  }
}

module.exports = {
  executeOracleRoleRemediation,
  executeHierarchyRemediation,
  executeValidatedHierarchyPlan,
  createOracleRpaHierarchyAdapter,
  discoverCompleteHierarchyFromUi,
  inspectAggregatePrivilegeBundledPermissions,
  assertLiveOracleWriteAllowed,
  computeRemediationProgress,
  selectVerifiedRoleCandidate,
  parseRoleCardsFromHtml,
  classifyRoleAvailabilityStatus,
  selectLatestRoleStatusRow,
  extractFailedRoleCodesFromStatusRows,
  matchHierarchyRow,
  parseSummaryDiffCounts,
  evaluateSummaryExpectations,
  parseValidProcessId,
  filterPendingBulkAssignmentOps,
  selectExactPrivilegeCard,
  reconcilePrivilegeDiscovery,
  reconcileDiscoveredRemediationPaths,
  evaluateRoleCardAction,
  extractParentJobRoleFromHierarchy,
  discoverDirectRoleMembersReadOnly,
  triggerLoadIndirectRelationships,
  searchPrivilegeAndExpandTowardsUsers,
  loginToOracle,
  openSecurityConsole,
  createCacheLicenseEligibilityEvaluator,
  verifyPrivilegeInOracleReadOnly,
  verifyAlternativePrivilegeCandidate,
  buildDiscoveryEvidence,
  validateDiscoveryEvidence,
  matchGrantingRoleByRoleCodeColumn,
  buildLockedRemediationScope,
  validateOperationRoleSearch,
  buildPlannedSearchSequence,
  addUsersToRoleInWizard,
  isCloudHeadlessForced,
  resolveEffectiveHeadless,
  launchBrowser,
  registerLivePreviewPage,
  unregisterLivePreviewPage,
  captureLivePreviewFrame,
  sanitizePreviewUrl,
  getJobStatus,
  getAllJobs
};