import { google } from 'googleapis';
import fs from 'fs';
import { YOUTUBE_API_KEY } from './config.mjs';

const youtube = google.youtube({
  version: 'v3',
  auth: YOUTUBE_API_KEY
});

/// 1. ЗАГРУЗКА НАСТРОЕК ИЗ NICHES.JSON С УЧЕТОМ АРГУМЕНТОВ
let nichesData = [];
try {
  nichesData = JSON.parse(fs.readFileSync('./niches.json', 'utf-8'));
} catch (err) {
  console.error('❌ Ошибка чтения файла niches.json:', err.message);
  process.exit(1);
}

// Если ниша передана из командной строки (от сервера)
const requestedNicheArg = process.argv[2];
let activeNiche = null;

if (requestedNicheArg) {
  activeNiche = nichesData.find(n => n.name.toLowerCase() === requestedNicheArg.toLowerCase());
}

if (!activeNiche) {
  activeNiche = nichesData.find(n => n.enabled) || nichesData[0];
}

if (!activeNiche) {
  console.error('❌ Не найдена ниша для сканирования');
  process.exit(1);
}

const SHORTS_KEYWORDS = activeNiche.keywords;
const NICHE_NAME = activeNiche.name;

// Настройки фильтрации Shorts
const VIRAL_THRESHOLD = 3.0; // Коэффициент виральности (в 3+ раза популярнее нормы канала)
const MIN_VIEWS = 10000;      // Порог просмотров для Shorts (от 10,000)
const MAX_DAYS_OLD = 30;     // За последние 30 дней

/**
 * Расчет среднего количества просмотров канала по последним 10 видео
 */
async function getChannelAverageViews(channelId) {
  try {
    const channelRes = await youtube.channels.list({
      part: 'contentDetails',
      id: channelId
    });

    const uploadsPlaylistId = channelRes.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploadsPlaylistId) return 0;

    const playlistRes = await youtube.playlistItems.list({
      part: 'contentDetails',
      playlistId: uploadsPlaylistId,
      maxResults: 10
    });

    const videoIds = playlistRes.data.items.map(item => item.contentDetails.videoId);
    if (videoIds.length === 0) return 0;

    const statsRes = await youtube.videos.list({
      part: 'statistics',
      id: videoIds.join(',')
    });

    const totalViews = statsRes.data.items.reduce((sum, item) => {
      return sum + parseInt(item.statistics.viewCount || '0', 10);
    }, 0);

    return Math.round(totalViews / statsRes.data.items.length);
  } catch (error) {
    return 0;
  }
}

/**
 * Загрузка детальных данных по каналам (подписчики, дата создания)
 */
async function getChannelsDetails(channelIds) {
  const detailsMap = new Map();
  if (!channelIds || channelIds.length === 0) return detailsMap;

  for (let i = 0; i < channelIds.length; i += 50) {
    const chunk = channelIds.slice(i, i + 50);
    try {
      const res = await youtube.channels.list({
        part: ['snippet', 'statistics'],
        id: chunk.join(',')
      });
      (res.data.items || []).forEach(item => {
        detailsMap.set(item.id, {
          subscribers: parseInt(item.statistics?.subscriberCount || '0', 10),
          publishedAt: item.snippet?.publishedAt || null
        });
      });
    } catch (err) {
      console.error('⚠️ Ошибка при запросе деталей каналов:', err.message);
    }
  }

  return detailsMap;
}

/**
 * Сохранение/обновление новых виральных каналов в channels.json
 */
