// 楽天市場ランキングAPI（ジャンル別ランキング）から商品を1件取得してposts.jsonにpendingで追加する。
// fetch-dmm.jsと同じ設計: 1cron実行=1投稿、posted-ids.jsonは読み取り専用（記録は投稿成功後に
// post-threads.jsが行う）、posts.json内のpending/skippedも重複取得の対象から除外する。
//
// 認証・リクエスト仕様（2026年の新API）:
//   エンドポイント https://openapi.rakuten.co.jp/ichibaranking/api/IchibaItem/Ranking/20220601
//   applicationId（クエリ）とaccessKey（ヘッダ）の両方が必須。
//   公式ドキュメントにReferer要件の記載は無いが、新APIでRefererが無いと403(HTTP_REFERRER_MISSING)に
//   なる事例が複数報告されているため、アプリ登録時のWebサイトURLと同じRefererを付ける。
//   RAKUTEN_REFERERで上書きできる。
//
// 画像: 楽天の画像利用規約が未確認のため、現状は画像なし（TEXT投稿）で運用する。imageUrlは空にする。
//
// 環境変数:
//   RAKUTEN_APPLICATION_ID / RAKUTEN_ACCESS_KEY / RAKUTEN_AFFILIATE_ID  必須
//   RAKUTEN_REFERER      任意（既定: Threadsプロフィール）
//   RAKUTEN_GENRE_ID     任意。指定するとそのジャンルだけ。未指定はconfig/rakuten-filter.jsonの全ジャンル
//   RAKUTEN_MAX_PAGE     任意。ランキングを何ページ目まで探すか（1ページ30件、既定3）
//   DRY_RUN              '1'/'true'のときは、実行番号(GITHUB_RUN_NUMBER)で候補をずらして選ぶ
//                        （DRY_RUNは記録を残さないため、毎回同じ商品になるのを避ける）
import dotenv from 'dotenv';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { generateBody, loadRecentBodies, fallbackBody } from './copywriter.js';

dotenv.config();

const APPLICATION_ID = process.env.RAKUTEN_APPLICATION_ID;
const ACCESS_KEY = process.env.RAKUTEN_ACCESS_KEY;
const AFFILIATE_ID = process.env.RAKUTEN_AFFILIATE_ID;
const REFERER = process.env.RAKUTEN_REFERER || 'https://www.threads.com/@hawk.3975871';
const FILTER = JSON.parse(readFileSync('./config/rakuten-filter.json', 'utf-8'));
const GENRE_ID = process.env.RAKUTEN_GENRE_ID || '';
// 総合ランキングは効能表現の問題が出やすい商品を含むため、対象ジャンルを指定して取得する
const GENRES = GENRE_ID ? [{ id: GENRE_ID, name: `genreId=${GENRE_ID}` }] : FILTER.genres;
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const MAX_PAGE = Math.min(Number(process.env.RAKUTEN_MAX_PAGE || '3'), 34);

if (!APPLICATION_ID || !ACCESS_KEY || !AFFILIATE_ID) {
  console.error('RAKUTEN_APPLICATION_ID / RAKUTEN_ACCESS_KEY / RAKUTEN_AFFILIATE_ID のいずれかが未設定です');
  process.exit(1);
}

const ENDPOINT = 'https://openapi.rakuten.co.jp/ichibaranking/api/IchibaItem/Ranking/20220601';
const SOURCE = 'rakuten';
const POSTED_IDS_FILE = './posted-ids.json';
const POSTED_ID_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90日
const postsFile = './posts.json';

const now = Date.now();
const rawPostedEntries = existsSync(POSTED_IDS_FILE)
  ? JSON.parse(readFileSync(POSTED_IDS_FILE, 'utf-8'))
  : [];
const validPostedIds = new Set(
  rawPostedEntries
    .filter(e => now - new Date(e.postedAt).getTime() < POSTED_ID_TTL_MS)
    .map(e => e.contentId)
);
const existingPosts = existsSync(postsFile) ? JSON.parse(readFileSync(postsFile, 'utf-8')) : [];
const pendingIds = new Set(
  existingPosts.filter(p => p.status === 'pending' && p.contentId).map(p => p.contentId)
);
const skippedIds = new Set(
  existingPosts
    .filter(p => p.status === 'skipped' && p.contentId && now - new Date(p.postedAt || p.created).getTime() < POSTED_ID_TTL_MS)
    .map(p => p.contentId)
);
const excludedIds = new Set([...validPostedIds, ...pendingIds, ...skippedIds]);

