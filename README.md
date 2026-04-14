# DingTalk Documentation Scraper

A TypeScript/Playwright CLI tool that authenticates to DingTalk's documentation site, crawls all linked pages, and extracts content as structured Markdown files — optimized for LLM/AI context ingestion with source links preserved for verification.

## Features

- **QR Code Authentication** — Authenticate via DingTalk mobile app scan
- **Session Persistence** — Save and reuse authentication state
- **BFS Crawling** — Breadth-first search with URL deduplication
- **Checkpoint/Resume** — Save crawl state and resume later
- **SPA Content Extraction** — Wait for dynamic content, handle accordions/tabs
- **Markdown Conversion** — HTML to Markdown with Turndown.js + GFM tables
- **YAML Frontmatter** — Metadata (source_url, title, crawled_at, section) on each file
- **Rate Limiting** — Configurable delay between requests (default 2s)
- **Domain Scoping** — Only crawl allowed sections

## Installation

```bash
npm install
```

This will install:
- Playwright (browser automation)
- Turndown.js (HTML to Markdown)
- Commander.js (CLI framework)
- TypeScript & tsx (TypeScript execution)
- Vitest (testing)

## Usage

### 1. Authenticate (One-time)

First, authenticate with your DingTalk account:

```bash
npm run auth
```

This will:
1. Open a browser window
2. Navigate to DingTalk documentation
3. Show a QR code
4. **Scan the QR code with your DingTalk mobile app**
5. Save authentication state to `auth.json`

### 2. Crawl Documentation

Crawl pages from a seed URL:

```bash
# Crawl with default settings
npm run crawl

# Crawl specific seed URL with 5 page limit
npm run crawl -- --seed https://open.dingtalk.com/document/dingstart/start-overview --max-pages 5

# Crawl multiple sections
npm run crawl -- --sections dingstart,orgapp --max-pages 20

# Custom output directory
npm run crawl -- --output ./my-docs --max-pages 10

# Faster crawling (1 second delay)
npm run crawl -- --rate-limit 1000 --max-pages 50

# Reset and start fresh (clear cache)
npm run crawl -- --reset --max-pages 5
```

### CLI Options

| Flag | Description | Default |
|------|-------------|---------|
| `--auth-only` | Run authentication flow only | - |
| `--seed <url>` | Starting URL(s) for crawl | `https://open.dingtalk.com/document/dingstart/start-overview` |
| `--max-pages <n>` | Maximum pages to crawl | `Infinity` (unlimited) |
| `--sections <list>` | Comma-separated section allowlist | `dingstart` |
| `--rate-limit <ms>` | Delay between pages (milliseconds) | `2000` |
| `--output <dir>` | Output directory | `./output` |
| `--reset` | Clear crawl state and start fresh | `false` |
| `--help` | Show help information | - |

### Examples

```bash
# Quick test crawl (5 pages)
npm run crawl -- --max-pages 5

# Full crawl of dingstart section
npm run crawl -- --sections dingstart

# Crawl with custom seed
npm run crawl -- --seed https://open.dingtalk.com/document/orgapp/quickstart --max-pages 10

# Resume interrupted crawl (automatic, no flag needed)
npm run crawl

# Force fresh crawl (ignore previous state)
npm run crawl -- --reset --max-pages 20
```

## Output Structure

```
output/
├── dingstart/
│   ├── start-overview.md
│   ├── develop-miniapp-fe.md
│   ├── configure-web-application.md
│   └── ...
├── orgapp/
│   └── ...
└── manifest.json
```

### Markdown Files

Each `.md` file includes YAML frontmatter:

```yaml
---
source_url: https://open.dingtalk.com/document/dingstart/start-overview
title: 模块总览 - 钉钉开放平台
crawled_at: 2026-04-14T05:48:04.768Z
section: dingstart
---

# 模块总览

Content here...
```

### Manifest

`manifest.json` contains crawl metadata:

```json
{
  "version": "1.0",
  "crawledAt": "2026-04-14T05:48:04.768Z",
  "totalPages": 5,
  "sections": {
    "dingstart": 5
  },
  "seedUrls": [
    "https://open.dingtalk.com/document/dingstart/start-overview"
  ],
  "files": [
    {
      "path": "output/dingstart/start-overview.md",
      "sourceUrl": "https://open.dingtalk.com/document/dingstart/start-overview",
      "title": "模块总览 - 钉钉开放平台",
      "crawledAt": "2026-04-14T05:48:04.768Z"
    }
  ],
  "failedUrls": []
}
```

## Checkpoint/Resume

The crawler automatically saves state to `.crawl-state.json`:

- **Visited URLs** — Won't re-crawl already processed pages
- **Queue** — Remaining URLs to crawl
- **Failed URLs** — Pages that failed (will retry)

To resume a crawl, simply run the crawl command again. It will pick up where it left off.

To start fresh, use `--reset` flag:

```bash
npm run crawl -- --reset --max-pages 10
```

Or manually delete the state file:

```bash
rm .crawl-state.json
```

## Authentication

Authentication state is saved to `auth.json`. This file contains:
- Cookies for open.dingtalk.com
- LocalStorage data
- Session information

**Security Note:** Keep `auth.json` secure — it contains your authenticated session.

### Re-authenticate

If authentication expires:

```bash
# Remove old auth
rm auth.json

# Re-authenticate
npm run auth
```

## Configuration

Default configuration can be modified in `src/config.ts`:

```typescript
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
```

## Troubleshooting

### Authentication Issues

**Problem:** "No valid authentication found"

**Solution:**
```bash
# Re-authenticate
rm auth.json
npm run auth
```

### Crawl Stops Early

**Problem:** Crawl finishes immediately without processing pages

**Possible causes:**
1. Already visited all URLs in cache — use `--reset`
2. Section filtering too restrictive — check `--sections` flag
3. Authentication expired — re-authenticate

### TypeScript Errors

```bash
# Check compilation
npx tsc --noEmit

# Run tests
npm test
```

### Rate Limiting

If you encounter rate limiting or connection issues:

```bash
# Increase delay between requests
npm run crawl -- --rate-limit 5000 --max-pages 10
```

## Development

### Run Tests

```bash
npm test
```

### Build

```bash
npx tsc
```

### Project Structure

```
.
├── src/
│   ├── auth.ts           # QR authentication & session management
│   ├── crawler.ts        # BFS crawler with checkpoint/resume
│   ├── extractor.ts      # HTML to Markdown conversion
│   ├── config.ts         # Configuration & CLI parsing
│   ├── main.ts           # CLI entry point
│   └── config.test.ts    # Unit tests
├── output/               # Crawled markdown files
├── auth.json            # Authentication state (gitignored)
├── .crawl-state.json    # Crawl checkpoint (gitignored)
└── package.json
```

## License

ISC

## Notes

- The crawler respects DingTalk's rate limits. Be mindful when crawling large numbers of pages.
- Source URLs are preserved in markdown files for attribution and verification.
- Images are not downloaded — they remain as CDN URLs in the markdown.
- The tool preserves Chinese content without translation.
