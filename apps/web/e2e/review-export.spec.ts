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

/** Every song card on the job page (the button that opens it) */
const cards = (page: Page) =>
  page.getByRole('list', { name: '曲目' }).getByRole('button', { name: /^第 \d+ 首：/ });
const card = (page: Page, n: number) =>
  page.getByRole('button', { name: new RegExp(`^第 ${n} 首：`) });

/** The test YouTube account's playlist made for this job */
async function playlistOf(request: APIRequestContext, jobId: string) {
  const lists = (await (await request.get(`${API}/__e2e/playlists`)).json()) as {
    description: string;
    videos: string[];
  }[];
  return lists.filter((l) => l.description.includes(jobId));
}

test('paste a playlist, fix the unclear song in its card, create the YouTube playlist', async ({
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

  // The unclear song waits for review: its card opens into the detail panel
  await expect(card(page, 2)).toHaveAccessibleName(/待確認/);
  await card(page, 2).click();
  const dialog = page.getByRole('dialog', { name: /^第 2 首/ });
  const paste = dialog.getByLabel('第 2 首：貼上 YouTube 影片網址');
  await paste.fill('https://youtu.be/picked00001');
  await paste.press('Enter');
  // The pick shows at once (optimistic) and the job settles as done
  await expect(dialog.getByText(/^人工確認/)).toBeVisible();
  await dialog.getByRole('button', { name: '關閉' }).click();
  await expect(dialog).toBeHidden();
  await expect(card(page, 2)).toHaveAccessibleName(/人工確認/);
  await expect(card(page, 2)).toBeFocused();

  await page.getByRole('button', { name: '建立 YouTube 播放清單（3 支影片）' }).click();
  // The link shows as soon as the playlist exists; "已匯出" once every song is in
  await expect(page.getByText('已匯出')).toBeVisible();

  const mine = await playlistOf(request, jobId);
  expect(mine).toHaveLength(1);
  expect(mine[0]!.videos).toHaveLength(3);
  expect(mine[0]!.videos).toContain('picked00001');
});

test('45 cards: the keyboard reaches every song, Space leaves one out, and the export skips it', async ({
  page,
  request,
}) => {
  const run = await runId(request);
  await signIn(page);
  const lines = Array.from({ length: 45 }, (_, i) =>
    i === 39 ? `Someone - vague tune ${run}` : `Artist ${i} - song ${i} ${run}`,
  );
  const jobId = await convert(page, lines);
  await expect(page.getByText('45 首歌，已找到 44 首')).toBeVisible();
  await expect(cards(page)).toHaveCount(45);

  // One tab stop for the whole grid: the song waiting for review (no. 40)
  await expect(card(page, 40)).toHaveAttribute('tabindex', '0');
  await expect(card(page, 1)).toHaveAttribute('tabindex', '-1');
  await card(page, 40).focus();

  // Space unticks it: it needs no review any more, and the export unlocks without it
  await page.keyboard.press(' ');
  await expect(card(page, 40)).toHaveAccessibleName(/未勾選/);
  await expect(
    page.getByRole('button', { name: '建立 YouTube 播放清單（44 支影片）' }),
  ).toBeVisible();

  // Arrows, Home and End reach every card and bring it on screen
  await page.keyboard.press('ArrowLeft');
  await expect(card(page, 39)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(card(page, 1)).toBeFocused();
  await expect(card(page, 1)).toBeInViewport();
  await page.keyboard.press('End');
  await expect(card(page, 45)).toBeFocused();
  await expect(card(page, 45)).toBeInViewport();

  // Enter opens the song; Esc closes it and puts focus back on its card
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: /^第 45 首/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(card(page, 45)).toBeFocused();

  // Moving between songs inside the panel keeps it on screen, showing the new song
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '← 上一首' }).click();
  const moved = page.getByRole('dialog', { name: /^第 44 首/ });
  await expect(moved).toBeVisible();
  await expect(moved).toHaveCSS('opacity', '1');
  await expect(moved.getByRole('heading', { name: new RegExp(`song 43 ${run}`) })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(card(page, 44)).toBeFocused();

  await page.getByRole('button', { name: '建立 YouTube 播放清單（44 支影片）' }).click();
  // The link shows as soon as the playlist exists; "已匯出" once every song is in
  await expect(page.getByText('已匯出')).toBeVisible();
  const [playlist] = await playlistOf(request, jobId);
  expect(playlist!.videos).toHaveLength(44);
  expect(playlist!.videos).not.toContain('unrelated01');
});

test('the playlist order is saved, and the shared page shows the ticked songs in that order', async ({
  page,
  request,
}) => {
  const run = await runId(request);
  await signIn(page);
  const jobId = await convert(page, [`A - one ${run}`, `B - two ${run}`, `C - three ${run}`]);
  await expect(page.getByText('3 首歌，已找到 3 首')).toBeVisible();

  // Move "one" to the bottom with the keyboard; the order survives a reload
  await page.getByRole('button', { name: '調整順序' }).click();
  await page.getByRole('button', { name: new RegExp(`移動「one ${run}`) }).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByText(`one ${run} 移到第 3 首`)).toBeAttached();
  // Saved on the API (the page's cookie works there too)
  await expect
    .poll(async () => {
      const job = (await (await page.request.get(`${API}/jobs/${jobId}`)).json()) as {
        tracks: { title: string }[];
      };
      // A form post turns line breaks into CRLF; the fake parser keeps the \r
      return job.tracks.map((t) => t.title.trim());
    })
    .toEqual([`two ${run}`, `three ${run}`, `one ${run}`]);
  await page.reload();
  await expect(card(page, 1)).toHaveAccessibleName(new RegExp(`two ${run}`));
  await expect(card(page, 3)).toHaveAccessibleName(new RegExp(`one ${run}`));

  // Leave "three" out with its checkbox
  await page.getByRole('checkbox', { name: `加入播放清單：three ${run}` }).click();
  await expect(card(page, 2)).toHaveAccessibleName(/未勾選/);

  await page.getByRole('button', { name: '分享' }).click();
  const notice = await page.getByRole('status').filter({ hasText: '已複製分享連結' }).textContent();
  const url = notice!.match(/https?:\/\/\S+/)![0];
  const slug = url.split('/s/')[1]!;

  // The public page: no account needed, only the ticked songs, in playlist order
  const visitor = await page.context().browser()!.newPage();
  await visitor.goto(url);
  await expect(visitor.getByRole('heading', { name: '2 首歌' })).toBeVisible();
  const titles = await visitor.getByRole('list', { name: '曲目' }).locator('li').allInnerTexts();
  expect(titles[0]).toContain(`two ${run}`);
  expect(titles[1]).toContain(`one ${run}`);
  const image = await request.get(`${url}/opengraph-image`);
  expect(image.status()).toBe(200);
  expect(image.headers()['content-type']).toBe('image/png');
  // Signed out: making it your own signs in first and comes back here; YouTube plays it as is
  await expect(visitor.getByRole('link', { name: '登入並建立我的播放清單' })).toHaveAttribute(
    'href',
    `${API}/auth/google?returnTo=${encodeURIComponent(`/s/${slug}`)}`,
  );
  await expect(visitor.getByRole('link', { name: '在 YouTube 直接播放' })).toHaveAttribute(
    'href',
    /^https:\/\/www\.youtube\.com\/watch_videos\?video_ids=[\w-]+,[\w-]+$/,
  );
  await visitor.close();

  // Signed in: a copy of the two songs as a job of your own, ready to export
  const own = await page.context().newPage();
  await own.goto(url);
  await own.getByRole('button', { name: '建立我的播放清單' }).click();
  await expect(own).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  expect(own.url()).not.toContain(jobId);
  await expect(cards(own)).toHaveCount(2);
  await expect(card(own, 1)).toHaveAccessibleName(new RegExp(`two ${run}`));
  await expect(
    own.getByRole('button', { name: '建立 YouTube 播放清單（2 支影片）' }),
  ).toBeVisible();
  await own.close();

  // Turned off: the link stops working
  await page.getByRole('button', { name: '停止分享' }).click();
  await expect(page.getByText('已關閉分享連結')).toBeVisible();
  expect((await request.get(`${API}/share/${slug}`)).status()).toBe(404);
  const gone = await page.context().browser()!.newPage();
  await gone.goto(url);
  await expect(gone.getByRole('heading', { name: '找不到這個頁面' })).toBeVisible();
  await gone.close();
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
