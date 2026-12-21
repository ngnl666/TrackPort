import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: '隱私權政策 · TrackPort',
  description: 'TrackPort 收集哪些資料、怎麼使用與保存，以及如何刪除',
};

/** Also the Google OAuth consent screen's support address; change both together */
const CONTACT_EMAIL = 'e3e38888@gmail.com';
const UPDATED = '2026 年 12 月 21 日';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-extrabold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function A({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} className="text-accent underline underline-offset-2" rel="noreferrer">
      {children}
    </a>
  );
}

const THIRD_PARTIES: { name: string; gets: string }[] = [
  {
    name: 'Anthropic（Claude API）',
    gets: '你貼上的歌單文字或截圖，以及 YouTube 搜尋結果的影片標題，用來辨識歌曲與挑選影片',
  },
  { name: 'YouTube Data API', gets: '歌名搜尋，以及你授權後在你帳號建立、同步播放清單' },
  { name: 'Spotify Web API', gets: '只在你連結 Spotify 後，用來搜尋歌曲並建立、同步播放清單' },
  { name: 'MusicBrainz', gets: '歌手與歌名，用來取得歌曲的標準資料' },
  { name: 'Apple iTunes Search', gets: '你按下試聽時，由你的瀏覽器直接送出歌名' },
  { name: 'Cover Art Archive', gets: '專輯 ID，用來顯示封面' },
  { name: 'Vercel', gets: '代管網站前端' },
  { name: 'Amazon Web Services（雪梨）', gets: '代管後端、資料庫與備份' },
];

export default function PrivacyPage() {
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-10 px-4 pt-12 pb-24 leading-relaxed">
      <header className="flex flex-col gap-3">
        <h1 className="text-4xl font-extrabold tracking-tight">隱私權政策</h1>
        <p className="text-sm text-muted">最後更新：{UPDATED}</p>
        <p className="text-muted">
          TrackPort 是一個個人作品集專案：把文字、截圖或 YouTube 歌單轉成 YouTube 或 Spotify
          播放清單。這一頁說明我們收集哪些資料、拿來做什麼、保存多久，以及你可以怎麼刪除。
        </p>
      </header>

      <Section title="我們收集的資料">
        <ul className="flex list-disc flex-col gap-2 pl-5 text-muted">
          <li>
            <strong className="text-foreground">Google 帳號資料</strong>：用 Google 登入時取得的帳號
            ID、電子郵件、名稱與大頭貼網址，用來辨識你的帳號。
          </li>
          <li>
            <strong className="text-foreground">你提供的歌單</strong>
            ：貼上的文字、YouTube 歌單網址與截圖。截圖在解析完成或任務失敗後就會刪除，只保留圖片的
            SHA-256 雜湊值，用來辨認同一張圖不必重複解析。
          </li>
          <li>
            <strong className="text-foreground">轉換結果</strong>
            ：解析出的歌曲、比對到的影片、你的勾選與排序，以及匯出紀錄。
          </li>
          <li>
            <strong className="text-foreground">授權憑證</strong>：你連結 YouTube 或 Spotify
            後取得的 token，以 AES-256-GCM 加密後存放在資料庫。
          </li>
          <li>
            <strong className="text-foreground">使用紀錄</strong>
            ：每月的轉換次數，以及登入用的 cookie（7 天後失效）。
          </li>
        </ul>
      </Section>

      <Section title="YouTube 權限與 Google 使用者資料">
        <p className="text-muted">
          連結 YouTube 時，TrackPort 會請求管理你 YouTube
          帳號的權限，只用在以下用途：在你的帳號建立播放清單，讀取 TrackPort
          建立的播放清單目前的內容，並新增、移除、調整其中影片的順序，讓清單和你在 TrackPort
          的選擇一致。我們不讀取你的觀看紀錄、訂閱或其他 YouTube 資料。
        </p>
        <p className="text-muted">
          透過 Google API 取得的資料不會出售、不會用於廣告、不會傳給 Claude 或任何 AI
          模型，也不會用來訓練模型。除非為了安全、法律要求或經你同意，沒有人會讀取這些資料。
        </p>
        <p className="text-muted">
          TrackPort&apos;s use and transfer of information received from Google APIs to any other
          app will adhere to the{' '}
          <A href="https://developers.google.com/terms/api-services-user-data-policy">
            Google API Services User Data Policy
          </A>
          , including the Limited Use requirements.
        </p>
      </Section>

      <Section title="第三方服務">
        <p className="text-muted">為了完成轉換，下列服務會收到必要的資料：</p>
        <div className="overflow-x-auto rounded-md border border-white/10">
          <table className="w-full text-left text-sm">
            <thead className="bg-white/5">
              <tr>
                <th className="w-2/5 px-4 py-2 font-bold sm:w-auto">服務</th>
                <th className="px-4 py-2 font-bold">收到的資料與用途</th>
              </tr>
            </thead>
            <tbody>
              {THIRD_PARTIES.map((p) => (
                <tr key={p.name} className="border-t border-white/10">
                  <td className="px-4 py-2 align-top sm:whitespace-nowrap">{p.name}</td>
                  <td className="px-4 py-2 text-muted">{p.gets}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="分享頁面">
        <p className="text-muted">
          你開啟一張歌單的分享後，任何拿到連結的人都能看到歌單內容。你可以隨時關閉分享，連結就會失效。
        </p>
      </Section>

      <Section title="保存期間與刪除">
        <ul className="flex list-disc flex-col gap-2 pl-5 text-muted">
          <li>帳號與轉換紀錄會保存到你要求刪除為止。</li>
          <li>資料庫每天備份，備份最多保留 30 天後自動刪除。</li>
          <li>
            「歌名對應到哪支影片」的比對結果是全站共用的資料，不含你的個人資訊，刪除帳號後仍會保留。
          </li>
        </ul>
        <p className="text-muted">
          要刪除帳號與所有相關資料，請寫信到 <A href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</A>
          ，我們會刪除你的帳號、轉換紀錄與授權憑證，並向 Google 撤銷 YouTube 授權。
        </p>
      </Section>

      <Section title="撤銷授權">
        <p className="text-muted">你也可以隨時自行撤銷 TrackPort 的存取權限：</p>
        <ul className="flex list-disc flex-col gap-2 pl-5 text-muted">
          <li>
            Google / YouTube：
            <A href="https://myaccount.google.com/permissions">Google 帳戶的第三方存取權</A>
          </li>
          <li>
            Spotify：<A href="https://www.spotify.com/account/apps/">Spotify 帳戶的應用程式管理</A>
          </li>
        </ul>
      </Section>

      <Section title="聯絡方式">
        <p className="text-muted">
          對這份政策有任何問題，請寫信到 <A href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</A>。
        </p>
      </Section>

      <Link href="/" className="text-sm text-muted hover:text-foreground">
        ← 回到首頁
      </Link>
    </article>
  );
}
