import { describe, it, expect, beforeEach, afterAll, afterEach, mock, spyOn } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import type { ActiveSession } from '../../src/services/worker-types.js';
import * as providerDispatch from '../../src/services/worker/provider-dispatch.js';
import { buildIsolatedEnv, buildIsolatedEnvWithFreshOAuth } from '../../src/shared/EnvManager.js';
import { readClaudeOAuthToken, readStaleMarker, writeStaleMarker } from '../../src/shared/oauth-token.js';
import { paths } from '../../src/shared/paths.js';
import {
  getQuotaCooldown,
  isQuotaCooldownActive,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
  tryAdmitQuotaProbe,
} from '../../src/shared/quota-cooldown.js';
import { resetDependencyStatusesForTesting } from '../../src/shared/dependency-health.js';
import { claudeQuotaStandIn } from '../../src/shared/claude-fallback-readiness.js';
import {
  resetSessionClaudeProfilesForTesting,
  runWithSessionClaudeProfile,
  noteSessionClaudeProfile,
} from '../../src/shared/session-claude-profile.js';
import {
  CODEX_HOME_HEADER,
  codexHomeFromHeaderValue,
  currentSessionCodexHome,
  inOwnAccountSession,
  noteSessionCodexHome,
  ownAccountProviderFor,
  ownCodexHomeHeaderValue,
  resetSessionCodexHomesForTesting,
  runWithSessionCodexHome,
  sessionCodexHomeFor,
} from '../../src/shared/session-account.js';