function saveChannelsToDatabase(newChannelsMap) {
  const CHANNELS_FILE = 'channels.json';
  let channels = [];

  if (fs.existsSync(CHANNELS_FILE)) {
    try {
      channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));
    } catch (err) {
      console.error('⚠️ Ошибка чтения channels.json:', err.message);
    }
  }

  const existingMap = new Map(channels.map(c => [c.channelId, c]));
  let addedCount = 0;

  for (const [channelId, info] of newChannelsMap.entries()) {
    if (!existingMap.has(channelId)) {
      existingMap.set(channelId, {
        channelId: channelId,
        channelTitle: info.channelTitle,
        niche: NICHE_NAME,
        channelAverageViews: info.channelAverageViews,
        enabled: true,
        addedAt: new Date().toISOString(),
        lastRssCheck: null,
        subscribers: info.subscribers,
        publishedAt: info.publishedAt
      });
      addedCount++;
    } else {
      // Если канал уже был — обновляем его подписчиков и дату создания, если их не было
      const ch = existingMap.get(channelId);
      ch.subscribers = info.subscribers;
      ch.publishedAt = info.publishedAt;
      if (!ch.niche) ch.niche = NICHE_NAME;
    }
  }

  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(Array.from(existingMap.values()), null, 2), 'utf-8');
  if (addedCount > 0) {
    console.log(`📌 В channels.json добавлено новых каналов: ${addedCount}`);
  }
}

/**
 * Чтение существующего файла базы и сохранение с накоплением новых Shorts
 */
function saveShortsResults(newVideos) {
  const outputFile = 'viral_shorts_results.json';
  let database = {
    updatedAt: new Date().toISOString(),
    niche: NICHE_NAME,
    totalShortsCount: 0,
    videos: []
  };

  if (fs.existsSync(outputFile)) {
    try {
      const fileData = fs.readFileSync(outputFile, 'utf-8');
      database = JSON.parse(fileData);
    } catch (err) {
      console.error('⚠️ Ошибка чтения файла результатов, будет создан новый:', err.message);
    }
  }

  // Карта для предотвращения дубликатов по URL
  const videoMap = new Map();
  if (Array.isArray(database.videos)) {
    database.videos.forEach(v => videoMap.set(v.url, v));
  }

  // Обновление старых или добавление новых записей
  newVideos.forEach(v => videoMap.set(v.url, v));

  database.updatedAt = new Date().toISOString();
  database.niche = NICHE_NAME;
  database.videos = Array.from(videoMap.values());
  
  // Сортировка всей базы по коэффициенту виральности (от лучших к меньшим)
  database.videos.sort((a, b) => b.outlierRatio - a.outlierRatio);
  database.totalShortsCount = database.videos.length;

  fs.writeFileSync(outputFile, JSON.stringify(database, null, 2), 'utf-8');
  console.log(`\n💾 База SHORTS обновлена! Всего уникальных роликов в ${outputFile}: ${database.totalShortsCount}`);
}

/**
 * Главная функция поиска виральных Shorts
 */
