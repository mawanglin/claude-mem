/**
 * Own-account sessions (fork: Cob).
 *
 * One worker serves every app and every account on the machine, but a session
 * may only spend the account of the process that captured it:
 *
 *   - a Claude Code session runs its observer on Claude, with the login of its
 *     own CLAUDE_CONFIG_DIR (session-claude-profile.ts);
 *   - a Codex session runs it on Codex, with the ChatGPT login of its own
 *     CODEX_HOME (this file);
 *   - a Gemini CLI session has no observer that can run on its own login, so
 *     it runs none.
 *
 * Nothing stands in for a missing or spent account: no other provider (the
 * quota fallback), no other credential of the same app (the Claude stand-in
 * credential, ~/.claude-mem/.env), and no worker-wide account (whichever app
 * happened to start the worker). When the session's own account cannot serve,
 * its observer simply does not run and its pending inputs are discarded, as
 * the observer lifecycle contract already does for quota and auth.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, relative, resolve } from 'path';
import { expandTilde, paths } from './paths.js';
import { SettingsDefaultsManager } from './SettingsDefaultsManager.js';
import { normalizePlatformSource } from './platform-source.js';
import { currentSessionClaudeProfile } from './session-claude-profile.js';
import { readAntigravityAccountEmail } from './antigravity-account.js';
import type { SelectableProvider } from '../ui/provider-options.js';

/** Apps whose sessions run only on their own account, by normalized platform source. */
export type OwnAccountHost = 'claude' | 'codex' | 'gemini' | 'antigravity';

/**
 * The provider each app's own account is used through. Null: the app has no
 * observer that runs on its own login, so its sessions run none.
 */
export const OWN_ACCOUNT_PROVIDER: Record<OwnAccountHost, SelectableProvider | null> = {
  claude: 'claude',
  codex: 'codex',
  gemini: null,
  antigravity: 'antigravity',
};

export function ownAccountHostOf(platformSource: string | null | undefined): OwnAccountHost | null {
  const source = normalizePlatformSource(platformSource);
  if (source === 'claude' || source === 'codex') return source;
  if (source === 'gemini' || source === 'gemini-cli') return 'gemini';
  if (source === 'antigravity-cli' || source === 'antigravity') return 'antigravity';
  return null;
}

/**
 * The provider a session of `platformSource` must use, `null` when the app has
 * none, or `undefined` when the source is not an own-account app (it keeps the
 * configured dispatch).
 */
export function ownAccountProviderFor(platformSource: string | null | undefined): SelectableProvider | null | undefined {
  if (!ownAccountOnly()) return undefined;
  const host = ownAccountHostOf(platformSource);
  return host === null ? undefined : OWN_ACCOUNT_PROVIDER[host];
}

// ── Hook side ──────────────────────────────────────────────────────────────

let hookHost: string | undefined;

/** Called once by the hook command with the app that runs the hook ('claude-code', 'codex', …). */
export function setHookHostPlatform(platform: string | undefined): void {
  hookHost = platform;
}

/** The app running this hook process, when this is one. */
export function hookHostPlatform(): string | undefined {
  return hookHost;
}

/**
 * Sent by every Codex hook request: the sender's CODEX_HOME, or an empty value
 * for the default ~/.codex.
 */
export const CODEX_HOME_HEADER = 'x-claude-mem-codex-home';

/** The header value this process sends: only a Codex hook names a Codex account. */
export function ownCodexHomeHeaderValue(
  env: NodeJS.ProcessEnv = process.env,
  host: string | undefined = hookHost,
): string | undefined {
  if (host !== 'codex') return undefined;
  return env.CODEX_HOME?.trim() ?? '';
}

/**
 * Sent by every Antigravity CLI hook request: the account email from the
 * local Antigravity OAuth token (or empty string when unreadable on disk).
 */
export const ANTIGRAVITY_ACCOUNT_HEADER = 'x-claude-mem-antigravity-account';

/** The header value this process sends: only an Antigravity CLI hook names an Antigravity account. */
export function ownAntigravityAccountHeaderValue(
  host: string | undefined = hookHost,
): string | undefined {
  if (host !== 'antigravity-cli' && host !== 'antigravity') return undefined;
  return readAntigravityAccountEmail() ?? '';
}

