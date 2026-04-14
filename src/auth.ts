import { chromium, Browser, BrowserContext } from 'playwright';
import { promises as fs } from 'fs';
import { Config } from './config.js';

/**
 * Launches browser, navigates to DingTalk docs, waits for QR scan, and saves auth state.
 * Runs in headful mode so user can scan the QR code.
 */
export async function authenticate(config: Config): Promise<void> {
  let browser: Browser | undefined;

  try {
    // Launch browser in headful mode (user needs to see QR code)
    browser = await chromium.launch({
      headless: false,
    });

    // Create a new context without any stored state
    const context = await browser.newContext();
    const page = await context.newPage();

    console.log('[AUTH] Navigating to DingTalk documentation...');
    console.log('[AUTH] Please scan the QR code with your DingTalk mobile app when it appears.');

    // Navigate to the documentation page
    await page.goto(config.seedUrls[0] || 'https://open.dingtalk.com/document/dingstart/start-overview', {
      waitUntil: 'domcontentloaded',
    });

    // Wait for QR code page (will redirect to login.dingtalk.com if not authenticated)
    // The QR code typically appears within a few seconds
    console.log('[AUTH] Waiting for authentication page to load...');

    // Wait for either the QR code to appear or successful redirect
    // We'll use a combination of URL checks and element detection
    const startTime = Date.now();
    const timeoutMs = config.timeoutMs || 300000; // 5 minutes default for QR scan

    let isAuthenticated = false;

    while (Date.now() - startTime < timeoutMs) {
      const currentUrl = page.url();

      // Check if we're back on the documentation site (successful auth)
      if (currentUrl.includes('open.dingtalk.com/document')) {
        console.log('[AUTH] Successfully authenticated! Redirected back to documentation.');
        isAuthenticated = true;
        break;
      }

      // Check if we're still on the login page
      if (currentUrl.includes('login.dingtalk.com')) {
        // Wait a bit before checking again
        await page.waitForTimeout(2000);
        continue;
      }

      // Small delay to prevent tight loop
      await page.waitForTimeout(500);
    }

    if (!isAuthenticated) {
      throw new Error(
        `Authentication timeout: QR code was not scanned within ${timeoutMs / 1000} seconds.`
      );
    }

    // Save browser context state
    await context.storageState({ path: config.authStatePath });
    console.log(`[AUTH] Authentication state saved to: ${config.authStatePath}`);
    console.log('[AUTH] You can now run the crawler without scanning QR code again.');

    // Close browser
    await context.close();
    await browser.close();

  } catch (error) {
    // Ensure browser is closed even on error
    if (browser) {
      await browser.close().catch((error) => {
        console.error('[AUTH] Error closing browser during cleanup:', error);
      });
    }

    if (error instanceof Error) {
      throw new Error(`Authentication failed: ${error.message}`);
    }
    throw new Error('Authentication failed: Unknown error');
  }
}

/**
 * Checks if a valid authentication state file exists.
 * Validates that the file contains cookies and origins.
 */
export async function hasValidAuth(config: Config): Promise<boolean> {
  try {
    // Check if file exists
    const stats = await fs.stat(config.authStatePath);
    if (!stats.isFile()) {
      return false;
    }

    // Read and validate file contents
    const content = await fs.readFile(config.authStatePath, 'utf-8');
    const authState = JSON.parse(content);

    // Basic structure validation - must have cookies array and origins array
    if (!Array.isArray(authState.cookies)) {
      return false;
    }

    if (!Array.isArray(authState.origins)) {
      return false;
    }

    // Check that we have at least some cookies (specifically for dingtalk domains)
    const hasDingTalkCookies = authState.cookies.some(
      (cookie: { domain?: string }) =>
        cookie.domain &&
        (cookie.domain.includes('dingtalk.com') ||
         cookie.domain.includes('open.dingtalk.com'))
    );

    return hasDingTalkCookies;

  } catch (error) {
    // File doesn't exist or is invalid
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    // Invalid JSON or other errors
    return false;
  }
}

/**
 * Creates a new browser context with the saved authentication state.
 * This allows the crawler to use the previously authenticated session.
 */
export async function createAuthenticatedContext(
  browser: Browser,
  config: Config
): Promise<BrowserContext> {
  // Verify auth state exists before trying to load it
  const isValid = await hasValidAuth(config);
  if (!isValid) {
    throw new Error(
      `No valid authentication found at ${config.authStatePath}. ` +
      'Please run authentication first using: npm run auth'
    );
  }

  try {
    // Create context with stored authentication state
    const context = await browser.newContext({
      storageState: config.authStatePath,
    });

    return context;

  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to create authenticated context: ${error.message}`);
    }
    throw new Error('Failed to create authenticated context: Unknown error');
  }
}
