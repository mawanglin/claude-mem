// A bun test invocation owns its data root, even when the shell sets one.
// Fixture subprocesses load preload.ts directly to keep their chosen root.
delete process.env.CLAUDE_MEM_DATA_DIR;
// Fork (Cob): upstream tests exercise upstream dispatch (configured providers,
// quota fallbacks, stand-in credentials). The own-account rule has its own
// tests, which turn it back on (tests/shared/session-account.test.ts).
process.env.CLAUDE_MEM_OWN_ACCOUNT_ONLY = 'false';
await import('./preload.ts');
