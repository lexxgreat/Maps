import fs from 'fs';
import path from 'path';
import Parser from 'rss-parser';

const parser = new Parser();

// Файлы в корне проекта (согласно server.mjs)
const CHANNELS_FILE = path.resolve('channels.json');
const SHORTS_FILE = path.resolve('viral_shorts_results.json');

async function fetchWithTimeout(resource, options = {}) {
  const { timeout = 4000 } = options;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(resource, { ...options, signal: controller.signal });
    clearTimeout(id);
    return response;
  } catch (error) {
    clearTimeout(id);
    throw error;
  }
}

async function mapConcurrent(items, limit, fn) {
  const results = [];
  const executing = [];
  for (const item of items) {
    const p = Promise.resolve().then(() => fn(item));
    results.push(p);
    if (limit <= items.length) {
      const e = p.then(() => executing.splice(executing.indexOf(e), 1));
      executing.push(e);
      if (executing.length >= limit) {
        await Promise.race(executing);
      }
    }
  }
  return Promise.all(results);
}

async function getVideoDetailsFromRssItem(item) {
  const videoId = item.id ? item.id.replace('yt:video:', '') : null;
  if (!videoId) return null;

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  let views = 0;

  try {
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      timeout: 4000
    });
    const html = await res.text();
    const match = html.match(/"viewCount":"(\d+)"/);
    if (match && match[1]) {
      views = parseInt(match[1], 10);
    }
  } catch (e) {}

  return {
    id: videoId,
    title: item.title,
    url: url,
    publishedAt: item.pubDate || item.isoDate || new Date().toISOString(),
    views: views,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
  };
}

export async function scanChannelsRss(targetNiche = null, targetChannelId = null) {
  console.log('🚀 Запуск быстрого параллельного RSS-сканирования...');

  if (!fs.existsSync(CHANNELS_FILE)) {
    console.error('❌ Файл channels.json не найден!');
    return { message: 'Файл channels.json не найден' };
  }

  let channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'));
  let shortsData = { videos: [], updatedAt: new Date().toISOString() };

  if (fs.existsSync(SHORTS_FILE)) {
    try {
      shortsData = JSON.parse(fs.readFileSync(SHORTS_FILE, 'utf8'));
      if (!Array.isArray(shortsData.videos)) {
        shortsData.videos = [];
      }
    } catch (e) {
      shortsData.videos = [];
    }
  }

  // Фильтрация каналов по переданным параметрам
  let targetChannels = channels;
  if (targetChannelId) {
    targetChannels = channels.filter(c => c.channelId === targetChannelId);
  } else if (targetNiche && targetNiche !== 'ALL' && targetNiche !== 'undefined') {
    targetChannels = channels.filter(c => c.niche === targetNiche);
  }

  console.log(`📌 Отобрано каналов для сканирования: ${targetChannels.length} из ${channels.length}`);

  let newShortsCount = 0;
  const existingVideoIds = new Set((shortsData.videos || []).map(v => v.id));

  await mapConcurrent(targetChannels, 15, async (channel) => {
    try {
      const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channel.channelId}`;
      const res = await fetchWithTimeout(rssUrl, { timeout: 4000 });
      if (!res.ok) return;

      const xmlText = await res.text();
      const feed = await parser.parseString(xmlText);
      if (!feed.items || feed.items.length === 0) return;

      channel.lastRssCheck = new Date().toISOString();
      const recentItems = feed.items.slice(0, 5);

      for (const item of recentItems) {
        const videoId = item.id ? item.id.replace('yt:video:', '') : null;
        if (!videoId || existingVideoIds.has(videoId)) continue;

        const videoInfo = await getVideoDetailsFromRssItem(item);
        if (!videoInfo || !videoInfo.views) continue;

        const avgViews = channel.channelAverageViews || 1;
        const outlierRatio = parseFloat((videoInfo.views / avgViews).toFixed(2));

        if (outlierRatio >= 1.2) {
          const newVideo = {
            id: videoInfo.id,
            title: videoInfo.title,
            url: videoInfo.url,
            thumbnail: videoInfo.thumbnail,
            views: videoInfo.views,
            publishedAt: videoInfo.publishedAt,
            channelTitle: channel.channelTitle,
            channelId: channel.channelId,
            channelAverageViews: channel.channelAverageViews,
            outlierRatio: outlierRatio,
            niche: channel.niche,
            foundVia: 'RSS',
            isNew: true,
            addedAt: new Date().toISOString()
          };

          shortsData.videos.push(newVideo);
          existingVideoIds.add(videoInfo.id);
          newShortsCount++;
        }
      }
    } catch (err) {}
  });

  shortsData.updatedAt = new Date().toISOString();

  // Сохраняем обновленные каналы и виральные видео в корень
  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(channels, null, 2), 'utf8');
  fs.writeFileSync(SHORTS_FILE, JSON.stringify(shortsData, null, 2), 'utf8');

  const resultMsg = `Проверено каналов: ${targetChannels.length}. Найдено новых виральных Shorts: ${newShortsCount}`;
  console.log('✅ ' + resultMsg);

  return { message: resultMsg, count: newShortsCount };
}

// Парсинг аргументов CLI при прямом запуске через child_process (node scanChannelsRss.mjs --channelId=...)
if (process.argv[1] && process.argv[1].endsWith('scanChannelsRss.mjs')) {
  const args = process.argv.slice(2);
  let channelId = null;
  let niche = null;

  args.forEach(arg => {
    if (arg.startsWith('--channelId=')) {
      channelId = arg.split('=')[1].replace(/^["']|["']$/g, '');
    }
    if (arg.startsWith('--niche=')) {
      niche = arg.split('=')[1].replace(/^["']|["']$/g, '');
    }
  });

  scanChannelsRss(niche, channelId);
}