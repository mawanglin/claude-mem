import { spawn, type ChildProcess } from 'child_process';
import { mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { killProcessTree } from '../../shared/kill-process-tree.js';
import {
  CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV,
  antigravityTokenFilePath,
  hasAntigravityLogin,
  readAntigravityAccountEmail,
} from '../../shared/antigravity-account.js';
import { logger } from '../../utils/logger.js';
import type { ObserverUsageSample } from './observer-usage.js';

export {
  CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV,
  antigravityTokenFilePath,
  hasAntigravityLogin,
  readAntigravityAccountEmail,
};

export const ANTIGRAVITY_SETUP_REQUIRED_CODE = 'antigravity_setup_required';
export const ANTIGRAVITY_NO_RESPONSE_CODE = 'antigravity_no_response';
export const ANTIGRAVITY_MALFORMED_OUTPUT_CODE = 'antigravity_malformed_output';

const MAX_STDERR_BYTES = 64 * 1024;
const OBSERVER_CWD_NAME = 'claude-mem-agy-observer';
const CLEANUP_TIMEOUT_MS = 15_000;
const CLEANUP_BATCH_LIMIT = 32;

export interface AntigravityTurnOptions {
  agyPath: string;
  model: string;
  prompt: string;
  timeoutMs: number;
  signal?: AbortSignal;
  beforeSend?: () => void;
  onFailure?: (error: unknown) => void;
  onUsage?: (sample: ObserverUsageSample, servedModel: string | undefined) => void;
}

export interface AntigravityTurnResult {
  content: string;
  tokensUsed?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  servedModel?: string;
}

interface AntigravityStreamResultPayload {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  finished_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens?: number;
  };
}

interface AntigravityStreamEvent {
  event?: string;
  conversation_id?: string;
  init?: { model?: string; conversation_id?: string };
  step_update?: { conversation_id?: string };
  result?: AntigravityStreamResultPayload;
}

function normalizeConversationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

function extractConversationId(parsed: AntigravityStreamEvent): string | undefined {
  return normalizeConversationId(parsed.conversation_id)
    ?? normalizeConversationId(parsed.result?.conversation_id)
    ?? normalizeConversationId(parsed.init?.conversation_id)
    ?? normalizeConversationId(parsed.step_update?.conversation_id);
}

function ensureObserverCwd(): string {
  const dir = join(tmpdir(), OBSERVER_CWD_NAME);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function buildObserverChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    [CLAUDE_MEM_OBSERVER_SUBPROCESS_ENV]: '1',
    CLAUDE_MEM_DISABLE_TOOL_HOOKS: '1',
    CLAUDE_MEM_DISABLE_SUMMARY: '1',
  };
}

function appendBoundedTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > MAX_STDERR_BYTES ? combined.slice(-MAX_STDERR_BYTES) : combined;
}

function createCodedError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

/**
 * Spawns one isolated `agy` print-mode stream-json turn and collects its final
 * structured `result` event. Prompts flow over stdin so large observation
 * batches never hit command-line length limits or appear in process lists.
 *
 * `agy` currently persists every print-mode turn as a conversation on disk; to
 * keep `/resume` and local storage clean, each turn's `conversation_id` is
 * queued for serialized best-effort deletion via `agy conversations clean --yes`
 * once the turn subprocess exits.
 */
export class AntigravityCliClient {
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly pendingExits = new Set<Promise<void>>();
  private readonly pendingCleanups = new Map<string, Set<string>>();
  private cleanupChain: Promise<void> = Promise.resolve();
  private cleanupScheduled = false;

  async close(): Promise<void> {
    const children = [...this.activeChildren];
    this.activeChildren.clear();
    await Promise.allSettled(children.map(child => this.terminateChild(child)));
    if (this.pendingExits.size > 0) {
      await Promise.allSettled([...this.pendingExits]);
    }
    await this.cleanupChain;
  }

