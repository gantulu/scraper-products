#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCTS_FILE = path.join(ROOT, "products.json");
const REPORT_FILE = path.join(ROOT, "color-extraction-report.json");
const COLOR_ROOT = '[data-option="Color"]';
const MEDIA_IMAGE = ".product__media.media.media--transparent img";

function argsOf(argv) {
  const args = { write: false, product: null, headed: false, slowMo: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") args.write = true;
    else if (arg === "--headed") args.headed = true;
    else if (arg === "--product") args.product = argv[++i] ?? null;
    else if (arg === "--slow-mo") args.slowMo = Number(argv[++i] ?? 0);
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function help() {
  console.log(`
Usage:
  npm run extract:colors
  npm run extract:colors -- --product "iPhone 18 Pro"
  npm run extract:colors:write
  npm run extract:colors -- --write --headed

Options:
  --write             Write successful mappings to products.json (default is dry-run).
  --product <name>    Process only products whose name contains this text.
  --headed            Show the browser while extracting.
  --slow-mo <ms>      Slow down browser actions for debugging.
  --help              Show this help.
`);
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function optionName(option) {
  return normalizeText(typeof option === "string" ? option : option?.name);
}

function uniqueByName(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = item.name.toLocaleLowerCase();
    if (!item.name || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function getShopifyProduct(productUrl) {
  const endpoint = new URL(productUrl);
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}.js`;
  endpoint.search = "";
  const response = await fetch(endpoint, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Shopify .js endpoint returned HTTP ${response.status}`);
  return response.json();
}

async function readColorChoices(page, shopifyProduct) {
  const roots = page.locator(COLOR_ROOT);
  const rootCount = await roots.count();
  if (!rootCount) throw new Error('Color selector [data-option="Color"] was not found.');

  const candidates = [];
  for (let rootIndex = 0; rootIndex < rootCount; rootIndex += 1) {
    const root = roots.nth(rootIndex);
    const interactive = root.locator(
      'input, button, [role="radio"], option, label, [data-value], [data-option-value]'
    );
    const count = await interactive.count();
    if (!count) {
      const name = normalizeText(
        (await root.getAttribute("data-value")) ||
        (await root.getAttribute("aria-label")) ||
        (await root.innerText().catch(() => ""))
      ).replace(/^Color\\s+/i, "");
      if (name) candidates.push({ name, locator: root });
      continue;
    }

    for (let i = 0; i < count; i += 1) {
      const item = interactive.nth(i);
      const name = normalizeText(
        (await item.getAttribute("data-value")) ||
        (await item.getAttribute("data-option-value")) ||
        (await item.getAttribute("aria-label")) ||
        (await item.getAttribute("value")) ||
        (await item.innerText().catch(() => ""))
      );
      if (name) candidates.push({ name, locator: item });
    }
  }

  const choices = uniqueByName(candidates);
  if (!choices.length) {
    const colorOption = (shopifyProduct.options ?? []).find(
      (option) => optionName(option).toLowerCase() === "color"
    );
    if (colorOption) {
      const variants = (shopifyProduct.variants ?? [])
        .map((variant) => [variant.option1, variant.option2, variant.option3].filter(Boolean))
        .flat();
      throw new Error(
        "Shopify product has a Color option, but no selectable values were found in the page selector. " +
        `Variant option values seen: ${[...new Set(variants)].join(", ") || "none"}`
      );
    }
    throw new Error("No color values could be read from the page selector.");
  }
  return choices;
}

async function clickColorChoice(choice) {
  const locator = choice.locator;
  const tag = await locator.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
  if (tag === "input") {
    const type = await locator.getAttribute("type");
    if (type === "radio" || type === "checkbox") {
      await locator.check({ force: true }).catch(async () => locator.click({ force: true }));
      return;
    }
  }
  await locator.click({ force: true });
}

async function readSelectedGalleryImage(page) {
  const images = page.locator(MEDIA_IMAGE);
  const count = await images.count();
  const candidates = [];

  for (let i = 0; i < count; i += 1) {
    const data = await images.nth(i).evaluate((img) => ({
      src: img.currentSrc || img.src || img.getAttribute("src") || "",
      alt: img.alt || "",
      visible: Boolean(img.getClientRects().length),
      complete: img.complete,
      naturalWidth: img.naturalWidth
    })).catch(() => null);

    if (!data?.src || !data.visible || !data.complete || data.naturalWidth === 0) continue;
    candidates.push(data);
  }

  const first = candidates[0];
  if (!first) return null;
  const parsed = new URL(first.src);
  if (!["http:", "https:"].includes(parsed.protocol)) return null;
  return { img_src: first.src, alt: first.alt, gallery_image_count: candidates.length };
}

async function extractProduct(browser, product) {
  const result = { product: product.name, url: product.url, status: "ok", colors: [], errors: [] };

  try {
    const shopifyProduct = await getShopifyProduct(product.url);
    const rawOptions = shopifyProduct.options ?? null;
    const rawVariants = Array.isArray(shopifyProduct.variants) ? shopifyProduct.variants : [];
    result.shopify_debug = {
      payload_keys: Object.keys(shopifyProduct),
      id: shopifyProduct.id ?? null,
      handle: shopifyProduct.handle ?? null,
      title: shopifyProduct.title ?? null,
      options_type: Array.isArray(rawOptions) ? "array" : typeof rawOptions,
      options_raw: rawOptions,
      variants_count: rawVariants.length,
      variant_sample: rawVariants.slice(0, 4).map((variant) => ({
        id: variant.id ?? null,
        title: variant.title ?? null,
        option1: variant.option1 ?? null,
        option2: variant.option2 ?? null,
        option3: variant.option3 ?? null,
        public_title: variant.public_title ?? null,
        featured_image: variant.featured_image ?? null,
        featured_media: variant.featured_media ?? null,
        image_id: variant.image_id ?? null
      })),
      images_count: Array.isArray(shopifyProduct.images) ? shopifyProduct.images.length : null,
      image_sample: Array.isArray(shopifyProduct.images) ? shopifyProduct.images.slice(0, 5) : null
    };
    const optionNames = (Array.isArray(rawOptions) ? rawOptions : []).map(optionName);
    const page = await browser.newPage();
    try {
      await page.goto(product.url, { waitUntil: "domcontentloaded", timeout: 45000 });
      result.page_debug = await page.evaluate(() => {
        const visible = (el) => Boolean(el.getClientRects().length);
        const productLinks = [...document.querySelectorAll('a[href*="/products/"]')]
          .filter(visible)
          .map((el) => ({
            text: (el.innerText || "").trim().replace(/\\s+/g, " ").slice(0, 100),
            aria: el.getAttribute("aria-label"),
            title: el.getAttribute("title"),
            href: el.href
          }))
          .filter((item) => item.href && !item.href.includes("/products/") === false)
          .slice(0, 80);
        const candidates = [...document.querySelectorAll(
          '[class*="swatch" i], [class*="color" i], [data-option], [data-value], [aria-label]'
        )]
          .filter(visible)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            class: typeof el.className === "string" ? el.className.slice(0, 160) : "",
            text: (el.innerText || "").trim().replace(/\\s+/g, " ").slice(0, 80),
            aria: el.getAttribute("aria-label"),
            title: el.getAttribute("title"),
            dataOption: el.getAttribute("data-option"),
            dataValue: el.getAttribute("data-value"),
            href: el.closest("a")?.href || null
          }))
          .filter((item) => item.text || item.aria || item.title || item.dataOption || item.dataValue || item.href)
          .slice(0, 120);
        const bodyText = (document.body?.innerText || "").replace(/\\s+/g, " ");
        const colorIndex = bodyText.toLowerCase().indexOf("color");
        return {
          documentTitle: document.title,
          productLinks,
          colorRelatedElements: candidates,
          colorTextContext: colorIndex >= 0 ? bodyText.slice(Math.max(0, colorIndex - 180), colorIndex + 600) : null
        };
      });
      await page.locator(COLOR_ROOT).first().waitFor({ state: "attached", timeout: 15000 });
      const choices = await readColorChoices(page, shopifyProduct);

      for (const choice of choices) {
        try {
          await clickColorChoice(choice);
          await page.waitForFunction(
            (expected) => {
              const current = document.querySelector(".color-name")?.textContent || "";
              return current.toLowerCase().includes(expected.toLowerCase());
            },
            choice.name,
            { timeout: 12000 }
          );
          await page.waitForTimeout(700);
          const image = await readSelectedGalleryImage(page);
          if (!image) {
            result.errors.push({ color: choice.name, error: "No loaded image found in the product gallery." });
            continue;
          }
          result.colors.push({ name: choice.name, img_src: image.img_src });
        } catch (error) {
          result.errors.push({ color: choice.name, error: error.message });
        }
      }
      result.colors = uniqueByName(result.colors);

      // One gallery URL cannot confidently identify multiple distinct colors.
      const imageOwners = new Map();
      for (const color of result.colors) {
        const owners = imageOwners.get(color.img_src) ?? [];
        owners.push(color.name);
        imageOwners.set(color.img_src, owners);
      }
      const ambiguousImages = new Set(
        [...imageOwners.entries()].filter(([, owners]) => owners.length > 1).map(([src]) => src)
      );
      for (const [img_src, owners] of imageOwners.entries()) {
        if (owners.length > 1) {
          result.errors.push({
            colors: owners,
            img_src,
            error: "Ambiguous mapping: the same gallery image was returned for multiple colors."
          });
        }
      }
      result.colors = result.colors.filter((color) => !ambiguousImages.has(color.img_src));

      if (!result.colors.length) result.status = "failed";
      else if (result.errors.length) result.status = "partial";
    } finally {
      await page.close();
    }
  } catch (error) {
    result.status = "failed";
    result.errors.push({ error: error.message });
  }
  return result;
}

