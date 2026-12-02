import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  containsPhotoKeyword,
  parseAiJsonObject,
  repairMalformedJson,
  salvageAiFieldsByRegex,
  solveProblemWithVisionAiWithRetry,
  validateChoiceOptions,
} from '../src/ai/vision_solver.js';
import { resolveLocationForSignIn } from '../src/campus.js';
import { loadConfig, Logger } from '../src/config.js';
import {
  bd09ToGcj02,
  buildCxLocationResultJson,
  buildCxUserAgent,
  gcj02ToBd09,
  getCxEncParams,
  SecretBox,
} from '../src/crypto.js';
import { CloudDatabase } from '../src/db.js';
import { RcAutoAnswerEngine } from '../src/engines/rc_auto_answer.js';
import {
  CloudSchedulerEngine,
  fuzzyMatchOnlineCourse,
} from '../src/engines/scheduler.js';
import {
  RainClassroomClient,
  parseLocationEligibility,
  requiresPendingLocationSignIn,
} from '../src/protocols/rainclassroom.js';
import { createCloudServer } from '../src/server.js';
import {
  academicWeekForEpoch,
  computeClassSessionGuardExpiryUtc8,
  computeSlotEpochsUtc8,
  defaultWatchWindowForCourse,
  getUtc8Parts,
  utc8EpochMs,
} from '../src/time.js';
import type { SignReservation, TimetableCourse } from '../src/types.js';

describe('Crypto & ChaoXing signing', () => {
  it('encrypts and decrypts secrets with AES-256-GCM and rejects tampering', () => {
    const box = new SecretBox('super-secret-master-key-32-chars!!');
    const cipher = box.encrypt('sessionid=abc123; csrftoken=xyz');
    assert.ok(cipher.startsWith('v1:'));
    assert.equal(box.decrypt(cipher), 'sessionid=abc123; csrftoken=xyz');

    const midIdx = Math.floor(cipher.length / 2);
    const midChar = cipher[midIdx];
    const tampered = `${cipher.slice(0, midIdx)}${midChar === 'A' ? 'B' : 'A'}${cipher.slice(midIdx + 1)}`;
    assert.throws(() => box.decrypt(tampered));
  });

  it('builds valid ChaoXing enc params, UA, and locationResult JSON', () => {
    const enc = getCxEncParams({ courseId: '101', classId: '202' });
    assert.equal(enc.inf_enc.length, 32);
    assert.ok(enc._c_0_.length === 32);

    const ua = buildCxUserAgent('abcdef1234567890');
    assert.ok(ua.includes('(schild:'));
    assert.ok(ua.includes('ChaoXingStudy_3_6.7.4'));

    const locJson = JSON.parse(
      buildCxLocationResultJson(
        { cid: 'cid1', sc: 'sc1' },
        '明德楼A201',
        22.04935,
        113.40065
      )
    );
    assert.equal(locJson.result, 1);
    assert.equal(locJson.signConfig.cxcid, 'cid1');
    assert.equal(locJson.signConfig.signToken.length, 32);
  });

  it('converts BD-09 and GCJ-02 coordinates cleanly round-trip', () => {
    const gcj = { lat: 22.04935, lng: 113.40065 };
    const bd = gcj02ToBd09(gcj.lat, gcj.lng);
    const back = bd09ToGcj02(bd.latitude, bd.longitude);
    assert.ok(Math.abs(back.latitude - gcj.lat) < 0.0001);
    assert.ok(Math.abs(back.longitude - gcj.lng) < 0.0001);
  });
});

describe('UTC+8 time & ZCST section watch windows', () => {
  it('maps 1-2/3-4/5-6/7-8/9-10 sections to default 2-min early watch times', () => {
    assert.deepEqual(
      defaultWatchWindowForCourse({ startSection: 1, endSection: 2 }),
      { defaultTriggerHour: 7, defaultTriggerMinute: 58, endHour: 9, endMinute: 55 }
    );
    assert.deepEqual(
      defaultWatchWindowForCourse({ startSection: 3, endSection: 4 }),
      { defaultTriggerHour: 10, defaultTriggerMinute: 8, endHour: 12, endMinute: 5 }
    );
    assert.deepEqual(
      defaultWatchWindowForCourse({ startSection: 5, endSection: 6 }),
      { defaultTriggerHour: 13, defaultTriggerMinute: 58, endHour: 15, endMinute: 45 }
    );
    assert.deepEqual(
      defaultWatchWindowForCourse({ startSection: 7, endSection: 8 }),
      { defaultTriggerHour: 15, defaultTriggerMinute: 58, endHour: 17, endMinute: 45 }
    );
    assert.deepEqual(
      defaultWatchWindowForCourse({ startSection: 9, endSection: 10 }),
      { defaultTriggerHour: 18, defaultTriggerMinute: 58, endHour: 20, endMinute: 45 }
    );
  });

  it('computes academic week and per-course custom trigger time in UTC+8', () => {
    const startMonday = '2026-09-07';
    const week2Wed = utc8EpochMs(2026, 9, 16, 8, 5, 0);
    assert.equal(academicWeekForEpoch(startMonday, week2Wed), 2);

    const course: TimetableCourse = {
      id: 'c1',
      name: '高等数学',
      teacher: '张老师',
      classroom: '明德楼A201',
      weekday: 3,
      startSection: 1,
      endSection: 2,
      weeks: [1, 2, 3],
    };
    const defaultRes: SignReservation = {
      id: 'r1',
      timetableCourseId: 'c1',
      courseName: '高等数学',
      targetWeek: 2,
      enabled: true,
      useCustomTime: false,
      customHour: 8,
      customMinute: 5,
    };
    const slotDefault = computeSlotEpochsUtc8(startMonday, course, defaultRes, 2);
    const pDefault = getUtc8Parts(slotDefault.triggerEpochMs);
    assert.equal(pDefault.dateKey, '2026-09-16');
    assert.equal(pDefault.hour, 7);
    assert.equal(pDefault.minute, 58);

    const customRes: SignReservation = { ...defaultRes, useCustomTime: true, customHour: 8, customMinute: 7 };
    const slotCustom = computeSlotEpochsUtc8(startMonday, course, customRes, 2);
    const pCustom = getUtc8Parts(slotCustom.triggerEpochMs);
    assert.equal(pCustom.hour, 8);
    assert.equal(pCustom.minute, 7);
  });
});

describe('Campus GPS fallback & RC eligibility', () => {
  it('prioritizes preset > teacher center > ZCST building fallback', () => {
    const presetLoc = resolveLocationForSignIn({
      targetCoord: 'gcj02',
      preset: { address: '自选教室', latitude: 22.05, longitude: 113.4, coordType: 'gcj02' },
      teacherLat: 22.06,
      teacherLng: 113.41,
      classroom: '明德楼A201',
    });
    assert.equal(presetLoc.source, 'preset');

    const teacherLoc = resolveLocationForSignIn({
      targetCoord: 'gcj02',
      teacherLat: 22.055,
      teacherLng: 113.405,
      teacherAddress: '明德楼',
      classroom: '明德楼A201',
    });
    assert.equal(teacherLoc.source, 'teacher_center');
    assert.ok(Math.abs(teacherLoc.latitude - 22.055) < 0.0005);

    const campusLoc = resolveLocationForSignIn({
      targetCoord: 'bd09',
      classroom: '国学院K302',
    });
    assert.equal(campusLoc.source, 'campus_fallback');
    assert.ok(campusLoc.address.includes('国学院'));
  });

  it('parses RainClassroom location eligibility accurately', () => {
    const elig = parseLocationEligibility({
      code: 0,
      data: {
        needLocationSignIn: true,
        signed: false,
        canSign: true,
        session: {
          centerLat: '22.04935',
          centerLng: '113.40065',
          locationName: '明德楼',
        },
      },
    });
    assert.equal(requiresPendingLocationSignIn(elig), true);
    assert.equal(elig.centerLat, 22.04935);
    assert.equal(elig.address, '明德楼');
  });
});

