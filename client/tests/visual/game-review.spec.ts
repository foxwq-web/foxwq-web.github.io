import { readFile } from 'node:fs/promises';
import { test, expect } from 'playwright/test';

test('a history review opens player cards while its URL works in a new tab without a Fox session', async ({ page, context }) => {
  let releaseRecord!: () => void;
  const record = new Promise<void>(resolve => { releaseRecord = resolve; });
  await context.route('https://h5.foxwq.com/**/YHWQFetchChess?*', async route => {
    await record;
    await route.fulfill({ json: { result: 0, chess: '(;GM[1]SZ[19]PB[hmm5678]PW[黑白双杀29]RE[B+R];B[pd];W[dp])' } });
  });
  await page.goto('/?dev-screen=matchmaking');
  const lobbyPlayer = page.locator('#matchmaking-player .player-name');
  await lobbyPlayer.click();
  const card = page.getByRole('dialog');
  const historyLink = card.getByRole('row').filter({ hasText: 'hmm5678' }).getByRole('link');
  const url = new URL((await historyLink.getAttribute('href'))!, page.url()).href;
  const prefetched = await page.evaluateHandle(async path => {
    const { PlayerInfoStore }: typeof import('../../src/player-info') = await import(path);
    const uids: number[] = [];
    const prefetch = PlayerInfoStore.prototype.prefetch;
    PlayerInfoStore.prototype.prefetch = function (uid, ...args) {
      uids.push(uid);
      return prefetch.call(this, uid, ...args);
    };
    return uids;
  }, '/src/player-info.ts');
  try {
    await historyLink.click();
    await expect(page).toHaveURL(url);
    await expect.poll(() => prefetched.jsonValue()).toEqual([533723285, 531127799]);
  } finally {
    releaseRecord();
  }

  await expect(page.locator('#game-result')).toHaveText('B+R');
  await expect(card).toBeHidden();
  for (const [color, name] of [['black', 'hmm5678'], ['white', '黑白双杀29']]) {
    const player = page.locator(`#${color}-player`).getByRole('button', { name });
    await player.click();
    await expect(card.getByRole('heading')).toContainText(name);
    if (color === 'white') await expect(card.locator('tbody tr')).toHaveCount(20);
    await page.keyboard.press('Escape');
  }

  await page.goBack();
  await expect(lobbyPlayer).toBeVisible();
  await page.goForward();
  await expect(page.locator('.player-panel .player-name')).toHaveCount(2);

  const direct = await context.newPage();
  await direct.goto(url);
  await expect(direct.locator('#game-result')).toHaveText('B+R');
  await expect(direct.locator('#black-player-name')).toHaveText('hmm5678');
  await expect(direct.locator('#white-player-name')).toHaveText('黑白双杀29');
  await expect(direct.locator('.player-panel .player-name')).toHaveCount(0);
  await direct.locator('#review-previous').click();
  await expect(direct.locator('#review-next')).toBeEnabled();
});

test('review changes the URL on demand and keeps player cards and the connected lobby', async ({ page }) => {
  await page.goto('/?dev-screen=finished-resign');
  await expect(page.locator('#game-result')).toHaveText('W+R');
  expect(new URL(page.url()).pathname).toBe('/play');
  await expect(page.locator('.player-panel img.player-flag')).toHaveCount(0);
  await expect(page.locator('#black-player-name .player-rank')).toHaveCSS('color', 'rgb(170, 170, 170)');
  await page.locator('#review-previous').click();
  await expect(page).toHaveURL(/\/game\/[A-Za-z0-9_-]{11}\?/);
  await expect(page.locator('.player-panel img.player-flag')).toHaveCount(0);
  await page.locator('#black-player-name').click();
  await expect(page.locator('.player-info')).toBeVisible();
  await expect(page.locator('.player-info h2 .player-flag + span + .player-rank')).toHaveCSS('color', 'rgb(170, 170, 170)');
  await expect(page.locator('.player-info .history-rank .player-rank').first()).toHaveCSS('color', 'rgb(231, 231, 231)');
  await expect(page.locator('.player-info-games tbody tr')).toHaveCount(20);
  await page.keyboard.press('Escape');
  await page.locator('#quit-room').click();
  await expect(page.locator('#time-controls')).toBeVisible();
  await expect(page.locator('#matchmaking-player .player-flag')).toHaveCount(0);
  await expect(page.locator('#matchmaking-player .player-rank')).toHaveCSS('color', 'rgb(170, 170, 170)');
  await expect(page.locator('#login-form')).toBeHidden();
  await expect(page).toHaveURL(/\/matchmaking\?/);
  expect(new URL(page.url()).searchParams.has('move')).toBe(false);
});

