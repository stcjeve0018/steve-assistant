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

// ---- 路由：單日排程建議（不直接寫入，只回傳建議 events） ----
app.post('/plan/day', async (req, res) => {
  if (!hasToken) {
    return res.status(401).json({ error: 'Not authorized yet. Visit /auth/google first.' });
  }

  try {
    const {
      date,              // 例如 "2025-11-21"
      workStart = '09:00',
      workEnd = '18:00',
      tasks = []         // [{ title, durationMinutes, description }]
    } = req.body;

    if (!date) {
      return res.status(400).json({ error: 'Missing "date" in body (YYYY-MM-DD).' });
    }
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).json({ error: 'Body must contain non-empty "tasks" array.' });
    }

    const timeZone = 'Asia/Taipei';
    const dayStartISO = `${date}T00:00:00+08:00`;
    const dayEndISO   = `${date}T23:59:59+08:00`;

    // 這一天的工作時間範圍
    const workStartDate = new Date(`${date}T${workStart}:00+08:00`);
    const workEndDate   = new Date(`${date}T${workEnd}:00+08:00`);

    // 讀取這一天的所有事件（primary + Airbnb + Assistant）
    const calendarIds = [
      'primary',
      AIRBNB_4F_ID,
      AIRBNB_5F_ID,
      ASSISTANT_ID
    ].filter(Boolean);

    const dayEvents = await listEventsFromCalendars(dayStartISO, dayEndISO, calendarIds);

    // 轉成「忙碌區間」(毫秒)
    // 轉成「忙碌區間」(毫秒)
const busySlots = [];
const targetDateStr = date; // e.g. "2025-11-21"

for (const ev of dayEvents) {
  const isAirbnb =
    ev.calendarId === AIRBNB_4F_ID ||
    ev.calendarId === AIRBNB_5F_ID;

  // ---------- Airbnb 特別邏輯 ----------
  if (isAirbnb) {
    const startDateStr = ev.start.date; // Airbnb 事件通常是 date，不是 dateTime
    const endDateStr   = ev.end.date;

    // 1) 入住日：start.date == 當天 → 接待 2 小時
    if (startDateStr === targetDateStr) {
      const checkinDurationHours = 2;
      const startMs = workEndDate.getTime() - checkinDurationHours * 60 * 60 * 1000; // 下班前 2 小時
      const endMs   = workEndDate.getTime();

      busySlots.push({ start: startMs, end: endMs });
      continue;
    }

    // 2) 退房日：end.date == 當天 → 清潔 4 小時
    if (endDateStr === targetDateStr) {
      const cleaningDurationHours = 4;
      const startMs = workStartDate.getTime();
      const endMs   = workStartDate.getTime() + cleaningDurationHours * 60 * 60 * 1000;

      busySlots.push({ start: startMs, end: endMs });
      continue;
    }

    // 3) 其他日期（入住和退房之間的那幾天）→ 不視為 busy
    continue;
  }

  // ---------- 一般行事曆（primary / assistant）原本邏輯 ----------
  const startISO = ev.start.dateTime || `${ev.start.date}T00:00:00+08:00`;
  const endISO   = ev.end.dateTime   || `${ev.end.date}T23:59:59+08:00`;

  let s = new Date(startISO);
  let e = new Date(endISO);

  // 跟工作時間沒有交集就略過
  if (e <= workStartDate || s >= workEndDate) continue;

  // 限制在工作時間內
  if (s < workStartDate) s = new Date(workStartDate);
  if (e > workEndDate)   e = new Date(workEndDate);

  busySlots.push({ start: s.getTime(), end: e.getTime() });
}


    // 依開始時間排序
    busySlots.sort((a, b) => a.start - b.start);

    // 計算「空檔區間」
    const freeSlots = [];
    let cursor = workStartDate.getTime();
    const workEndMs = workEndDate.getTime();

    for (const slot of busySlots) {
      if (slot.start > cursor) {
        freeSlots.push({ start: cursor, end: slot.start });
      }
      if (slot.end > cursor) {
        cursor = slot.end;
      }
    }
    if (cursor < workEndMs) {
      freeSlots.push({ start: cursor, end: workEndMs });
    }

    // 依序把 tasks 塞進 freeSlots（很簡單的 greedy）
    const plannedEvents = [];
    let slotIndex = 0;

    for (const task of tasks) {
      const durationMinutes = task.durationMinutes || 30;
      const durationMs = durationMinutes * 60 * 1000;

      while (slotIndex < freeSlots.length) {
        const slot = freeSlots[slotIndex];
        const slotLen = slot.end - slot.start;

        if (slotLen >= durationMs) {
          const startMs = slot.start;
          const endMs   = startMs + durationMs;

          plannedEvents.push({
            summary: task.title || task.summary || '未命名任務',
            description: task.description || '',
            start: {
              dateTime: new Date(startMs).toISOString(),
              timeZone
            },
            end: {
              dateTime: new Date(endMs).toISOString(),
              timeZone
            },
            sourceTask: task
          });

          // 更新空檔：把已佔用的時間從 slot 中移除
          freeSlots[slotIndex].start = endMs;
          if (freeSlots[slotIndex].start >= freeSlots[slotIndex].end) {
            slotIndex++;
          }
          break;
        } else {
          slotIndex++;
        }
      }
    }

    res.json({
      date,
      workStart,
      workEnd,
      tasksRequested: tasks.length,
      tasksPlanned: plannedEvents.length,
      events: plannedEvents,
      // 附帶當天原本的行程，方便你 debug 或顯示
      busyEvents: dayEvents
    });

  } catch (err) {
    console.error('Error in /plan/day:', err);
    res.status(500).json({ error: 'Failed to plan day', details: err.message });
  }
});

// 修改 Assistant 行事曆事件
app.post('/events/assistant/update', async (req, res) => {
  if (!hasToken) {
    return res.status(401).json({ error: 'Not authorized yet. Visit /auth/google first.' });
  }

  const { id, summary, description, start, end } = req.body;

  if (!id) {
    return res.status(400).json({ error: 'Missing "id" of event to update.' });
  }

  try {
    const requestBody = {};
    if (summary !== undefined) requestBody.summary = summary;
    if (description !== undefined) requestBody.description = description;
    if (start !== undefined) requestBody.start = start;
    if (end !== undefined) requestBody.end = end;

    const result = await calendar.events.patch({
      calendarId: ASSISTANT_ID,
      eventId: id,
      requestBody
    });

    res.json({
      ok: true,
      event: result.data
    });
  } catch (err) {
    console.error('Error updating assistant event:', err);
    res.status(500).json({ error: 'Failed to update assistant event', details: err.message });
  }
});

// 刪除 Assistant 行事曆事件
app.post('/events/assistant/delete', async (req, res) => {
  if (!hasToken) {
    return res.status(401).json({ error: 'Not authorized yet. Visit /auth/google first.' });
  }

  const { id } = req.body;

  if (!id) {
    return res.status(400).json({ error: 'Missing "id" of event to delete.' });
  }

  try {
    await calendar.events.delete({
      calendarId: ASSISTANT_ID,
      eventId: id
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Error deleting assistant event:', err);
    res.status(500).json({ error: 'Failed to delete assistant event', details: err.message });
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


