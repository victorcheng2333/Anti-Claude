/**
 * Unit tests for macOS hide-on-close behavior across core/daemon.mjs and core/runtime.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
const runtimeTemplate = fs.readFileSync(path.join(REPO, 'core', 'runtime.js'), 'utf8');

function mountRuntimeInJsdom(bootOverrides = {}, { withRpcBridge = true, sshRemote = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://127.0.0.1:41234/c/11111111-1111-4111-8111-111111111111',
    runScripts: 'dangerously'
  });
  const { window } = dom;
  const rpcCalls = [];
  window.electronNative = {
    getZoomLevel: () => 0,
    setZoomLevel: () => {},
    wcvBrowser: { setThemeColor: () => {} }
  };
  if (sshRemote) {
    window.sshRemote = { host: 'devbox' };
  }
  if (withRpcBridge) {
    window.__agProjectRpc = (raw) => {
      rpcCalls.push(JSON.parse(raw));
    };
  }
  const boot = Object.assign(
    {
      version: 'test',
      platform: 'darwin',
      enabled: true,
      config: {},
      modules: {
        i18n: false,
        metrics: false,
        zoomShortcuts: false,
        hideOnClose: true,
        customCss: false,
        customJs: false
      },
      rpcToken: 'tok_test',
      rpcSessionId: 'sess_test',
      hostWindowCount: 1
    },
    bootOverrides
  );
  const code = runtimeTemplate.replace('(__AG_BOOT_PAYLOAD__);', () => `(${JSON.stringify(boot)});`);
  window.eval(code);
  return { dom, window, rpcCalls };
}

function fireBeforeUnload(window) {
  const ev = new window.Event('beforeunload', { cancelable: true });
  let returnValueSet = undefined;
  Object.defineProperty(ev, 'returnValue', {
    configurable: true,
    get() {
      return returnValueSet;
    },
    set(v) {
      returnValueSet = v;
    }
  });
  window.dispatchEvent(ev);
  return { prevented: ev.defaultPrevented, returnValueSet };
}

test('resolveMacAntigravityPid parses live PID from SingletonLock and rejects dead or malformed links', () => {
  const alivePid = daemon.resolveMacAntigravityPid({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    readlinkSync: (p) => {
      assert.equal(p, '/tmp/Antigravity/SingletonLock');
      return 'M5-Mac.local-21815';
    },
    killProbe: (pid, sig) => {
      assert.equal(pid, 21815);
      assert.equal(sig, 0);
    }
  });
  assert.equal(alivePid, 21815);

  const deadPid = daemon.resolveMacAntigravityPid({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    readlinkSync: () => 'M5-Mac.local-99999',
    killProbe: () => {
      throw new Error('ESRCH');
    }
  });
  assert.equal(deadPid, 0);

  const badLink = daemon.resolveMacAntigravityPid({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    readlinkSync: () => 'invalid-lock-target',
    killProbe: () => {}
  });
  assert.equal(badLink, 0);
});

test('buildMacHideAppJxa embeds validated PID and safe bundle IDs', () => {
  const jxa = daemon.buildMacHideAppJxa(21815, ['com.google.antigravity', 'bad;inject()']);
  assert.match(jxa, /ObjC\.import\("AppKit"\)/);
  assert.match(jxa, /const targetPid = 21815;/);
  assert.match(jxa, /"com\.google\.antigravity"/);
  assert.doesNotMatch(jxa, /bad;inject/);
  assert.match(jxa, /app\.hide\(\)/);
});

test('hideMacAntigravityApp calls osascript on darwin, enforces throttle, and rejects non-darwin', async () => {
  daemon.resetMacHideThrottleForTest();
  const nonMac = await daemon.hideMacAntigravityApp({ platform: 'win32' });
  assert.equal(nonMac.ok, false);
  assert.equal(nonMac.error, 'unsupported_platform');

  let calls = 0;
  let now = 10000;
  const fakeExec = (bin, args, opts, cb) => {
    calls += 1;
    assert.equal(bin, 'osascript');
    assert.equal(args[0], '-l');
    assert.equal(args[1], 'JavaScript');
    cb(null, JSON.stringify({ ok: true, hidden: true, pid: 21815 }), '');
  };

  const first = await daemon.hideMacAntigravityApp({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    platform: 'darwin',
    execFileFn: fakeExec,
    readlinkSync: () => 'host-21815',
    killProbe: () => {},
    nowFn: () => now
  });
  assert.deepEqual(first, { ok: true, hidden: true, pid: 21815 });
  assert.equal(calls, 1);

  /* Immediate second call within 250ms is throttled without spawning osascript again */
  now += 50;
  const second = await daemon.hideMacAntigravityApp({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    platform: 'darwin',
    execFileFn: fakeExec,
    readlinkSync: () => 'host-21815',
    killProbe: () => {},
    nowFn: () => now
  });
  assert.equal(second.throttled, true);
  assert.equal(calls, 1);

  /* After cooldown, spawns again */
  now += 300;
  const third = await daemon.hideMacAntigravityApp({
    portFile: '/tmp/Antigravity/DevToolsActivePort',
    platform: 'darwin',
    execFileFn: fakeExec,
    readlinkSync: () => 'host-21815',
    killProbe: () => {},
    nowFn: () => now
  });
  assert.equal(third.ok, true);
  assert.equal(calls, 2);
});

