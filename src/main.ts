#!/usr/bin/env node

import { chromium, Browser } from 'playwright';
import { mkdir, writeFile } from 'fs/promises';
import { existsSync, unlinkSync } from 'fs';
import { join } from 'path';
import { loadConfig, Config } from './config.js';
import { authenticate, hasValidAuth, createAuthenticatedContext } from './auth.js';
import { Crawler, CrawlResult } from './crawler.js';
import { extractContent, saveContent, ExtractedContent } from './extractor.js';

interface ManifestFile {
  path: string;
  sourceUrl: string;
  title: string;
  crawledAt: string;
}

interface Manifest {
  version: string;
  crawledAt: string;
  totalPages: number;
  sections: Record<string, number>;
  seedUrls: string[];
  files: ManifestFile[];
  failedUrls: string[];
}

interface CrawlStats {
  totalPages: number;
  sections: Record<string, number>;
  files: ManifestFile[];
  failedUrls: string[];
}

let crawlerInstance: Crawler | null = null;
let browserInstance: Browser | null = null;
let isShuttingDown = false;

async function generateManifest(
  config: Config,
  stats: CrawlStats,
  outputDir: string
): Promise<void> {
  const manifest: Manifest = {
    version: '1.0',
    crawledAt: new Date().toISOString(),
    totalPages: stats.totalPages,
    sections: stats.sections,
    seedUrls: config.seedUrls,
    files: stats.files,
    failedUrls: stats.failedUrls,
  };

  const manifestPath = join(outputDir, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  console.log(`[SAVE] Manifest saved to: ${manifestPath}`);
}

function printSummary(stats: CrawlStats, outputDir: string): void {
  const totalSections = Object.keys(stats.sections).length;
  const totalFailures = stats.failedUrls.length;

  console.log(`\n========================================`);
  console.log(`Crawl complete: ${stats.totalPages} pages in ${totalSections} sections, ${totalFailures} failures, output in ${outputDir}/`);
  console.log(`========================================`);
}

async function handleShutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`\n[CRAWL] Received ${signal}. Saving crawl state...`);

  if (browserInstance) {
    try {
      await browserInstance.close();
    } catch (error) {
      console.error('[CRAWL] Error closing browser during shutdown:', error);
    }
    browserInstance = null;
  }

  console.log('[CRAWL] Crawl interrupted. Resume with same command to continue.');
  process.exit(0);
}

function setupSignalHandlers(): void {
  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
}

