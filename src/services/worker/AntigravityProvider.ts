import { SettingsDefaultsManager } from '../../shared/SettingsDefaultsManager.js';
import { USER_SETTINGS_PATH } from '../../shared/paths.js';
import type { ActiveSession, ConversationMessage, PendingMessageWithId } from '../worker-types.js';
import { OpenAICompatibleProvider, type ObserverRequestLabel, type ProviderQueryResult } from './OpenAICompatibleProvider.js';
import {
  ANTIGRAVITY_MALFORMED_OUTPUT_CODE,
  ANTIGRAVITY_NO_RESPONSE_CODE,
  ANTIGRAVITY_SETUP_REQUIRED_CODE,
  AntigravityCliClient,
  type AntigravityTurnResult,
} from './AntigravityCliClient.js';
import { currentSessionAntigravityAccount, runWithSessionAntigravityAccount } from '../../shared/session-account.js';
import { boundedInteger } from './CodexAppServerPool.js';
import { ClassifiedProviderError, isClassified } from './provider-errors.js';
import type { PaidSendBudget } from './paid-send-budget.js';
import { resolveLlmTimeoutMs, withRetry } from './retry.js';
import {
  clearQuotaCooldown,
  getQuotaCooldown,
  isQuotaCooldownActive,
  recordAuthCooldown,
  recordQuotaExhausted,
  type QuotaCooldownState,
} from '../../shared/quota-cooldown.js';
import { OBS_PROMPT_FIELD_MAX_CHARS, type ObservationPromptParts } from '../../sdk/prompts.js';
import { observationMetadata, queuedObservationPrompt, boundObservationPrompt } from './codex-observation-prompt.js';
import { extendObservationPrompt } from './observation-batch.js';
import { logger } from '../../utils/logger.js';

export const ANTIGRAVITY_COOLDOWN_REFUSAL_CODE = 'antigravity_cooldown_refusal';
export const DEFAULT_ANTIGRAVITY_OBSERVER_MODEL = 'gemini-4-hydrogen-low';

interface AntigravityConfig {
  apiKey: string;
  model: string;
  agyPath: string;
  signal?: AbortSignal;
}

type AntigravityErrorKind = ConstructorParameters<typeof ClassifiedProviderError>[1]['kind'];

const ANTIGRAVITY_AUTH_TEXT = /not logged in|sign in|login required|unauthenticated|unauthorized|invalid_grant|oauth.*expired|token.*expired|authentication|\b40[13]\b/i;
const ANTIGRAVITY_QUOTA_TEXT = /usage limit|quota|resource_exhausted|insufficient credits|plan limit|billing|weekly limit|five hour limit/i;
const ANTIGRAVITY_RATE_LIMIT_TEXT = /rate limit|too many requests|\b429\b/i;
const ANTIGRAVITY_CONTEXT_TEXT = /context (length|window)|prompt (is )?too long|token limit exceeded/i;
const ANTIGRAVITY_MODEL_OR_FLAG_TEXT = /invalid model selection|unknown flag|unknown model|flag needs an argument/i;

function antigravityStoredMessage(message: string): string {
  const scrubbed = message.replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, '$1 …');
  return `Antigravity: ${scrubbed.slice(0, 500)}`;
}