function pressCmdW(window, { key = 'w', code = 'KeyW' } = {}) {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key, code, metaKey: true, bubbles: true }));
}

test('runtime hideOnClose intercepts last macOS window close, allows extra windows, reloads, SSH, and toggle off', () => {
  const { dom, window, rpcCalls } = mountRuntimeInJsdom();
  try {
    /* Last window + Cmd+W -> prevent close and call hideHostWindow RPC */
    pressCmdW(window);
    const r1 = fireBeforeUnload(window);
    assert.equal(r1.prevented, true);
    assert.equal(r1.returnValueSet, '');
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].action, 'hideHostWindow');

    /* Multiple windows -> allow closing extra window */
    window.__ag_set_host_window_count(2);
    pressCmdW(window);
    const rMulti = fireBeforeUnload(window);
    assert.equal(rMulti.prevented, false);
    assert.equal(rpcCalls.length, 1);

    /* Back to last window -> toggle off disables interception */
    window.__ag_set_host_window_count(1);
    window.__ag_set_hide_on_close(false);
    pressCmdW(window);
    const rOff = fireBeforeUnload(window);
    assert.equal(rOff.prevented, false);

    /* Toggle back on, then Cmd+R allows reload through beforeunload */
    window.__ag_set_hide_on_close(true);
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true }));
    const rReload = fireBeforeUnload(window);
    assert.equal(rReload.prevented, false);
  } finally {
    dom.window.close();
  }
});

test('runtime hideOnClose lets host-driven reloads through and reads Cmd+W by keyboard layout', () => {
  const { dom, window, rpcCalls } = mountRuntimeInJsdom();
  try {
    /* No Cmd+W just before: a host navigation (e.g. language server restart) must not be trapped */
    assert.equal(fireBeforeUnload(window).prevented, false);
    assert.equal(rpcCalls.length, 0);

    /* AZERTY Cmd+Z lives on the QWERTY W key: not a close */
    pressCmdW(window, { key: 'z', code: 'KeyW' });
    assert.equal(fireBeforeUnload(window).prevented, false);

    /* Cmd+Shift+W is not Cmd+W */
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'w', code: 'KeyW', metaKey: true, shiftKey: true }));
    assert.equal(fireBeforeUnload(window).prevented, false);

    /* Cyrillic layout falls back to the physical W key, like AppKit menu shortcuts */
    pressCmdW(window, { key: 'ц', code: 'KeyW' });
    assert.equal(fireBeforeUnload(window).prevented, true);

    /* One intent covers one unload only */
    assert.equal(fireBeforeUnload(window).prevented, false);
    assert.equal(rpcCalls.filter((c) => c.action === 'hideHostWindow').length, 1);
  } finally {
    dom.window.close();
  }
});

test('runtime hideOnClose never traps close on non-macOS, SSH remote windows, or when daemon RPC bridge is absent', () => {
  const winRun = mountRuntimeInJsdom({ platform: 'win32' });
  try {
    pressCmdW(winRun.window);
    assert.equal(fireBeforeUnload(winRun.window).prevented, false);
  } finally {
    winRun.dom.window.close();
  }

  const sshRun = mountRuntimeInJsdom({}, { sshRemote: true });
  try {
    pressCmdW(sshRun.window);
    assert.equal(fireBeforeUnload(sshRun.window).prevented, false);
  } finally {
    sshRun.dom.window.close();
  }

  const noRpcRun = mountRuntimeInJsdom({}, { withRpcBridge: false });
  try {
    pressCmdW(noRpcRun.window);
    assert.equal(fireBeforeUnload(noRpcRun.window).prevented, false);
  } finally {
    noRpcRun.dom.window.close();
  }
});

test('user/config.json enables hideOnClose by default', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'config.json'), 'utf8'));
  assert.equal(cfg.modules.hideOnClose, true);
});

