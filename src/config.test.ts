import { describe, it, expect } from 'vitest';
import { loadConfig, DEFAULT_CONFIG } from './config.js';

describe('loadConfig', () => {
  it('should return default config when no arguments are provided', () => {
    const config = loadConfig(['node', 'test.js']);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  it('should override defaults with CLI flags', () => {
    const argv = [
      'node',
      'test.js',
      '--auth-only',
      '--seed', 'https://example.com/1',
      '--seed', 'https://example.com/2',
      '--max-pages', '10',
      '--sections', 'sec1,sec2',
      '--rate-limit', '500',
      '--output', './custom-output'
    ];

    const config = loadConfig(argv);

    expect(config.authOnly).toBe(true);
    expect(config.seedUrls).toEqual(['https://example.com/1', 'https://example.com/2']);
    expect(config.maxPages).toBe(10);
    expect(config.sections).toEqual(['sec1', 'sec2']);
    expect(config.rateLimitMs).toBe(500);
    expect(config.outputDir).toBe('./custom-output');
  });

  it('should use default seedUrls if --seed is not provided', () => {
    const argv = ['node', 'test.js', '--max-pages', '5'];
    const config = loadConfig(argv);
    expect(config.seedUrls).toEqual(DEFAULT_CONFIG.seedUrls);
    expect(config.maxPages).toBe(5);
  });
});
