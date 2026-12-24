// Worker thread for parallel checks (cli/check-state.js inWorkers): rebuilds
// the state provider from its spec, owns one browser, checks one state per
// message.
import { parentPort, workerData } from 'node:worker_threads';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { checkState } from './check-state.js';

const { spec, viewport, checkOptions } = workerData;
const provider = (await import(spec.module))[spec.name](...spec.args);
let browser = null;
const freshContext = async () => {
  if (!browser?.isConnected()) {
    await browser?.close().catch(() => {});
    browser = await chromium.launch(launchOptions());
  }
  return browser.newContext({ viewport });
};
const byPage = new Map();

parentPort.on('message', async ({ i, pageUrl, stateId, close }) => {
  if (close) { await browser?.close().catch(() => {}); parentPort.postMessage({ closed: true }); return; }
  if (!byPage.has(pageUrl)) byPage.set(pageUrl, await provider.states(pageUrl));
  const state = byPage.get(pageUrl).find((s) => s.id === stateId);
  const result = state ? await checkState(state, freshContext, { checkOptions }) : { status: 'error', error: `state ${stateId} not found in the worker`, seconds: 0 };
  parentPort.postMessage({ i, result });
});
