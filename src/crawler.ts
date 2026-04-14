import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { promises as fsPromises } from 'fs';
import * as fs from 'fs';
import { EventEmitter } from 'events';
import { Config } from './config.js';
import { createAuthenticatedContext } from './auth.js';

/**
 * Represents the current state of the crawl operation.
 * Used for checkpointing and resuming crawls.
 */
export interface CrawlState {
  /** URLs that have been successfully processed */
  visited: string[];
  /** URLs waiting to be processed */
  queue: string[];
  /** URLs that failed to process with error messages */
  failed: Array<{ url: string; error: string }>;
}

/**
 * Result of processing a single page.
 */
export interface CrawlResult {
  /** The URL of the page */
  url: string;
  /** The HTML content of the page */
  html: string;
  /** The page title */
  title: string;
}

/**
 * Event types emitted by the Crawler.
 */
export interface CrawlerEvents {
  pageProcessed: (result: CrawlResult) => void;
  pageFailed: (url: string, error: string) => void;
  crawlComplete: (stats: { visited: number; failed: number }) => void;
  authExpired: () => void;
}

/**
 * BFS Web crawler for DingTalk documentation.
 * Implements checkpoint/resume functionality, rate limiting, and session health checks.
 */
export class Crawler extends EventEmitter {
  private config: Config;
  private state: CrawlState;
  private browser: Browser | null = null;
  private isRunning = false;
  private pagesSinceLastSave = 0;
  private sectionStats: Map<string, number> = new Map();

  /**
   * Creates a new Crawler instance.
   * @param config - The crawler configuration
   */
  constructor(config: Config) {
    super();
    this.config = config;

    // Initialize state - will be overwritten if loadCrawlState finds a saved state
    this.state = {
      visited: [],
      queue: [...config.seedUrls],
      failed: [],
    };

    // Initialize section stats
    for (const section of config.sections) {
      this.sectionStats.set(section, 0);
    }

    // Setup signal handlers for graceful shutdown
    this.setupSignalHandlers();
  }

  /**
   * Sets up handlers for SIGINT and SIGTERM to save state before exit.
   */
  private setupSignalHandlers(): void {
    const handleSignal = async (signal: string) => {
      console.log(`\n[CRAWL] Received ${signal}. Saving crawl state...`);
      this.saveCrawlState();
      await this.cleanup();
      process.exit(0);
    };

    process.on('SIGINT', () => handleSignal('SIGINT'));
    process.on('SIGTERM', () => handleSignal('SIGTERM'));
  }

