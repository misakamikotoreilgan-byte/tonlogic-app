const crypto = require('crypto');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_TG_ID = String(process.env.ADMIN_TG_ID || '').trim();
const BOT_USERNAME = 'TonLogicAppBot';

// Примерная реальная ставка вывода 1 Telegram Star через Fragment (~$0.013)
const USD_PER_STAR = 0.013;

const VALID_STARS_ITEMS = new Set(['vip_30d', 'streak_freeze', 'hints_10', 'test_1star']);

/****************************************************************************
 * 1. HELPERS (SUPABASE + TELEGRAM BOT API)
 ****************************************************************************/
function getWebhookSecret() {
  return crypto.createHash('sha256').update(`${BOT_TOKEN}:tonlogic_wh`).digest('hex').slice(0, 48);
}

function utcDateStr(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
}

function detectLang(code) {
  const short = String(code || '').toLowerCase().slice(0, 2);
  return ['ru', 'uk', 'be', 'kk'].includes(short) ? 'ru' : 'en';
}

async function sbFetch(path, options = {}) {
  const { method = 'GET', body, prefer = 'return=representation' } = options;
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };
  if (prefer) headers.Prefer = prefer;

  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = text;
  }

  if (!res.ok) {
    const msg = typeof data === 'object' && data?.message ? data.message : String(data || res.status);
    throw new Error(`Supabase ${res.status}: ${msg}`);
  }
  return data;
}

async function tgApi(method, payload) {
  if (!BOT_TOKEN) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (e) {
    return null;
  }
}

/****************************************************************************
 * 2. /START WELCOME MESSAGE
 ****************************************************************************/
async function handleStartCommand(msg, appUrl) {
  const chatId = msg.chat?.id;
  if (!chatId) return;

  const lang = detectLang(msg.from?.language_code);
  const parts = String(msg.text || '').trim().split(/\s+/);
  const startArg = parts[1] ? parts[1].replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) : '';

  const text = lang === 'en'
    ? [
        '⚡ <b>Welcome to TonLogic!</b>',
        '',
        'Solve 3 quick daily puzzles in 2 minutes:',
        '🔤 <b>5 Letters</b> · 🧩 <b>Connections 4×4</b> · 〰️ <b>One Path 6×6</b>',
        '',
        '🎟 Every <b>100 IQ = 1 ticket</b> in tonight’s TON prize raffle (00:05 UTC)',
        '🏆 Plus a <b>Weekly Top-10</b> prize pool every Sunday!',
        '',
        'Tap below to start today’s puzzles 👇'
      ].join('\n')
    : [
        '⚡ <b>Добро пожаловать в TonLogic!</b>',
        '',
        'Решай 3 быстрые головоломки за 2 минуты в день:',
        '🔤 <b>5 букв</b> · 🧩 <b>Связи 4×4</b> · 〰️ <b>Один путь 6×6</b>',
        '',
        '🎟 Каждые <b>100 IQ = 1 билет</b> в ежедневный розыгрыш банка в 00:05 UTC',
        '🏆 Плюс призовой фонд <b>Топ-10 недели</b> каждое воскресенье!',
        '',
        'Жми кнопку ниже и забирай первые билеты 👇'
      ].join('\n');

  // Если есть реферальный или рекламный параметр — открываем через t.me/.../app?startapp=...
  // чтобы Telegram передал start_param в initData
  const playButton = startArg
    ? { text: lang === 'en' ? '⚡ Play TonLogic' : '⚡ Играть в TonLogic', url: `https://t.me/${BOT_USERNAME}/app?startapp=${encodeURIComponent(startArg)}` }
    : { text: lang === 'en' ? '⚡ Play TonLogic' : '⚡ Играть в TonLogic', web_app: { url: appUrl } };

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[playButton]]
    }
  });
}

/****************************************************************************
 * 3. TELEGRAM STARS: PRE-CHECKOUT & SUCCESSFUL PAYMENT
 ****************************************************************************/
async function handlePreCheckout(query) {
  const payload = String(query.invoice_payload || '');
  const [prefix, item] = payload.split(':');

  if (prefix !== 'stars' || !VALID_STARS_ITEMS.has(item)) {
    await tgApi('answerPreCheckoutQuery', {
      pre_checkout_query_id: query.id,
      ok: false,
      error_message: 'Unknown product. Please reopen TonLogic and try again.'
    });
    return;
  }

  await tgApi('answerPreCheckoutQuery', {
    pre_checkout_query_id: query.id,
    ok: true
  });
}

