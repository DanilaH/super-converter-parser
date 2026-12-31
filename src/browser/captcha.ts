import type { Page } from 'playwright-core';
import { DEFAULT_CAPTCHA_WAIT_MS } from '../config/config.js';
import { ResearchError } from '../shared/errors.js';

// Unified cancellation signal owned by the CLI. The CAPTCHA helper must never
// register its own SIGINT listener; it polls the signal owned by the CLI.
export type CancellationSignal = { isCancelled: () => boolean };

export const NEVER_CANCELLED: CancellationSignal = { isCancelled: () => false };

const CAPTCHA_SELECTOR = 'form[action*="sorry"], iframe[src*="recaptcha"], #captcha';
const CAPTCHA_TEXT = /unusual traffic|not a robot|captcha/i;
const ROTATE_COOKIES_URL = /^https:\/\/accounts\.google\.com\/RotateCookiesPage(?:[/?#]|$)/i;

type CaptchaPresence = 'manual' | 'rate_limited' | 'absent' | 'unknown';

function hasRotateCookiesPage(page: Page): boolean {
  try {
    return page
      .context()
      .pages()
      .some((candidate) => !candidate.isClosed() && ROTATE_COOKIES_URL.test(candidate.url()));
  } catch {
    // Context inspection is an additional signal only. If it is temporarily
    // unavailable, keep the existing manual-CAPTCHA path rather than inventing
    // a systemic rate limit.
    return false;
  }
}

async function detectCaptcha(page: Page, timeoutMs?: number): Promise<CaptchaPresence> {
  if (page.isClosed()) {
    throw new ResearchError('GOOGLE_UNAVAILABLE', 'Research Chrome page closed while checking CAPTCHA.');
  }

  try {
    const selectorPresent = (await page.locator(CAPTCHA_SELECTOR).count()) > 0;
    const bodyText = selectorPresent ? '' : await page.locator('body').innerText(timeoutMs === undefined ? {} : { timeout: timeoutMs });
    const challengePresent = selectorPresent || CAPTCHA_TEXT.test(bodyText);
    if (!challengePresent) return 'absent';

    // RotateCookiesPage can appear briefly during normal account housekeeping,
    // so it is not sufficient on its own. Together with challenge markers on
    // the active SERP it means Google has rate-limited the browser/IP and there
    // is no manual puzzle for the operator to solve.
    return hasRotateCookiesPage(page) ? 'rate_limited' : 'manual';
  } catch (error) {
    if (page.isClosed()) {
      throw new ResearchError(
        'GOOGLE_UNAVAILABLE',
        'Research Chrome page closed while checking CAPTCHA.',
        { cause: error },
      );
    }

    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new ResearchError('RUN_PAUSED', 'Research Chrome timed out while checking for CAPTCHA.', { cause: error });
    }

    // Google commonly replaces the execution context while CAPTCHA verification
    // redirects back to the SERP. A failed probe is not proof that CAPTCHA has
    // disappeared; the polling loop must retry instead of resuming collection.
    return 'unknown';
  }
}

function googleRateLimitError(): ResearchError {
  return new ResearchError(
    'RUN_PAUSED',
    'Google bot challenge detected (RotateCookiesPage). The browser/IP is temporarily rate-limited; run paused safely. Resume after the restriction has cleared.',
  );
}

export async function waitForManualCaptcha(
  page: Page, signal: CancellationSignal = NEVER_CANCELLED, navigationTimeoutMs = 60_000,
): Promise<void> {
  if (signal.isCancelled()) throw new ResearchError('RUN_PAUSED', 'Google page inspection cancelled.');
  const presence = await inspectWithinBudget(() => detectCaptcha(page, navigationTimeoutMs), signal, navigationTimeoutMs);
  if (signal.isCancelled()) throw new ResearchError('RUN_PAUSED', 'Google page inspection cancelled.');
  if (presence === null) throw new ResearchError('RUN_PAUSED', 'Research Chrome timed out while checking for CAPTCHA.');
  if (presence === 'absent') return;
  if (presence === 'rate_limited') throw googleRateLimitError();
  if (presence === 'unknown') {
    throw new ResearchError(
      'GOOGLE_UNAVAILABLE',
      'Could not inspect the Google page while checking for CAPTCHA.',
    );
  }

  throw new ResearchError(
    'CAPTCHA_REQUIRED',
    'Google is asking for manual verification. Solve the CAPTCHA in Research Chrome; the runner will continue automatically.',
  );
}

export type CaptchaWaitOptions = {
  pollIntervalMs?: number;
  timeoutMs?: number | undefined;
  expectedQuery?: string;
};

async function cancellableDelay(ms: number, signal: CancellationSignal): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (signal.isCancelled()) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, deadline - Date.now())));
  }
  return !signal.isCancelled();
}

