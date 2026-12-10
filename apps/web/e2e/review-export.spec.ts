import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/** The browser-test API (apps/api/test/browser-server.mjs) */
const API = 'http://localhost:4100';

/** This run's id: song titles carry it so the server's cleanup finds their shared rows */
async function runId(request: APIRequestContext): Promise<string> {
  return ((await (await request.get(`${API}/__e2e/run`)).json()) as { run: string }).run;
}

/** A fresh admin test user, signed in, with YouTube already connected */
async function signIn(page: Page) {
  await page.goto(`${API}/__e2e/login`);
  await expect(page).toHaveURL('/');
}

async function convert(page: Page, lines: string[]) {
  await page.locator('#playlist-text').fill(lines.join('\n'));
  await page.getByRole('button', { name: '開始轉換' }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  return page.url().split('/').at(-1)!;
}

test('paste a playlist, fix the unclear song, create the YouTube playlist', async ({
  page,
  request,
}) => {
  const run = await runId(request);
  await signIn(page);
  const jobId = await convert(page, [
    `Alpha - first song ${run}`,
    `Someone - vague song ${run}`,
    `Beta - second song ${run}`,
  ]);

  // The unclear song waits for review, and its row opens on its own
  await expect(page.getByText('待確認').first()).toBeVisible();
  const paste = page.getByLabel('第 2 首：貼上 YouTube 影片網址');
  await paste.fill('https://youtu.be/picked00001');
  await paste.press('Enter');
  // The pick shows at once (optimistic) and the job settles as done
  await expect(page.getByText('人工確認')).toBeVisible();

  const create = page.getByRole('button', { name: '建立 YouTube 播放清單（3 支影片）' });
  await create.click();
  await expect(page.getByRole('link', { name: '在 YouTube 開啟', exact: true })).toBeVisible();

  const lists = (await (await request.get(`${API}/__e2e/playlists`)).json()) as {
    description: string;
    videos: string[];
  }[];
  const mine = lists.filter((l) => l.description.includes(jobId));
  expect(mine).toHaveLength(1);
  expect(mine[0]!.videos).toHaveLength(3);
  expect(mine[0]!.videos).toContain('picked00001');
});

test('a long list renders only the rows near the screen, and the keyboard still reaches every row', async ({
  page,
  request,
}) => {
  const run = await runId(request);
  await signIn(page);
  const lines = Array.from({ length: 45 }, (_, i) =>
    i === 39 ? `Someone - vague tune ${run}` : `Artist ${i} - song ${i} ${run}`,
  );
  await convert(page, lines);
  // Settled: everything matched but the one song waiting for review
  await expect(page.getByText('45 首歌，已找到 44 首')).toBeVisible();

  const list = page.getByRole('list', { name: '曲目' });
  const rows = list.locator(':scope > li[data-key]');
  expect(await rows.count()).toBeLessThan(45);

  // The song waiting for review (no. 40) is the keyboard's home row, far below the screen:
  // focusing the list scrolls to it and focuses it
  await list.focus();
  const row40 = list.locator('li[aria-posinset="40"]');
  await expect(row40).toBeFocused();
  await expect(row40).toBeInViewport();
  await expect(row40).toHaveAttribute('aria-setsize', '45');

  await page.keyboard.press('ArrowUp');
  await expect(list.locator('li[aria-posinset="39"]')).toBeFocused();

  // All the way up: every row is reachable, and the list never renders everything at once
  for (let i = 0; i < 38; i++) await page.keyboard.press('k');
  const row1 = list.locator('li[aria-posinset="1"]');
  await expect(row1).toBeFocused();
  await expect(row1).toBeInViewport();
  expect(await rows.count()).toBeLessThan(45);
});

test('a screenshot pasted with ⌘V / Ctrl+V becomes a job', async ({ page, request }) => {
  const run = await runId(request);
  await signIn(page);
  // The paste listener is attached once React has hydrated the form
  await page.waitForFunction(() => {
    const box = document.querySelector('#playlist-text');
    return !!box && Object.keys(box).some((k) => k.startsWith('__reactFiber'));
  });
  // What the system screenshot tool puts on the clipboard: an image file, no text
  // The run id is drawn in, so the image (and its exact-match cache entry) is new every run
  await page.evaluate(async (run) => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#121212';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = '#fff';
    ctx.fillText(`1  晴天  周杰倫  ${run}`, 20, 40);
    const blob = await new Promise<Blob>((resolve) =>
      canvas.toBlob((b) => resolve(b!), 'image/png'),
    );
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    document.body.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, run);

  await expect(page.getByRole('img', { name: '截圖 1：image.png' })).toBeVisible();
  await expect(page.getByText('1 / 3 張截圖')).toBeVisible();
  // The text box steps aside: the job is made from the screenshot
  await expect(page.locator('#playlist-text')).toBeDisabled();

  await page.getByRole('button', { name: '開始轉換' }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/^pasted one /)).toBeVisible();
  await expect(page.getByText('2 首歌，已找到 2 首')).toBeVisible();
});
