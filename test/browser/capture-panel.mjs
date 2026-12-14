import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function capturePanel(page, width, key, area = page.locator('.card.rt:has(#adaptive-panel)')) {
  const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
  if (!dir) return;
  await area.waitFor();
  await page.getByText('Loading run history…', { exact: true }).waitFor({ state: 'hidden' });
  // A refresh can replace the panel. Resolve and measure its current node in the same frame.
  const bounds = await page.waitForFunction(id => {
    const node = document.getElementById(id);
    const rect = node?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return false;
    const overflow = Math.max(node.scrollWidth - node.clientWidth, document.documentElement.scrollWidth - innerWidth);
    return { overflow, clip: { x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height } };
  }, await area.getAttribute('id'));
  const { overflow, clip } = await bounds.jsonValue();
  await bounds.dispose();
  assert.ok(overflow <= 1, key + ' overflow ' + overflow);
  await page.screenshot({ animations: 'disabled', fullPage: true, clip, path: join(dir, key + '-' + width + '.png') });
}