  /**
   * Cleans up browser resources.
   */
  private async cleanup(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch((error) => {
        console.error('[CRAWL] Error closing browser during cleanup:', error);
      });
      this.browser = null;
    }
  }

  /**
   * Starts the crawl operation.
   * Loads any saved state and begins processing the queue.
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error('Crawler is already running');
    }

    this.isRunning = true;

    // Try to load saved state
    const savedState = this.loadCrawlState();
    if (savedState) {
      console.log(`[CRAWL] Resuming crawl: ${savedState.visited.length} pages already processed`);
      this.state = savedState;

      // Re-initialize section stats from visited URLs
      this.rebuildSectionStats();
    } else {
      console.log('[CRAWL] Starting new crawl...');
    }

    try {
      // Launch browser
      this.browser = await chromium.launch({ headless: true });

      // Create authenticated context
      const context = await createAuthenticatedContext(this.browser, this.config);

      // Process queue using BFS
      await this.processQueue(context);

      // Retry failed URLs once at the end
    if (this.state.failed.length > 0) {
      console.log(`\n[CRAWL] Retrying ${this.state.failed.length} failed URLs...`);
      const failedUrls = this.state.failed.map((f) => f.url);
      this.state.failed = [];

        for (const url of failedUrls) {
          if (!this.isRunning) break;

          try {
            const result = await this.processPage(context, url);
            if (result) {
              this.state.visited.push(url);
              this.emit('pageProcessed', result);
              this.updateSectionStats(url);
            }
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.state.failed.push({ url, error: errorMessage });
            this.emit('pageFailed', url, errorMessage);
          }

          await this.delay();
        }
      }

      // Emit completion event
      this.emit('crawlComplete', {
        visited: this.state.visited.length,
        failed: this.state.failed.length,
      });

      console.log('\n[CRAWL] Crawl complete!');
      console.log(`[CRAWL]   Processed: ${this.state.visited.length} pages`);
      console.log(`[CRAWL]   Failed: ${this.state.failed.length} pages`);

    } catch (error) {
      console.error('[CRAWL] Crawl failed:', error);
      throw error;
    } finally {
      await this.cleanup();
      this.isRunning = false;

      // Final state save
      this.saveCrawlState();
    }
  }

  /**
   * Rebuilds section statistics from visited URLs.
   */
  private rebuildSectionStats(): void {
    this.sectionStats.clear();
    for (const section of this.config.sections) {
      this.sectionStats.set(section, 0);
    }

    for (const url of this.state.visited) {
      this.updateSectionStats(url);
    }
  }

  /**
   * Updates section statistics based on URL.
   */
  private updateSectionStats(url: string): void {
    for (const section of this.config.sections) {
      if (url.includes(`/document/${section}/`)) {
        const current = this.sectionStats.get(section) || 0;
        this.sectionStats.set(section, current + 1);
        break;
      }
    }
  }

  /**
   * Main BFS loop for processing the crawl queue.
   */
  private async processQueue(context: BrowserContext): Promise<void> {
    const visitedSet = new Set(this.state.visited);

    while (this.state.queue.length > 0 && this.isRunning) {
      // Check if we've reached max pages
      if (this.state.visited.length >= this.config.maxPages) {
        console.log(`[CRAWL] Reached max pages limit: ${this.config.maxPages}`);
        break;
      }

      const url = this.state.queue.shift()!;

      // Skip if already visited
      if (visitedSet.has(url)) {
        continue;
      }

      // Check if URL is allowed
      if (!this.isAllowedUrl(url)) {
        continue;
      }

      try {
        // Check session health before processing
        const isHealthy = await this.checkSessionHealth(context);
        if (!isHealthy) {
          console.log('[CRAWL] Session expired. Pausing crawl.');
          // Put URL back in queue
          this.state.queue.unshift(url);
          this.emit('authExpired');
          this.isRunning = false;
          break;
        }

        const result = await this.processPage(context, url);

        if (result) {
          visitedSet.add(url);
          this.state.visited.push(url);
          this.updateSectionStats(url);
          this.emit('pageProcessed', result);

          // Extract and queue new links
          const links = await this.extractLinksFromResult(result);
          for (const link of links) {
            const normalizedLink = this.normalizeUrl(link);
            if (!visitedSet.has(normalizedLink) && this.isAllowedUrl(normalizedLink)) {
              this.state.queue.push(normalizedLink);
            }
          }

          // Save state every 10 pages
          this.pagesSinceLastSave++;
          if (this.pagesSinceLastSave >= 10) {
            this.saveCrawlState();
            this.pagesSinceLastSave = 0;
            this.logProgress();
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`[CRAWL] Error processing ${url}:`, errorMessage);
        this.state.failed.push({ url, error: errorMessage });
        this.emit('pageFailed', url, errorMessage);
      }

      // Rate limiting
      await this.delay();
    }
  }

  /**
   * Logs current crawl progress.
   */
  private logProgress(): void {
    const sectionInfo = Array.from(this.sectionStats.entries())
      .map(([section, count]) => `${section}: ${count}`)
      .join(', ');

    console.log(
      `[CRAWL] Processed ${this.state.visited.length}/${
        this.config.maxPages === Infinity ? '∞' : this.config.maxPages
      } pages (${sectionInfo}, queue: ${this.state.queue.length})`
    );
  }

  /**
   * Checks if the current session is still valid (not redirected to login).
   */
  private async checkSessionHealth(context: BrowserContext): Promise<boolean> {
    // Create a temporary page to check session
    const checkPage = await context.newPage();
    try {
      // Navigate to a known documentation URL
      await checkPage.goto('https://open.dingtalk.com/document/dingstart/start-overview', {
        waitUntil: 'domcontentloaded',
        timeout: 10000,
      });

      const currentUrl = checkPage.url();
      const isHealthy =
        currentUrl.includes('open.dingtalk.com/document') &&
        !currentUrl.includes('login.dingtalk.com');

      return isHealthy;
    } catch (error) {
      console.error('[CRAWL] Session health check failed:', error);
      return false;
    } finally {
      await checkPage.close().catch((error) => {
        console.error('[CRAWL] Error closing health check page:', error);
      });
    }
  }

  /**
   * Processes a single page and extracts its content.
   * @param context - The browser context
   * @param url - The URL to process
   * @returns The crawl result or null if skipped
   */
  async processPage(context: BrowserContext, url: string): Promise<CrawlResult | null> {
    const page = await context.newPage();

    try {
      // Navigate to the page
      await page.goto(url, {
        waitUntil: 'networkidle',
        timeout: this.config.timeoutMs,
      });

      // Check if we were redirected to login
      const currentUrl = page.url();
      if (currentUrl.includes('login.dingtalk.com')) {
        console.log(`[CRAWL] Redirected to login page from ${url}`);
        return null;
      }

      // Wait for content to load
      await page.waitForSelector(this.config.contentSelector, {
        timeout: this.config.timeoutMs,
      });

      // Extract page data
      const title = await page.title();
      const html = await page.content();

      return {
        url,
        html,
        title,
      };
    } catch (error) {
      throw error;
    } finally {
      await page.close().catch((error) => {
        console.error('[CRAWL] Error closing page:', error);
      });
    }
  }

  /**
   * Extracts links from the HTML content of a page.
   * This is a helper method that extracts links without needing a Page object.
   */
  private async extractLinksFromResult(result: CrawlResult): Promise<string[]> {
    // Use a temporary page to extract links from HTML
    if (!this.browser) {
      return [];
    }

    const context = await this.browser.newContext();
    const page = await context.newPage();

    try {
      // Set the HTML content
      await page.setContent(result.html);

      // Extract links
      const links = await this.extractLinks(page, result.url);

      return links;
    } catch (error) {
      console.error('[CRAWL] Error extracting links from result:', error);
      return [];
    } finally {
      await page.close().catch((error) => {
        console.error('[CRAWL] Error closing page during link extraction:', error);
      });
      await context.close().catch((error) => {
        console.error('[CRAWL] Error closing context during link extraction:', error);
      });
    }
  }

  /**
   * Normalizes a URL by removing fragments, trailing slashes, and query parameters.
   * @param url - The URL to normalize
   * @returns The normalized URL
   */
  private normalizeUrl(url: string): string {
    try {
      const parsed = new URL(url);

      // Normalize domain: developers.dingtalk.com → open.dingtalk.com
      if (parsed.hostname === 'developers.dingtalk.com') {
        parsed.hostname = 'open.dingtalk.com';
      }

      // Remove query parameters (utm_*, etc.)
      const searchParams = new URLSearchParams(parsed.search);
      for (const key of Array.from(searchParams.keys())) {
        if (key.startsWith('utm_')) {
          searchParams.delete(key);
        }
      }
      parsed.search = searchParams.toString() ? '?' + searchParams.toString() : '';

      // Remove hash fragment
      parsed.hash = '';

      // Remove trailing slash from pathname
      let pathname = parsed.pathname;
      if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }
      parsed.pathname = pathname;

      return parsed.toString();
    } catch (error) {
      // If URL parsing fails, return original
      return url;
    }
  }

  /**
   * Checks if a URL is allowed based on domain and section allowlist.
   * @param url - The URL to check
   * @returns True if the URL is allowed
   */
  private isAllowedUrl(url: string): boolean {
    try {
      const parsed = new URL(url);

      // Only allow open.dingtalk.com domain
      if (!parsed.hostname.includes('open.dingtalk.com')) {
        return false;
      }

      // Block open-dev.dingtalk.com
      if (parsed.hostname === 'open-dev.dingtalk.com') {
        return false;
      }

      // Check if path starts with /document/{section}/ and section is in allowlist
      const pathMatch = parsed.pathname.match(/^\/document\/([^\/]+)/);
      if (!pathMatch) {
        return false;
      }

      const section = pathMatch[1];
      return this.config.sections.includes(section);
    } catch (error) {
      return false;
    }
  }

  /**
   * Extracts all hrefs from the content area of a page.
   * @param page - The Playwright page object
   * @returns Array of extracted URLs
   */
  private async extractLinks(page: Page, baseUrl: string): Promise<string[]> {
    const links = await page.evaluate(
      ({ selector, base }) => {
        const results: string[] = [];

        const contentArea = document.querySelector(selector);
        if (!contentArea) {
          return results;
        }

        const anchors = contentArea.querySelectorAll('a[href]');

        for (const anchor of anchors) {
          const href = anchor.getAttribute('href');
          if (href) {
            try {
              const absoluteUrl = new URL(href, base).toString();
              results.push(absoluteUrl);
            } catch {
            }
          }
        }

        return results;
      },
      { selector: this.config.contentSelector, base: baseUrl }
    );

    return links;
  }

  /**
   * Saves the current crawl state to disk.
   */
  private saveCrawlState(): void {
    try {
      const stateJson = JSON.stringify(this.state, null, 2);
      fs.writeFileSync(this.config.crawlStatePath, stateJson, 'utf-8');
    } catch (error) {
      console.error('[CRAWL] Failed to save crawl state:', error);
    }
  }

  /**
   * Loads a previously saved crawl state from disk.
   * @returns The saved state or null if not found
   */
  private loadCrawlState(): CrawlState | null {
    try {
      const content = fs.readFileSync(this.config.crawlStatePath, 'utf-8');
      const state = JSON.parse(content) as CrawlState;

      // Validate state structure
      if (
        Array.isArray(state.visited) &&
        Array.isArray(state.queue) &&
        Array.isArray(state.failed)
      ) {
        return state;
      }

      return null;
    } catch (error) {
      // File doesn't exist or is invalid
      return null;
    }
  }

  /**
   * Applies rate limiting delay between page requests.
   */
  private async delay(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, this.config.rateLimitMs);
    });
  }

  /**
   * Gets the current crawl state (for testing purposes).
   */
  getState(): CrawlState {
    return { ...this.state };
  }

  /**
   * Gets the current section statistics (for testing purposes).
   */
  getSectionStats(): Map<string, number> {
    return new Map(this.sectionStats);
  }
}

/**
 * Creates a new Crawler instance with the given configuration.
 * @param config - The crawler configuration
 * @returns A new Crawler instance
 */
export function createCrawler(config: Config): Crawler {
  return new Crawler(config);
}
