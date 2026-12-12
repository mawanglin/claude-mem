import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ANTIGRAVITY_NO_RESPONSE_CODE,
  AntigravityCliClient,
  CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV,
  antigravityTokenFilePath,
  hasAntigravityLogin,
  readAntigravityAccountEmail,
} from '../../src/services/worker/AntigravityCliClient.js';
import { classifyAntigravityError } from '../../src/services/worker/AntigravityProvider.js';
import {
  ANTIGRAVITY_ACCOUNT_HEADER,
  inOwnAccountSession,
  noteSessionAntigravityAccount,
  ownAccountHostOf,
  ownAccountProviderFor,
  ownAntigravityAccountHeaderValue,
  resetSessionCodexHomesForTesting,
  runWithSessionAntigravityAccount,
  sessionAntigravityAccountFor,
  setHookHostPlatform,
} from '../../src/shared/session-account.js';
import {
  getQuotaCooldown,
  isQuotaCooldownActive,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
} from '../../src/shared/quota-cooldown.js';
import {
  getSelectedProvider,
  quotaFallbackTarget,
  selectProviderForGenerator,
} from '../../src/services/worker/provider-dispatch.js';
import { observerHealthWarning } from '../../src/services/context/ContextBuilder.js';
import {
  clearObserverQuotaCooldown,
  recordObserverFailure,
  recordObserverQuotaCooldown,
  recordObserverSuccess,
} from '../../src/shared/observer-health.js';
import { hookCommand } from '../../src/cli/hook-command.js';

