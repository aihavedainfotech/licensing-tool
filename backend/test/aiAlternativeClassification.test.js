'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../index');

const sampleCatalog = [
  {
    service_name: 'Oracle Fusion Talent Management Cloud Service',
    privileges: [
      'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
      { code: 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV', costed: false, isFree: true, licenseTier: 'FREE' },
      { code: 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV', costed: true },
    ],
  },
];

test('AI Insight: Verified Free candidate classified accurately', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', alternatePrivilege: 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV', alternatePrivilegeObjectType: 'PRIVILEGE' },
    'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    'Oracle Fusion Talent Management Cloud Service',
    sampleCatalog
  );
  assert.equal(res.alternatePrivilege, 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');
  assert.equal(res.alternatePrivilegeVerificationStatus, 'VERIFIED_FREE');
  assert.equal(res.alternatePrivilegeCosted, 'No');
  assert.equal(res.candidateSource, 'AI');
});

test('AI Insight: Verified Costed candidate classified accurately', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', alternatePrivilege: 'HRA_MANAGE_PERFORMANCE_ROLES_PRIV', alternatePrivilegeObjectType: 'PRIVILEGE' },
    'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    'Oracle Fusion Talent Management Cloud Service',
    sampleCatalog
  );
  assert.equal(res.alternatePrivilegeVerificationStatus, 'VERIFIED_COSTED');
  assert.equal(res.alternatePrivilegeCosted, 'Yes');
});

test('AI Insight: Unverified privilege candidate is preserved (NOT discarded, NOT assumed free)', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', alternatePrivilege: 'HRA_CUSTOM_READONLY_EVAL_PRIV', alternatePrivilegeObjectType: 'PRIVILEGE' },
    'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    'Oracle Fusion Talent Management Cloud Service',
    sampleCatalog
  );
  assert.equal(res.alternatePrivilege, 'HRA_CUSTOM_READONLY_EVAL_PRIV');
  assert.equal(res.alternatePrivilegeVerificationStatus, 'UNVERIFIED');
  assert.equal(res.alternatePrivilegeCosted, 'Unknown');
  assert.equal(res.rawAlternatePrivilege, 'HRA_CUSTOM_READONLY_EVAL_PRIV');
});

test('AI Insight: Role candidate is preserved and labeled ROLE_NOT_PRIVILEGE', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', alternatePrivilege: 'HWM_TIME_CARD_ENTRY_DUTY', alternatePrivilegeObjectType: 'ROLE' },
    'HWM_MANAGE_TIME_WORK_AREA_PRIV',
    'Time and Labor',
    sampleCatalog
  );
  assert.equal(res.alternatePrivilege, 'HWM_TIME_CARD_ENTRY_DUTY');
  assert.equal(res.alternatePrivilegeVerificationStatus, 'ROLE_NOT_PRIVILEGE');
  assert.equal(res.alternatePrivilegeObjectType, 'ROLE');
  assert.equal(res.alternatePrivilegeCosted, 'Unknown');
});

test('AI Insight: Catalog fallback finds explicit free candidate when AI returns None', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', alternatePrivilege: 'None' },
    'HRA_CREATE_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV',
    'Oracle Fusion Talent Management Cloud Service',
    sampleCatalog
  );
  assert.equal(res.alternatePrivilege, 'HRA_VIEW_PERFORMANCE_DOCUMENT_BY_WORKER_PRIV');
  assert.equal(res.alternatePrivilegeVerificationStatus, 'VERIFIED_FREE');
  assert.equal(res.candidateSource, 'CATALOG');
  assert.equal(res.rawAlternatePrivilege, 'None');
});

test('AI Insight: Sentinel none phrases with empty catalog return NONE (No alternative found)', () => {
  for (const val of ['None', 'N/A', 'none available', 'no replacement', '']) {
    const res = app.normalizeAiInsightResponse(
      { explanation: 'Test', alternatePrivilege: val },
      'UNRELATED_XYZ_PRIV',
      'Other Service',
      []
    );
    assert.equal(res.alternatePrivilege, 'None');
    assert.equal(res.alternatePrivilegeVerificationStatus, 'NONE');
    assert.equal(res.alternatePrivilegeCosted, 'N/A');
  }
});

test('AI Insight: Supports alternative JSON key names without discarding candidate', () => {
  const res = app.normalizeAiInsightResponse(
    { explanation: 'Test', recommendedAlternative: 'PER_VIEW_WORKER_BASIC_PRIV' },
    'PER_MANAGE_WORKER_PRIV',
    'Global HR',
    []
  );
  assert.equal(res.alternatePrivilege, 'PER_VIEW_WORKER_BASIC_PRIV');
  assert.equal(res.alternatePrivilegeVerificationStatus, 'UNVERIFIED');
  assert.equal(res.candidateSource, 'AI');
});
