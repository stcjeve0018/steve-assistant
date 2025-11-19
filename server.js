// server.js
const express = require('express');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// ---- Google OAuth2 設定 ----
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

// Google Calendar client
const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
const AIRBNB_4F_ID = process.env.AIRBNB_4F_CALENDAR_ID;
const AIRBNB_5F_ID = process.env.AIRBNB_5F_CALENDAR_ID;
const ASSISTANT_ID = process.env.ASSISTANT_CALENDAR_ID;

// 存 refresh token 的檔案路徑
const TOKEN_PATH = path.join(__dirname, 'token.json');

// 啟動時如果已經有 token，就先載入
function loadSavedCredentials() {
  if (fs.existsSync(TOKEN_PATH)) {
    const content = fs.readFileSync(TOKEN_PATH, { encoding: 'utf8' });
    const tokens = JSON.parse(content);
    oauth2Client.setCredentials(tokens);
    console.log('✅ Loaded existing OAuth tokens from token.json');
    return true;
  }
  console.log('ℹ️ No existing tokens found, please visit /auth/google to authorize');
  return false;
}

function getCalendarLabel(calId) {
  if (calId === AIRBNB_4F_ID) return '4F';
  if (calId === AIRBNB_5F_ID) return '5F';
  if (calId === ASSISTANT_ID) return 'ASSIST';
  if (calId === 'primary') return 'PRIMARY';
  return '';
}

// 讀取某時間區間內的事件（目前從使用者 primary calendar 讀資料）
// 從多個行事曆讀取某時間區間內的事件
async function listEventsFromCalendars(timeMin, timeMax, calendarIds) {
  const allEvents = [];

  for (const calId of calendarIds) {
    if (!calId) continue; // 避免 undefined

    const res = await calendar.events.list({
      calendarId: calId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime'
    });

    const items = res.data.items || [];

    items.forEach(ev => {
      const label = getCalendarLabel(calId);
      const baseSummary = ev.summary || '';
      const displaySummary = label ? `${label}-${baseSummary}` : baseSummary;

      allEvents.push({
        calendarId: calId,
        calendarLabel: label,
        id: ev.id,
        summary: baseSummary,       // 原始標題
        displaySummary,             // 含樓層前綴的標題
        start: ev.start,
        end: ev.end
      });
    });

  }

  // 依開始時間排序一下
  allEvents.sort((a, b) => {
    const aTime = a.start.dateTime || a.start.date;
    const bTime = b.start.dateTime || b.start.date;
    return new Date(aTime) - new Date(bTime);
  });

  return allEvents;
}

// 在 Steve - Assistant 行事曆中建立多筆事件
async function createEventsInAssistant(events) {
  if (!ASSISTANT_ID) {
    throw new Error('ASSISTANT_CALENDAR_ID is not set in .env');
  }

  const created = [];

  for (const ev of events) {
    const res = await calendar.events.insert({
      calendarId: ASSISTANT_ID,
      requestBody: {
        summary: ev.summary,
        description: ev.description || '',
        start: ev.start, // { dateTime, timeZone } or { date }
        end: ev.end      // 同上
      }
    });

    created.push({
      id: res.data.id,
      summary: res.data.summary,
      start: res.data.start,
      end: res.data.end
    });
  }

  return created;
}


let hasToken = loadSavedCredentials();

// 產生授權網址的 scope（目前先給 calendar 完整權限）
const SCOPES = ['https://www.googleapis.com/auth/calendar'];

// ---- 路由：health check ----
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Steve Assistant backend is running',
    authorized: hasToken
  });
});

// 讀未來 7 天的事件
app.get('/events/week', async (req, res) => {
  if (!hasToken) {
    return res.status(401).json({ error: 'Not authorized yet. Visit /auth/google first.' });
  }

  try {
    const now = new Date();
    const inSevenDays = new Date();
    inSevenDays.setDate(now.getDate() + 7);

    const timeMin = now.toISOString();
    const timeMax = inSevenDays.toISOString();

    // 想包含哪些行事曆就放進這裡
    const calendarIds = [
      'primary',      // 你的主行事曆
      AIRBNB_4F_ID,   // 4F Airbnb
      AIRBNB_5F_ID,   // 5F Airbnb
      ASSISTANT_ID    // Steve - Assistant
    ].filter(Boolean); // 避免空值

    const events = await listEventsFromCalendars(timeMin, timeMax, calendarIds);

    res.json({
      range: { timeMin, timeMax },
      count: events.length,
      events
    });
  } catch (err) {
    console.error('Error fetching events for week:', err);
    res.status(500).json({ error: 'Failed to fetch events', details: err.message });
  }
});


// 在 Steve - Assistant 行事曆批次新增事件
app.post('/events/assistant/batch', async (req, res) => {
  if (!hasToken) {
    return res.status(401).json({ error: 'Not authorized yet. Visit /auth/google first.' });
  }

  console.log('>>> HIT /events/assistant/batch');
  const events = req.body.events;


  if (!Array.isArray(events) || events.length === 0) {
    return res.status(400).json({ error: 'Request body must contain non-empty "events" array.' });
  }

  try {
    const created = await createEventsInAssistant(events);
    res.json({
      ok: true,
      createdCount: created.length,
      events: created
    });
  } catch (err) {
    console.error('Error creating assistant events:', err);
    res.status(500).json({ error: 'Failed to create assistant events', details: err.message });
  }
});

// ---- 路由：啟動 Google OAuth 流程 ----
app.get('/auth/google', (req, res) => {
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline', // 要 refresh token
    prompt: 'consent',
    scope: SCOPES
  });
  console.log('Redirecting to Google OAuth URL:', authUrl);
  res.redirect(authUrl);
});

// ---- 路由：Google OAuth callback ----
app.get('/oauth2callback', async (req, res) => {
  const code = req.query.code;

  if (!code) {
    return res.status(400).send('Missing "code" in query parameters.');
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    // 把 token 存到本機檔案，之後啟動時可以載入
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens), { encoding: 'utf8' });
    hasToken = true;

    console.log('✅ OAuth tokens saved to token.json');

    res.send(
      '授權成功！你可以關閉這個分頁，回到終端機。之後 /health 會顯示 authorized: true。'
    );
  } catch (err) {
    console.error('Error retrieving access token', err);
    res.status(500).send('取得 access token 時發生錯誤，請查看伺服器 log。');
  }
});

// ---- （之後會在這裡加：讀/寫行事曆的 API） ----

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});


