#!/usr/bin/env node
// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { chromium } from 'playwright';
import { DEFAULT_BROWSER_STATE_PATH } from '../lib/uk/auto-submitter.mjs';

const statePath = process.argv[2] || DEFAULT_BROWSER_STATE_PATH;
fs.mkdirSync(path.dirname(statePath), { recursive: true });

console.log('Opening Chromium for one-time Reed.co.uk sign-in...');
console.log('Please sign into your Reed.co.uk account in the browser window.');

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
});
const page = await context.newPage();
await page.goto('https://www.reed.co.uk/account/signin', { waitUntil: 'domcontentloaded' });

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await rl.question('\nPress ENTER here once you are signed into Reed.co.uk in the browser window... ');
rl.close();

await context.storageState({ path: statePath });
await browser.close();
console.log(`Saved authenticated session state to: ${statePath}`);