async function handleSuccessfulPayment(msg) {
  const sp = msg.successful_payment;
  if (!sp || sp.currency !== 'XTR') return;

  const chargeId = String(sp.telegram_payment_charge_id || '');
  const payload = String(sp.invoice_payload || '');
  const [, item, payloadTgId] = payload.split(':');
  const tgId = Number(payloadTgId || msg.from?.id);
  const starsAmount = Number(sp.total_amount || 0);

  if (!tgId || !VALID_STARS_ITEMS.has(item) || starsAmount <= 0) return;

  // Защита от повторного начисления при дублирующем вебхуке Telegram
  if (chargeId) {
    const existing = await sbFetch(
      `revenue_events?source_type=eq.stars&meta->>charge_id=eq.${encodeURIComponent(chargeId)}&select=id&limit=1`
    );
    if (existing && existing.length > 0) return;
  }

  const users = await sbFetch(`users?tg_id=eq.${tgId}&select=*`);
  if (!users || users.length === 0) return;
  const user = users[0];
  const lang = user.lang === 'en' ? 'en' : 'ru';
  const nowIso = new Date().toISOString();

  let confirmText = '';
  const patch = { updated_at: nowIso };

  if (item === 'vip_30d') {
    const currentMs = user.vip_until && new Date(user.vip_until).getTime() > Date.now()
      ? new Date(user.vip_until).getTime()
      : Date.now();
    patch.vip_until = new Date(currentMs + 30 * 86400000).toISOString();
    confirmText = lang === 'en'
      ? '👑 <b>VIP Pass activated for 30 days!</b>\nYou now get 2x raffle tickets, free 2nd chances, +1 Connections life, and 500 IQ max bet.'
      : '👑 <b>VIP-пропуск активирован на 30 дней!</b>\nТеперь у тебя x2 билетов в розыгрыше, бесплатные 2-е шансы, +1 жизнь в Связях и ставка до 500 IQ.';
  } else if (item === 'streak_freeze') {
    patch.streak_frozen = true;
    confirmText = lang === 'en'
      ? '❄️ <b>Streak Freeze activated!</b>\nYour streak is protected if you miss a day.'
      : '❄️ <b>Заморозка стрика активирована!</b>\nТвоя серия защищена, даже если пропустишь день.';
  } else if (item === 'hints_10') {
    patch.hints = (user.hints || 0) + 10;
    confirmText = lang === 'en'
      ? `💡 <b>+10 Hints credited!</b>\nYour hint balance: <b>${patch.hints}</b>.`
      : `💡 <b>Начислено +10 подсказок!</b>\nВсего подсказок: <b>${patch.hints}</b>.`;
  } else if (item === 'test_1star') {
    patch.hints = (user.hints || 0) + 1;
    confirmText = '⭐ <b>Тестовая оплата 1 Star прошла успешно!</b>\nНачислена +1 подсказка, выручка записана в базу и добавлена в призовой банк.';
  }

  // Начисляем товар игроку
  await sbFetch(`users?tg_id=eq.${tgId}`, {
    method: 'PATCH',
    body: patch,
    prefer: ''
  });

  // Записываем реальную выручку в revenue_events (35% автоматически уйдёт в призовой фонд дня/недели)
  const grossUsd = Number((starsAmount * USD_PER_STAR).toFixed(6));
  const netUsd = Number((grossUsd * 0.65).toFixed(6));
  await sbFetch('revenue_events', {
    method: 'POST',
    body: {
      tg_id: tgId,
      event_date: utcDateStr(0),
      source_type: 'stars',
      gross_usd: grossUsd,
      net_usd: netUsd,
      meta: {
        item,
        stars: starsAmount,
        charge_id: chargeId
      }
    },
    prefer: ''
  });

  // Сообщаем игроку об успешной покупке
  await tgApi('sendMessage', {
    chat_id: tgId,
    text: confirmText,
    parse_mode: 'HTML'
  });

  // Уведомляем владельца о поступлении Stars
  if (ADMIN_TG_ID && String(tgId) !== ADMIN_TG_ID) {
    await tgApi('sendMessage', {
      chat_id: ADMIN_TG_ID,
      text: `⭐ Покупка за Stars в TonLogic!\nИгрок: ${user.first_name} (@${user.username || 'no_nick'}, ID: ${tgId})\nТовар: ${item}\nСумма: ${starsAmount} ⭐ (~$${grossUsd.toFixed(2)})`
    });
  }
}

/****************************************************************************
 * 4. DAILY REMINDER CRON & MUTE CALLBACK
 ****************************************************************************/