test('reloading a game review restores its position with offline player labels', async ({ page }) => {
  await page.goto('/?dev-screen=finished-resign');
  await page.locator('#review-previous').click();
  await expect(page).toHaveURL(/\/game\/[A-Za-z0-9_-]{11}\?/);
  const url = page.url();
  await page.reload();
  await expect(page.locator('#game-result')).toHaveText('W+R');
  await expect(page.locator('#black-player-name')).toHaveJSProperty('tagName', 'SPAN');
  await expect(page.locator('.player-panel .player-name')).toHaveCount(0);
  await expect(page.locator('.player-panel img.player-flag')).toHaveCount(0);
  await expect(page.locator('#black-player-name .player-rank')).toHaveCSS('color', 'rgb(170, 170, 170)');
  expect(page.url()).toBe(url);
});

test('resignation makes review and download usable before the server replies', async ({ page }) => {
  await page.clock.install();
  await page.goto('/?dev-screen=resign-delayed');
  await page.getByRole('button', { name: 'Resign', exact: true }).click();
  await expect(page.locator('#game-state-heading')).toBeHidden();
  await page.getByRole('button', { name: 'Confirm resignation' }).click();

  const title = page.locator('#game-state-title');
  await expect(title).toHaveText('Game over: B+R');
  await expect(page.locator('#game-result')).toBeVisible();
  await expect(page.locator('#primary-actions')).toBeHidden();
  await expect(page.locator('#quit-room')).toBeVisible();
  await expect(page.locator('#quit-room')).toBeEnabled();
  await expect(page.locator('#board-status')).toBeHidden();
  await expect(page.locator('#game-review')).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#save-sgf').click();
  const download = await downloadPromise;
  expect(await readFile(await download.path(), 'utf8')).toContain('RE[B+R]');
  await page.locator('#review-previous').click();
  await expect(page.locator('#review-next')).toBeEnabled();
  expect(new URL(page.url()).pathname).toBe('/play');
  const preview = await title.boundingBox();

  await page.clock.runFor(2000);
  await expect(page.locator('#quit-room')).toBeEnabled();
  await expect(page.locator('#game-review')).toBeVisible();
  await expect(page.locator('#review-next')).toBeEnabled();
  await expect(page.locator('#save-sgf')).toBeVisible();
  await expect(page.locator('#primary-actions')).toBeHidden();
  await expect(title).toHaveText('Game over: B+R');
  expect((await title.boundingBox())?.y).toBe(preview?.y);
});

test('quit room can be requested while resignation is pending', async ({ page }) => {
  await page.clock.install();
  await page.goto('/?dev-screen=resign-delayed');
  await page.getByRole('button', { name: 'Resign', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm resignation' }).click();
  await page.locator('#quit-room').click();
  await expect(page.locator('#quit-room')).toBeDisabled();
  await expect(page.locator('#game-state-title')).toHaveText('Game over: B+R');

  await page.clock.runFor(2000);
  await expect(page).toHaveURL(/\/matchmaking\?/);
  await expect(page.locator('#time-controls')).toBeVisible();
});
