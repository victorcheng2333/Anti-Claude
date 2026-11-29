import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-font-prefs-'));
process.env.ANTI_CLAUDE_STATE_DIR = tempStateDir;

const { saveUiPrefs, resolveEffectiveUserConfig, createSelfScriptWatcher, isSupervisedDaemon } = await import(
  '../core/daemon.mjs'
);

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

test.after(() => {
  fs.rmSync(tempStateDir, { recursive: true, force: true });
});

test('saveUiPrefs normalizes and persists independent uiFontSize and chatFontSize', () => {
  const saved = saveUiPrefs({
    updatedAt: 1700000000000,
    uiFontSize: '12px',
    chatFontSize: '16px',
    cjkFontScale: '95'
  });

  assert.equal(saved.uiFontSize, '12');
  assert.equal(saved.chatFontSize, '16');

  const prefsFile = path.join(tempStateDir, 'ui-prefs.json');
  const persisted = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  assert.equal(persisted.uiFontSize, '12');
  assert.equal(persisted.chatFontSize, '16');
  assert.equal(persisted.cjkFontScale, '95');
});

test('saveUiPrefs rejects out-of-range font sizes while preserving previously valid values', () => {
  const first = saveUiPrefs({
    updatedAt: 1700000000100,
    uiFontSize: '13',
    chatFontSize: '15'
  });
  assert.equal(first.uiFontSize, '13');
  assert.equal(first.chatFontSize, '15');

  const second = saveUiPrefs({
    updatedAt: 1700000000200,
    uiFontSize: '99px',
    chatFontSize: '10'
  });
  assert.equal(second.uiFontSize, '13');
  assert.equal(second.chatFontSize, '15');

  const prefsFile = path.join(tempStateDir, 'ui-prefs.json');
  const persisted = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  assert.equal(persisted.uiFontSize, '13');
  assert.equal(persisted.chatFontSize, '15');
});

test('saveUiPrefs normalizes, persists, resets, and validates userBubbleColor', () => {
  const preset = saveUiPrefs({
    updatedAt: 1700000000300,
    userBubbleColor: 'sage'
  });
  assert.equal(preset.userBubbleColor, 'sage');

  const customHex = saveUiPrefs({
    updatedAt: 1700000000400,
    userBubbleColor: '#A1B2C3'
  });
  assert.equal(customHex.userBubbleColor, '#a1b2c3');

  const invalid = saveUiPrefs({
    updatedAt: 1700000000500,
    userBubbleColor: 'red;background:blue'
  });
  assert.equal(invalid.userBubbleColor, '#a1b2c3');

  const shortHex = saveUiPrefs({
    updatedAt: 1700000000600,
    userBubbleColor: '#123'
  });
  assert.equal(shortHex.userBubbleColor, '#a1b2c3');

  const omitted = saveUiPrefs({
    updatedAt: 1700000000700,
    chatFontSize: '14'
  });
  assert.equal(omitted.userBubbleColor, '#a1b2c3');

  const reset = saveUiPrefs({
    updatedAt: 1700000000800,
    userBubbleColor: 'default'
  });
  assert.equal(reset.userBubbleColor, 'default');

  const prefsFile = path.join(tempStateDir, 'ui-prefs.json');
  const persisted = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  assert.equal(persisted.userBubbleColor, 'default');
});

test('createSelfScriptWatcher detects valid script updates and ignores untouched or syntax-broken edits', () => {
  const scriptFile = path.join(tempStateDir, 'fake-daemon.mjs');
  fs.writeFileSync(scriptFile, 'export const version = 1;\n', 'utf8');

  const watcher = createSelfScriptWatcher({ scriptPath: scriptFile });
  assert.equal(watcher.checkChanged().changed, false);

  // Touch file without changing contents: mtime changes, content hash stays the same
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(scriptFile, future, future);
  const sameContent = watcher.checkChanged();
  assert.equal(sameContent.changed, false);
  assert.equal(sameContent.reason, 'same_content');

  // Write invalid JS syntax: must not trigger restart
  fs.writeFileSync(scriptFile, 'export const broken = (\n', 'utf8');
  const broken = watcher.checkChanged();
  assert.equal(broken.changed, false);
  assert.equal(broken.reason, 'syntax_invalid');

  // Write valid updated JS: should trigger restart
  fs.writeFileSync(scriptFile, 'export const version = 2;\n', 'utf8');
  const updated = watcher.checkChanged();
  assert.equal(updated.changed, true);
  assert.equal(updated.reason, 'content_changed');
});

