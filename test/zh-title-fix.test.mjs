/**
 * Unit tests for Chinese conversation title detection, prompt extraction,
 * output sanitization, and transcript reading in core/daemon.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);

test('looksLikeEnglishTitle detects English titles and preserves Chinese/placeholders/paths/UUIDs', () => {
  assert.equal(daemon.looksLikeEnglishTitle('Comparing Cindy And Agy Harness'), true);
  assert.equal(daemon.looksLikeEnglishTitle('Anti-Claude Plugin Installation Guide'), true);
  assert.equal(daemon.looksLikeEnglishTitle('AI Model Identity Inquiry'), true);

  assert.equal(daemon.looksLikeEnglishTitle('Cindy Agy架构模式兼容评估'), false);
  assert.equal(daemon.looksLikeEnglishTitle('对比 Cindy 与 Agy Harness 架构'), false);
  assert.equal(daemon.looksLikeEnglishTitle('New conversation'), false);
  assert.equal(daemon.looksLikeEnglishTitle('Untitled Conversation'), false);
  assert.equal(daemon.looksLikeEnglishTitle('b968c4c5-a50c-4dbe-bf4d-e38a31b4af3b'), false);
  assert.equal(daemon.looksLikeEnglishTitle('https://github.com/victorcheng2333/Anti-Claude'), false);
  assert.equal(daemon.looksLikeEnglishTitle('/Users/chengfei/Documents'), false);
  assert.equal(daemon.looksLikeEnglishTitle('ab'), false);
  assert.equal(daemon.looksLikeEnglishTitle(''), false);
});

test('sanitizeGeneratedZhTitle cleans formatting, preserves technical words, and rejects invalid output', () => {
  assert.equal(
    daemon.sanitizeGeneratedZhTitle('  "对比 Cindy 与 Agy Harness 架构。"  '),
    '对比 Cindy 与 Agy Harness 架构'
  );
  assert.equal(
    daemon.sanitizeGeneratedZhTitle('标题：「Anti-Claude 插件安装指南」\n多余解释'),
    'Anti-Claude 插件安装指南'
  );
  assert.equal(
    daemon.sanitizeGeneratedZhTitle('```\n# 排查 MCP 工具连接失败问题！\n```'),
    '排查 MCP 工具连接失败问题'
  );

  assert.equal(daemon.sanitizeGeneratedZhTitle('Pure English Output'), null);
  assert.equal(daemon.sanitizeGeneratedZhTitle('请生成简体中文标题'), null);
  assert.equal(daemon.sanitizeGeneratedZhTitle(''), null);

  const longTitle = '这是一个非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的中文标题用于验证截断逻辑';
  const sanitized = daemon.sanitizeGeneratedZhTitle(longTitle);
  assert.ok(sanitized);
  assert.equal(Array.from(sanitized).length, 32);
});

test('extractFirstUserPromptText extracts USER_REQUEST and strips Antigravity metadata', () => {
  const wrapped =
    '<USER_REQUEST>\n参考 Anti-Claude 给我排查一下标题问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026\n</ADDITIONAL_METADATA>';
  assert.equal(daemon.extractFirstUserPromptText(wrapped), '参考 Anti-Claude 给我排查一下标题问题');

  const plainWithMeta = 'Review this PR please <ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
  assert.equal(daemon.extractFirstUserPromptText(plainWithMeta), 'Review this PR please');
});

test('readConversationFirstUserPrompt reads transcript.jsonl safely and checks Chinese presence', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-claude-zh-title-'));
  try {
    const convDir = path.join(tmpRoot, 'conversations');
    const cidZh = '11111111-1111-4111-8111-111111111111';
    const cidEn = '22222222-2222-4222-8222-222222222222';
    const zhLogDir = path.join(tmpRoot, 'brain', cidZh, '.system_generated', 'logs');
    const enLogDir = path.join(tmpRoot, 'brain', cidEn, '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(zhLogDir, { recursive: true });
    fs.mkdirSync(enLogDir, { recursive: true });

    fs.writeFileSync(
      path.join(zhLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\n帮我对比 Cindy 和 Agy Harness\n</USER_REQUEST>'
      })}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(enLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nCompare Cindy and Agy Harness\n</USER_REQUEST>'
      })}\n`,
      'utf8'
    );

    const zhRes = daemon.readConversationFirstUserPrompt(cidZh, convDir);
    assert.deepEqual(zhRes, { prompt: '帮我对比 Cindy 和 Agy Harness', hasChinese: true });

    const enRes = daemon.readConversationFirstUserPrompt(cidEn, convDir);
    assert.deepEqual(enRes, { prompt: 'Compare Cindy and Agy Harness', hasChinese: false });

    assert.equal(daemon.readConversationFirstUserPrompt('not-a-uuid', convDir), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildZhTitlePrompt includes English title and optional Chinese user message', () => {
  const p = daemon.buildZhTitlePrompt('Comparing Cindy And Agy Harness', '对比一下 Cindy 和 Agy');
  assert.match(p, /<english_title>Comparing Cindy And Agy Harness<\/english_title>/);
  assert.match(p, /<user_message>对比一下 Cindy 和 Agy<\/user_message>/);
  assert.match(p, /简体中文标题/);
});

test('zhTitleFix defaults on while daemon enforces serial rate-paced small batches', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'config.json'), 'utf8'));
  assert.equal(cfg.modules.claudeUxZhTitleFix, true, 'auto title-fix defaults to on in user/config.json');
  assert.equal(daemon.DEFAULT_TITLE_FIX_MODEL, 'gemini-4-hydrogen-low');
  assert.equal(daemon.MAX_TITLE_FIX_CONCURRENCY, 1, 'daemon runs agy title rewrites serially');
  assert.ok(daemon.TITLE_FIX_MIN_GAP_MS >= 2500, 'daemon enforces minimum cooldown between consecutive agy calls');
  assert.equal(daemon.TITLE_FIX_BATCH_DEFAULT_LIMIT, 15, 'batch scan defaults to small 15-item batch');
  assert.equal(daemon.TITLE_FIX_BATCH_MAX_LIMIT, 20, 'batch scan caps at 20 items per run');
});

test('parseAgyModelsOutput strips spinner and ANSI codes and extracts model IDs', () => {
  const raw =
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\r\x1b[32mgemini-4-neon-high\x1b[0m             Gemini 4 Neon (High)\n' +
    'gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)\n' +
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)\n' +
    'claude-opus-5-5-high           Claude Opus 5.5 (High)\n' +
    'gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)\n';
  assert.deepEqual(daemon.parseAgyModelsOutput(raw), [
    'gemini-4-neon-high',
    'gemini-4-hydrogen-low',
    'gemini-pro-orchestrator-neon',
    'claude-opus-5-5-high'
  ]);
});

test('pickLightweightTitleModel prioritizes lightweight low-effort models and excludes orchestrators/failed IDs', () => {
  const models = [
    'gemini-pro-orchestrator-neon',
    'claude-opus-5-5-low',
    'gemini-4-neon-high',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'claude-sonnet-5-5-low'
  ];
  assert.equal(daemon.pickLightweightTitleModel(models), 'gemini-4-hydrogen-low');
  assert.equal(daemon.pickLightweightTitleModel(models, ['gemini-4-hydrogen-low']), 'gemini-4-hydrogen-medium');
  assert.equal(
    daemon.pickLightweightTitleModel(models, ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium']),
    'gemini-4-carbon-low'
  );
  assert.equal(
    daemon.pickLightweightTitleModel(['gemini-pro-orchestrator-neon', 'claude-opus-5-5-high', 'claude-sonnet-5-5-low']),
    'claude-sonnet-5-5-low'
  );
  assert.equal(daemon.pickLightweightTitleModel([], ['gemini-4-hydrogen-low']), null);
});

test('isInvalidAgyModelError and extractAgyErrorSummary identify model selection errors cleanly', () => {
  const stderr =
    'error: invalid model selection (--model "gemini-3.8-flash-low" --effort ""): model gemini-3.8-flash-low is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Hydrogen (Low)\n';
  const stdout = JSON.stringify({
    status: 'ERROR',
    response: '',
    error: 'invalid model selection (--model "gemini-3.8-flash-low"): model gemini-3.8-flash-low is not recognized as a known model\nAvailable models:'
  });
  assert.equal(daemon.isInvalidAgyModelError(stderr), true);
  assert.equal(daemon.isInvalidAgyModelError('network timeout'), false);
  assert.match(daemon.extractAgyErrorSummary(stdout, stderr, null), /^invalid model selection/);
  assert.equal(daemon.extractAgyErrorSummary('', '\x1b[31mboom line 1\x1b[0m\nline 2', null), 'boom line 1');
});

test('generateZhTitleWithAgy falls back to discovered lightweight model when preferred model is invalid', async () => {
  const seenModels = [];
  const execFileFn = (_bin, args, _opts, cb) => {
    const idx = args.indexOf('--model');
    const selected = idx >= 0 ? args[idx + 1] : '';
    seenModels.push(selected);
    if (selected === 'gemini-3.8-flash-low') {
      const err = new Error('exit 1');
      cb(
        err,
        JSON.stringify({ status: 'ERROR', error: 'invalid model selection: model gemini-3.8-flash-low is not recognized as a known model' }),
        'error: invalid model selection'
      );
      return;
    }
    cb(null, JSON.stringify({ status: 'SUCCESS', response: '修复中文标题问题' }), '');
  };
  const listModelsFn = async () => ['gemini-4-neon-high', 'gemini-4-hydrogen-low', 'claude-opus-5-5-low'];

  const res = await daemon.generateZhTitleWithAgy({
    englishTitle: 'Fix Chinese Title Error',
    firstUserPrompt: '标题中文好像有点问题',
    agyBin: '/fake/agy',
    model: 'gemini-3.8-flash-low',
    execFileFn,
    listModelsFn
  });

  assert.equal(res.ok, true);
  assert.equal(res.title, '修复中文标题问题');
  assert.equal(res.model, 'gemini-4-hydrogen-low');
  assert.deepEqual(seenModels, ['gemini-3.8-flash-low', 'gemini-4-hydrogen-low']);
});

test('generateZhTitleWithAgy falls back to agy default model when model list is empty', async () => {
  const seenModels = [];
  const execFileFn = (_bin, args, _opts, cb) => {
    const idx = args.indexOf('--model');
    const selected = idx >= 0 ? args[idx + 1] : '';
    seenModels.push(selected);
    if (selected) {
      const err = new Error('exit 1');
      cb(err, '', 'error: invalid model selection: not recognized as a known model');
      return;
    }
    cb(null, JSON.stringify({ status: 'SUCCESS', response: '排查标题纠偏失败' }), '');
  };

  const res = await daemon.generateZhTitleWithAgy({
    englishTitle: 'Fix Chinese Title Error',
    firstUserPrompt: '标题中文好像有点问题',
    agyBin: '/fake/agy',
    model: 'retired-model-low',
    execFileFn,
    listModelsFn: async () => []
  });

  assert.equal(res.ok, true);
  assert.equal(res.title, '排查标题纠偏失败');
  assert.equal(res.model, '');
  assert.deepEqual(seenModels, ['retired-model-low', '']);
});

test('generateZhTitleWithAgy returns failure and detail directly on non-model errors', async () => {
  let listCalled = false;
  const execFileFn = (_bin, _args, _opts, cb) => {
    const err = new Error('exit 1');
    cb(err, '', 'authentication required: please sign in');
  };

  const res = await daemon.generateZhTitleWithAgy({
    englishTitle: 'Fix Chinese Title Error',
    firstUserPrompt: '标题中文好像有点问题',
    agyBin: '/fake/agy',
    model: 'gemini-4-hydrogen-low',
    execFileFn,
    listModelsFn: async () => {
      listCalled = true;
      return ['gemini-4-carbon-low'];
    }
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'agy_exec_failed');
  assert.match(res.detail, /authentication required/);
  assert.equal(listCalled, false);
});

test('resolveAgyProxy follows env, config, Antigravity, system proxy, Clash config, then port probe', async () => {
  const fail = () => {
    throw new Error('should not be called');
  };
  const none = { antigravityProxyFn: () => '', systemProxyFn: () => '', clashPortsFn: () => [] };

  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: { https_proxy: 'http://127.0.0.1:7897' },
      configProxy: 'http://10.0.0.1:8080',
      antigravityProxyFn: fail,
      systemProxyFn: fail,
      clashPortsFn: fail,
      probeFn: fail
    }),
    { url: '', source: 'env' }
  );

  assert.deepEqual(
    await daemon.resolveAgyProxy({ env: {}, configProxy: '127.0.0.1:7890', antigravityProxyFn: fail, probeFn: fail }),
    { url: 'http://127.0.0.1:7890', source: 'config' }
  );
  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: { ANTI_CLAUDE_AGY_PROXY: 'socks5://127.0.0.1:7891' },
      configProxy: 'http://10.0.0.1:8080',
      antigravityProxyFn: fail,
      probeFn: fail
    }),
    { url: 'socks5://127.0.0.1:7891', source: 'config' }
  );
  assert.deepEqual(
    await daemon.resolveAgyProxy({ env: {}, configProxy: 'off', antigravityProxyFn: fail, probeFn: fail }),
    { url: '', source: 'disabled' }
  );

  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: {},
      configProxy: '',
      antigravityProxyFn: () => 'http://127.0.0.1:7999',
      systemProxyFn: fail,
      clashPortsFn: fail,
      probeFn: fail
    }),
    { url: 'http://127.0.0.1:7999', source: 'antigravity' }
  );

  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: {},
      configProxy: '',
      antigravityProxyFn: () => '',
      systemProxyFn: () => 'http://127.0.0.1:6152',
      clashPortsFn: fail,
      probeFn: fail
    }),
    { url: 'http://127.0.0.1:6152', source: 'system' }
  );

  const probed = [];
  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: {},
      configProxy: '',
      ...none,
      clashPortsFn: () => [7999, 7998],
      probeFn: async (port) => {
        probed.push(port);
        return port === 7998;
      }
    }),
    { url: 'http://127.0.0.1:7998', source: 'clash-config' }
  );
  assert.deepEqual(probed, [7999, 7998]);

  const probed2 = [];
  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: {},
      configProxy: '',
      ...none,
      clashPortsFn: () => [7897],
      probeFn: async (port) => {
        probed2.push(port);
        return port === 7890;
      }
    }),
    { url: 'http://127.0.0.1:7890', source: 'probe' }
  );
  assert.deepEqual(probed2, [7897, 7890], 'clash ports are not probed twice');

  assert.deepEqual(
    await daemon.resolveAgyProxy({ env: {}, configProxy: '', ...none, probeFn: async () => false }),
    { url: '', source: 'none' }
  );

  assert.deepEqual(
    await daemon.resolveAgyProxy({
      env: {},
      configProxy: '',
      antigravityProxyFn: () => {
        throw new Error('ps failed');
      },
      systemProxyFn: () => '',
      clashPortsFn: () => [],
      probeFn: async () => false
    }),
    { url: '', source: 'none' },
    'a throwing source falls through instead of aborting'
  );
});

test('parseChromiumProxyServer handles plain, scheme and per-scheme rule formats', () => {
  assert.equal(daemon.parseChromiumProxyServer('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(daemon.parseChromiumProxyServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(daemon.parseChromiumProxyServer('"socks5://127.0.0.1:7898"'), 'socks5://127.0.0.1:7898');
  assert.equal(daemon.parseChromiumProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443'), 'http://127.0.0.1:8443');
  assert.equal(daemon.parseChromiumProxyServer('socks=127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(daemon.parseChromiumProxyServer('direct://'), '');
  assert.equal(daemon.parseChromiumProxyServer(''), '');
});

test('extractProxyFromProcessInfo prefers --proxy-server and falls back to process env', () => {
  const cmd =
    '/Applications/Antigravity.app/Contents/MacOS/Antigravity --proxy-server=http://127.0.0.1:7897 --remote-debugging-port=0';
  assert.equal(daemon.extractProxyFromProcessInfo(cmd), 'http://127.0.0.1:7897');
  assert.equal(
    daemon.extractProxyFromProcessInfo('/opt/Antigravity --proxy-server 127.0.0.1:7999 --foo'),
    'http://127.0.0.1:7999'
  );

  const psEww = '/Applications/Antigravity.app/Contents/MacOS/Antigravity --remote-debugging-port=0 PATH=/usr/bin https_proxy=http://127.0.0.1:7890 HOME=/Users/x';
  assert.equal(daemon.extractProxyFromProcessInfo(psEww), 'http://127.0.0.1:7890');

  const linuxEnviron = 'PATH=/usr/bin\0HTTPS_PROXY=http://10.0.0.2:3128\0HOME=/home/x';
  assert.equal(daemon.extractProxyFromProcessInfo('/opt/Antigravity/antigravity', linuxEnviron), 'http://10.0.0.2:3128');

  assert.equal(daemon.extractProxyFromProcessInfo('/opt/Antigravity --remote-debugging-port=0', 'PATH=/usr/bin'), '');
});

test('readAntigravityProcessProxy reads the live Antigravity process via its SingletonLock pid', () => {
  const seen = [];
  const url = daemon.readAntigravityProcessProxy({
    portFiles: ['/missing/DevToolsActivePort', '/app/DevToolsActivePort'],
    pidResolver: (pf) => (pf.startsWith('/app') ? 4242 : 0),
    commandReader: (pid) => {
      seen.push(pid);
      return '/Applications/Antigravity.app/Contents/MacOS/Antigravity --proxy-server=http://127.0.0.1:7897';
    },
    envReader: () => ''
  });
  assert.equal(url, 'http://127.0.0.1:7897');
  assert.deepEqual(seen, [4242]);

  assert.equal(
    daemon.readAntigravityProcessProxy({ portFiles: ['/app/DevToolsActivePort'], pidResolver: () => 0 }),
    ''
  );
});

test('parseScutilProxyOutput returns enabled macOS system proxy only', () => {
  const off = '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n}';
  assert.equal(daemon.parseScutilProxyOutput(off), '');
  const on =
    '<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : 127.0.0.1\n}';
  assert.equal(daemon.parseScutilProxyOutput(on), 'http://127.0.0.1:7897');
  const socksOnly = '<dictionary> {\n  SOCKSEnable : 1\n  SOCKSPort : 7898\n  SOCKSProxy : 127.0.0.1\n}';
  assert.equal(daemon.parseScutilProxyOutput(socksOnly), 'socks5://127.0.0.1:7898');
  assert.equal(daemon.readSystemProxy({ platform: 'linux' }), '');
});

test('parseClashConfigPorts and readClashConfigPorts read the real top-level ports', () => {
  const yaml = 'mixed-port: 7897\nsocks-port: 7898\nport: 7899\ndns:\n  port: 1053\n';
  assert.deepEqual(daemon.parseClashConfigPorts(yaml), [7897, 7899]);
  assert.deepEqual(daemon.parseClashConfigPorts("port: '7890'\n"), [7890]);
  assert.deepEqual(daemon.parseClashConfigPorts('dns:\n  port: 53\n'), []);

  const files = { '/a/config.yaml': 'mixed-port: 7999\n', '/b/config.yaml': 'mixed-port: 7999\nport: 8000\n' };
  const ports = daemon.readClashConfigPorts({
    candidates: ['/missing.yaml', '/a/config.yaml', '/b/config.yaml'],
    readFile: (p) => {
      if (!(p in files)) throw new Error('ENOENT');
      return files[p];
    }
  });
  assert.deepEqual(ports, [7999, 8000]);

  const mac = daemon.clashConfigCandidates('/Users/x', 'darwin', {});
  assert.ok(mac.includes('/Users/x/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/config.yaml'));
});

test('isRegionBlockedError recognizes the location restriction error', () => {
  assert.equal(
    daemon.isRegionBlockedError('FAILED_PRECONDITION (code 400): User location is not supported for the API use.'),
    true
  );
  assert.equal(daemon.isRegionBlockedError('authentication required'), false);
  assert.equal(daemon.isRegionBlockedError(''), false);
});

test('buildAgyChildEnv injects proxy variables only when a proxy url is resolved', () => {
  const withProxy = daemon.buildAgyChildEnv({ PATH: '/usr/bin' }, 'http://127.0.0.1:7897');
  for (const key of daemon.AGY_PROXY_ENV_KEYS) {
    assert.equal(withProxy[key], 'http://127.0.0.1:7897');
  }
  assert.equal(withProxy.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(withProxy.PATH, '/usr/bin');
  assert.equal(withProxy.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  const keepNoProxy = daemon.buildAgyChildEnv({ no_proxy: 'corp.local' }, 'http://127.0.0.1:7897');
  assert.equal(keepNoProxy.no_proxy, 'corp.local');
  assert.equal(keepNoProxy.NO_PROXY, undefined);

  const direct = daemon.buildAgyChildEnv({ PATH: '/usr/bin' }, '');
  assert.equal(direct.HTTPS_PROXY, undefined);
  assert.equal(direct.NO_COLOR, '1');
});

test('probeLocalProxyPort detects a listening port and rejects a closed one', async () => {
  const net = await import('node:net');
  const server = net.createServer((s) => s.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    assert.equal(await daemon.probeLocalProxyPort(port), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await daemon.probeLocalProxyPort(port), false);
});

test('generateZhTitleWithAgy passes the resolved proxy env to agy', async () => {
  let seenEnv = null;
  const execFileFn = (_bin, _args, opts, cb) => {
    seenEnv = opts.env;
    cb(null, JSON.stringify({ status: 'SUCCESS', response: '排查插件中文标题问题' }), '');
  };
  const childEnv = daemon.buildAgyChildEnv({}, 'http://127.0.0.1:7897');
  const res = await daemon.generateZhTitleWithAgy({
    englishTitle: 'Plugin Chinese Title Issue',
    firstUserPrompt: '插件的中文标题问题',
    agyBin: '/fake/agy',
    model: 'gemini-4-hydrogen-low',
    execFileFn,
    childEnv
  });
  assert.equal(res.ok, true);
  assert.equal(seenEnv.HTTPS_PROXY, 'http://127.0.0.1:7897');
});
