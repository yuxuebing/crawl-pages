import type { Page } from 'playwright';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { mkdir, writeFile, access } from 'fs/promises';
import { dirname, join } from 'path';
import type { Config } from './config.js';

export interface ExtractedContent {
  url: string;
  title: string;
  markdown: string;
  sourceLinks: string[];
  section: string;
  crawledAt: string;
}

function createTurndownService(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  });
  turndown.use(gfm);
  return turndown;
}

function determineSectionFromUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split('/').filter(Boolean);
    if (pathParts.length > 1) {
      return pathParts[1];
    }
  } catch (error) {
    console.error('[EXTRACT] Error determining section from URL:', error);
  }
  return 'unknown';
}

function generateSlugFromUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split('/').filter(Boolean);
    if (pathParts.length > 0) {
      const lastPart = pathParts[pathParts.length - 1];
      if (lastPart) {
        return lastPart.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '-');
      }
    }
  } catch (error) {
    console.error('[EXTRACT] Error generating slug from URL:', error);
  }
  return 'index';
}

function generateYamlFrontmatter(content: ExtractedContent): string {
  const lines = [
    '---',
    `source_url: ${content.url}`,
    `title: ${content.title}`,
    `crawled_at: ${content.crawledAt}`,
    `section: ${content.section}`,
    '---',
    '',
  ];
  return lines.join('\n');
}

export async function findContentSelector(page: Page): Promise<string> {
  const selectors = ['.doc-content', '.markdown-body', 'article', '[class*="content"]'];
  
  for (const selector of selectors) {
    try {
      const element = await page.locator(selector).first();
      const isVisible = await element.isVisible().catch((error) => {
        console.error(`[EXTRACT] Error checking visibility for ${selector}:`, error);
        return false;
      });
      if (isVisible) {
        return selector;
      }
    } catch (error) {
      console.error(`[EXTRACT] Error locating element ${selector}:`, error);
    }
  }

  console.warn('[EXTRACT] Warning: No content selector found, falling back to body');
  return 'body';
}

async function clickExpandableElements(page: Page, contentSelector: string): Promise<void> {
  const expandableSelectors = [
    '[class*="expand"]',
    '[class*="accordion"]',
    '[class*="collapse"]',
    '[class*="toggle"]',
    'details',
    'summary',
    '[aria-expanded]',
    '[class*="tab"]',
    '[class*="show-more"]',
    '[class*="load-more"]',
  ];

  for (const selector of expandableSelectors) {
    try {
      const elements = await page.locator(`${contentSelector} ${selector}`).all();
      for (const element of elements) {
        const isVisible = await element.isVisible().catch((error) => {
          console.error(`[EXTRACT] Error checking visibility for expandable ${selector}:`, error);
          return false;
        });
        if (isVisible) {
          await element.click().catch((error) => {
            console.error(`[EXTRACT] Error clicking expandable ${selector}:`, error);
          });
          await page.waitForTimeout(100);
        }
      }
    } catch (error) {
      console.error(`[EXTRACT] Error processing expandable ${selector}:`, error);
    }
  }
}

async function extractSourceLinks(page: Page, contentSelector: string): Promise<string[]> {
  const links = await page.locator(`${contentSelector} a[href]`).all();
  const sourceLinks: string[] = [];

  for (const link of links) {
    try {
      const href = await link.getAttribute('href');
      if (href && href.includes('open.dingtalk.com/document/')) {
        sourceLinks.push(href);
      }
    } catch (error) {
      console.error('[EXTRACT] Error extracting link href:', error);
    }
  }

  return [...new Set(sourceLinks)];
}

async function extractTitle(page: Page): Promise<string> {
  const titleFromTag = await page.locator('title').textContent().catch((error) => {
    console.error('[EXTRACT] Error getting title tag:', error);
    return null;
  });
  if (titleFromTag) {
    return titleFromTag.trim();
  }

  const titleFromH1 = await page.locator('h1').first().textContent().catch((error) => {
    console.error('[EXTRACT] Error getting H1 title:', error);
    return null;
  });
  if (titleFromH1) {
    return titleFromH1.trim();
  }

  return 'Untitled';
}

export async function extractContent(
  page: Page,
  url: string,
  config: Config
): Promise<ExtractedContent> {
  await page.waitForLoadState('networkidle');

  const contentSelector = config.contentSelector || await findContentSelector(page);
  await page.waitForSelector(contentSelector, { timeout: config.timeoutMs });

  await clickExpandableElements(page, contentSelector);

  const title = await extractTitle(page);
  const section = determineSectionFromUrl(url);
  const crawledAt = new Date().toISOString();

  const contentHtml = await page.locator(contentSelector).first().innerHTML();
  
  const sourceLinks = await extractSourceLinks(page, contentSelector);

  const turndown = createTurndownService();
  let markdown = turndown.turndown(contentHtml);

  const frontmatter = generateYamlFrontmatter({
    url,
    title,
    markdown: '',
    sourceLinks,
    section,
    crawledAt,
  });

  markdown = frontmatter + markdown;

  return {
    url,
    title,
    markdown,
    sourceLinks,
    section,
    crawledAt,
  };
}

export async function saveContent(
  content: ExtractedContent,
  outputDir: string
): Promise<string> {
  const sectionDir = join(outputDir, content.section);
  await mkdir(sectionDir, { recursive: true });

  let slug = generateSlugFromUrl(content.url);
  let filePath = join(sectionDir, `${slug}.md`);

  let counter = 1;
  while (await fileExists(filePath)) {
    const hashSuffix = Math.random().toString(36).substring(2, 8);
    filePath = join(sectionDir, `${slug}-${hashSuffix}.md`);
    counter++;
    if (counter > 100) {
      throw new Error(`Too many filename collisions for ${content.url}`);
    }
  }

  await writeFile(filePath, content.markdown, 'utf-8');
  return filePath;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    return false;
  }
}