async function sendReminderToUser(user, appUrl) {
  const lang = user.lang === 'en' ? 'en' : 'ru';
  const streak = Number(user.streak_days || 0);

  const text = lang === 'en'
    ? (streak > 0
        ? `🔥 <b>Your ${streak}-day streak is waiting!</b>\n\nToday’s 3 new puzzles are live. Solve them in 2 minutes and grab your tickets for tonight’s TON prize raffle 🎟`
        : `🧠 <b>New daily puzzles are live in TonLogic!</b>\n\nSolve 3 quick puzzles in 2 minutes and join tonight’s TON prize raffle 🎟`)
    : (streak > 0
        ? `🔥 <b>Твой стрик ${streak} дн. ждёт тебя!</b>\n\nВышли 3 новые головоломки дня. Пройди их за 2 минуты, чтобы сохранить серию и забрать билеты в вечерний розыгрыш банка 🎟`
        : `🧠 <b>Вышли новые головоломки дня в TonLogic!</b>\n\nРеши 3 быстрые игры за 2 минуты и забери билеты в сегодняшний розыгрыш призов 🎟`);

  const res = await tgApi('sendMessage', {
    chat_id: user.tg_id,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: lang === 'en' ? '⚡ Play Today’s Puzzles' : '⚡ Играть сейчас', web_app: { url: appUrl } }],
        [{ text: lang === 'en' ? '🔕 Mute reminders' : '🔕 Отключить напоминания', callback_data: 'mute_notify' }]
      ]
    }
  });

  // Если пользователь заблокировал бота (403) — автоматически выключаем ему напоминания
  if (res && !res.ok && res.error_code === 403) {
    await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
      method: 'PATCH',
      body: { notifications_enabled: false },
      prefer: ''
    });
    return false;
  }
  return Boolean(res?.ok);
}

async function handleReminderCron(appUrl) {
  const todayStr = utcDateStr(0);
  // Берем тех, у кого включены пуши и кто ещё не играл сегодня
  const users = await sbFetch(
    `users?notifications_enabled=eq.true&or=(last_active_day.is.null,last_active_day.lt.${todayStr})&select=tg_id,lang,streak_days&order=updated_at.desc&limit=180`
  );

  let sent = 0;
  const list = users || [];
  // Шлем пачками по 15, чтобы не превышать лимит Telegram API (30 msg/sec)
  for (let i = 0; i < list.length; i += 15) {
    const batch = list.slice(i, i + 15);
    const results = await Promise.all(batch.map(u => sendReminderToUser(u, appUrl)));
    sent += results.filter(Boolean).length;
  }

  return { ok: true, candidates: list.length, sent };
}

async function handleCallbackQuery(cb) {
  const tgId = cb.from?.id;
  if (!tgId) return;

  if (cb.data === 'mute_notify') {
    await sbFetch(`users?tg_id=eq.${tgId}`, {
      method: 'PATCH',
      body: { notifications_enabled: false },
      prefer: ''
    });
    const lang = detectLang(cb.from?.language_code);
    await tgApi('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: lang === 'en' ? 'Daily reminders disabled.' : 'Ежедневные напоминания отключены.',
      show_alert: false
    });
    if (cb.message?.chat?.id && cb.message?.message_id) {
      await tgApi('editMessageReplyMarkup', {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        reply_markup: { inline_keyboard: [] }
      });
    }
  }
}

/****************************************************************************
 * 5. MAIN VERCEL HANDLER
 ****************************************************************************/
module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (!SUPABASE_URL || !SUPABASE_KEY || !BOT_TOKEN) {
    return res.status(500).json({ ok: false, error: 'Missing env vars' });
  }

  const host = req.headers['x-forwarded-host'] || req.headers.host || 'tonlogic-app.vercel.app';
  const appUrl = `https://${host}`;

  try {
    // Ежедневная утренняя рассылка (09:00 UTC) от Vercel Cron
    if (req.method === 'GET' && req.query?.cron === 'remind') {
      if (!req.headers['x-vercel-cron']) {
        return res.status(403).json({ ok: false, error: 'Cron only' });
      }
      const result = await handleReminderCron(appUrl);
      return res.status(200).json(result);
    }

    if (req.method !== 'POST') {
      return res.status(200).json({ ok: true, service: 'TonLogic Bot Webhook' });
    }

    // Проверка секретного заголовка вебхука Telegram
    const incomingSecret = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    if (incomingSecret !== getWebhookSecret()) {
      return res.status(403).json({ ok: false, error: 'Invalid webhook secret' });
    }

    const update = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    if (update.pre_checkout_query) {
      await handlePreCheckout(update.pre_checkout_query);
    } else if (update.message?.successful_payment) {
      await handleSuccessfulPayment(update.message);
    } else if (update.message?.text && update.message.text.startsWith('/start')) {
      await handleStartCommand(update.message, appUrl);
    } else if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[TonLogic Bot Webhook Error]', err);
    // Всегда возвращаем 200 Telegram, чтобы он не зацикливал повторную доставку на случайной ошибке
    return res.status(200).json({ ok: false, error: err.message });
  }
};