async function main() {
  const args = argsOf(process.argv.slice(2));
  if (args.help) return help();

  const data = JSON.parse(await fs.readFile(PRODUCTS_FILE, "utf8"));
  if (!Array.isArray(data.products)) throw new Error("products.json must contain a products array.");

  const selected = data.products.filter((product) =>
    !args.product || product.name.toLowerCase().includes(args.product.toLowerCase())
  );
  if (!selected.length) throw new Error("No products matched --product.");

  const browser = await chromium.launch({ headless: !args.headed, slowMo: Math.max(0, args.slowMo) });
  const report = {
    generated_at: new Date().toISOString(),
    source_version: data.version,
    mode: args.write ? "write" : "dry-run",
    totals: { products: selected.length, success: 0, partial: 0, failed: 0, skipped: 0 },
    results: []
  };

  try {
    for (const product of selected) {
      console.log(`[extract] ${product.name}`);
      const result = await extractProduct(browser, product);
      report.results.push(result);
      report.totals[result.status] += 1;
      console.log(`  ${result.status}: ${result.colors.length} color(s)`);
    }
  } finally {
    await browser.close();
  }

  if (args.write) {
    const byUrl = new Map(report.results.map((item) => [item.url, item]));
    for (const product of data.products) {
      const extracted = byUrl.get(product.url);
      // Never erase existing color data when extraction failed or was skipped.
      if (extracted?.colors.length) product.color = extracted.colors;
    }
    await fs.writeFile(PRODUCTS_FILE, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }

  await fs.writeFile(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nReport: ${path.relative(ROOT, REPORT_FILE)}`);
  console.log(`Mode: ${report.mode}`);
  console.log(`Totals: ${JSON.stringify(report.totals)}`);
  if (!args.write) console.log("Dry-run only. Use --write to update products.json.");
}

main().catch((error) => {
  console.error(`[fatal] ${error.message}`);
  process.exitCode = 1;
});
