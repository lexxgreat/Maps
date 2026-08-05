import express from 'express';
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static('public'));

const QUOTA_LIMIT = 10000;
const QUOTA_FILE = 'quota.json';
const CHANNELS_FILE = 'channels.json';

function getYTDateString() {
  return new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' });
}

function getQuotaData() {
  const currentDate = getYTDateString();
  let quota = { used: 0, lastReset: currentDate };

  if (fs.existsSync(QUOTA_FILE)) {
    try {
      quota = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf-8'));
    } catch (err) {}
  }

  if (quota.lastReset !== currentDate) {
    quota.used = 0;
    quota.lastReset = currentDate;
    saveQuotaData(quota);
  }

  return quota;
}

function saveQuotaData(quota) {
  fs.writeFileSync(QUOTA_FILE, JSON.stringify(quota, null, 2), 'utf-8');
}

function normalizeNicheName(name) {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

// 1. Получение квоты
app.get('/api/quota', (req, res) => {
  const quota = getQuotaData();
  res.json({
    used: quota.used,
    limit: QUOTA_LIMIT,
    remaining: Math.max(0, QUOTA_LIMIT - quota.used)
  });
});

// 2. Список каналов из базы
app.get('/api/channels', (req, res) => {
  if (fs.existsSync(CHANNELS_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));
      return res.json(data);
    } catch (e) {}
  }
  res.json([]);
});

// POST /api/scan-rss
app.post('/api/scan-rss', (req, res) => {
  const { niche, channelId } = req.body || {};
  
  let command = 'node scanChannelsRss.mjs';
  if (channelId) {
    command += ` --channelId="${channelId}"`;
  } else if (niche && niche !== 'ALL') {
    command += ` --niche="${niche}"`;
  }

  console.log(`Executing RSS scan command: ${command}`);

  exec(command, (error, stdout, stderr) => {
    if (error) {
      return res.status(500).json({ error: 'Failed to execute RSS scan', details: error.message });
    }
    console.log(stdout);
    res.json({ success: true, message: 'RSS scanning completed successfully!' });
  });
});

// 4. Список ниш
app.get('/api/niches', (req, res) => {
  try {
    if (fs.existsSync('niches.json')) {
      const data = JSON.parse(fs.readFileSync('niches.json', 'utf-8'));
      res.json(data);
    } else {
      res.json([]);
    }
  } catch (err) {
    res.status(500).json({ error: 'Ошибка чтения niches.json' });
  }
});

// 5. Результаты поиска
app.get('/api/shorts', (req, res) => {
  const filePath = path.resolve('viral_shorts_results.json');
  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: 'Ошибка чтения результатов' });
    }
  } else {
    res.json({ videos: [], updatedAt: null });
  }
});

// 6. Добавление ниш и запуск API сканирования
app.post('/api/search', (req, res) => {
  const { nicheName, keywords } = req.body;

  if (!nicheName || !keywords || !Array.isArray(keywords) || keywords.length === 0) {
    return res.status(400).json({ error: 'Укажите название ниши и список ключей.' });
  }

  let niches = [];
  try {
    if (fs.existsSync('niches.json')) {
      niches = JSON.parse(fs.readFileSync('niches.json', 'utf-8'));
    }
  } catch (err) {}

  const normalizedInput = normalizeNicheName(nicheName);
  const existingNiche = niches.find(n => normalizeNicheName(n.name) === normalizedInput);
  let targetNicheName = nicheName.trim();

  niches.forEach(n => (n.enabled = false));

  if (existingNiche) {
    targetNicheName = existingNiche.name;
    existingNiche.enabled = true;
    const existingKeysSet = new Set(existingNiche.keywords.map(k => k.trim().toLowerCase()));
    
    keywords.forEach(k => {
      const cleanKey = k.trim();
      if (cleanKey && !existingKeysSet.has(cleanKey.toLowerCase())) {
        existingNiche.keywords.push(cleanKey);
        existingKeysSet.add(cleanKey.toLowerCase());
      }
    });
  } else {
    const cleanKeywords = Array.from(new Set(keywords.map(k => k.trim()).filter(Boolean)));
    niches.push({ name: targetNicheName, enabled: true, keywords: cleanKeywords });
  }

  fs.writeFileSync('niches.json', JSON.stringify(niches, null, 2), 'utf-8');

  // Учёт квоты
  const quota = getQuotaData();
  const estimatedCost = keywords.length * 105;
  quota.used += estimatedCost;
  saveQuotaData(quota);

  exec(`node findViralVideos.mjs "${targetNicheName}"`, (error, stdout, stderr) => {
    if (error) {
      return res.status(500).json({ error: 'Ошибка при запуске сканера', details: error.message });
    }

    // После поиска по API — синхронизируем авторов в channels.json
    syncChannelsFromResults(targetNicheName);

    res.json({ 
      success: true, 
      message: `Ниша "${targetNicheName}" просканирована! Списано ~${estimatedCost} units.`,
      nicheName: targetNicheName
    });
  });
});

// Автоматическая регистрация каналов в channels.json
function syncChannelsFromResults(niche) {
  try {
    if (!fs.existsSync('viral_shorts_results.json')) return;
    const results = JSON.parse(fs.readFileSync('viral_shorts_results.json', 'utf-8'));
    
    let channels = [];
    if (fs.existsSync(CHANNELS_FILE)) {
      channels = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf-8'));
    }

    const channelMap = new Map(channels.map(c => [c.channelId, c]));

    for (const v of results.videos || []) {
      if (v.channelId && !channelMap.has(v.channelId)) {
        const newChannel = {
          channelId: v.channelId,
          channelTitle: v.channelTitle || 'Неизвестный канал',
          niche: v.niche || niche,
          channelAverageViews: v.channelAverageViews || 0,
          enabled: true,
          addedAt: new Date().toISOString()
        };
        channelMap.set(v.channelId, newChannel);
      }
    }

    fs.writeFileSync(CHANNELS_FILE, JSON.stringify(Array.from(channelMap.values()), null, 2), 'utf-8');
  } catch (err) {
    console.error('Ошибка сохранения каналов:', err);
  }
}

app.listen(PORT, () => {
  console.log(`\n🚀 Дашборд запущен на http://localhost:${PORT}`);
});