// 楽天のpendingが既にあれば追加しない（1cron=1投稿の設計で、DRY_RUNで積んだ分を先に消化させる）
const hasPendingRakuten = existingPosts.some(p => p.status === 'pending' && p.source === SOURCE);
if (hasPendingRakuten) {
  console.log('楽天のpendingが既にあるため、新規取得はスキップします');
  process.exit(0);
}

const ngWords = JSON.parse(readFileSync('./config/ng-words.json', 'utf-8'));
const hasNgWord = title => ngWords.some(word => title.includes(word));
const hasExcludedWord = title => FILTER.excludeTitleWords.some(word => title.normalize('NFKC').includes(word));

async function fetchPage(genre, page) {
  const params = new URLSearchParams({
    applicationId: APPLICATION_ID,
    affiliateId: AFFILIATE_ID,
    formatVersion: '2',
    page: String(page),
    genreId: genre.id,
  });

  const res = await fetch(`${ENDPOINT}?${params}`, {
    headers: { accessKey: ACCESS_KEY, Referer: REFERER, Origin: REFERER },
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`楽天API応答がJSONではありません (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || !Array.isArray(data.Items)) {
    // キーやアクセスキーを含み得るため、エラー本文のうちメッセージ部分だけを出す
    const detail = data.error_description || data.errors?.errorMessage || data.error || JSON.stringify(data).slice(0, 200);
    throw new Error(`楽天API エラー (HTTP ${res.status}): ${detail}`);
  }
  if (page === 1) console.log(`取得: ${genre.name} (APIのタイトル: ${data.title ?? 'なし'})`);
  return data.Items.map(item => ({
    genre: genre.name,
    contentId: item.itemCode,
    title: item.itemName,
    price: item.itemPrice ?? null,
    url: item.affiliateUrl || '',
  }));
}

console.log(`楽天市場ランキング取得中... 対象: ${GENRES.map(g => g.name).join(' / ')}`);

const recentBodies = loadRecentBodies();
const candidates = [];
let skippedDuplicate = 0;
let skippedNg = 0;
let skippedExcluded = 0;
let skippedNoAffiliateUrl = 0;

try {
  // 候補が見つかるまで1ページずつ進む。ジャンルは順位ごとに交互に並べる
  for (let page = 1; page <= MAX_PAGE && !candidates.length; page++) {
    const lists = [];
    for (const genre of GENRES) {
      lists.push(await fetchPage(genre, page));
      await new Promise(r => setTimeout(r, 1100)); // APIの呼び出し間隔
    }
    const longest = Math.max(0, ...lists.map(l => l.length));
    for (let i = 0; i < longest; i++) {
      for (const item of lists.map(l => l[i]).filter(Boolean)) {
        if (!item.contentId || !item.title) continue;
        if (excludedIds.has(item.contentId)) { skippedDuplicate++; continue; }
        if (hasNgWord(item.title)) { skippedNg++; continue; }
        if (hasExcludedWord(item.title)) { skippedExcluded++; continue; }
        // アフィリエイトURLが無い商品は成果が付かないため投稿しない
        if (!item.url) { skippedNoAffiliateUrl++; continue; }
        candidates.push(item);
      }
    }
  }
} catch (err) {
  console.error('エラー:', err.message);
  process.exit(1);
}

console.log(`重複${skippedDuplicate}件・NGワード${skippedNg}件・除外ジャンル語${skippedExcluded}件・アフィリエイトURLなし${skippedNoAffiliateUrl}件をスキップ`);

if (!candidates.length) {
  console.error(`各ジャンル上位${MAX_PAGE * 30}件に投稿可能な商品がありませんでした`);
  process.exit(1);
}

const offset = DRY_RUN ? Number(process.env.GITHUB_RUN_NUMBER || 0) % candidates.length : 0;
const picked = candidates[offset];
console.log(`候補${candidates.length}件から${offset + 1}番目を選択`);
console.log(`ジャンル: ${picked.genre}`);
console.log(`商品名: ${picked.title}`);

let body;
try {
  const result = await generateBody(
    { source: SOURCE, title: picked.title, genres: [picked.genre] },
    recentBodies
  );
  body = result.text;
} catch (err) {
  console.error(`copywriter呼び出し失敗、定型文にフォールバック: ${err.message}`);
  body = fallbackBody(SOURCE, picked.title);
}

const newPost = {
  contentId: picked.contentId,
  source: SOURCE,
  title: picked.title, // 記録目的のみ。投稿本文には使わない
  body,
  imageUrl: '',
  url: picked.url,
  genres: [],
  status: 'pending',
  created: new Date().toISOString(),
};

writeFileSync(postsFile, JSON.stringify([...existingPosts, newPost], null, 2), 'utf-8');
console.log(`posts.jsonに1件追加しました: ${picked.contentId}`);