async function findViralShorts() {
  console.log(`\n🎯 Активная ниша: "${NICHE_NAME}"`);
  console.log(`🔑 Загружено ключей: ${SHORTS_KEYWORDS.length}`);
  console.log('🔍 Запуск сканера YouTube Shorts...\n');

  const publishedAfter = new Date(Date.now() - MAX_DAYS_OLD * 24 * 60 * 60 * 1000).toISOString();
  const processedVideoIds = new Set();
  const rawVideos = [];

  // 1. Поиск видео по каждому ключевому слову
  for (const query of SHORTS_KEYWORDS) {
    console.log(`🔎 Поиск: "${query}"...`);
    try {
      const searchRes = await youtube.search.list({
        part: 'snippet',
        q: query,
        type: 'video',
        videoDuration: 'short', // Ограничение: короткие видео
        order: 'viewCount',
        publishedAfter: publishedAfter,
        maxResults: 25
      });

      for (const item of searchRes.data.items) {
        if (!processedVideoIds.has(item.id.videoId)) {
          processedVideoIds.add(item.id.videoId);
          rawVideos.push(item);
        }
      }
    } catch (err) {
      console.error(` Ошибка при запросе "${query}":`, err.message);
    }
  }

  if (rawVideos.length === 0) {
    console.log('❌ По заданным ключам ничего не найдено.');
    return;
  }

  console.log(`\n📊 Получена выборка из ${rawVideos.length} уникальных Shorts. Анализируем каналы...`);

  // 2. Получение детализированной статистики видео
  const videoIdsList = rawVideos.map(v => v.id.videoId);
  const videoStatsMap = new Map();

  for (let i = 0; i < videoIdsList.length; i += 50) {
    const chunk = videoIdsList.slice(i, i + 50);
    const statsRes = await youtube.videos.list({
      part: 'statistics,snippet',
      id: chunk.join(',')
    });
    for (const item of statsRes.data.items) {
      videoStatsMap.set(item.id, item);
    }
  }

  // 3. Предварительный сбор уникальных каналов для загрузки их деталей
  const uniqueChannelIds = [...new Set(Array.from(videoStatsMap.values()).map(v => v.snippet.channelId))];
  console.log(`⏳ Загрузка информации о ${uniqueChannelIds.length} каналах (подписчики, дата регистрации)...`);
  const channelsDetailsMap = await getChannelsDetails(uniqueChannelIds);

  // 4. Расчет коэффициента виральности
  const viralShorts = [];
  const channelAvgCache = new Map();
  const channelsToSave = new Map();

  for (const rawVid of rawVideos) {
    const videoData = videoStatsMap.get(rawVid.id.videoId);
    if (!videoData) continue;

    const views = parseInt(videoData.statistics.viewCount || '0', 10);
    if (views < MIN_VIEWS) continue;

    const channelId = videoData.snippet.channelId;
    let avgViews = channelAvgCache.get(channelId);

    if (avgViews === undefined) {
      avgViews = await getChannelAverageViews(channelId);
      channelAvgCache.set(channelId, avgViews);
    }

    if (avgViews === 0) continue;

    const ratio = parseFloat((views / avgViews).toFixed(2));

    if (ratio >= VIRAL_THRESHOLD) {
      const channelDetails = channelsDetailsMap.get(channelId) || { subscribers: 0, publishedAt: null };

      viralShorts.push({
        niche: NICHE_NAME,
        format: 'Shorts',
        title: videoData.snippet.title,
        channelTitle: videoData.snippet.channelTitle,
        channelId: channelId,
        views: views,
        channelAverageViews: avgViews,
        subscribers: channelDetails.subscribers,
        channelPublishedAt: channelDetails.publishedAt,
        outlierRatio: ratio,
        url: `https://www.youtube.com/shorts/${videoData.id}`,
        publishedAt: videoData.snippet.publishedAt
      });

      channelsToSave.set(channelId, {
        channelTitle: videoData.snippet.channelTitle,
        channelAverageViews: avgViews,
        subscribers: channelDetails.subscribers,
        publishedAt: channelDetails.publishedAt
      });
    }
  }

  // 5. Вывод результатов в консоль
  viralShorts.sort((a, b) => b.outlierRatio - a.outlierRatio);

  console.log(`\n🔥 НАЙДЕНО ТОП-ЗАЛЕТЕВШИХ SHORTS В ТЕКУЩЕМ ПРОГОНЕ: ${viralShorts.length}\n`);
  viralShorts.forEach((vid, index) => {
    console.log(`${index + 1}. [${vid.outlierRatio}x] ${vid.title}`);
    console.log(`   Канал: ${vid.channelTitle} (${(vid.subscribers || 0).toLocaleString()} подп.)`);
    console.log(`   Просмотры: ${vid.views.toLocaleString()} | Средние канала: ${vid.channelAverageViews.toLocaleString()}`);
    console.log(`   Ссылка: ${vid.url}\n`);
  });

  // 6. Сохранение роликов и авто-пополнение базы каналов
  if (viralShorts.length > 0) {
    saveShortsResults(viralShorts);
    saveChannelsToDatabase(channelsToSave);
  } else {
    console.log('❌ В этом прогоне новых виральных Shorts не обнаружено.');
  }
}

findViralShorts().catch(console.error);