  private enqueueConversationCleanup(agyPath: string, conversationId: string | undefined): void {
    const id = normalizeConversationId(conversationId);
    if (!id) return;
    let ids = this.pendingCleanups.get(agyPath);
    if (!ids) {
      ids = new Set<string>();
      this.pendingCleanups.set(agyPath, ids);
    }
    ids.add(id);
    if (!this.cleanupScheduled) {
      this.cleanupScheduled = true;
      this.cleanupChain = this.cleanupChain.then(() => this.drainCleanups());
    }
  }

  private async drainCleanups(): Promise<void> {
    try {
      while (this.pendingCleanups.size > 0) {
        const nextEntry = this.pendingCleanups.entries().next().value as [string, Set<string>] | undefined;
        if (!nextEntry) break;
        const [agyPath, idSet] = nextEntry;
        const batch: string[] = [];
        for (const id of idSet) {
          batch.push(id);
          idSet.delete(id);
          if (batch.length >= CLEANUP_BATCH_LIMIT) break;
        }
        if (idSet.size === 0) {
          this.pendingCleanups.delete(agyPath);
        }
        if (batch.length > 0) {
          await this.runCleanCommand(agyPath, batch);
        }
      }
    } finally {
      this.cleanupScheduled = false;
      if (this.pendingCleanups.size > 0) {
        this.cleanupScheduled = true;
        this.cleanupChain = this.cleanupChain.then(() => this.drainCleanups());
      }
    }
  }

  private runCleanCommand(agyPath: string, ids: string[]): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false;
      let stderrTail = '';
      let child: ChildProcess;

      try {
        child = spawn(agyPath, ['conversations', 'clean', '--yes', ...ids], {
          cwd: ensureObserverCwd(),
          env: buildObserverChildEnv(),
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        logger.debug('SDK', 'Failed to spawn Antigravity conversation cleanup', {
          count: ids.length,
          error: error instanceof Error ? error.message : String(error),
        });
        resolve();
        return;
      }

      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(() => {
        void this.terminateChild(child);
        logger.debug('SDK', 'Antigravity conversation cleanup timed out', { count: ids.length });
        done();
      }, CLEANUP_TIMEOUT_MS);
      timer.unref();

      child.stderr?.setEncoding('utf-8');
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = appendBoundedTail(stderrTail, chunk);
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        logger.debug('SDK', 'Antigravity conversation cleanup error', {
          count: ids.length,
          error: error.message,
        });
        done();
      });