export function classifyAntigravityError(cause: unknown): ClassifiedProviderError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code = (cause as { code?: unknown } | null)?.code;
  const exitSignal = (cause as { exitSignal?: unknown } | null)?.exitSignal;

  if (code === ANTIGRAVITY_NO_RESPONSE_CODE || code === ANTIGRAVITY_MALFORMED_OUTPUT_CODE) {
    return new ClassifiedProviderError(antigravityStoredMessage(message), {
      kind: 'unrecoverable', paidSendOutcome: 'output_failure', cause, code,
    });
  }

  let kind: AntigravityErrorKind = 'transient';
  let action: string | undefined;

  if (typeof exitSignal === 'string' && exitSignal.length > 0 && exitSignal !== 'null') {
    kind = 'transient';
  } else if (code === ANTIGRAVITY_SETUP_REQUIRED_CODE || code === 'ENOENT' || /executable not found|command not found|ENOENT/i.test(message)) {
    kind = 'setup_required';
    action = 'Ensure Antigravity CLI (`agy`) is installed on PATH or set CLAUDE_MEM_ANTIGRAVITY_PATH in ~/.claude-mem/settings.json.';
  } else if (ANTIGRAVITY_AUTH_TEXT.test(message)) {
    kind = 'auth_invalid';
    action = 'Run `agy` (or `agy-switch`) to sign in to Antigravity CLI.';
  } else if (ANTIGRAVITY_QUOTA_TEXT.test(message)) {
    kind = 'quota_exhausted';
  } else if (ANTIGRAVITY_RATE_LIMIT_TEXT.test(message)) {
    kind = 'rate_limit';
  } else if (ANTIGRAVITY_CONTEXT_TEXT.test(message)) {
    kind = 'context_overflow';
  } else if (ANTIGRAVITY_MODEL_OR_FLAG_TEXT.test(message)) {
    kind = 'setup_required';
    action = 'Check CLAUDE_MEM_ANTIGRAVITY_MODEL in ~/.claude-mem/settings.json (run `agy models` to list valid models).';
  }

  return new ClassifiedProviderError(antigravityStoredMessage(message), {
    kind, cause, ...(action ? { action } : {}),
  });
}

function cooldownRefusal(cooldown: QuotaCooldownState): ClassifiedProviderError {
  const kind: AntigravityErrorKind = cooldown.cause === 'auth'
    ? 'auth_invalid'
    : cooldown.window === 'rate_limit' ? 'rate_limit' : 'quota_exhausted';
  return new ClassifiedProviderError(cooldown.message, { kind, cause: null, code: ANTIGRAVITY_COOLDOWN_REFUSAL_CODE });
}

function publishAntigravityFailure(error: ClassifiedProviderError): void {
  if (error.code === ANTIGRAVITY_COOLDOWN_REFUSAL_CODE) return;
  switch (error.kind) {
    case 'quota_exhausted':
      recordQuotaExhausted('antigravity', error.message);
      logger.warn('SDK', 'Antigravity usage limit reached; pausing Antigravity requests until a quota probe succeeds', {
        message: error.message,
      });
      break;
    case 'auth_invalid':
      recordAuthCooldown('antigravity', error.message);
      logger.warn('SDK', 'Antigravity refused the OAuth login; pausing Antigravity requests until a probe succeeds', {
        message: error.message,
      });
      break;
  }
}