// A redirect can briefly remove the challenge before the next document loads.
async function inspectAfterHandoff(page: Page, timeoutMs: number): Promise<CaptchaPresence> {
  const presence = await detectCaptcha(page, timeoutMs);
  if (presence !== 'absent') return presence;
  await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
  return detectCaptcha(page, timeoutMs);
}

// Some Playwright reads such as locator.count() have no per-call timeout.
// Stop the handoff on cancellation or expiry without scheduling a second probe.
async function inspectWithinBudget(
  inspect: () => Promise<CaptchaPresence>, signal: CancellationSignal, remainingMs: number,
): Promise<CaptchaPresence | null> {
  const start = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = new Promise<null>((resolve) => {
    timer = setInterval(() => {
      if (signal.isCancelled() || Date.now() - start >= remainingMs) resolve(null);
    }, Math.min(100, remainingMs));
  });
  try {
    return await Promise.race([inspect(), stop]);
  } finally {
    clearInterval(timer);
  }
}

function isExpectedSearch(page: Page, query: string): boolean {
  try {
    const url = new URL(page.url());
    return (url.origin === 'https://www.google.com' || url.origin === 'https://google.com')
      && url.pathname === '/search' && url.searchParams.get('q') === query;
  } catch {
    return false;
  }
}

// Waits for the operator to clear the CAPTCHA in Research Chrome. The page is
// polled directly, so neither Enter nor a marker file is required. Returns
// `false` only when the shared cancellation signal is set; callers then leave
// the active item resumable.
export async function pauseForManualCaptcha(
  page: Page,
  signal: CancellationSignal = NEVER_CANCELLED,
  options: CaptchaWaitOptions = {},
): Promise<boolean> {
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CAPTCHA_WAIT_MS;
  if (signal.isCancelled()) return false;
  if (timeoutMs === 0) {
    throw new ResearchError('RUN_PAUSED', 'Manual CAPTCHA required. Resume with Research Chrome visible and CAPTCHA_WAIT_MS above zero.');
  }

  const startedAt = Date.now();
  const remaining = () => timeoutMs - (Date.now() - startedAt);
  const timedOut = () => new ResearchError('RUN_PAUSED', 'Manual CAPTCHA wait expired. The current item remains resumable.');

  // Local handoff only. A focus error (e.g. in a background session) must
  // never be interpreted as a completed verification.
  if (process.stderr.isTTY) process.stderr.write('\x07');
  console.log(`\nGoogle просит ручную проверку. Время ожидания — ${Math.ceil(timeoutMs / 1000)} с.`);
  console.log('Пройди проверку во вкладке Research Chrome. Runner продолжит сам. Ctrl+C ставит запуск на паузу.');
  if (typeof page.bringToFront === 'function') void page.bringToFront().catch(() => undefined);

  while (true) {
    if (signal.isCancelled()) return false;
    if (remaining() <= 0) throw timedOut();
    let presence: CaptchaPresence | null;
    try {
      const budget = Math.max(1, remaining());
      presence = await inspectWithinBudget(() => inspectAfterHandoff(page, Math.min(budget, 30_000)), signal, budget);
    } catch (error) {
      if (signal.isCancelled()) return false;
      if (error instanceof ResearchError && error.code === 'RUN_PAUSED') throw error;
      throw new ResearchError('RUN_PAUSED', 'Manual CAPTCHA verification interrupted in Research Chrome.', { cause: error });
    }
    if (signal.isCancelled()) return false;
    if (presence === null || remaining() <= 0) throw timedOut();
    if (presence === 'rate_limited') throw googleRateLimitError();
    if (presence === 'absent') {
      if (page.isClosed() || (options.expectedQuery !== undefined && !isExpectedSearch(page, options.expectedQuery))) {
        throw new ResearchError('RUN_PAUSED', 'Research Chrome did not return to the expected Google search after manual verification.');
      }
      console.log('Ручная проверка завершена. Продолжаю.');
      return true;
    }
    if (!(await cancellableDelay(Math.min(pollIntervalMs, remaining()), signal))) return false;
  }
}
