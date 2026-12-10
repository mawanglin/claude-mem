import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** Env flag inherited by observer subprocesses so hooks immediately no-op without recursion. */
export const CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV = 'CLAUDE_MEM_OBSERVER_SUBPROCESS';

export function antigravityTokenFilePath(homeDir: string = homedir()): string {
  return join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

function decodeJwtEmail(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8')) as { email?: unknown };
    return typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : null;
  } catch {
    return null;
  }
}

interface ParsedAntigravityTokenFile {
  hasToken: boolean;
  email: string | null;
}

function readTokenFileMetadata(homeDir: string = homedir()): ParsedAntigravityTokenFile | null {
  const tokenPath = antigravityTokenFilePath(homeDir);
  if (!existsSync(tokenPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(tokenPath, 'utf-8')) as {
      token?: { access_token?: unknown; refresh_token?: unknown };
      id_token_email?: unknown;
      id_token?: unknown;
    };
    const access = typeof parsed?.token?.access_token === 'string' ? parsed.token.access_token.trim() : '';
    const refresh = typeof parsed?.token?.refresh_token === 'string' ? parsed.token.refresh_token.trim() : '';
    const email = (typeof parsed?.id_token_email === 'string' && parsed.id_token_email.trim())
      ? parsed.id_token_email.trim()
      : decodeJwtEmail(parsed?.id_token);
    return { hasToken: Boolean(access || refresh), email };
  } catch {
    return null;
  }
}

/**
 * Current Antigravity CLI account identity (email) when readable from disk.
 * Never returns or logs token secrets.
 */
export function readAntigravityAccountEmail(homeDir: string = homedir()): string | null {
  return readTokenFileMetadata(homeDir)?.email ?? null;
}

/**
 * Whether Antigravity CLI has a stored OAuth login on this machine.
 * Linux stores the token in ~/.gemini/antigravity-cli/antigravity-oauth-token;
 * macOS/Windows may store it in the OS credential store, so only Linux fails
 * closed on a missing token file.
 */
export function hasAntigravityLogin(homeDir: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  const meta = readTokenFileMetadata(homeDir);
  if (meta !== null) return meta.hasToken;
  return platform !== 'linux';
}