/** Simple bounded concurrency gate so simultaneous AGY sessions don't stampede `agy` spawns. */
class ConcurrencyGate {
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.running >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(wake);
      });
    }
    this.running += 1;
    try {
      return await fn();
    } finally {
      this.running -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

/**
 * Fork (Cob): Native Antigravity CLI (`agy`) subscription observer using the
 * shared observer lifecycle (same pattern as CodexProvider). Runs on the
 * current Antigravity account's OAuth token, never borrowing Claude or Codex.
 */
export class AntigravityProvider extends OpenAICompatibleProvider<AntigravityConfig> {
  protected readonly providerName = 'Antigravity';
  protected readonly syntheticIdPrefix = 'antigravity';
  protected readonly observerUsageProvider = 'antigravity';
  protected readonly forwardEmptyMessageResponse = true;
  protected override readonly rejectAbortedObservation = true;

  private client: AntigravityCliClient = new AntigravityCliClient();
  private readonly gate = new ConcurrencyGate(2);

  protected observerUsageBilling() { return 'subscription' as const; }

  /** Test seam: replace the CLI runner without spawning real `agy`. */
  setClientForTesting(client: AntigravityCliClient): void {
    this.client = client;
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  protected getConfig(): AntigravityConfig {
    const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
    const agyPath = settings.CLAUDE_MEM_ANTIGRAVITY_PATH.trim() || 'agy';
    const model = settings.CLAUDE_MEM_ANTIGRAVITY_MODEL.trim();
    return {
      // Auth stays in Antigravity CLI's own OAuth token store.
      apiKey: 'antigravity-oauth',
      model,
      agyPath,
    };
  }

  protected override fieldCompressionMaxOutputTokens(): number | undefined {
    return undefined;
  }

  /** Batch queued observations of the same prompt/agent/cwd into one `agy` turn (same pattern as CodexProvider). */
  protected override observationTurnPrompt(session: ActiveSession, first: PendingMessageWithId, prompt: ObservationPromptParts): string {
    const settings = SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
    const configuredChars = boundedInteger(settings.CLAUDE_MEM_ANTIGRAVITY_OBSERVATION_BATCH_MAX_CHARS, 32_000, 128_000);
    const maxChars = configuredChars >= 4_000 ? configuredChars : 32_000;
    return extendObservationPrompt(first, {
      count: boundedInteger(settings.CLAUDE_MEM_ANTIGRAVITY_OBSERVATION_BATCH_SIZE, 8, 32),
      firstPrompt: boundObservationPrompt(prompt, maxChars, observationMetadata(first)),
      claim: accepts => session.transientMessageSource
        ? session.transientMessageSource.claimNextObservation(accepts)
        : this.sessionManager.claimNextObservation(session.sessionDbId, accepts),
      render: queuedObservationPrompt,
      needsOwnPass: candidate => [candidate.tool_input, candidate.tool_response].some(field =>
        (JSON.stringify(field, null, 2) ?? '').length > OBS_PROMPT_FIELD_MAX_CHARS),
      fits: (addition, combined, candidate) =>
        Math.max(JSON.stringify([candidate.tool_input, candidate.tool_response]).length, addition.length)
          + combined.length + 2 <= maxChars,
    });
  }

  protected missingApiKeyError(): Error {
    return new Error('Sign in to Antigravity CLI (`agy`) before using the Antigravity observer');
  }

  protected estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  protected buildLastUsage(result: ProviderQueryResult): ActiveSession['lastUsage'] {
    return {
      input: result.inputTokens ?? 0,
      output: result.outputTokens ?? 0,
    };
  }

  protected prepareSessionExtras(session: ActiveSession, config: AntigravityConfig): void {
    config.signal = session.abortController.signal;
    session.lastModelId = config.model || DEFAULT_ANTIGRAVITY_OBSERVER_MODEL;
  }

  protected async query(
    history: ConversationMessage[],
    config: AntigravityConfig,
    signal?: AbortSignal,
    perAttemptTimeoutMs?: number,
    paidSendBudget?: PaidSendBudget,
    label?: ObserverRequestLabel,
  ): Promise<ProviderQueryResult> {
    const abortSignal = config.signal && signal
      ? AbortSignal.any([config.signal, signal])
      : signal ?? config.signal;
    const timeoutMs = perAttemptTimeoutMs ?? resolveLlmTimeoutMs();
    const prompt = [
      'You are the claude-mem memory compression worker. Use only the supplied conversation; do not call any tools, do not read files, and do not run commands.',
      'Follow the latest user request strictly: output XML for observations/summaries, or plain text for payload compression.',
      ...history.map(message => `${message.role.toUpperCase()}:\n${message.content}`),
    ].join('\n\n');

    const admittedQuota = getQuotaCooldown('antigravity');
    const account = currentSessionAntigravityAccount();
    const inAccount = <T>(fn: () => T): T => runWithSessionAntigravityAccount(account, fn);

    const result: AntigravityTurnResult = await this.gate.run(
      () => withRetry(async attemptSignal => {
        try {
          return await this.client.runTurn({
            agyPath: config.agyPath,
            model: config.model,
            timeoutMs,
            prompt,
            onUsage: label?.onUsage,
            signal: attemptSignal,
            beforeSend: () => inAccount(() => {
              attemptSignal.throwIfAborted();
              const cooldown = getQuotaCooldown('antigravity');
              if (cooldown && isQuotaCooldownActive('antigravity')) throw cooldownRefusal(cooldown);
            }),
            onFailure: error => inAccount(() => {
              if (attemptSignal.aborted) return;
              publishAntigravityFailure(isClassified(error) ? error : classifyAntigravityError(error));
            }),
          });
        } catch (error) {
          if (attemptSignal.aborted || isClassified(error)) throw error;
          throw classifyAntigravityError(error);
        }
      }, { label: 'Antigravity', maxRetries: 1, perAttemptTimeoutMs: timeoutMs, abortSignal, paidSendBudget }),
      abortSignal,
    );

    const quota = getQuotaCooldown('antigravity');
    if (quota && quota === admittedQuota) clearQuotaCooldown('antigravity');
    return result;
  }
}

export function isAntigravitySelected(): boolean {
  return SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH).CLAUDE_MEM_PROVIDER === 'antigravity';
}