test('isSupervisedDaemon recognizes macOS LaunchAgent and Linux systemd supervisors', () => {
  assert.equal(isSupervisedDaemon({}, 'darwin', 1), true);
  assert.equal(isSupervisedDaemon({ XPC_SERVICE_NAME: 'com.antigravity.anti-claude.daemon' }, 'darwin', 420), true);
  assert.equal(isSupervisedDaemon({ XPC_SERVICE_NAME: '0' }, 'darwin', 420), false);
  assert.equal(isSupervisedDaemon({ INVOCATION_ID: 'abc123' }, 'linux', 420), true);
  assert.equal(isSupervisedDaemon({}, 'linux', 420), false);
  assert.equal(isSupervisedDaemon({}, 'win32', 420), false);
});

test('resolveEffectiveUserConfig preserves saved UI prefs across unrelated config edits and sync-upgrade rewrites', () => {
  const baseDir = path.join(tempStateDir, 'base');
  const userDir = path.join(tempStateDir, 'user');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  const baseCfgFile = path.join(baseDir, 'config.json');
  const userCfgFile = path.join(userDir, 'config.json');

  const baseCfg = {
    contextLimit: 256000,
    cjkFontScale: '95',
    uiFontSize: '13',
    chatFontSize: '14',
    modules: { i18n: false, composerWaxSeal: false, customCss: true }
  };
  fs.writeFileSync(baseCfgFile, `${JSON.stringify(baseCfg, null, 2)}\n`, 'utf8');

  const saved = saveUiPrefs({
    uiFontSize: '15',
    chatFontSize: '16',
    cjkFontScale: '100',
    userBubbleColor: 'sage',
    modules: { i18n: true, composerWaxSeal: false }
  });
  const baseTs = new Date(saved.updatedAt - 5000);
  fs.utimesSync(baseCfgFile, baseTs, baseTs);

  // Case 1: User manually edits an unrelated field (`contextLimit`) after ui-prefs.json was saved
  const unrelatedEditCfg = { ...baseCfg, contextLimit: 512000 };
  fs.writeFileSync(userCfgFile, `${JSON.stringify(unrelatedEditCfg, null, 2)}\n`, 'utf8');
  const manualTs = new Date(saved.updatedAt + 5000);
  fs.utimesSync(userCfgFile, manualTs, manualTs);

  const r1 = resolveEffectiveUserConfig(userCfgFile, unrelatedEditCfg, { baseConfigFile: baseCfgFile });
  assert.equal(r1.contextLimit, 512000);
  assert.equal(r1.uiFontSize, '15');
  assert.equal(r1.chatFontSize, '16');
  assert.equal(r1.cjkFontScale, '100');
  assert.equal(r1.userBubbleColor, 'sage');
  assert.equal(r1.modules.i18n, true);

  // Case 2: User explicitly edits `uiFontSize` and `modules.composerWaxSeal` in user/config.json
  const explicitOverrideCfg = {
    ...baseCfg,
    uiFontSize: '14',
    modules: { ...baseCfg.modules, composerWaxSeal: true }
  };
  fs.writeFileSync(userCfgFile, `${JSON.stringify(explicitOverrideCfg, null, 2)}\n`, 'utf8');
  const manualTs2 = new Date(saved.updatedAt + 10000);
  fs.utimesSync(userCfgFile, manualTs2, manualTs2);

  const r2 = resolveEffectiveUserConfig(userCfgFile, explicitOverrideCfg, { baseConfigFile: baseCfgFile });
  assert.equal(r2.uiFontSize, '14', 'explicit scalar edit in user/config.json wins');
  assert.equal(r2.modules.composerWaxSeal, true, 'explicit module edit in user/config.json wins');
  assert.equal(r2.chatFontSize, '16', 'untouched scalar in ui-prefs.json is preserved');
  assert.equal(r2.cjkFontScale, '100', 'untouched scalar in ui-prefs.json is preserved');
  assert.equal(r2.userBubbleColor, 'sage', 'untouched bubble color in ui-prefs.json is preserved');
  assert.equal(r2.modules.i18n, true, 'untouched module in ui-prefs.json is preserved');

  // Case 3: sync-upgrade 3-way merge rewrites user/config.json and base/config.json at the same time
  const upgradeTs = new Date(saved.updatedAt + 20000);
  fs.utimesSync(userCfgFile, upgradeTs, upgradeTs);
  fs.utimesSync(baseCfgFile, upgradeTs, upgradeTs);

  const r3 = resolveEffectiveUserConfig(userCfgFile, explicitOverrideCfg, { baseConfigFile: baseCfgFile });
  assert.equal(r3.uiFontSize, '15', 'sync-upgrade rewrite does not let historical config override newer ui-prefs');
  assert.equal(r3.modules.composerWaxSeal, false);
  assert.equal(r3.modules.i18n, true);
});