async function runAuthOnly(config: Config): Promise<void> {
  console.log('[AUTH] Starting authentication flow...');
  console.log('[AUTH] This will open a browser for QR code scanning.');

  try {
    await authenticate(config);
    console.log('[AUTH] Authentication successful! State saved.');
    console.log('[AUTH] You can now run the crawler without --auth-only.');
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[AUTH] Authentication failed: ${message}`);
    process.exit(1);
  }
}

async function runCrawl(config: Config): Promise<void> {
  if (config.reset) {
    console.log('[CRAWL] Reset flag detected, clearing crawl state...');
    if (existsSync(config.crawlStatePath)) {
      unlinkSync(config.crawlStatePath);
      console.log('[CRAWL] Crawl state cleared');
    }
  }

  console.log('[AUTH] Checking authentication state...');
  const hasAuth = await hasValidAuth(config);

  if (!hasAuth) {
    console.error('[AUTH] No valid authentication found.');
    console.error('[AUTH] Please run authentication first:');
    console.error(`       npm run auth`);
    process.exit(1);
  }

  console.log('[AUTH] Valid authentication found.');

  await mkdir(config.outputDir, { recursive: true });

  const stats: CrawlStats = {
    totalPages: 0,
    sections: {},
    files: [],
    failedUrls: [],
  };

  for (const section of config.sections) {
    stats.sections[section] = 0;
  }

  console.log('[CRAWL] Launching browser...');
  browserInstance = await chromium.launch({ headless: true });

  console.log('[CRAWL] Creating authenticated browser context...');
  const context = await createAuthenticatedContext(browserInstance, config);

  console.log('[CRAWL] Initializing crawler...');
  crawlerInstance = new Crawler(config);

  let authExpired = false;
  crawlerInstance.on('authExpired', () => {
    authExpired = true;
    console.error('\n[AUTH] Session expired. Run with --auth-only to re-authenticate.');
  });

  crawlerInstance.on('pageFailed', (url: string, error: string) => {
    console.error(`[CRAWL] Failed to process: ${url} - ${error}`);
    stats.failedUrls.push(url);
  });

  const pendingExtractions: Promise<void>[] = [];

  crawlerInstance.on('pageProcessed', (result: CrawlResult) => {
    if (isShuttingDown) return;

    console.log(`[EXTRACT] Processing: ${result.url}`);

    const extractionPromise = (async () => {
      try {
        const page = await context.newPage();

        try {
          await page.goto(result.url, {
            waitUntil: 'networkidle',
            timeout: config.timeoutMs,
          });

          const currentUrl = page.url();
          if (currentUrl.includes('login.dingtalk.com')) {
            console.error(`[AUTH] Session expired while processing ${result.url}`);
            authExpired = true;
            stats.failedUrls.push(result.url);
            await page.close();
            return;
          }

          const content = await extractContent(page, result.url, config);
          const filePath = await saveContent(content, config.outputDir);
          console.log(`[SAVE] Saved: ${filePath}`);

          stats.totalPages++;
          if (content.section && stats.sections[content.section] !== undefined) {
            stats.sections[content.section]++;
          }

          stats.files.push({
            path: filePath,
            sourceUrl: content.url,
            title: content.title,
            crawledAt: content.crawledAt,
          });
        } finally {
          await page.close().catch((error) => {
            console.error('[CRAWL] Error closing page:', error);
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[EXTRACT] Failed to extract ${result.url}: ${message}`);
        stats.failedUrls.push(result.url);
      }
    })();

    pendingExtractions.push(extractionPromise);
  });

  const crawlCompletePromise = new Promise<void>((resolve) => {
    crawlerInstance!.on('crawlComplete', () => {
      resolve();
    });
  });

  console.log('[CRAWL] Starting crawl...');
  console.log(`[CRAWL] Seed URLs: ${config.seedUrls.join(', ')}`);
  console.log(`[CRAWL] Sections: ${config.sections.join(', ')}`);
  console.log(`[CRAWL] Max pages: ${config.maxPages === Infinity ? 'unlimited' : config.maxPages}`);
  console.log(`[CRAWL] Rate limit: ${config.rateLimitMs}ms`);
  console.log('');

  const crawlPromise = crawlerInstance.start();

  try {
    await Promise.race([
      crawlCompletePromise,
      crawlPromise.then(() => {
        if (authExpired) {
          throw new Error('Auth expired');
        }
      }),
    ]);

    console.log('[CRAWL] Crawl loop complete, waiting for content extraction to finish...');
    await Promise.all(pendingExtractions);
    console.log(`[CRAWL] All ${pendingExtractions.length} extractions complete`);
  } catch (error) {
    if (authExpired) {
      if (browserInstance) {
        await browserInstance.close().catch((error) => {
          console.error('[CRAWL] Error closing browser after auth expiry:', error);
        });
      }
      process.exit(1);
    }
    throw error;
  }

  if (browserInstance) {
    await browserInstance.close();
    browserInstance = null;
  }

  console.log('\n[SAVE] Generating manifest...');
  await generateManifest(config, stats, config.outputDir);

  printSummary(stats, config.outputDir);

  process.exit(0);
}

async function main(): Promise<void> {
  setupSignalHandlers();

  const config = loadConfig();

  if (config.authOnly) {
    await runAuthOnly(config);
  } else {
    await runCrawl(config);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[ERROR] ${message}`);

  if (browserInstance) {
    browserInstance.close().catch((error) => {
      console.error('[ERROR] Error closing browser on main error:', error);
    });
  }

  process.exit(1);
});