describe('Antigravity native observer provider (fork: Cob)', () => {
  let savedOwnAccountOnly: string | undefined;
  let savedSubprocessEnv: string | undefined;
  let tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    savedOwnAccountOnly = process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY;
    savedSubprocessEnv = process.env[CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV];
    process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'true';
    delete process.env[CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV];
    resetSessionCodexHomesForTesting();
    resetQuotaCooldownsForTesting();
    clearObserverQuotaCooldown();
    recordObserverSuccess();
  });

  afterEach(() => {
    if (savedOwnAccountOnly === undefined) delete process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY;
    else process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = savedOwnAccountOnly;
    if (savedSubprocessEnv === undefined) delete process.env[CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV];
    else process.env[CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV] = savedSubprocessEnv;
    resetSessionCodexHomesForTesting();
    resetQuotaCooldownsForTesting();
    clearObserverQuotaCooldown();
    recordObserverSuccess();
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    tempDirs = [];
  });

  describe('token metadata & login detection', () => {
    it('reads id_token_email and detects login without exposing tokens', () => {
      const fakeHome = makeTempDir('agy-home-');
      const tokenPath = antigravityTokenFilePath(fakeHome);
      mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'secret-access', refresh_token: 'secret-refresh' },
        id_token_email: 'alice@example.com',
      }));

      expect(hasAntigravityLogin(fakeHome, 'linux')).toBe(true);
      expect(readAntigravityAccountEmail(fakeHome)).toBe('alice@example.com');
    });

    it('falls back to decoding email from id_token JWT payload', () => {
      const fakeHome = makeTempDir('agy-jwt-');
      const tokenPath = antigravityTokenFilePath(fakeHome);
      mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      const payload = Buffer.from(JSON.stringify({ email: 'bob@example.com' })).toString('base64url');
      writeFileSync(tokenPath, JSON.stringify({
        token: { refresh_token: 'secret-refresh' },
        id_token: `hdr.${payload}.sig`,
      }));

      expect(hasAntigravityLogin(fakeHome, 'linux')).toBe(true);
      expect(readAntigravityAccountEmail(fakeHome)).toBe('bob@example.com');
    });

    it('reports not logged in on linux when token file is missing or empty', () => {
      const fakeHome = makeTempDir('agy-empty-');
      expect(hasAntigravityLogin(fakeHome, 'linux')).toBe(false);
      expect(hasAntigravityLogin(fakeHome, 'darwin')).toBe(true);
    });
  });

  describe('error classification', () => {
    it('classifies auth, quota, rate limit, setup, context overflow, and output failures', () => {
      expect(classifyAntigravityError(new Error('You are not logged into Antigravity. Bearer secret123')).kind).toBe('auth_invalid');
      expect(classifyAntigravityError(new Error('Bearer secret123 unauthorized')).message).not.toContain('secret123');
      expect(classifyAntigravityError(new Error('Weekly limit quota exceeded')).kind).toBe('quota_exhausted');
      expect(classifyAntigravityError(new Error('HTTP 429 rate limit exceeded')).kind).toBe('rate_limit');
      expect(classifyAntigravityError(new Error('context window exceeded')).kind).toBe('context_overflow');
      expect(classifyAntigravityError(new Error('invalid model selection')).kind).toBe('setup_required');
      const enoent = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
      expect(classifyAntigravityError(enoent).kind).toBe('setup_required');
      const empty = Object.assign(new Error('no response'), { code: ANTIGRAVITY_NO_RESPONSE_CODE });
      const classifiedEmpty = classifyAntigravityError(empty);
      expect(classifiedEmpty.kind).toBe('unrecoverable');
      expect(classifiedEmpty.paidSendOutcome).toBe('output_failure');
    });
  });

  describe('own-account dispatch, cooldown isolation, and banner isolation', () => {
    it('routes antigravity-cli sessions exclusively to antigravity with no fallback', () => {
      expect(ownAccountHostOf('antigravity-cli')).toBe('antigravity');
      expect(ownAccountProviderFor('antigravity-cli')).toBe('antigravity');
      expect(getSelectedProvider('antigravity-cli')).toBe('antigravity');
      expect(selectProviderForGenerator('antigravity-cli').provider).toBe('antigravity');

      noteSessionAntigravityAccount('sess-agy-1', 'alice@example.com');
      expect(sessionAntigravityAccountFor('sess-agy-1')).toBe('alice@example.com');

      runWithSessionAntigravityAccount('alice@example.com', () => {
        expect(inOwnAccountSession()).toBe(true);
        expect(quotaFallbackTarget('antigravity')).toBeNull();
      });
    });

    it('sends the antigravity account header only from antigravity-cli hooks', () => {
      setHookHostPlatform('claude-code');
      expect(ownAntigravityAccountHeaderValue()).toBeUndefined();
      setHookHostPlatform('codex');
      expect(ownAntigravityAccountHeaderValue()).toBeUndefined();
      setHookHostPlatform('antigravity-cli');
      expect(typeof ownAntigravityAccountHeaderValue()).toBe('string');
      expect(ANTIGRAVITY_ACCOUNT_HEADER).toBe('x-claude-mem-antigravity-account');
    });

    it('keeps Antigravity quota cooldowns isolated per account', () => {
      const now = Date.now();
      runWithSessionAntigravityAccount('alice@example.com', () => {
        recordQuotaExhausted('antigravity', 'Alice quota exhausted', 'seven_day', now);
        expect(isQuotaCooldownActive('antigravity', now + 1000)).toBe(true);
        expect(getQuotaCooldown('antigravity')?.profile).toBe('alice@example.com');
      });

      runWithSessionAntigravityAccount('bob@example.com', () => {
        expect(isQuotaCooldownActive('antigravity', now + 1000)).toBe(false);
        expect(getQuotaCooldown('antigravity')).toBeNull();
      });
    });

    it('hides Claude quota/outage banners from Antigravity sessions', () => {
      const now = Date.now();
      recordObserverQuotaCooldown({
        active: true,
        provider: 'claude',
        profile: '.claude-work#09506441',
        armedAt: now,
        until: now + 30 * 60_000,
        window: 'seven_day',
        message: 'Memory capture paused: weekly Claude usage is 97.0%',
      });
      recordObserverFailure('claude', {
        message: 'Claude login ended',
        kind: 'auth_invalid',
      });

      expect(observerHealthWarning(false, 'antigravity-cli')).toBe('');
      expect(observerHealthWarning(false, 'codex')).toBe('');
    });
  });

  describe('AntigravityCliClient stream-json transport & hook recursion guard', () => {
    it('streams prompt over stdin, passes recursion-guard env flags, and parses result + usage', async () => {
      const dir = makeTempDir('agy-fake-cli-');
      const fakeBin = join(dir, 'fake-agy.sh');
      writeFileSync(fakeBin, [
        '#!/usr/bin/env bash',
        'read -r line',
        'printf \'{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-hydrogen-low"}}\\n\'',
        'if [ "$CLAUDE_MEM_OBSERVER_SUBPROCESS" != "1" ] || [ "$CLAUDE_MEM_DISABLE_TOOL_HOOKS" != "1" ] || [ "$CLAUDE_MEM_DISABLE_SUMMARY" != "1" ]; then',
        '  printf \'{"event":"result","result":{"status":"ERROR","error":"missing recursion guard env"}}\\n\'',
        '  exit 1',
        'fi',
        'printf \'{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"<observations></observations>","usage":{"input_tokens":120,"output_tokens":15,"cache_read_tokens":10,"total_tokens":135}}}\\n\'',
      ].join('\n'));
      chmodSync(fakeBin, 0o755);

      const client = new AntigravityCliClient();
      let recordedUsage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | undefined;
      const result = await client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'Observe this turn',
        timeoutMs: 10_000,
        onUsage: sample => { recordedUsage = sample; },
      });

      expect(result.content).toBe('<observations></observations>');
      expect(result.inputTokens).toBe(120);
      expect(result.outputTokens).toBe(15);
      expect(result.cachedInputTokens).toBe(10);
      expect(result.servedModel).toBe('gemini-4-hydrogen-low');
      expect(recordedUsage).toEqual({ inputTokens: 120, outputTokens: 15, cachedInputTokens: 10 });
      await client.close();
    });

    it('surfaces stream-json ERROR results cleanly', async () => {
      const dir = makeTempDir('agy-fake-err-');
      const fakeBin = join(dir, 'fake-agy-err.sh');
      writeFileSync(fakeBin, [
        '#!/usr/bin/env bash',
        'read -r line',
        'printf \'{"event":"result","result":{"status":"ERROR","error":"You are not logged into Antigravity."}}\\n\'',
        'exit 1',
      ].join('\n'));
      chmodSync(fakeBin, 0o755);

      const client = new AntigravityCliClient();
      await expect(client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'hello',
        timeoutMs: 10_000,
      })).rejects.toThrow(/not logged into Antigravity/);
      await client.close();
    });

    it('cleans up temporary observer conversations after success, error, and timeout turns', async () => {
      const dir = makeTempDir('agy-fake-clean-');
      const cleanLog = join(dir, 'clean.log');
      const fakeBin = join(dir, 'fake-agy-clean.sh');
      writeFileSync(fakeBin, [
        '#!/usr/bin/env bash',
        'if [ "$1" = "conversations" ] && [ "$2" = "clean" ]; then',
        `  printf '%s|env=%s\\n' "$*" "$CLAUDE_MEM_OBSERVER_SUBPROCESS" >> '${cleanLog}'`,
        '  exit 0',
        'fi',
        'read -r line',
        'case "$line" in',
        '  *MODE_OK*)',
        '    printf \'{"event":"init","conversation_id":"conv-ok-1","init":{"model":"gemini-4-hydrogen-low"}}\\n\'',
        '    printf \'{"event":"result","result":{"conversation_id":"conv-ok-1","status":"SUCCESS","response":"<observations></observations>"}}\\n\'',
        '    ;;',
        '  *MODE_ERR*)',
        '    printf \'{"event":"init","conversation_id":"conv-err-2","init":{"model":"gemini-4-hydrogen-low"}}\\n\'',
        '    printf \'{"event":"result","result":{"status":"ERROR","error":"boom"}}\\n\'',
        '    exit 1',
        '    ;;',
        '  *MODE_TIMEOUT*)',
        '    printf \'{"event":"init","conversation_id":"conv-timeout-3","init":{"model":"gemini-4-hydrogen-low"}}\\n\'',
        '    sleep 5',
        '    ;;',
        'esac',
      ].join('\n'));
      chmodSync(fakeBin, 0o755);

      const client = new AntigravityCliClient();
      const ok = await client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'MODE_OK',
        timeoutMs: 10_000,
      });
      expect(ok.content).toBe('<observations></observations>');

      await expect(client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'MODE_ERR',
        timeoutMs: 10_000,
      })).rejects.toThrow(/boom/);

      await expect(client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'MODE_TIMEOUT',
        timeoutMs: 250,
      })).rejects.toThrow(/timed out/);

      await client.close();

      const logged = readFileSync(cleanLog, 'utf-8');
      expect(logged).toContain('conversations clean --yes');
      expect(logged).toContain('conv-ok-1');
      expect(logged).toContain('conv-err-2');
      expect(logged).toContain('conv-timeout-3');
      expect(logged).toContain('env=1');
    });

    it('never fails a successful turn when conversation cleanup exits non-zero', async () => {
      const dir = makeTempDir('agy-fake-clean-fail-');
      const fakeBin = join(dir, 'fake-agy-clean-fail.sh');
      writeFileSync(fakeBin, [
        '#!/usr/bin/env bash',
        'if [ "$1" = "conversations" ] && [ "$2" = "clean" ]; then',
        '  echo "clean failed" >&2',
        '  exit 1',
        'fi',
        'read -r line',
        'printf \'{"event":"init","conversation_id":"conv-clean-fail","init":{"model":"gemini-4-hydrogen-low"}}\\n\'',
        'printf \'{"event":"result","result":{"conversation_id":"conv-clean-fail","status":"SUCCESS","response":"<observations></observations>"}}\\n\'',
      ].join('\n'));
      chmodSync(fakeBin, 0o755);

      const client = new AntigravityCliClient();
      const result = await client.runTurn({
        agyPath: fakeBin,
        model: 'gemini-4-hydrogen-low',
        prompt: 'hello',
        timeoutMs: 10_000,
      });
      expect(result.content).toBe('<observations></observations>');
      await client.close();
    });

    it('hookCommand immediately no-ops when CLAUDE_MEM_OBSERVER_SUBPROCESS=1', async () => {
      process.env[CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV] = '1';
      const code = await hookCommand('antigravity-cli', 'observation', { skipExit: true });
      expect(code).toBe(0);
    });
  });
});