describe('AI solver parsing & validation', () => {
  it('parses fenced JSON, splits combined choice keys, and detects photo keywords', () => {
    const parsed = parseAiJsonObject(
      '```json\n{"options":["AB"],"reason":"显然"}\n```'
    );
    assert.deepEqual(parsed.options, ['AB']);

    const validated = validateChoiceOptions({
      rawOptions: ['BA'],
      validKeys: ['A', 'B', 'C', 'D'],
      problemType: 2,
    });
    assert.deepEqual(validated, ['A', 'B']);

    assert.equal(containsPhotoKeyword('请在纸上写出推导过程并拍照上传'), true);
    assert.equal(containsPhotoKeyword('简述操作系统的三大特征'), false);

    const hit = fuzzyMatchOnlineCourse('高等数学（上）', [
      { courseId: '1', classId: '2', name: '高等数学(上)-2026', teacher: '李' },
    ]);
    assert.equal(hit?.courseId, '1');
  });

  it('repairs unescaped LaTeX backslashes (e.g. \\neq \\sigma^2), think blocks, raw newlines, and truncated JSON', () => {
    // 1. 实测《计量经济学》截图报错原样复现
    const screenshotRaw = `{
  "options": ["A"],
  "blanks": [],
  "textAnswer": "",
  "requiresHandwritingOrPhoto": false,
  "confidence": "high",
  "reason": "异方差指的是随机误差项的方差不是常数，即 $Var(u_i) \\neq \\sigma^2$。"
}`;
    const p1 = parseAiJsonObject(screenshotRaw);
    assert.deepEqual(p1.options, ['A']);
    assert.ok(String(p1.reason).includes('\\neq'));
    assert.ok(String(p1.reason).includes('\\sigma^2'));

    // 2. 推理模型 <think> 包裹 + 多种 LaTeX 宏 (\alpha, \beta, \frac, \theta, \right, \underline) + 裸换行 + 尾随逗号
    const complexRaw = `<think>分析题目公式 $\\alpha + \\beta$...</think>
\`\`\`json
{
  "options": ["C"],
  "blanks": ["\\frac{1}{2}", "\\theta + \\right"],
  "reason": "由 \\alpha、\\beta、\\underline{x}
推导可得",
}
\`\`\``;
    const p2 = parseAiJsonObject(complexRaw);
    assert.deepEqual(p2.options, ['C']);
    assert.deepEqual(p2.blanks, ['\\frac{1}{2}', '\\theta + \\right']);
    assert.ok(String(p2.reason).includes('\\alpha'));
    assert.ok(String(p2.reason).includes('\\beta'));
    assert.ok(String(p2.reason).includes('\\underline'));

    // 3. 尾部截断（max_tokens 截断缺闭合引号和 }）
    const truncatedRaw = `{"options": ["B"], "blanks": [], "confidence": "high", "reason": "根据大数定律，当 n \\to \\infty 时方差趋近于`;
    const repaired = repairMalformedJson(truncatedRaw);
    const p3 = parseAiJsonObject(truncatedRaw);
    assert.ok(repaired.endsWith('"}'));
    assert.deepEqual(p3.options, ['B']);

    // 4. reason 内出现未转义英文双引号导致完整 JSON 损坏 -> 正则字段打捞兜底成功抢救答案
    const brokenQuotesRaw = `{"options": ["D"], "reason": "因为"异方差"表示"方差"不相等`;
    const salvaged = salvageAiFieldsByRegex(brokenQuotesRaw);
    assert.deepEqual(salvaged?.options, ['D']);
    const p4 = parseAiJsonObject(brokenQuotesRaw);
    assert.deepEqual(p4.options, ['D']);

    // 5. 选项文本内容反查回 option.key（AI 把选项内容而非字母填入 options）
    const revMapped = validateChoiceOptions({
      rawOptions: ['Var(u_i) ≠ σ²'],
      validKeys: ['A', 'B', 'C', 'D'],
      problemType: 1,
      optionValues: [
        { key: 'A', value: 'Var(u_i) ≠ σ²' },
        { key: 'B', value: 'Var(u_i) = σ²' },
      ],
    });
    assert.deepEqual(revMapped, ['A']);
  });

  it('auto-retries transient AI errors and succeeds via minimal fallback mode', async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (calls === 2) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '我无法确定' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"options":["A"],"reason":""}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const res = await solveProblemWithVisionAiWithRetry({
        config: {
          enabled: true,
          providerId: 'custom',
          baseUrl: 'https://mock.ai.local/v1',
          apiKey: 'sk-test',
          model: 'mock-vision',
          autoSubmitSubjective: false,
          autoRetryExpired: false,
        },
        problem: {
          problemId: 'p1',
          problemType: 1,
          body: '异方差是指（ ）',
          score: 1,
          remark: '',
          options: [
            { key: 'A', value: 'Var(u_i) ≠ σ²' },
            { key: 'B', value: 'Var(u_i) = σ²' },
          ],
          blanks: [],
        },
        courseTitle: '计量经济学',
        retryDelayMs: [0, 0],
      });
      assert.equal(calls, 3);
      assert.deepEqual(res.options, ['A']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

import {
  hasConsistentChaoXingUid,
  matchesStoredSessionToken,
  type OwnershipVerifier,
} from '../src/protocols/ownership.js';

describe('Multi-device v2 sync, ownership security, migration & legacy compat', () => {
  function createTestHarness(opts?: {
    tmpDir?: string;
    ownershipVerifier?: OwnershipVerifier;
  }) {
    const tmpDir =
      opts?.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'litecourse-cloud-'));
    const config = loadConfig({
      PORT: '0',
      ACCESS_CODE: 'test-access-secret-999',
      ENCRYPTION_KEY: 'test-encryption-master-key-32-bytes!',
      DATA_DIR: tmpDir,
      SEMESTER_START_MONDAY: '2026-09-07',
      LOG_LEVEL: 'error',
    });
    const logger = new Logger('error');
    const db = new CloudDatabase({
      dataDir: config.dataDir,
      encryptionKey: config.encryptionKey,
    });
    const rcEngine = new RcAutoAnswerEngine(db, logger);
    const scheduler = new CloudSchedulerEngine(config, db, rcEngine, logger);
    const server = createCloudServer({
      config,
      db,
      rcAutoAnswer: rcEngine,
      scheduler,
      logger,
      ownershipVerifier: opts?.ownershipVerifier,
    });
    return { tmpDir, config, logger, db, rcEngine, scheduler, server };
  }

  it('encrypts secrets at rest, isolates unbound devices, and preserves legacy /api/sync', async () => {
    const mockVerifier: OwnershipVerifier = async ({ uid, cookies }) => {
      const ok =
        cookies.sessionid === `VALID_SID_${uid}` ||
        (cookies.UID === uid && cookies.vc3 === `VALID_VC3_${uid}`);
      return ok
        ? { ok: true, actualUid: uid }
        : { ok: false, expired: false, reason: 'UID 归属不匹配' };
    };
    const h = createTestHarness({ ownershipVerifier: mockVerifier });
    await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
    const addr = h.server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const healthResp = await fetch(`${baseUrl}/health`);
      assert.equal(healthResp.status, 200);
      const health = (await healthResp.json()) as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.apiVersion, 2);

      const unauth = await fetch(`${baseUrl}/api/status`, {
        headers: { 'X-Access-Code': 'wrong', 'X-User-Token': 'user_token_alpha_1' },
      });
      assert.equal(unauth.status, 401);

      const syncA = await fetch(`${baseUrl}/api/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-User-Token': 'user_token_alpha_1',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              cookies: { sessionid: 'VALID_SID_10001', csrftoken: 'csrf1' },
              timetable: [],
              reservations: [],
              aiConfig: {
                enabled: true,
                providerId: 'glm',
                baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
                apiKey: 'sk-SECRET-API-KEY-ALPHA',
                model: 'glm-4.1v-thinking-flash',
                autoSubmitSubjective: false,
                autoRetryExpired: false,
              },
            },
            {
              accountKey: 'cx:20002',
              platform: 'chaoxing',
              uid: '20002',
              name: '同学甲学习通',
              cookies: 'UID=20002; vc3=VALID_VC3_20002; _d=12345',
              timetable: [],
              reservations: [],
            },
          ],
        }),
      });
      assert.equal(syncA.status, 200);
      const syncAData = (await syncA.json()) as Record<string, unknown>;
      assert.equal(syncAData.syncedCount, 2);

      // Verify SQLite file encrypts cookies & AI key at rest
      const rawDb = new DatabaseSync(path.join(h.tmpDir, 'cloud.db'));
      const rawRow = rawDb
        .prepare('SELECT cookies_enc, ai_config_enc FROM accounts WHERE account_key = ?')
        .get('rc:yuketang_10001') as { cookies_enc: string; ai_config_enc: string };
      rawDb.close();
      assert.ok(!rawRow.cookies_enc.includes('VALID_SID_10001'));
      assert.ok(!rawRow.ai_config_enc.includes('sk-SECRET-API-KEY-ALPHA'));

      // Unbound device B cannot see device A's accounts
      const statusB = await fetch(`${baseUrl}/api/status`, {
        headers: {
          'X-Access-Code': h.config.accessCode,
          'X-User-Token': 'user_token_beta_2',
        },
      });
      const statusBData = (await statusB.json()) as { accounts: unknown[] };
      assert.equal(statusBData.accounts.length, 0);

      // Delete cx:20002 (only 1 bound device -> account stopped & removed)
      const delResp = await fetch(
        `${baseUrl}/api/accounts/${encodeURIComponent('cx:20002')}`,
        {
          method: 'DELETE',
          headers: {
            'X-Access-Code': h.config.accessCode,
            'X-User-Token': 'user_token_alpha_1',
          },
        }
      );
      assert.equal(delResp.status, 200);
      const delData = (await delResp.json()) as {
        removed: boolean;
        accountStopped: boolean;
      };
      assert.equal(delData.removed, true);
      assert.equal(delData.accountStopped, true);

      const statusA = await fetch(`${baseUrl}/api/status`, {
        headers: {
          'X-Access-Code': h.config.accessCode,
          'X-User-Token': 'user_token_alpha_1',
        },
      });
      const statusAData = (await statusA.json()) as {
        accounts: Array<{ accountKey: string }>;
      };
      assert.equal(statusAData.accounts.length, 1);
      assert.equal(statusAData.accounts[0].accountKey, 'rc:yuketang_10001');
    } finally {
      h.scheduler.stop();
      h.rcEngine.shutdown();
      await new Promise<void>((resolve) => h.server.close(() => resolve()));
      h.db.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    }
  });

  it('syncs config bidirectionally across phone & tablet, blocks UID spoofing, preserves API key & signedDates, and uses reference-counted unbind', async () => {
    const mockVerifier: OwnershipVerifier = async ({ uid, cookies }) => {
      if (cookies.sessionid === `LIVE_SID_${uid}` || cookies.sessionid === `FRESH_SID_${uid}`) {
        return { ok: true, actualUid: uid };
      }
      if (cookies.sessionid === 'EXPIRED_SID') {
        return { ok: false, expired: true, reason: 'Cookie 已过期' };
      }
      return { ok: false, expired: false, reason: '归属 UID 不匹配' };
    };

    const h = createTestHarness({ ownershipVerifier: mockVerifier });
    await new Promise<void>((resolve) => h.server.listen(0, '127.0.0.1', resolve));
    const addr = h.server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const course1: TimetableCourse = {
      id: 'c1',
      name: '高等数学',
      teacher: '王老师',
      classroom: '明德楼A201',
      weekday: 1,
      startSection: 1,
      endSection: 2,
      weeks: [1, 2, 3, 4],
    };
    const res1: SignReservation = {
      id: 'res_1',
      timetableCourseId: 'c1',
      courseName: '高等数学',
      targetWeek: 2,
      enabled: true,
      useCustomTime: false,
      customHour: 8,
      customMinute: 0,
      signedDates: { '2026-09-14': '07:59' },
    };

    try {
      // 1. Phone seeds account via /api/v2/sync/pull
      const phonePull1 = await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_phone_001',
        },
        body: JSON.stringify({
          deviceName: 'Xiaomi 14',
          platformOs: 'android',
          isTablet: false,
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              knownRev: 0,
              cookies: { sessionid: 'LIVE_SID_10001' },
              cookiesUpdatedAt: 2000,
              initialConfig: {
                semesterStartMonday: '2026-09-07',
                timetable: [course1],
                reservations: [res1],
                courseLocations: {
                  course_101: {
                    address: '明德楼A201',
                    latitude: 22.05,
                    longitude: 113.4,
                    coordType: 'gcj02',
                  },
                },
                aiConfig: {
                  enabled: true,
                  providerId: 'glm',
                  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
                  apiKey: 'sk-PHONE-SECRET-KEY',
                  model: 'glm-4.1v-thinking-flash',
                  autoSubmitSubjective: false,
                  autoRetryExpired: true,
                },
              },
            },
          ],
        }),
      });
      assert.equal(phonePull1.status, 200);
      const p1 = (await phonePull1.json()) as Record<string, any>;
      assert.equal(p1.pulledAccounts['rc:yuketang_10001'].status, 'created');
      assert.equal(p1.pulledAccounts['rc:yuketang_10001'].configRev, 1);

      // 2. Attacker spoofs victim accountKey with (a) wrong cookie, (b) attacker's OWN uid + valid cookie, (c) pre-seeding nonexistent accountKey
      const attackerPull = await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_attacker_999',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '伪造者',
              knownRev: 0,
              cookies: { sessionid: 'ATTACKER_OTHER_UID_SID' },
            },
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '99999',
              name: '借刀越权者',
              knownRev: 0,
              cookies: { sessionid: 'LIVE_SID_99999' },
            },
            {
              accountKey: 'rc:yuketang_88888',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '88888',
              name: '抢注未上云账号',
              knownRev: 0,
              cookies: { sessionid: 'FAKE_SQUAT_SID' },
            },
          ],
        }),
      });
      const atkData = (await attackerPull.json()) as Record<string, any>;
      assert.equal(
        atkData.pulledAccounts['rc:yuketang_10001'].status,
        'ownership_denied'
      );
      assert.equal(atkData.pulledAccounts['rc:yuketang_10001'].config, undefined);
      assert.equal(
        atkData.pulledAccounts['rc:yuketang_88888'].status,
        'ownership_denied'
      );
      assert.equal(h.db.getAccount('rc:yuketang_88888'), null);
      assert.equal(atkData.accounts.length, 0);

      // ChaoXing UID vs _uid split cookie spoofing must be rejected
      assert.equal(
        hasConsistentChaoXingUid({ UID: '10001', _uid: '99999' }, '10001'),
        false
      );
      assert.equal(
        hasConsistentChaoXingUid({ UID: '10001', _uid: '10001' }, '10001'),
        true
      );

      // Malformed URI encoding returns HTTP 400 (not 500)
      const badUri = await fetch(`${baseUrl}/api/v2/accounts/%E0%A4%A`, {
        method: 'DELETE',
        headers: {
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_phone_001',
        },
      });
      assert.equal(badUri.status, 400);

      // Attacker cannot push config or unbind Phone
      const atkPush = await fetch(
        `${baseUrl}/api/v2/accounts/${encodeURIComponent('rc:yuketang_10001')}/config`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Access-Code': h.config.accessCode,
            'X-Device-Id': 'device_attacker_999',
          },
          body: JSON.stringify({
            platform: 'rainClassroom',
            server: 'yuketang',
            uid: '10001',
            name: '伪造者',
            cookies: { sessionid: 'ATTACKER_OTHER_UID_SID' },
            timetable: [],
            reservations: [],
          }),
        }
      );
      assert.equal(atkPush.status, 403);

      // 3. Tablet logs into SAME account (empty local state) -> auto-binds & pulls full config + API Key!
      const tabletPull1 = await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_tablet_002',
        },
        body: JSON.stringify({
          deviceName: 'iPad Pro',
          platformOs: 'ios',
          isTablet: true,
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              knownRev: 0,
              cookies: { sessionid: 'LIVE_SID_10001' },
              cookiesUpdatedAt: 1000, // older timestamp -> must NOT overwrite fresher cloud cookie
              initialConfig: {
                timetable: [],
                reservations: [],
                courseLocations: {},
                aiConfig: null,
              },
            },
          ],
        }),
      });
      assert.equal(tabletPull1.status, 200);
      const t1 = (await tabletPull1.json()) as Record<string, any>;
      assert.equal(t1.pulledAccounts['rc:yuketang_10001'].status, 'ok');
      assert.equal(t1.pulledAccounts['rc:yuketang_10001'].unchanged, false);
      assert.equal(
        t1.pulledAccounts['rc:yuketang_10001'].config.timetable.length,
        1
      );
      assert.equal(
        t1.pulledAccounts['rc:yuketang_10001'].config.aiConfig.apiKey,
        'sk-PHONE-SECRET-KEY'
      );
      assert.equal(t1.accounts[0].boundDevices.length, 2);
      // Phone is non-tablet -> Phone is primary fallback, Tablet is secondary
      assert.equal(t1.accounts[0].isPrimaryFallback, false);

      // Tablet pulls again with knownRev=1 -> unchanged: true, omits config payload
      const tabletPull2 = await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_tablet_002',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              knownRev: 1,
            },
          ],
        }),
      });
      const t2 = (await tabletPull2.json()) as Record<string, any>;
      assert.equal(t2.pulledAccounts['rc:yuketang_10001'].unchanged, true);
      assert.equal(t2.pulledAccounts['rc:yuketang_10001'].config, undefined);
      // Omitting deviceName/isTablet on follow-up pull MUST preserve 'iPad Pro' and isTablet=true!
      const tabletRec = t2.accounts[0].boundDevices.find(
        (d: Record<string, unknown>) => d.deviceId === 'device_tablet_002'
      );
      assert.equal(tabletRec.deviceName, 'iPad Pro');
      assert.equal(tabletRec.isTablet, true);
      assert.equal(t2.accounts[0].isPrimaryFallback, false);

      // 4. Tablet edits reservation + sends empty apiKey (allowClearApiKey=false) -> rev=2, preserves API key & signedDates!
      const tabletPush = await fetch(
        `${baseUrl}/api/v2/accounts/${encodeURIComponent('rc:yuketang_10001')}/config`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Access-Code': h.config.accessCode,
            'X-Device-Id': 'device_tablet_002',
          },
          body: JSON.stringify({
            platform: 'rainClassroom',
            server: 'yuketang',
            uid: '10001',
            name: '同学甲',
            baseRev: 1,
            timetable: [course1],
            reservations: [
              { ...res1, useCustomTime: true, customHour: 8, customMinute: 5, signedDates: {} },
            ],
            aiConfig: {
              enabled: true,
              providerId: 'glm',
              baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
              apiKey: '',
              model: 'glm-4.1v-thinking-flash',
              autoSubmitSubjective: true,
              autoRetryExpired: true,
            },
            allowClearApiKey: false,
          }),
        }
      );
      assert.equal(tabletPush.status, 200);
      const tpData = (await tabletPush.json()) as Record<string, any>;
      assert.equal(tpData.configRev, 2);

      // 5. Phone pulls with knownRev=1 -> receives rev=2 with Tablet's edits, preserved API key & preserved signedDates!
      const phonePull2 = await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_phone_001',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              knownRev: 1,
            },
          ],
        }),
      });
      const p2 = (await phonePull2.json()) as Record<string, any>;
      assert.equal(p2.pulledAccounts['rc:yuketang_10001'].configRev, 2);
      assert.equal(p2.pulledAccounts['rc:yuketang_10001'].unchanged, false);
      const pulledCfg = p2.pulledAccounts['rc:yuketang_10001'].config;
      assert.equal(pulledCfg.reservations[0].customMinute, 5);
      assert.equal(pulledCfg.reservations[0].signedDates['2026-09-14'], '07:59');
      assert.equal(pulledCfg.aiConfig.apiKey, 'sk-PHONE-SECRET-KEY');
      assert.equal(pulledCfg.aiConfig.autoSubmitSubjective, true);
      assert.equal(p2.accounts[0].isPrimaryFallback, true);

      // 6. Legacy v1.7.0 cold start with empty config MUST NOT clobber cloud data!
      const legacyEmptySync = await fetch(`${baseUrl}/api/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-User-Token': 'legacy_v170_device_3',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              cookies: { sessionid: 'LIVE_SID_10001' },
              timetable: [],
              reservations: [],
            },
          ],
        }),
      });
      assert.equal(legacyEmptySync.status, 200);
      const afterLegacy = h.db.getAccount('rc:yuketang_10001')!;
      assert.equal(afterLegacy.timetable.length, 1);
      assert.equal(afterLegacy.aiConfig?.apiKey, 'sk-PHONE-SECRET-KEY');

      // Legacy v1.7.0 sends empty accounts list -> only unbinds legacy device, keeps account alive!
      await fetch(`${baseUrl}/api/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-User-Token': 'legacy_v170_device_3',
        },
        body: JSON.stringify({ accounts: [] }),
      });
      assert.ok(h.db.getAccount('rc:yuketang_10001') !== null);
      assert.equal(h.db.getBoundDevices('rc:yuketang_10001').length, 2);

      // 7. Cookie freshness: expired cloud session recovers when Phone sends fresh verified cookie
      h.db.setAccountSessionStatus('rc:yuketang_10001', 'session_expired', '过期测试');
      await fetch(`${baseUrl}/api/v2/sync/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Access-Code': h.config.accessCode,
          'X-Device-Id': 'device_phone_001',
        },
        body: JSON.stringify({
          accounts: [
            {
              accountKey: 'rc:yuketang_10001',
              platform: 'rainClassroom',
              server: 'yuketang',
              uid: '10001',
              name: '同学甲',
              knownRev: 2,
              cookies: { sessionid: 'FRESH_SID_10001' },
              cookiesUpdatedAt: 5000,
            },
          ],
        }),
      });
      const recovered = h.db.getAccount('rc:yuketang_10001')!;
      assert.equal(recovered.sessionStatus, 'ok');
      assert.equal(recovered.cookies.sessionid, 'FRESH_SID_10001');

      // 8. Reference-counted unbind: Tablet logs out -> Phone stays hosted!
      const unbindTablet = await fetch(
        `${baseUrl}/api/v2/accounts/${encodeURIComponent('rc:yuketang_10001')}/devices/${encodeURIComponent('device_tablet_002')}`,
        {
          method: 'DELETE',
          headers: {
            'X-Access-Code': h.config.accessCode,
            'X-Device-Id': 'device_tablet_002',
          },
        }
      );
      const ub1 = (await unbindTablet.json()) as Record<string, any>;
      assert.equal(ub1.unbound, true);
      assert.equal(ub1.remainingDevices, 1);
      assert.equal(ub1.accountStopped, false);
      assert.ok(h.db.getAccount('rc:yuketang_10001') !== null);

      // Last device (Phone) force stops hosting -> completely deleted including execution_logs!
      h.db.addLog({
        accountKey: 'rc:yuketang_10001',
        accountName: '同学甲',
        platform: 'rainClassroom',
        category: 'checkin',
        level: 'success',
        title: '测试清理日志',
        detail: 'force delete should wipe logs',
      });
      assert.equal(h.db.getLogsForAccounts(['rc:yuketang_10001']).length, 1);

      const forceDel = await fetch(
        `${baseUrl}/api/v2/accounts/${encodeURIComponent('rc:yuketang_10001')}?force=true`,
        {
          method: 'DELETE',
          headers: {
            'X-Access-Code': h.config.accessCode,
            'X-Device-Id': 'device_phone_001',
          },
        }
      );
      const fd = (await forceDel.json()) as Record<string, any>;
      assert.equal(fd.accountStopped, true);
      assert.equal(fd.remainingDevices, 0);
      assert.equal(h.db.getAccount('rc:yuketang_10001'), null);
      assert.equal(h.db.getLogsForAccounts(['rc:yuketang_10001']).length, 0);
    } finally {
      h.scheduler.stop();
      h.rcEngine.shutdown();
      await new Promise<void>((resolve) => h.server.close(() => resolve()));
      h.db.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy v1 SQLite database losslessly and prunes 14-day stale ghost devices', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litecourse-mig-'));
    const encKey = 'test-migration-master-key-32-chars!!';
    const box = new SecretBox(encKey);

    try {
      // Create legacy v1 schema with duplicate rows for the same account_key
      const legacy = new DatabaseSync(path.join(tmpDir, 'cloud.db'));
      legacy.exec(`
        CREATE TABLE workspaces (user_token TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_sync_at TEXT NOT NULL);
        CREATE TABLE accounts (
          user_token TEXT NOT NULL, account_key TEXT NOT NULL, platform TEXT NOT NULL,
          server TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL,
          cookies_enc TEXT NOT NULL, device_info_enc TEXT NOT NULL, semester_start_monday TEXT,
          timetable_json TEXT NOT NULL, reservations_json TEXT NOT NULL, course_locations_json TEXT NOT NULL,
          ai_config_enc TEXT NOT NULL, session_status TEXT NOT NULL DEFAULT 'ok',
          session_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
          PRIMARY KEY (user_token, account_key)
        );
        CREATE TABLE signed_records (
          user_token TEXT NOT NULL, account_key TEXT NOT NULL, reservation_id TEXT NOT NULL,
          date_key TEXT NOT NULL, signed_at TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (user_token, account_key, reservation_id, date_key)
        );
        CREATE TABLE answered_problems (
          user_token TEXT NOT NULL, account_key TEXT NOT NULL, lesson_id TEXT NOT NULL,
          problem_id TEXT NOT NULL, answered_at TEXT NOT NULL,
          PRIMARY KEY (user_token, account_key, lesson_id, problem_id)
        );
        CREATE TABLE execution_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_token TEXT NOT NULL, account_key TEXT NOT NULL,
          account_name TEXT NOT NULL, platform TEXT NOT NULL, category TEXT NOT NULL,
          level TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL,
          course_name TEXT NOT NULL DEFAULT '', lesson_id TEXT NOT NULL DEFAULT '',
          problem_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
        );
      `);
      legacy.prepare('INSERT INTO workspaces VALUES (?, ?, ?)').run('tok_phone', '2026-11-01', '2026-11-20');
      legacy.prepare('INSERT INTO workspaces VALUES (?, ?, ?)').run('tok_tablet', '2026-11-02', '2026-11-21');
      // Phone has full config; Tablet has newer timestamp but empty config -> migration must prefer non-empty config!
      legacy
        .prepare(
          `INSERT INTO accounts VALUES (?, ?, 'rainClassroom', 'yuketang', '10001', '同学甲', ?, ?, '2026-09-07', ?, '[]', '{}', ?, 'ok', '', '2026-11-20T10:00:00+08:00')`
        )
        .run(
          'tok_phone',
          'rc:yuketang_10001',
          box.encrypt(JSON.stringify({ sessionid: 'sid_1' })),
          box.encrypt('{}'),
          JSON.stringify([{ id: 'c1', name: '高数', teacher: '张', classroom: 'A101', weekday: 1, startSection: 1, endSection: 2, weeks: [1] }]),
          box.encrypt(JSON.stringify({ enabled: true, providerId: 'glm', baseUrl: 'https://x', apiKey: 'sk-1', model: 'm', autoSubmitSubjective: false, autoRetryExpired: false }))
        );
      legacy
        .prepare(
          `INSERT INTO accounts VALUES (?, ?, 'rainClassroom', 'yuketang', '10001', '同学甲', ?, ?, '2026-09-07', '[]', '[]', '{}', '', 'ok', '', '2026-11-21T10:00:00+08:00')`
        )
        .run(
          'tok_tablet',
          'rc:yuketang_10001',
          box.encrypt(JSON.stringify({ sessionid: 'sid_2' })),
          box.encrypt('{}')
        );
      legacy
        .prepare(
          `INSERT INTO signed_records VALUES ('tok_phone', 'rc:yuketang_10001', 'r1', '2026-11-20', '08:00', 'ok')`
        )
        .run();
      legacy
        .prepare(
          `INSERT INTO answered_problems VALUES ('tok_phone', 'rc:yuketang_10001', 'L1', 'P1', '08:10')`
        )
        .run();
      legacy
        .prepare(
          `INSERT INTO execution_logs (user_token, account_key, account_name, platform, category, level, title, detail, created_at)
           VALUES ('tok_phone', 'rc:yuketang_10001', '同学甲', 'rainClassroom', 'checkin', 'success', '历史签到', 'ok', '2026-11-20T08:00:00+08:00')`
        )
        .run();
      legacy.close();

      // Open with v2 CloudDatabase -> triggers automatic lossless migration
      const db = new CloudDatabase({ dataDir: tmpDir, encryptionKey: encKey });
      try {
        const all = db.getAllAccounts();
        assert.equal(all.length, 1);
        assert.equal(all[0].timetable.length, 1);
        assert.equal(all[0].aiConfig?.apiKey, 'sk-1');

        const devices = db.getBoundDevices('rc:yuketang_10001');
        assert.equal(devices.length, 2);
        assert.equal(db.isReservationSigned('rc:yuketang_10001', 'r1', '2026-11-20'), true);
        assert.equal(db.isProblemAnswered('rc:yuketang_10001', 'L1', 'P1'), true);
        assert.equal(db.getLogsForAccounts(['rc:yuketang_10001']).length, 1);

        // Fast-path token matching check
        assert.equal(
          matchesStoredSessionToken(
            'rainClassroom',
            '10001',
            { sessionid: 'sid_1' },
            all[0]
          ),
          false // sid_1 is < 8 chars so fast-path rejects short weak tokens
        );

        // 14-day stale device pruning: mark tok_tablet stale (20 days old), tok_phone fresh
        const nowMs = Date.now();
        const twentyDaysAgo = nowMs - 20 * 24 * 60 * 60 * 1000;
        db.bindOrTouchDevice('rc:yuketang_10001', { deviceId: 'tok_tablet' }, twentyDaysAgo);
        db.bindOrTouchDevice('rc:yuketang_10001', { deviceId: 'tok_phone' }, nowMs);

        const p1 = db.pruneStaleDevices(14 * 24 * 60 * 60 * 1000, nowMs);
        assert.equal(p1.prunedBindings, 1);
        assert.equal(p1.stoppedAccountKeys.length, 0);
        assert.equal(db.getBoundDevices('rc:yuketang_10001').length, 1);

        // When last remaining device also ages > 14 days -> account auto-stops
        const futureMs = nowMs + 15 * 24 * 60 * 60 * 1000;
        const p2 = db.pruneStaleDevices(14 * 24 * 60 * 60 * 1000, futureMs);
        assert.equal(p2.prunedBindings, 1);
        assert.deepEqual(p2.stoppedAccountKeys, ['rc:yuketang_10001']);
        assert.equal(db.getAccount('rc:yuketang_10001'), null);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('RainClassroom same-class reopen guard (防试探重签护航)', () => {
  it('computes class session guard expiry: timetable first, big-section fallback, 120m non-standard, never cross-day', () => {
    const startMonday = '2026-09-07';
    const course910: TimetableCourse = {
      id: 'c910',
      name: '飞行动力学',
      teacher: '李老师',
      classroom: '一教201',
      weekday: 3,
      startSection: 9,
      endSection: 10,
      weeks: [1, 2, 3],
    };

    // 1. 匹配课表 9-10 节 (20:40 下课 + 15m = 20:55)
    const wed1905 = utc8EpochMs(2026, 9, 16, 19, 5, 0);
    const expTimetable = computeClassSessionGuardExpiryUtc8({
      semesterStartMondayKey: startMonday,
      timetable: [course910],
      courseTitle: '飞行动力学',
      nowMs: wed1905,
    });
    const p1 = getUtc8Parts(expTimetable);
    assert.equal(p1.dateKey, '2026-09-16');
    assert.equal(p1.hour, 20);
    assert.equal(p1.minute, 55);

    // 2. 未导课表但在 5-6 标准大节 (14:05 -> 15:55)
    const wed1405 = utc8EpochMs(2026, 9, 16, 14, 5, 0);
    const expFallback = computeClassSessionGuardExpiryUtc8({
      semesterStartMondayKey: startMonday,
      timetable: [],
      courseTitle: '临时选修课',
      nowMs: wed1405,
    });
    const p2 = getUtc8Parts(expFallback);
    assert.equal(p2.dateKey, '2026-09-16');
    assert.equal(p2.hour, 15);
    assert.equal(p2.minute, 55);

    // 3. 非标准时段 (12:30 -> +120m = 14:30)
    const wed1230 = utc8EpochMs(2026, 9, 16, 12, 30, 0);
    const expNonStd = computeClassSessionGuardExpiryUtc8({
      semesterStartMondayKey: startMonday,
      timetable: [],
      courseTitle: '午间讲座',
      nowMs: wed1230,
    });
    const p3 = getUtc8Parts(expNonStd);
    assert.equal(p3.hour, 14);
    assert.equal(p3.minute, 30);

    // 4. 绝不跨天 (23:30 -> 当日 23:59:59)
    const wed2330 = utc8EpochMs(2026, 9, 16, 23, 30, 0);
    const expLate = computeClassSessionGuardExpiryUtc8({
      semesterStartMondayKey: startMonday,
      timetable: [],
      courseTitle: '深夜测试',
      nowMs: wed2330,
    });
    const p4 = getUtc8Parts(expLate);
    assert.equal(p4.dateKey, '2026-09-16');
    assert.equal(p4.hour, 23);
    assert.equal(p4.minute, 59);
  });

  it('auto re-signs reopened RC lessons multiple times (normal + location) without reservations and stops after class ends', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-guard-sched-'));
    try {
      const cfg = loadConfig({
        DATA_DIR: tmpDir,
        ACCESS_CODE: 'guard-test-code',
        ENCRYPTION_KEY: 'guard-test-encryption-key-32-bytes!',
      });
      const logger = new Logger('error');
      const db = new CloudDatabase({
        dataDir: cfg.dataDir,
        encryptionKey: cfg.encryptionKey,
      });
      const rcAutoAnswer = new RcAutoAnswerEngine(db, logger);
      // 阻止测试期间发起真实外部 WebSocket 连接
      rcAutoAnswer.attachLesson = async () => {};

      let activeLessons = [
        {
          lessonId: 'L2',
          courseId: '9001',
          classroomId: '8001',
          courseName: '飞行动力学',
        },
      ];
      let requireLocationForLesson: Record<string, boolean> = {};
      const checkedInIds: string[] = [];
      const locationSubmitted: Array<{
        lessonId: string;
        lat: number;
        lng: number;
        address: string;
      }> = [];

      const scheduler = new CloudSchedulerEngine(
        cfg,
        db,
        rcAutoAnswer,
        logger,
        () => ({
          async getAllEnrolledCourses() {
            return [];
          },
          async getOnLesson() {
            return activeLessons;
          },
          async checkIn(lessonId: string) {
            checkedInIds.push(lessonId);
            return {
              code: 0,
              bearerToken: `bt_${lessonId}`,
              lessonToken: `lt_${lessonId}`,
            };
          },
          async getLocationCheckInEligibility(bearerToken: string) {
            const lid = bearerToken.replace(/^bt_/, '');
            if (requireLocationForLesson[lid]) {
              return {
                code: 0,
                msg: 'ok',
                needLocationSignIn: true,
                signed: false,
                canSign: true,
                centerLat: 22.051,
                centerLng: 113.401,
                radius: 100,
                address: '老师定位点',
                raw: {},
              };
            }
            return {
              code: 0,
              msg: 'ok',
              needLocationSignIn: false,
              signed: true,
              canSign: false,
              centerLat: null,
              centerLng: null,
              radius: null,
              address: null,
              raw: {},
            };
          },
          async submitLocationCheckIn(
            _bearerToken: string,
            lessonId: string,
            lat: number,
            lng: number,
            address: string
          ) {
            locationSubmitted.push({ lessonId, lat, lng, address });
            return { code: 0 };
          },
        })
      );

      try {
        // 创建未开启任何预约签到的雨课堂账号（reservations = []）
        db.seedNewAccount({
          accountKey: 'rc:changjiang_53306792',
          platform: 'rainClassroom',
          server: 'changjiang',
          uid: '53306792',
          name: '钟淏名',
          cookies: { sessionid: 'sess_valid_12345678' },
          config: { timetable: [], reservations: [] },
          device: { deviceId: 'dev_phone_12345678' },
        });

        // 模拟用户手动扫码签到了 L1，并留下首次定位坐标
        const nowMs = Date.now();
        db.upsertRcLessonGuard({
          accountKey: 'rc:changjiang_53306792',
          lessonId: 'L1',
          courseId: '9001',
          classroomId: '8001',
          courseTitle: '飞行动力学',
          classroom: '一教201',
          lastLocation: {
            address: '一教201手动选点',
            latitude: 22.04935,
            longitude: 113.40065,
          },
          expireAtMs: nowMs + 60 * 60 * 1000,
          nowMs,
        });

        // 场景 1：老师关掉 L1 重开 L2（普通签到）-> 应自动补签 L2
        await scheduler.tick();
        assert.deepEqual(checkedInIds, ['L2']);
        assert.equal(locationSubmitted.length, 0);

        // 同一 L2 再次轮询不得重复签到
        await scheduler.tick();
        assert.deepEqual(checkedInIds, ['L2']);

        // 场景 2：老师再关 L2 重开 L3 并加开定位签到 -> 自动免扫码进班 + 复用位置提交定位
        activeLessons = [
          {
            lessonId: 'L3',
            courseId: '9001',
            classroomId: '8001',
            courseName: '飞行动力学',
          },
        ];
        requireLocationForLesson = { L3: true };
        await scheduler.tick();
        assert.deepEqual(checkedInIds, ['L2', 'L3']);
        assert.equal(locationSubmitted.length, 1);
        assert.equal(locationSubmitted[0].lessonId, 'L3');
        assert.equal(locationSubmitted[0].address, '一教201手动选点');

        // 校验护航单状态与防试探日志
        const guards = db.getActiveRcLessonGuards('rc:changjiang_53306792');
        assert.equal(guards.length, 1);
        assert.deepEqual(guards[0].signedLessonIds, ['L1', 'L2', 'L3']);
        assert.equal(guards[0].reopenCount, 2);

        const logs = db.getLogsForAccounts(['rc:changjiang_53306792']);
        const reopenLogs = logs.filter((l) => l.category === 'reopen_checkin');
        assert.equal(reopenLogs.length, 2);
        assert.ok(reopenLogs[0].detail.includes('第 3 次'));
        assert.ok(reopenLogs[1].detail.includes('第 2 次'));

        // 场景 3：下课过期后（模拟几天后同一课程再开 L4）-> 绝不自动乱签
        db.pruneExpiredRcLessonGuards(nowMs + 2 * 60 * 60 * 1000);
        assert.equal(db.getActiveRcLessonGuards('rc:changjiang_53306792').length, 0);
        activeLessons = [
          {
            lessonId: 'L4',
            courseId: '9001',
            classroomId: '8001',
            courseName: '飞行动力学',
          },
        ];
        await scheduler.tick();
        assert.deepEqual(checkedInIds, ['L2', 'L3']);
      } finally {
        scheduler.stop();
        rcAutoAnswer.shutdown();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('HTTP POST /api/v2/accounts/:accountKey/rc-lesson-guard validates binding and exposes activeGuards', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-guard-http-'));
    try {
      const cfg = loadConfig({
        DATA_DIR: tmpDir,
        ACCESS_CODE: 'guard-http-code',
        ENCRYPTION_KEY: 'guard-http-encryption-key-32-bytes!',
      });
      const logger = new Logger('error');
      const db = new CloudDatabase({
        dataDir: cfg.dataDir,
        encryptionKey: cfg.encryptionKey,
      });
      const rcAutoAnswer = new RcAutoAnswerEngine(db, logger);
      rcAutoAnswer.attachLesson = async () => {};
      const scheduler = new CloudSchedulerEngine(cfg, db, rcAutoAnswer, logger);
      scheduler.onWorkspaceUpdated = () => {};

      const server = createCloudServer({
        config: cfg,
        db,
        rcAutoAnswer,
        scheduler,
        logger,
        ownershipVerifier: async () => ({ ok: true }),
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      try {
        db.seedNewAccount({
          accountKey: 'rc:changjiang_53306792',
          platform: 'rainClassroom',
          server: 'changjiang',
          uid: '53306792',
          name: '钟淏名',
          cookies: { sessionid: 'sess_http_12345678' },
          config: { timetable: [], reservations: [] },
          device: { deviceId: 'dev_bound_12345678' },
        });

        // 未绑定设备被拒 (403)
        const r403 = await fetch(
          `${base}/api/v2/accounts/${encodeURIComponent('rc:changjiang_53306792')}/rc-lesson-guard`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Access-Code': 'guard-http-code',
              'X-Device-Id': 'dev_stranger_99999',
            },
            body: JSON.stringify({
              lessonId: 'L100',
              courseId: 'C100',
              classroomId: 'CLS100',
              courseTitle: '概率论',
            }),
          }
        );
        assert.equal(r403.status, 403);

        // 已绑定设备成功上报护航单 (200)
        const r200 = await fetch(
          `${base}/api/v2/accounts/${encodeURIComponent('rc:changjiang_53306792')}/rc-lesson-guard`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Access-Code': 'guard-http-code',
              'X-Device-Id': 'dev_bound_12345678',
            },
            body: JSON.stringify({
              lessonId: 'L100',
              courseId: 'C100',
              classroomId: 'CLS100',
              courseTitle: '概率论',
            }),
          }
        );
        assert.equal(r200.status, 200);
        const body200 = (await r200.json()) as {
          ok: boolean;
          created: boolean;
          guard: { signedLessonIds: string[]; courseTitle: string };
        };
        assert.equal(body200.ok, true);
        assert.equal(body200.created, true);
        assert.deepEqual(body200.guard.signedLessonIds, ['L100']);

        // /health 暴露 capabilities 包含 rc_lesson_guard
        const rHealth = await fetch(`${base}/health`);
        const health = (await rHealth.json()) as { capabilities?: string[] };
        assert.ok(health.capabilities?.includes('rc_lesson_guard'));

        // /api/status 返回 activeGuards
        const rStatus = await fetch(`${base}/api/status`, {
          headers: {
            'X-Access-Code': 'guard-http-code',
            'X-Device-Id': 'dev_bound_12345678',
          },
        });
        const statusJson = (await rStatus.json()) as {
          activeGuards?: Array<{ courseId: string }>;
        };
        assert.equal(statusJson.activeGuards?.length, 1);
        assert.equal(statusJson.activeGuards?.[0].courseId, 'C100');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        scheduler.stop();
        rcAutoAnswer.shutdown();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles mid-class locationcheckinext and notification(location_checkin_need_sign) with dedup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rc-midloc-'));
    try {
      const db = new CloudDatabase({
        dataDir: tmpDir,
        encryptionKey: 'midloc-secret-key-32-chars-minimum!',
      });
      const logger = new Logger('error');
      const engine = new RcAutoAnswerEngine(db, logger);

      db.seedNewAccount({
        accountKey: 'rc:changjiang_889900',
        platform: 'rainClassroom',
        server: 'changjiang',
        uid: '889900',
        name: '李四',
        cookies: { sessionid: 'midloc_sess' },
        config: { timetable: [], reservations: [] },
        device: { deviceId: 'dev_midloc_phone' },
      });

      const submitted: Array<{ lessonId: string; lat: number; lng: number }> = [];
      const origElig = RainClassroomClient.prototype.getLocationCheckInEligibility;
      const origSubmit = RainClassroomClient.prototype.submitLocationCheckIn;

      RainClassroomClient.prototype.getLocationCheckInEligibility = async () => ({
        code: 0,
        msg: 'ok',
        needLocationSignIn: true,
        signed: false,
        canSign: true,
        centerLat: 22.0498,
        centerLng: 113.4012,
        radius: 150,
        address: '珠海科技学院 教学楼A201',
        raw: {},
      });
      RainClassroomClient.prototype.submitLocationCheckIn = async (
        _token,
        lessonId,
        lat,
        lng
      ) => {
        submitted.push({ lessonId, lat, lng });
        return { code: 0, msg: 'ok' };
      };

      try {
        const fakeSession = {
          sessionKey: 'rc:changjiang_889900::L901',
          accountKey: 'rc:changjiang_889900',
          accountName: '李四',
          lessonId: 'L901',
          courseId: 'C901',
          courseTitle: '离散数学',
          classroom: 'A201',
          bearerToken: 'fake-bearer',
          lessonToken: 'fake-lesson',
          watchOnly: true,
          guardLocationFallback: null,
          ws: null,
          isConnected: true,
          paused: false,
          isFinished: false,
          disposed: false,
          reconnectAttempts: 0,
          reconnectTimer: null,
          healthTimer: null,
          delayTimers: new Map(),
          inFlightProblemIds: new Set(),
          problemUnlockedAt: new Map(),
          problemLimits: new Map(),
          presentations: new Map(),
          currentPresentationId: null,
          currentSlideIndex: 0,
          solvedCount: 0,
          startedAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          midClassLocationInFlight: false,
          midClassLocationSigned: false,
          lastMidClassLocationAtMs: 0,
        };

        // 1) locationcheckinext 触发课中自动定位
        await (
          engine as unknown as {
            onMessage: (s: unknown, raw: string) => Promise<void>;
          }
        ).onMessage(
          fakeSession,
          JSON.stringify({
            op: 'locationcheckinext',
            lat: 22.0498,
            lng: 113.4012,
          })
        );
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].lessonId, 'L901');

        // 2) 紧随其后的 notification(location_checkin_need_sign) 在 6s 冷却期内去重不重复提交
        await (
          engine as unknown as {
            onMessage: (s: unknown, raw: string) => Promise<void>;
          }
        ).onMessage(
          fakeSession,
          JSON.stringify({
            op: 'notification',
            notifications: [{ code: 'location_checkin_need_sign' }],
          })
        );
        assert.equal(submitted.length, 1);

        // 3) 冷却期过后，单独的 notification(location_checkin_need_sign) 也能独立触发定位提交
        fakeSession.lastMidClassLocationAtMs = Date.now() - 10_000;
        await (
          engine as unknown as {
            onMessage: (s: unknown, raw: string) => Promise<void>;
          }
        ).onMessage(
          fakeSession,
          JSON.stringify({
            op: 'notification',
            notifications: [{ code: 'location_checkin_need_sign' }],
          })
        );
        assert.equal(submitted.length, 2);
        assert.equal(fakeSession.midClassLocationSigned, true);

        // 4) 收到 locationcheckinend 立即重置已签状态与冷却，使同一堂课第 2/N 轮定位签到可立即自动补签
        await (
          engine as unknown as {
            onMessage: (s: unknown, raw: string) => Promise<void>;
          }
        ).onMessage(
          fakeSession,
          JSON.stringify({
            op: 'locationcheckinend',
          })
        );
        assert.equal(fakeSession.midClassLocationSigned, false);
        assert.equal(fakeSession.lastMidClassLocationAtMs, 0);

        await (
          engine as unknown as {
            onMessage: (s: unknown, raw: string) => Promise<void>;
          }
        ).onMessage(
          fakeSession,
          JSON.stringify({
            op: 'locationcheckin',
            lat: 22.0499,
            lng: 113.4013,
          })
        );
        assert.equal(submitted.length, 3);
        assert.equal(fakeSession.midClassLocationSigned, true);
      } finally {
        RainClassroomClient.prototype.getLocationCheckInEligibility = origElig;
        RainClassroomClient.prototype.submitLocationCheckIn = origSubmit;
        engine.shutdown();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('catches up delayed mid-class and multi-round location check-ins via 30s HTTP guard poll', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-loc-catchup-'));
    try {
      const cfg = loadConfig({
        DATA_DIR: tmpDir,
        ACCESS_CODE: 'loc-catchup-code',
        ENCRYPTION_KEY: 'loc-catchup-encryption-key-32-bytes!',
      });
      const logger = new Logger('error');
      const db = new CloudDatabase({
        dataDir: cfg.dataDir,
        encryptionKey: cfg.encryptionKey,
      });
      const rcAutoAnswer = new RcAutoAnswerEngine(db, logger);
      const cachedTokens = new Map<string, string>();
      rcAutoAnswer.attachLesson = async (params) => {
        if (params.bearerToken) {
          cachedTokens.set(
            `${params.account.accountKey}::${params.lessonId}`,
            params.bearerToken
          );
        }
      };
      rcAutoAnswer.getBearerToken = (accountKey, lessonId) =>
        cachedTokens.get(`${accountKey}::${lessonId}`) ?? null;

      let pendingRound = 0;
      const checkedInIds: string[] = [];
      const locationSubmitted: Array<{ lessonId: string; address: string }> = [];

      const scheduler = new CloudSchedulerEngine(
        cfg,
        db,
        rcAutoAnswer,
        logger,
        () => ({
          async getAllEnrolledCourses() {
            return [];
          },
          async getOnLesson() {
            return [
              {
                lessonId: 'L501',
                courseId: '9501',
                classroomId: '8501',
                courseName: '计量经济学',
              },
            ];
          },
          async checkIn(lessonId: string) {
            checkedInIds.push(lessonId);
            return {
              code: 0,
              bearerToken: `bt_${lessonId}`,
              lessonToken: `lt_${lessonId}`,
            };
          },
          async getLocationCheckInEligibility() {
            if (pendingRound > 0) {
              return {
                code: 0,
                msg: 'ok',
                needLocationSignIn: true,
                signed: false,
                canSign: true,
                centerLat: 22.0502,
                centerLng: 113.4015,
                radius: 100,
                address: '明德楼B302',
                raw: {},
              };
            }
            return {
              code: 0,
              msg: 'ok',
              needLocationSignIn: false,
              signed: true,
              canSign: false,
              centerLat: null,
              centerLng: null,
              radius: null,
              address: null,
              raw: {},
            };
          },
          async submitLocationCheckIn(
            _bearerToken: string,
            lessonId: string,
            _lat: number,
            _lng: number,
            address: string
          ) {
            locationSubmitted.push({ lessonId, address });
            pendingRound = 0;
            return { code: 0 };
          },
        })
      );

      try {
        const t0 = Date.now();
        db.seedNewAccount({
          accountKey: 'rc:changjiang_99001',
          platform: 'rainClassroom',
          server: 'changjiang',
          uid: '99001',
          name: '测试同学',
          cookies: { sessionid: 'sess_catchup_12345' },
          config: { timetable: [], reservations: [] },
          device: { deviceId: 'dev_tablet_99001' },
        });
        // 初始护航：已普通进班 L501（尚未开启位置签到）
        db.upsertRcLessonGuard({
          accountKey: 'rc:changjiang_99001',
          lessonId: 'L501',
          courseId: '9501',
          classroomId: '8501',
          courseTitle: '计量经济学',
          classroom: '明德楼B302',
          expireAtMs: t0 + 90 * 60 * 1000,
          nowMs: t0,
        });

        // 1) 开课 0s：尚未开启定位，补签计数仍为 0，且重建一次 bearerToken/WS
        await scheduler.tick(t0);
        assert.equal(locationSubmitted.length, 0);
        assert.deepEqual(checkedInIds, ['L501']);

        // 2) 开课 15s 后老师补开第 1 轮位置签到：未满 30s 节流窗不刷接口
        pendingRound = 1;
        await scheduler.tick(t0 + 15_000);
        assert.equal(locationSubmitted.length, 0);

        // 3) 到达 35s：HTTP 兜底巡检自动识别并补签第 1 轮（复用已有 bearerToken，不重复 checkIn）
        await scheduler.tick(t0 + 35_000);
        assert.equal(locationSubmitted.length, 1);
        assert.equal(locationSubmitted[0].lessonId, 'L501');
        assert.equal(locationSubmitted[0].address, '明德楼B302');
        assert.deepEqual(checkedInIds, ['L501']);

        // 4) 70s 后老师再开第 2 轮位置签到：HTTP 兜底巡检再次自动补签，且不误增 reopenCount
        pendingRound = 2;
        await scheduler.tick(t0 + 70_000);
        assert.equal(locationSubmitted.length, 2);
        const guards = db.getActiveRcLessonGuards('rc:changjiang_99001', t0 + 70_000);
        assert.equal(guards.length, 1);
        assert.equal(guards[0].reopenCount, 0);
        assert.equal(guards[0].lastLocation?.address, '明德楼B302');
      } finally {
        scheduler.stop();
        rcAutoAnswer.shutdown();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
