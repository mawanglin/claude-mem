import { describe, it, expect, beforeEach, afterAll, afterEach, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import type { ActiveSession } from '../../src/services/worker-types.js';
import * as providerDispatch from '../../src/services/worker/provider-dispatch.js';
import { buildIsolatedEnv, credentialProfileKey, resolveConfigDirProfileKey } from '../../src/shared/EnvManager.js';
import { resolveClaudeCredentialProfile } from '../../src/shared/oauth-token.js';
import { DEFAULT_CLAUDE_CONFIG_DIR, paths } from '../../src/shared/paths.js';
import {
  getQuotaCooldown,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
  tryAdmitQuotaProbe,
} from '../../src/shared/quota-cooldown.js';
import { resetDependencyStatusesForTesting } from '../../src/shared/dependency-health.js';
import {
  CLAUDE_CONFIG_DIR_HEADER,
  currentSessionClaudeProfile,
  noteSessionClaudeProfile,
  ownClaudeConfigDirHeaderValue,
  profileFromHeaderValue,
  resetSessionClaudeProfilesForTesting,
  runWithSessionClaudeProfile,
  sessionClaudeProfileFor,
} from '../../src/shared/session-claude-profile.js';

// Fork (Cob): one worker serves several Claude accounts. Each session's
// observer must bill the account of the Claude Code process that captured it.
describe('per-session Claude account', () => {
  const homeDirs: string[] = [];
  const accountDir = (): string => {
    const dir = mkdtempSync(join(homedir(), '.claude-mem-profile-test-'));
    homeDirs.push(dir);
    return dir;
  };
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    resetSessionClaudeProfilesForTesting();
    resetQuotaCooldownsForTesting();
    resetDependencyStatusesForTesting();
    // No explicit CLAUDE_MEM_CLAUDE_CONFIG_DIR: the per-session account applies.
    writeFileSync(paths.settings(), JSON.stringify({}), 'utf-8');
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  });

  afterAll(() => {
    for (const dir of homeDirs) rmSync(dir, { recursive: true, force: true });
    resetQuotaCooldownsForTesting();
  });

  describe('profileFromHeaderValue', () => {
    it('reads an empty value as the default profile', () => {
      expect(profileFromHeaderValue('')).toEqual({ configDir: DEFAULT_CLAUDE_CONFIG_DIR, explicitConfigDir: false });
    });

    it('accepts an existing directory under the home directory', () => {
      const dir = accountDir();
      expect(profileFromHeaderValue(`${dir}/`)).toEqual({ configDir: dir, explicitConfigDir: true });
      expect(profileFromHeaderValue([dir, '/etc'])).toEqual({ configDir: dir, explicitConfigDir: true });
    });

    it('rejects paths the worker must not read credentials from', () => {
      const outside = mkdtempSync(join(tmpdir(), 'claude-mem-outside-'));
      try {
        expect(profileFromHeaderValue(outside)).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
      expect(profileFromHeaderValue('relative/dir')).toBeNull();
      expect(profileFromHeaderValue(join(homedir(), 'no-such-claude-dir-xyz'))).toBeNull();
      expect(profileFromHeaderValue(homedir())).toBeNull();
      expect(profileFromHeaderValue(undefined)).toBeNull();
      expect(profileFromHeaderValue(42)).toBeNull();
    });
  });

  it('remembers the account per content session and ignores a rejected header', () => {
    const sales = accountDir();
    noteSessionClaudeProfile('session-a', sales);
    noteSessionClaudeProfile('session-a', '/etc');
    noteSessionClaudeProfile('session-b', '');

    expect(sessionClaudeProfileFor('session-a')).toEqual({ configDir: sales, explicitConfigDir: true });
    expect(sessionClaudeProfileFor('session-b')?.explicitConfigDir).toBe(false);
    expect(sessionClaudeProfileFor('session-c')).toBeUndefined();
  });

  it('sends this process\'s own CLAUDE_CONFIG_DIR', () => {
    expect(ownClaudeConfigDirHeaderValue({ CLAUDE_CONFIG_DIR: '/somewhere/.claude-work' })).toBe('/somewhere/.claude-work');
    // A Claude Code hook on the default profile.
    expect(ownClaudeConfigDirHeaderValue({ CLAUDE_PROJECT_DIR: '/repo' })).toBe('');
    // Codex and other hosts name no Claude account.
    expect(ownClaudeConfigDirHeaderValue({ CODEX_HOME: '/home/x/.codex' })).toBeUndefined();
    // Not even when another app's shell exports CLAUDE_CONFIG_DIR.
    expect(ownClaudeConfigDirHeaderValue({ CLAUDE_CONFIG_DIR: '/somewhere/.claude-work' }, 'codex')).toBeUndefined();
    expect(ownClaudeConfigDirHeaderValue({ CLAUDE_PROJECT_DIR: '/repo' }, 'claude-code')).toBe('');
  });

  it('resolves credentials, spawn env and quota key from the session account', () => {
    const sales = accountDir();
    // The worker-wide account is fixed when the worker loads.
    const workerWide = resolveClaudeCredentialProfile().configDir;

    expect(workerWide).not.toBe(sales);
    runWithSessionClaudeProfile({ configDir: sales, explicitConfigDir: true }, () => {
      expect(resolveClaudeCredentialProfile().configDir).toBe(sales);
      expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBe(sales);
      expect(resolveConfigDirProfileKey()).toBe(credentialProfileKey({ configDir: sales, explicitConfigDir: true }));
    });
    // A default-profile session leaves CLAUDE_CONFIG_DIR unset on the child.
    runWithSessionClaudeProfile({ configDir: DEFAULT_CLAUDE_CONFIG_DIR, explicitConfigDir: false }, () => {
      expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(resolveConfigDirProfileKey()).toBe('default');
    });
  });

  it('keeps the session account ahead of an explicit CLAUDE_MEM_CLAUDE_CONFIG_DIR', () => {
    const pinned = accountDir();
    const sales = accountDir();
    writeFileSync(paths.settings(), JSON.stringify({ CLAUDE_MEM_CLAUDE_CONFIG_DIR: pinned }), 'utf-8');

    // A session spends only its own account; the setting covers work outside sessions.
    process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'true';
    try {
      runWithSessionClaudeProfile({ configDir: sales, explicitConfigDir: true }, () => {
        expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBe(sales);
      });
      expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBe(pinned);
    } finally {
      process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'false';
    }
    // With the rule off, the explicit setting pins every session (upstream behaviour).
    runWithSessionClaudeProfile({ configDir: sales, explicitConfigDir: true }, () => {
      expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBe(pinned);
    });
  });

  it('holds only the spent account\'s sessions', () => {
    const work = { configDir: accountDir(), explicitConfigDir: true };
    const sales = { configDir: accountDir(), explicitConfigDir: true };

    runWithSessionClaudeProfile(sales, () => recordQuotaExhausted('claude', 'Weekly limit reached', 'seven_day'));

    runWithSessionClaudeProfile(work, () => {
      expect(getQuotaCooldown('claude')).toBeNull();
      expect(tryAdmitQuotaProbe('claude')).toEqual({ admitted: true, claimId: null });
    });
    runWithSessionClaudeProfile(sales, () => {
      expect(getQuotaCooldown('claude')?.profile).toBe(credentialProfileKey(sales));
      expect(tryAdmitQuotaProbe('claude').admitted).toBe(false);
    });
  });

  it('starts each session\'s generator under the account its hook named', async () => {
    const { SessionRoutes } = await import('../../src/services/worker/http/routes/SessionRoutes.js');
    const sales = accountDir();
    const workerWideEnv = buildIsolatedEnv(false).CLAUDE_CONFIG_DIR;
    noteSessionClaudeProfile('content-sales', sales);

    const session = {
      sessionDbId: 77, contentSessionId: 'content-sales', memorySessionId: 'memory-77', project: 'project',
      platformSource: 'claude', userPrompt: 'prompt', abortController: new AbortController(),
      generatorPromise: null, lastPromptNumber: 1, startTime: Date.now(), cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0, earliestPendingTimestamp: null, claimedMessageIds: [],
      conversationHistory: [], currentProvider: null, consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0, consecutiveContextOverflows: 0, lastGeneratorActivity: Date.now(),
    } as ActiveSession;
    const sessionManager = {
      getSession: () => session,
      getMessageBuffer: () => ({ getPendingCount: () => 1, peekTypes: () => [] }),
      discardBufferedWork: () => 0,
      removeSessionImmediate: () => {},
    };
    const seen: Array<string | undefined> = [];
    const claude = {
      startSession: async () => {
        await Promise.resolve();
        seen.push(currentSessionClaudeProfile()?.configDir);
        seen.push(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR);
      },
    };
    const idle = { startSession: async () => {} };
    const routes = new SessionRoutes(sessionManager as any, {} as any, claude as any, idle as any, idle as any,
      {} as any, {} as any, { finalizeSession: async () => {} } as any);
    spyOn(providerDispatch, 'selectProviderForGenerator')
      .mockReturnValue({ provider: 'claude', gatewayProbeClaimId: null });

    try {
      await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
      await session.generatorPromise;
    } finally {
      mock.restore();
    }

    expect(seen).toEqual([sales, sales]);
    // Outside the generator the worker-wide account is unchanged.
    expect(currentSessionClaudeProfile()).toBeUndefined();
    expect(buildIsolatedEnv(false).CLAUDE_CONFIG_DIR).toBe(workerWideEnv);
  });

  it('names the header the hook client sends', () => {
    expect(CLAUDE_CONFIG_DIR_HEADER).toBe('x-claude-mem-claude-config-dir');
  });
});