// ── Worker side ────────────────────────────────────────────────────────────

export function defaultCodexHome(): string {
  return join(homedir(), '.codex');
}

/**
 * Turn a header value into a Codex home, or null when it is not one this
 * worker will use. Like the Claude header, only a directory under the worker
 * user's home is accepted.
 */
export function codexHomeFromHeaderValue(header: unknown): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length > 4096) return null;
  const dir = value === '' ? defaultCodexHome() : resolve(expandTilde(value));
  if (!isAbsolute(dir)) return null;
  const rel = relative(resolve(homedir()), dir);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return dir;
}

const MAX_TRACKED_SESSIONS = 2048;
const sessionCodexHomes = new Map<string, string>();

/** Remember the Codex account a content session belongs to; a missing or rejected header keeps the earlier one. */
export function noteSessionCodexHome(contentSessionId: unknown, headerValue: unknown): void {
  if (typeof contentSessionId !== 'string' || contentSessionId === '') return;
  const home = codexHomeFromHeaderValue(headerValue);
  if (!home) return;
  sessionCodexHomes.delete(contentSessionId);
  sessionCodexHomes.set(contentSessionId, home);
  if (sessionCodexHomes.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionCodexHomes.keys().next().value;
    if (oldest !== undefined) sessionCodexHomes.delete(oldest);
  }
}

export function sessionCodexHomeFor(contentSessionId: string | null | undefined): string | undefined {
  return contentSessionId ? sessionCodexHomes.get(contentSessionId) : undefined;
}

const codexHomeStorage = new AsyncLocalStorage<string>();

/** The Codex home of the session whose generator is running here, if any. */
export function currentSessionCodexHome(): string | undefined {
  return codexHomeStorage.getStore();
}

export function runWithSessionCodexHome<T>(home: string | undefined, fn: () => T): T {
  return home ? codexHomeStorage.run(home, fn) : fn();
}

const sessionAntigravityAccounts = new Map<string, string>();

export function antigravityAccountFromHeaderValue(header: unknown): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length > 512) return null;
  return value || readAntigravityAccountEmail() || 'default';
}

export function noteSessionAntigravityAccount(contentSessionId: unknown, headerValue: unknown): void {
  if (typeof contentSessionId !== 'string' || contentSessionId === '') return;
  const account = antigravityAccountFromHeaderValue(headerValue);
  if (!account) return;
  sessionAntigravityAccounts.delete(contentSessionId);
  sessionAntigravityAccounts.set(contentSessionId, account);
  if (sessionAntigravityAccounts.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionAntigravityAccounts.keys().next().value;
    if (oldest !== undefined) sessionAntigravityAccounts.delete(oldest);
  }
}

export function sessionAntigravityAccountFor(contentSessionId: string | null | undefined): string | undefined {
  return contentSessionId ? sessionAntigravityAccounts.get(contentSessionId) : undefined;
}

const antigravityAccountStorage = new AsyncLocalStorage<string>();

export function currentSessionAntigravityAccount(): string | undefined {
  return antigravityAccountStorage.getStore();
}

export function runWithSessionAntigravityAccount<T>(account: string | undefined, fn: () => T): T {
  return account ? antigravityAccountStorage.run(account, fn) : fn();
}

/**
 * Whether the code running here belongs to an own-account session. Inside one,
 * nothing may stand in for the session's account.
 */
export function inOwnAccountSession(): boolean {
  return (
    currentSessionClaudeProfile() !== undefined
    || currentSessionCodexHome() !== undefined
    || currentSessionAntigravityAccount() !== undefined
  ) && ownAccountOnly();
}

/**
 * CLAUDE_MEM_OWN_ACCOUNT_ONLY, on unless set to 'false' (file or env). Off
 * restores the upstream dispatch: configured providers, quota fallbacks and
 * stand-in credentials.
 */
export function ownAccountOnly(): boolean {
  const raw = process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY
    ?? SettingsDefaultsManager.loadFromFile(paths.settings()).CLAUDE_MEM_OWN_ACCOUNT_ONLY;
  return String(raw ?? 'true').trim().toLowerCase() !== 'false';
}

export function resetSessionCodexHomesForTesting(): void {
  sessionCodexHomes.clear();
  sessionAntigravityAccounts.clear();
  hookHost = undefined;
}
