# Machines Shopify Scraper

A small Playwright workflow for extracting product color options and their matching gallery images from Machines Malaysia product pages.

## Requirements

- Node.js 20+
- npm
- Chromium installed through Playwright

## Setup

```bash
npm install
npx playwright install chromium
```

## Extract colors

Run a dry-run first. This reads `products.json`, checks each Shopify product's `.js` endpoint, opens the product page, reads `[data-option="Color"]`, selects each color and captures a loaded image from:

```css
.product__media.media.media--transparent img
```

```bash
npm run extract:colors
```

The result is written to `color-extraction-report.json`. A dry-run does not modify `products.json`.

Process one product while debugging:

```bash
npm run extract:colors -- --product "iPhone 18 Pro" --headed
```

After reviewing the report, write successful mappings:

```bash
npm run extract:colors:write
```

Or run with a visible browser and write the result:

```bash
npm run extract:colors -- --write --headed
```

## Safety and data rules

- The existing `products.json` structure and version are preserved.
- Only products with at least one successfully extracted color are updated.
- Existing color data is preserved when extraction fails or is skipped.
- Partial and failed mappings are recorded in `color-extraction-report.json`.
- The extractor does not guess missing image URLs or infer colors from product titles.
- Always inspect the report before using `--write`.

## Output shape

Each extracted color is stored as:

```json
{
  "name": "Color name",
  "img_src": "https://..."
}
```
