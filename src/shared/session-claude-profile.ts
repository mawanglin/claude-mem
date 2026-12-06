/**
 * Per-session Claude account (fork: Cob).
 *
 * Upstream runs one worker for every Claude Code profile on the machine and
 * bills every observer spawn to the profile the worker resolved
 * (CLAUDE_MEM_CLAUDE_CONFIG_DIR, else the worker's own CLAUDE_CONFIG_DIR). With
 * several accounts side by side (claude-switch, CLAUDE_CONFIG_DIR per shell),
 * whichever account happened to start the worker paid for everyone's memory.
 *
 * Here each hook request names the config dir of the Claude Code process that
 * sent it (CLAUDE_CONFIG_DIR_HEADER). The worker remembers it per content
 * session, and the generator for that session runs inside
 * runWithSessionClaudeProfile, so every credential lookup on that path
 * (resolveClaudeCredentialProfile, and through it the spawn env, the OAuth
 * read, the quota profile key and the quota breaker) uses that session's own
 * account. Memory still lands in the one shared database.
 *
 * An explicit CLAUDE_MEM_CLAUDE_CONFIG_DIR setting still pins every session to
 * one account (resolveClaudeCredentialProfile checks it first), which is also
 * how to turn this off.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, relative, resolve } from 'path';
import { DEFAULT_CLAUDE_CONFIG_DIR, expandTilde } from './paths.js';
import type { ClaudeCredentialProfile } from './oauth-token.js';

/**
 * Sent by every hook request (workerHttpRequest): the sender's CLAUDE_CONFIG_DIR,
 * or an empty value when it has none (the default ~/.claude profile). Absent on
 * requests from builds without this fork, which keep the worker-wide profile.
 */
export const CLAUDE_CONFIG_DIR_HEADER = 'x-claude-mem-claude-config-dir';

/**
 * The header value this process sends: its own CLAUDE_CONFIG_DIR, '' for a
 * Claude Code process on the default profile, or undefined when this is not a
 * Claude Code hook (Codex and other hosts have no Claude account of their own,
 * so their sessions keep the worker-wide account). Claude Code sets
 * CLAUDE_PROJECT_DIR for every hook it runs.
 */
export function ownClaudeConfigDirHeaderValue(
  env: NodeJS.ProcessEnv = process.env,
  host?: string,
): string | undefined {
  // A hook of another app (Codex, Gemini CLI, Grok …) never names a Claude
  // account, even when its shell happens to export CLAUDE_CONFIG_DIR.
  if (host !== undefined && host !== 'claude-code') return undefined;
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) return configDir;
  if (host === 'claude-code') return '';
  return env.CLAUDE_PROJECT_DIR || env.CLAUDECODE ? '' : undefined;
}

const storage = new AsyncLocalStorage<ClaudeCredentialProfile>();

/** The profile of the session whose generator is running here, if any. */
export function currentSessionClaudeProfile(): ClaudeCredentialProfile | undefined {
  return storage.getStore();
}

/** Run `fn` (and everything it awaits or spawns) under `profile`; undefined keeps the worker-wide one. */
export function runWithSessionClaudeProfile<T>(profile: ClaudeCredentialProfile | undefined, fn: () => T): T {
  return profile ? storage.run(profile, fn) : fn();
}

function stripTrailingSep(dir: string): string {
  const stripped = dir.replace(/[/\\]+$/, '');
  return stripped.length > 0 ? stripped : dir;
}

/**
 * Turn a header value into a profile, or null when it is not one this worker
 * will bill. Only directories under the worker user's home are accepted: the
 * header comes over the local API, and the worker must not read credentials
 * from an arbitrary path a caller names.
 */
export function profileFromHeaderValue(header: unknown): ClaudeCredentialProfile | null {
  // Node gives a repeated header as an array; the first one is the sender's.
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '') return { configDir: DEFAULT_CLAUDE_CONFIG_DIR, explicitConfigDir: false };
  if (value.length > 4096) return null;
  const configDir = stripTrailingSep(expandTilde(value));
  if (!isAbsolute(configDir)) return null;
  const home = resolve(homedir());
  const rel = relative(home, resolve(configDir));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  try {
    if (!statSync(configDir).isDirectory()) return null;
  } catch {
    return null;
  }
  return { configDir, explicitConfigDir: true };
}

const MAX_TRACKED_SESSIONS = 2048;
const sessionProfiles = new Map<string, ClaudeCredentialProfile>();

/**
 * Remember which account a content session belongs to. Called from the hook
 * routes with the request's header; a missing or rejected header leaves any
 * earlier value in place.
 */
export function noteSessionClaudeProfile(contentSessionId: unknown, headerValue: unknown): void {
  if (typeof contentSessionId !== 'string' || contentSessionId === '') return;
  const profile = profileFromHeaderValue(headerValue);
  if (!profile) return;
  sessionProfiles.delete(contentSessionId);
  sessionProfiles.set(contentSessionId, profile);
  if (sessionProfiles.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionProfiles.keys().next().value;
    if (oldest !== undefined) sessionProfiles.delete(oldest);
  }
}

export function sessionClaudeProfileFor(contentSessionId: string | null | undefined): ClaudeCredentialProfile | undefined {
  return contentSessionId ? sessionProfiles.get(contentSessionId) : undefined;
}

export function resetSessionClaudeProfilesForTesting(): void {
  sessionProfiles.clear();
}