// Fork (Cob): every session spends only the account of the process that
// captured it. Nothing stands in when that account cannot serve.
describe('own-account sessions', () => {
  const homeDirs: string[] = [];
  const homeDir = (prefix = '.claude-mem-account-test-'): string => {
    const dir = mkdtempSync(join(homedir(), prefix));
    homeDirs.push(dir);
    return dir;
  };
  const codexAccount = (): string => {
    const dir = homeDir('.claude-mem-codex-test-');
    const auth = join(dir, 'auth.json');
    writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'x' } }), { mode: 0o600 });
    // An inherited default ACL can widen the mode; the login check requires 0600.
    chmodSync(auth, 0o600);
    return dir;
  };
  const savedEnvToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const savedOwnAccountOnly = process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY;

  beforeEach(() => {
    process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'true';
    resetSessionClaudeProfilesForTesting();
    resetSessionCodexHomesForTesting();
    resetQuotaCooldownsForTesting();
    resetDependencyStatusesForTesting();
    // The global settings point every source somewhere else, with the
    // default quota fallback to Claude: own-account sessions must ignore both.
    writeFileSync(paths.settings(), JSON.stringify({
      CLAUDE_MEM_PROVIDER: 'gemini',
      CLAUDE_MEM_GEMINI_API_KEY: 'gemini-key',
      CLAUDE_MEM_PROVIDER_BY_SOURCE: '{"codex":"claude","claude":"gemini"}',
      CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD: 'api-key',
    }), 'utf-8');
  });

  afterEach(() => {
    process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = savedOwnAccountOnly;
    if (savedEnvToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedEnvToken;
    mock.restore();
  });

  afterAll(() => {
    for (const dir of homeDirs) rmSync(dir, { recursive: true, force: true });
    resetQuotaCooldownsForTesting();
  });

  it('maps each app to the provider of its own account', () => {
    expect(ownAccountProviderFor('claude')).toBe('claude');
    expect(ownAccountProviderFor('claude-code')).toBe('claude');
    expect(ownAccountProviderFor('codex')).toBe('codex');
    expect(ownAccountProviderFor('gemini')).toBeNull();
    // Other apps keep the configured dispatch.
    expect(ownAccountProviderFor('cursor')).toBeUndefined();
  });

  it('dispatches own-account sessions to their own provider, whatever the settings say', () => {
    expect(providerDispatch.selectProviderForGenerator('codex').provider).toBe('codex');
    expect(providerDispatch.selectProviderForGenerator('claude').provider).toBe('claude');
    expect(providerDispatch.getSelectedProvider('codex')).toBe('codex');
    expect(providerDispatch.getSelectedProvider('claude')).toBe('claude');
  });

  it('never routes a spent account to another provider', () => {
    const work = codexAccount();
    runWithSessionCodexHome(work, () => {
      recordQuotaExhausted('codex', 'You have hit your usage limit');
      expect(providerDispatch.quotaFallbackTarget('codex')).toBeNull();
      expect(providerDispatch.selectProviderForGenerator('codex')).toEqual({ provider: 'codex', gatewayProbeClaimId: null });
      expect(tryAdmitQuotaProbe('codex').admitted).toBe(false);
    });
  });

  it('keeps a Codex breaker on the account that spent its allowance', () => {
    const work = codexAccount();
    const personal = codexAccount();
    runWithSessionCodexHome(work, () => recordQuotaExhausted('codex', 'usage limit'));

    runWithSessionCodexHome(personal, () => {
      expect(getQuotaCooldown('codex')).toBeNull();
      expect(isQuotaCooldownActive('codex')).toBe(false);
      expect(tryAdmitQuotaProbe('codex')).toEqual({ admitted: true, claimId: null });
    });
    runWithSessionCodexHome(work, () => {
      expect(getQuotaCooldown('codex')?.profile).toBe(work);
      expect(isQuotaCooldownActive('codex')).toBe(true);
    });
  });

  it('gives a Claude session no stand-in credential', () => {
    const sales = { configDir: homeDir(), explicitConfigDir: true };
    runWithSessionClaudeProfile(sales, () => {
      recordQuotaExhausted('claude', 'Weekly limit reached', 'seven_day', undefined, undefined, 'subscription');
      expect(inOwnAccountSession()).toBe(true);
      expect(claudeQuotaStandIn()).toBeNull();
      expect(providerDispatch.quotaFallbackTarget('claude')).toBeNull();
    });
  });

  it('never lends the worker\'s own Claude token to a session', async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-worker-wide-token';
    const sales = { configDir: homeDir(), explicitConfigDir: true };
    // Outside a session the worker may fall back to its env token.
    expect((await readClaudeOAuthToken()).kind).toBe('present');
    await runWithSessionClaudeProfile(sales, async () => {
      const result = await readClaudeOAuthToken();
      expect(result.kind).toBe('absent');
      const env = await buildIsolatedEnvWithFreshOAuth(true);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBe(sales.configDir);
    });
  });

  it('reports an ended login only to the account it belongs to', () => {
    const work = homeDir();
    const sales = homeDir();
    writeStaleMarker('login ended', sales);
    expect(readStaleMarker(sales)).toBe('login ended');
    expect(readStaleMarker(work)).toBeUndefined();
  });

  describe('Codex account header', () => {
    it('is sent only by a Codex hook', () => {
      expect(ownCodexHomeHeaderValue({ CODEX_HOME: '/home/x/.codex-work' }, 'codex')).toBe('/home/x/.codex-work');
      expect(ownCodexHomeHeaderValue({}, 'codex')).toBe('');
      expect(ownCodexHomeHeaderValue({ CODEX_HOME: '/home/x/.codex-work' }, 'claude-code')).toBeUndefined();
      expect(ownCodexHomeHeaderValue({ CODEX_HOME: '/home/x/.codex-work' }, undefined)).toBeUndefined();
      expect(CODEX_HOME_HEADER).toBe('x-claude-mem-codex-home');
    });

    it('accepts only an existing directory under the home directory', () => {
      const work = codexAccount();
      expect(codexHomeFromHeaderValue(`${work}/`)).toBe(work);
      const outside = mkdtempSync(join(tmpdir(), 'claude-mem-outside-'));
      try {
        expect(codexHomeFromHeaderValue(outside)).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
      expect(codexHomeFromHeaderValue(join(homedir(), 'no-such-codex-dir-xyz'))).toBeNull();
      expect(codexHomeFromHeaderValue(homedir())).toBeNull();
      expect(codexHomeFromHeaderValue(undefined)).toBeNull();
    });

    it('is remembered per content session', () => {
      const work = codexAccount();
      noteSessionCodexHome('codex-a', work);
      noteSessionCodexHome('codex-a', '/etc');
      expect(sessionCodexHomeFor('codex-a')).toBe(work);
      expect(sessionCodexHomeFor('codex-b')).toBeUndefined();
    });
  });

  describe('generator start', () => {
    const makeSession = (sessionDbId: number, contentSessionId: string, platformSource: string): ActiveSession => ({
      sessionDbId, contentSessionId, memorySessionId: `memory-${sessionDbId}`, project: 'project',
      platformSource, userPrompt: 'prompt', abortController: new AbortController(),
      generatorPromise: null, lastPromptNumber: 1, startTime: Date.now(), cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0, earliestPendingTimestamp: null, claimedMessageIds: [],
      conversationHistory: [], currentProvider: null, consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0, consecutiveContextOverflows: 0, lastGeneratorActivity: Date.now(),
    } as ActiveSession);

    const run = async (session: ActiveSession) => {
      const { SessionRoutes } = await import('../../src/services/worker/http/routes/SessionRoutes.js');
      let discarded = 0;
      const sessionManager = {
        getSession: () => session,
        getMessageBuffer: () => ({ getPendingCount: () => 1, peekTypes: () => [] }),
        discardBufferedWork: () => { discarded++; return 1; },
        removeSessionImmediate: () => {},
      };
      const started: string[] = [];
      const seenHomes: Array<string | undefined> = [];
      const provider = (name: string) => ({
        startSession: async () => {
          await Promise.resolve();
          started.push(name);
          seenHomes.push(currentSessionCodexHome());
        },
      });
      const routes = new SessionRoutes(sessionManager as any, {} as any, provider('claude') as any,
        provider('gemini') as any, provider('openrouter') as any, {} as any, {} as any,
        { finalizeSession: async () => {} } as any, provider('codex') as any, provider('openai-compatible') as any);
      const select = spyOn(providerDispatch, 'selectProviderForGenerator');
      await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
      await session.generatorPromise;
      return { started, seenHomes, discarded, selected: select.mock.calls.length };
    };

    it('runs a Codex session on its own account', async () => {
      const work = codexAccount();
      noteSessionCodexHome('codex-own', work);
      const result = await run(makeSession(91, 'codex-own', 'codex'));
      expect(result.discarded).toBe(0);
      expect(result.selected).toBe(1);
      if (result.started.length > 0) expect(result.seenHomes).toEqual([work]);
    });

    it('runs nothing for a Codex session that named no account', async () => {
      const result = await run(makeSession(92, 'codex-anonymous', 'codex'));
      expect(result).toMatchObject({ started: [], discarded: 1, selected: 0 });
    });

    it('runs nothing for a Codex account that is not logged in', async () => {
      const empty = homeDir('.claude-mem-codex-test-');
      mkdirSync(join(empty, 'sessions'), { recursive: true });
      noteSessionCodexHome('codex-logged-out', empty);
      const result = await run(makeSession(93, 'codex-logged-out', 'codex'));
      expect(result).toMatchObject({ started: [], discarded: 1, selected: 0 });
    });

    it('runs nothing for a Claude session that named no account', async () => {
      const result = await run(makeSession(94, 'claude-anonymous', 'claude'));
      expect(result).toMatchObject({ started: [], discarded: 1, selected: 0 });
    });

    it('runs nothing for a Gemini CLI session', async () => {
      const result = await run(makeSession(95, 'gemini-session', 'gemini'));
      expect(result).toMatchObject({ started: [], discarded: 1, selected: 0 });
    });

    it('still starts a Claude session that named its account', async () => {
      const sales = homeDir();
      noteSessionClaudeProfile('claude-own', sales);
      const result = await run(makeSession(96, 'claude-own', 'claude'));
      expect(result.discarded).toBe(0);
      expect(result.selected).toBe(1);
    });
  });

  it('restores upstream dispatch when CLAUDE_MEM_OWN_ACCOUNT_ONLY is false', () => {
    process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'false';
    expect(ownAccountProviderFor('codex')).toBeUndefined();
    runWithSessionCodexHome(codexAccount(), () => expect(inOwnAccountSession()).toBe(false));
  });

  it('leaves code outside a session on the worker defaults', () => {
    expect(inOwnAccountSession()).toBe(false);
    expect(buildIsolatedEnv(false)).toBeDefined();
  });
});
