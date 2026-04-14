import { Command } from 'commander';

export interface Config {
  seedUrls: string[];
  sections: string[];
  maxPages: number;
  rateLimitMs: number;
  outputDir: string;
  authStatePath: string;
  crawlStatePath: string;
  contentSelector: string;
  timeoutMs: number;
  authOnly: boolean;
  reset: boolean;
}

export const DEFAULT_CONFIG: Config = {
  seedUrls: ['https://open.dingtalk.com/document/dingstart/start-overview'],
  sections: ['dingstart'],
  maxPages: Infinity,
  rateLimitMs: 2000,
  outputDir: './output',
  authStatePath: './auth.json',
  crawlStatePath: './.crawl-state.json',
  contentSelector: '.doc-content, .markdown-body, #doc-content',
  timeoutMs: 30000,
  authOnly: false,
  reset: false,
};

export function loadConfig(argv: string[] = process.argv): Config {
  const program = new Command();

  program
    .option('--auth-only', 'run only authentication flow', false)
    .option('--seed <url>', 'add seed URL (can be repeated)', (val, memo: string[]) => {
      memo.push(val);
      return memo;
    }, [] as string[])
    .option('--max-pages <n>', 'limit pages to crawl', (val) => parseInt(val, 10))
    .option('--sections <list>', 'comma-separated section allowlist', (val) => val.split(','))
    .option('--rate-limit <ms>', 'delay between pages in milliseconds', (val) => parseInt(val, 10))
    .option('--output <dir>', 'output directory')
    .option('--reset', 'reset crawl state and start fresh', false);

  program.parse(argv);

  const options = program.opts();

  const config: Config = {
    ...DEFAULT_CONFIG,
    authOnly: options.authOnly ?? DEFAULT_CONFIG.authOnly,
    seedUrls: options.seed && options.seed.length > 0 ? options.seed : DEFAULT_CONFIG.seedUrls,
    maxPages: options.maxPages ?? DEFAULT_CONFIG.maxPages,
    sections: options.sections ?? DEFAULT_CONFIG.sections,
    rateLimitMs: options.rateLimit ?? DEFAULT_CONFIG.rateLimitMs,
    outputDir: options.output ?? DEFAULT_CONFIG.outputDir,
    reset: options.reset ?? DEFAULT_CONFIG.reset,
  };

  return config;
}