      child.on('close', code => {
        if (code !== 0) {
          logger.debug('SDK', 'Antigravity conversation cleanup exited non-zero', {
            count: ids.length,
            code,
            stderr: stderrTail.trim().slice(0, 300),
          });
        }
        done();
      });
    });
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return;
    if (child.pid) {
      try {
        await killProcessTree(child.pid);
        return;
      } catch {
        // Fall through to direct signals.
      }
    }
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, 1000).unref();
  }

  async runTurn(options: AntigravityTurnOptions): Promise<AntigravityTurnResult> {
    options.beforeSend?.();
    options.signal?.throwIfAborted();

    const args: string[] = [];
    if (options.model) {
      args.push('--model', options.model);
    }
    args.push(
      '--disable-slash-commands',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
    );

    const cwd = ensureObserverCwd();
    const env = buildObserverChildEnv();

    try {
      return await this.executeChild(options.agyPath, args, cwd, env, options);
    } catch (error) {
      if (!options.signal?.aborted) {
        options.onFailure?.(error);
      }
      throw error;
    }
  }

  private executeChild(
    agyPath: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    options: AntigravityTurnOptions,
  ): Promise<AntigravityTurnResult> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrTail = '';
      let initModel: string | undefined;
      let conversationId: string | undefined;
      let finalResult: AntigravityStreamResultPayload | undefined;
      let timedOut = false;

      const child = spawn(agyPath, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.activeChildren.add(child);
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>(res => { resolveExit = res; });
      this.pendingExits.add(exitPromise);
      const markExited = () => {
        this.pendingExits.delete(exitPromise);
        resolveExit();
      };

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.activeChildren.delete(child);
        fn();
      };

      const onAbort = () => {
        void this.terminateChild(child);
        finish(() => reject(options.signal?.reason ?? new DOMException('Aborted', 'AbortError')));
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        void this.terminateChild(child);
        finish(() => reject(new Error(`Antigravity CLI timed out after ${options.timeoutMs}ms`)));
      }, options.timeoutMs);
      timer.unref();

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const parsed = JSON.parse(trimmed) as AntigravityStreamEvent;
          const foundId = extractConversationId(parsed);
          if (foundId) {
            conversationId = foundId;
          }
          if (parsed.event === 'init' && typeof parsed.init?.model === 'string' && parsed.init.model.trim()) {
            initModel = parsed.init.model.trim();
          } else if (parsed.event === 'result' && parsed.result && typeof parsed.result === 'object') {
            finalResult = parsed.result;
          }
        } catch {
          // Ignore non-JSON diagnostic lines on stdout.
        }
      };

      child.stdout?.setEncoding('utf-8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf('\n');
        while (idx !== -1) {
          processLine(stdoutBuf.slice(0, idx));
          stdoutBuf = stdoutBuf.slice(idx + 1);
          idx = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr?.setEncoding('utf-8');
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = appendBoundedTail(stderrTail, chunk);
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        markExited();
        const err = error.code === 'ENOENT'
          ? createCodedError(`Antigravity CLI executable not found (${agyPath}): ${error.message}`, 'ENOENT')
          : error;
        finish(() => reject(err));
      });

      child.on('close', (code, exitSignal) => {
        if (stdoutBuf.trim()) processLine(stdoutBuf);
        this.enqueueConversationCleanup(agyPath, conversationId);
        markExited();
        if (settled || timedOut) return;

        if (finalResult) {
          const status = String(finalResult.status ?? '').toUpperCase();
          if (status === 'ERROR' || finalResult.error) {
            const msg = finalResult.error || stderrTail.trim() || `Antigravity CLI returned status=${status}`;
            finish(() => reject(new Error(msg)));
            return;
          }
          const usage = finalResult.usage;
          const servedModel = initModel || options.model || undefined;
          if (usage && options.onUsage) {
            options.onUsage({
              inputTokens: usage.input_tokens ?? 0,
              outputTokens: usage.output_tokens ?? 0,
              cachedInputTokens: usage.cache_read_tokens ?? 0,
            }, servedModel);
          }
          const responseText = typeof finalResult.response === 'string' ? finalResult.response : '';
          if (responseText.trim() === '' && code !== 0) {
            finish(() => reject(new Error(stderrTail.trim() || `Antigravity CLI exited with code ${code}`)));
            return;
          }
          if (responseText.trim() === '') {
            finish(() => reject(createCodedError('Antigravity CLI completed without a response', ANTIGRAVITY_NO_RESPONSE_CODE)));
            return;
          }
          finish(() => resolve({
            content: responseText,
            inputTokens: usage?.input_tokens,
            outputTokens: usage?.output_tokens,
            cachedInputTokens: usage?.cache_read_tokens,
            tokensUsed: usage?.total_tokens,
            servedModel,
          }));
          return;
        }

        const err = new Error(
          `Antigravity CLI exited with code ${String(code)} signal ${String(exitSignal)}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`,
        ) as Error & { exitSignal?: string | null };
        err.exitSignal = exitSignal;
        finish(() => reject(err));
      });

      const payload = JSON.stringify({
        event: 'user',
        message: { role: 'user', content: options.prompt },
      }) + '\n';
      child.stdin?.on('error', () => { /* close/error handler will surface it */ });
      child.stdin?.end(payload, 'utf-8');
    });
  }
}