test('ensureMacCloseHelperBuilt prefers matching prebuilt binary without swiftc, falls back to compile on source edit, and caches by hash', () => {
  const nonMac = daemon.ensureMacCloseHelperBuilt({ platform: 'linux' });
  assert.equal(nonMac.ok, false);
  assert.equal(nonMac.error, 'unsupported_platform');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-'));
  try {
    const srcFile = path.join(tmpRoot, 'helper.swift');
    const prebuiltBin = path.join(tmpRoot, 'prebuilt-helper');
    const prebuiltHashFile = path.join(tmpRoot, 'prebuilt-helper.sha256');
    const appDir = path.join(tmpRoot, 'AntiClaudeCloseHelper.app');

    const srcV1 = '// fake swift source v1\n';
    fs.writeFileSync(srcFile, srcV1, 'utf8');
    fs.writeFileSync(prebuiltBin, '#!/bin/sh\necho prebuilt\n', 'utf8');
    fs.writeFileSync(prebuiltHashFile, `${crypto.createHash('sha256').update(srcV1).digest('hex')}\n`, 'utf8');

    const invocations = [];
    const fakeExecSync = (bin, args) => {
      invocations.push([bin, args]);
      if (bin === 'swiftc') {
        const outIdx = args.indexOf('-o');
        fs.writeFileSync(args[outIdx + 1], '#!/bin/sh\necho compiled\n', 'utf8');
      }
    };

    /* First call uses prebuilt binary directly without calling swiftc */
    const first = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      prebuiltBin,
      prebuiltHashFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(first.ok, true);
    assert.equal(first.rebuilt, true);
    assert.equal(first.mode, 'prebuilt');
    assert.equal(fs.existsSync(first.binPath), true);
    assert.match(fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8'), /LSUIElement/);
    assert.equal(invocations.filter(([b]) => b === 'swiftc').length, 0);
    assert.equal(invocations.filter(([b]) => b === 'codesign').length, 1);

    /* Second call with identical source skips rebuild so macOS TCC permission stays intact */
    const second = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      prebuiltBin,
      prebuiltHashFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(second.ok, true);
    assert.equal(second.rebuilt, false);
    assert.equal(second.mode, 'cached');
    assert.equal(invocations.filter(([b]) => b === 'codesign').length, 1);

    /* Local source change triggers swiftc compile when Xcode CLT is present */
    fs.writeFileSync(srcFile, '// fake swift source v2\n', 'utf8');
    const third = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      prebuiltBin,
      prebuiltHashFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(third.ok, true);
    assert.equal(third.rebuilt, true);
    assert.equal(third.mode, 'compiled');
    assert.equal(invocations.filter(([b]) => b === 'swiftc').length, 1);
    /* Different executable bytes => the old Accessibility grant is void */
    assert.equal(third.signatureChanged, true);
    assert.equal(first.signatureChanged, false);
    /* Nothing is written into the sealed bundle after signing */
    assert.equal(fs.existsSync(path.join(appDir, 'Contents', 'Resources')), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'AntiClaudeCloseHelper.build.json')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureMacCloseHelperBuilt caches the prebuilt fallback and migrates legacy in-bundle stamps', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-fb-'));
  try {
    const srcFile = path.join(tmpRoot, 'helper.swift');
    const prebuiltBin = path.join(tmpRoot, 'prebuilt-helper');
    const prebuiltHashFile = path.join(tmpRoot, 'prebuilt-helper.sha256');
    const appDir = path.join(tmpRoot, 'AntiClaudeCloseHelper.app');
    fs.writeFileSync(prebuiltBin, 'prebuilt-bytes', 'utf8');
    fs.writeFileSync(prebuiltHashFile, `${crypto.createHash('sha256').update('// shipped\n').digest('hex')}\n`, 'utf8');
    fs.writeFileSync(srcFile, '// locally edited, no Xcode CLT\n', 'utf8');

    const calls = [];
    const noClt = (bin) => {
      calls.push(bin);
      if (bin === 'xcode-select' || bin === 'swiftc') throw new Error('no clt');
    };
    const opts = { platform: 'darwin', srcFile, prebuiltBin, prebuiltHashFile, appDir, execFileSyncFn: noClt };

    const first = daemon.ensureMacCloseHelperBuilt(opts);
    assert.equal(first.mode, 'prebuilt_fallback');
    assert.equal(first.rebuilt, true);
    const second = daemon.ensureMacCloseHelperBuilt(opts);
    assert.equal(second.mode, 'cached');
    assert.equal(second.rebuilt, false);
    assert.equal(calls.filter((b) => b === 'codesign').length, 1, 'fallback bundle must not be re-signed every sync');

    /* A legacy stamp inside Contents/Resources breaks the seal: rebuild once and drop it */
    fs.mkdirSync(path.join(appDir, 'Contents', 'Resources'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'Contents', 'Resources', 'source.sha256'), 'legacy\n', 'utf8');
    const migrated = daemon.ensureMacCloseHelperBuilt(opts);
    assert.equal(migrated.rebuilt, true);
    assert.equal(fs.existsSync(path.join(appDir, 'Contents', 'Resources')), false);
    assert.equal(migrated.signatureChanged, false, 'same executable bytes keep the grant');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('close helper status requires a live heartbeat from a process that really is the helper', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-st-'));
  try {
    const statusFile = path.join(tmpRoot, 'close-helper-status.json');
    const now = 1_800_000_000_000;
    const helperCmd = '/Users/me/.gemini/antigravity/anti-claude/bin/AntiClaudeCloseHelper.app/Contents/MacOS/AntiClaudeCloseHelper --parent-pid 42';
    const write = (extra) =>
      fs.writeFileSync(statusFile, JSON.stringify({ running: true, trusted: true, tapActive: true, pid: 777, parentPid: 42, updatedAt: now, ...extra }));
    const read = (commandReader, nowFn = () => now) =>
      daemon.readLiveMacCloseHelperStatus({ statusFile, nowFn, isAliveFn: () => true, commandReader });

    write();
    const healthy = read(() => helperCmd);
    assert.equal(healthy.running, true);
    assert.equal(healthy.tapActive, true);
    assert.equal(healthy.parentPid, 42);

    /* PID reused by an unrelated process: never reported active */
    const reused = read(() => '/Applications/Safari.app/Contents/MacOS/Safari');
    assert.equal(reused.running, false);
    assert.equal(reused.tapActive, false);

    /* Wedged / dead helper with a stale file */
    const stale = read(() => helperCmd, () => now + 60_000);
    assert.equal(stale.running, false);
    assert.equal(stale.reason, 'heartbeat_stale');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('stopMacCloseHelper only signals a verified helper and, on daemon exit, only its own', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-stop-'));
  try {
    const statusFile = path.join(tmpRoot, 'close-helper-status.json');
    fs.writeFileSync(statusFile, JSON.stringify({ running: false, pid: 777, parentPid: 42, updatedAt: 1 }));
    const helperCmd = '/x/AntiClaudeCloseHelper.app/Contents/MacOS/AntiClaudeCloseHelper --parent-pid 42';
    const kills = [];
    const base = { statusFile, isAliveFn: () => true, killFn: (pid, sig) => kills.push([pid, sig]) };

    assert.equal(daemon.stopMacCloseHelper({ ...base, commandReader: () => '/usr/bin/vim notes.txt' }), false);
    assert.equal(daemon.stopMacCloseHelper({ ...base, commandReader: () => helperCmd, ownedOnly: true, ownerPid: 99 }), false);
    assert.deepEqual(kills, []);

    assert.equal(daemon.stopMacCloseHelper({ ...base, commandReader: () => helperCmd, ownedOnly: true, ownerPid: 42 }), true);
    assert.equal(daemon.stopMacCloseHelper({ ...base, commandReader: () => helperCmd }), true);
    assert.deepEqual(kills, [[777, 'SIGTERM'], [777, 'SIGTERM']]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('installer stopMacCloseHelperProcess never kills a reused PID', async () => {
  const installer = await import(pathToFileURL(path.join(REPO, 'install.mjs')).href);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-inst-'));
  try {
    const statusFile = path.join(tmpRoot, 'close-helper-status.json');
    fs.writeFileSync(statusFile, JSON.stringify({ running: false, pid: 777 }));
    const kills = [];
    const killFn = (pid, sig) => {
      if (sig !== 0) kills.push(pid);
    };
    assert.equal(installer.stopMacCloseHelperProcess({ statusFile, killFn, commandReader: () => '/usr/sbin/cupsd' }), false);
    assert.deepEqual(kills, []);
    assert.equal(
      installer.stopMacCloseHelperProcess({
        statusFile,
        killFn,
        commandReader: () => '/h/AntiClaudeCloseHelper.app/Contents/MacOS/AntiClaudeCloseHelper'
      }),
      true
    );
    assert.deepEqual(kills, [777]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('repo prebuilt AntiClaudeCloseHelper binary matches core/mac-close-helper.swift SHA-256', () => {
  const srcPath = path.join(REPO, 'core', 'mac-close-helper.swift');
  const binPath = path.join(REPO, 'core', 'bin', 'AntiClaudeCloseHelper');
  const hashPath = path.join(REPO, 'core', 'bin', 'AntiClaudeCloseHelper.sha256');
  assert.equal(fs.existsSync(binPath), true, 'prebuilt binary must exist in core/bin/');
  assert.equal(fs.existsSync(hashPath), true, 'prebuilt sha256 stamp must exist in core/bin/');
  const actualSrcHash = crypto.createHash('sha256').update(fs.readFileSync(srcPath)).digest('hex');
  const recordedHash = fs.readFileSync(hashPath, 'utf8').trim();
  assert.equal(recordedHash, actualSrcHash, 'prebuilt helper hash must stay in sync with core/mac-close-helper.swift');
});

