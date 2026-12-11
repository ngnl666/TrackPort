/**
 * Songs for the signed-out home page's carousel: from the eval set, each with a release group
 * whose front cover the Cover Art Archive has (checked with HEAD when this list was made).
 * The covers identify the songs, as on any music service
 */
export interface ShowcaseSong {
  title: string;
  artist: string;
  releaseGroup: string;
}

export const SHOWCASE: [ShowcaseSong[], ShowcaseSong[]] = [
  [
    { title: '晴天', artist: '周杰倫', releaseGroup: '02fd87fa-9cb1-428c-bc2d-4012c1635057' },
    { title: 'Lemon', artist: '米津玄師', releaseGroup: '7bf1777c-48b4-491d-aaea-1405c8dd8845' },
    { title: '愛人錯過', artist: '告五人', releaseGroup: '62c4b1f2-f4a2-45ca-9370-97b3bdc03e19' },
    { title: 'Ditto', artist: 'NewJeans', releaseGroup: 'f99c9e74-52e3-47cb-9286-ce0019a9b69a' },
    { title: '怪美的', artist: '蔡依林', releaseGroup: 'bcc79547-77b5-4237-909f-1e330637fe91' },
    { title: '小情歌', artist: '蘇打綠', releaseGroup: 'a8ebce8e-766b-4185-b79b-3e13cc2299ef' },
    { title: '白日', artist: 'King Gnu', releaseGroup: '273b570a-355f-41cd-974b-6411e4b30843' },
    {
      title: '大風吹',
      artist: '草東沒有派對',
      releaseGroup: '0436f306-0993-4e12-acfa-4b725163b9bd',
    },
    {
      title: 'bad guy',
      artist: 'Billie Eilish',
      releaseGroup: '72375978-a9a1-4254-b957-85565c716b7e',
    },
    { title: '밤편지', artist: 'IU', releaseGroup: 'eb99a577-be58-4eb4-a0a2-f1860c3e5158' },
    { title: '富士山下', artist: '陳奕迅', releaseGroup: '37ef8e29-9479-3e7c-b197-c70623427eda' },
    {
      title: 'ケセラセラ',
      artist: 'Mrs. GREEN APPLE',
      releaseGroup: '62e555bc-27b6-4bdb-babe-753534a02a83',
    },
  ],
  [
    { title: '倔強', artist: '五月天', releaseGroup: '378933da-b353-4f6d-b71c-1a9e5e1519f8' },
    {
      title: '突然的自我',
      artist: '伍佰 & China Blue',
      releaseGroup: '211c061e-c3c5-4724-b0c7-0bda9665a400',
    },
    { title: '残響散歌', artist: 'Aimer', releaseGroup: '83a46aa2-dc08-46e8-819f-821bd6f442f3' },
    { title: 'My Jinji', artist: '落日飛車', releaseGroup: '71f48b03-3b3d-43de-a067-deeb28989b5d' },
    { title: 'Dynamite', artist: 'BTS', releaseGroup: 'd0d03eaa-d880-4c12-b3ae-3013e327ed90' },
    { title: '光年之外', artist: '鄧紫棋', releaseGroup: '3c261281-9b5c-4d20-974b-164bf9cb62e6' },
    { title: 'うっせぇわ', artist: 'Ado', releaseGroup: '000b747c-a83b-4b00-aa47-a839f6527a92' },
    { title: '聽海', artist: '張惠妹', releaseGroup: 'b02f8605-6056-3623-80da-65d5a0a5cd1b' },
    {
      title: 'Believer',
      artist: 'Imagine Dragons',
      releaseGroup: '8341c952-694d-4866-870e-df48c9e10f17',
    },
    { title: '魚仔', artist: '盧廣仲', releaseGroup: '61eaf80c-1b7a-4d6d-9775-d1616a7f3f10' },
    {
      title: 'ただ君に晴れ',
      artist: 'ヨルシカ',
      releaseGroup: 'f9dfe389-6c28-491d-8286-763d678e2907',
    },
    { title: '山丘', artist: '李宗盛', releaseGroup: 'd1fb72c6-f171-4fbe-a32e-74f522e31ed3' },
  ],
];