test(
  'custom.js preserves local userBubbleColor when older daemon omits it, honors explicit default, and records acked updatedAt',
  { skip: skipDom },
  async () => {
    const customJsSrc = fs
      .readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8')
      .replace(
        /\}\)\(\);\s*$/,
        'window.__bubbleTest = { setUserBubbleColorOverride, getState: () => ({ currentUserBubbleColor, localModOverrides }) }; })();'
      );

    function mountWithPrefs({ localStored = null, cfgRoot = {}, rpcHandler = null } = {}) {
      const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'outside-only',
        url: 'http://127.0.0.1/c/test-bubble',
        pretendToBeVisual: true
      });
      const { window } = dom;
      window.requestAnimationFrame = () => 1;
      window.cancelAnimationFrame = () => {};
      if (localStored) {
        window.localStorage.setItem('ag_claude_ux_modules_v1', JSON.stringify(localStored));
      }
      const calls = [];
      window.__agProjectCall = async (action, payload) => {
        calls.push({ action, payload });
        return rpcHandler ? rpcHandler(action, payload) : { ok: true, updatedAt: Number(payload?.updatedAt || Date.now()) };
      };
      window.ctx = { config: cfgRoot, modules: {}, onCleanup: () => {} };
      window.eval(customJsSrc);
      return { window, calls, close: () => window.close() };
    }

    // Case 1: Older daemon omits userBubbleColor while advancing uiPrefsUpdatedAt > localStorage._ts
    const h1 = mountWithPrefs({
      localStored: { _ts: 1000, userBubbleColor: 'sage', i18n: true },
      cfgRoot: { uiPrefsUpdatedAt: 1005, cjkFontScale: '95', uiFontSize: '13', chatFontSize: '14' },
      rpcHandler: (_action, payload) => ({ ok: true, updatedAt: 1010, modules: payload.modules })
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h1.window.__bubbleTest.getState().currentUserBubbleColor, 'sage');
    assert.equal(h1.window.document.documentElement.getAttribute('data-ag-user-bubble-custom'), '1');
    const savedAfterOldDaemon = JSON.parse(h1.window.localStorage.getItem('ag_claude_ux_modules_v1'));
    assert.equal(savedAfterOldDaemon.userBubbleColor, 'sage');
    assert.equal(savedAfterOldDaemon._ts, 1010);
    assert.equal(savedAfterOldDaemon._scalarSyncTriedTs, 1010);
    assert.equal(h1.calls.filter((c) => c.action === 'saveUiPrefs').length, 1);
    h1.close();

    // Case 2: New daemon explicitly saved userBubbleColor: 'default' -> stale localStorage is cleared
    const h2 = mountWithPrefs({
      localStored: { _ts: 1000, userBubbleColor: 'sage' },
      cfgRoot: { uiPrefsUpdatedAt: 2000, userBubbleColor: 'default', cjkFontScale: '95', uiFontSize: '13', chatFontSize: '14' }
    });
    assert.equal(h2.window.__bubbleTest.getState().currentUserBubbleColor, 'default');
    assert.equal(h2.window.document.documentElement.getAttribute('data-ag-user-bubble-custom'), null);
    assert.equal(h2.window.localStorage.getItem('ag_claude_ux_modules_v1'), null);
    h2.close();

    // Case 3: Saving a new bubble color writes back daemon-returned updatedAt to localStorage._ts
    const h3 = mountWithPrefs({
      cfgRoot: { uiPrefsUpdatedAt: 1000, userBubbleColor: 'default' },
      rpcHandler: (_action, payload) => ({
        ok: true,
        updatedAt: Number(payload.updatedAt) + 25,
        userBubbleColor: payload.userBubbleColor
      })
    });
    h3.window.__bubbleTest.setUserBubbleColorOverride('sage');
    await new Promise((r) => setTimeout(r, 20));
    const saveCall = h3.calls.find((c) => c.action === 'saveUiPrefs');
    assert.ok(saveCall);
    const stored = JSON.parse(h3.window.localStorage.getItem('ag_claude_ux_modules_v1'));
    assert.equal(stored.userBubbleColor, 'sage');
    assert.equal(stored._ts, saveCall.payload.updatedAt + 25);
    assert.equal(stored._scalarSyncTriedTs, undefined);
    h3.close();
  }
);
