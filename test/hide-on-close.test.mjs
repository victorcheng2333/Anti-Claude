/**
 * Unit tests for macOS hide-on-close behavior across core/daemon.mjs and core/runtime.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('runtime hideOnClose intercepts last macOS window close, allows extra windows, reloads, SSH, and toggle off', () => {
  const { dom, window, rpcCalls } = mountRuntimeInJsdom();
  try {
    /* Last window -> prevent close and call hideHostWindow RPC */
    const r1 = fireBeforeUnload(window);
    assert.equal(r1.prevented, true);
    assert.equal(r1.returnValueSet, '');
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].action, 'hideHostWindow');

    /* Multiple windows -> allow closing extra window */
    window.__ag_set_host_window_count(2);
    const rMulti = fireBeforeUnload(window);
    assert.equal(rMulti.prevented, false);
    assert.equal(rpcCalls.length, 1);

    /* Back to last window -> toggle off disables interception */
    window.__ag_set_host_window_count(1);
    window.__ag_set_hide_on_close(false);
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

test('runtime hideOnClose never traps close on non-macOS, SSH remote windows, or when daemon RPC bridge is absent', () => {
  const winRun = mountRuntimeInJsdom({ platform: 'win32' });
  try {
    assert.equal(fireBeforeUnload(winRun.window).prevented, false);
  } finally {
    winRun.dom.window.close();
  }

  const sshRun = mountRuntimeInJsdom({}, { sshRemote: true });
  try {
    assert.equal(fireBeforeUnload(sshRun.window).prevented, false);
  } finally {
    sshRun.dom.window.close();
  }

  const noRpcRun = mountRuntimeInJsdom({}, { withRpcBridge: false });
  try {
    assert.equal(fireBeforeUnload(noRpcRun.window).prevented, false);
  } finally {
    noRpcRun.dom.window.close();
  }
});

test('user/config.json enables hideOnClose by default', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'config.json'), 'utf8'));
  assert.equal(cfg.modules.hideOnClose, true);
});

test('ensureMacCloseHelperBuilt builds .app bundle once, skips rebuild when hash matches, and rejects non-darwin', () => {
  const nonMac = daemon.ensureMacCloseHelperBuilt({ platform: 'linux' });
  assert.equal(nonMac.ok, false);
  assert.equal(nonMac.error, 'unsupported_platform');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-close-helper-'));
  try {
    const srcFile = path.join(tmpRoot, 'helper.swift');
    const appDir = path.join(tmpRoot, 'AntiClaudeCloseHelper.app');
    fs.writeFileSync(srcFile, '// fake swift source v1\n', 'utf8');

    const invocations = [];
    const fakeExecSync = (bin, args) => {
      invocations.push([bin, args]);
      if (bin === 'swiftc') {
        const outIdx = args.indexOf('-o');
        fs.writeFileSync(args[outIdx + 1], '#!/bin/sh\n', 'utf8');
      }
    };

    const first = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(first.ok, true);
    assert.equal(first.rebuilt, true);
    assert.equal(fs.existsSync(first.binPath), true);
    assert.match(fs.readFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'utf8'), /LSUIElement/);
    assert.equal(invocations.filter(([b]) => b === 'swiftc').length, 1);
    assert.equal(invocations.filter(([b]) => b === 'codesign').length, 1);

    /* Second call with identical source skips rebuild so macOS TCC permission stays intact */
    const second = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(second.ok, true);
    assert.equal(second.rebuilt, false);
    assert.equal(invocations.filter(([b]) => b === 'swiftc').length, 1);

    /* Source change triggers clean rebuild */
    fs.writeFileSync(srcFile, '// fake swift source v2\n', 'utf8');
    const third = daemon.ensureMacCloseHelperBuilt({
      platform: 'darwin',
      srcFile,
      appDir,
      execFileSyncFn: fakeExecSync
    });
    assert.equal(third.ok, true);
    assert.equal(third.rebuilt, true);
    assert.equal(invocations.filter(([b]) => b === 'swiftc').length, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

