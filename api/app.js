const crypto = require('crypto');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_TG_ID = String(process.env.ADMIN_TG_ID || '').trim();
const ADSGRAM_BLOCK_ID = (process.env.ADSGRAM_BLOCK_ID || '').trim();

// Поддержка второго блока AdsGram (тип Task): формат строго "task-12345"
// Если в Vercel вписать просто цифры, префикс "task-" добавится автоматически
const RAW_TASK_BLOCK_ID = (process.env.ADSGRAM_TASK_BLOCK_ID || '').trim();
const ADSGRAM_TASK_BLOCK_ID = RAW_TASK_BLOCK_ID
  ? (/^\d+$/.test(RAW_TASK_BLOCK_ID) ? `task-${RAW_TASK_BLOCK_ID}` : RAW_TASK_BLOCK_ID)
  : '';
const ADSGRAM_TASK_REWARD_IQ = 300;
const ADSGRAM_TASK_DAILY_LIMIT = 10;
const ADSGRAM_TASK_COOLDOWN_MS = 15000;
const ADSGRAM_TASK_GROSS_USD = 0.02; // консервативная оценка ($0.02–$0.03 за авто-задание)

// Внутрипроцессный кэш (живёт между запросами на тёплой функции Vercel в fra1)
const MEM_CACHE = {
  puzzles: new Map(), // todayStr -> { data, ts }
  global: new Map()   // todayStr -> { data, ts }
};
const PUZZLE_TTL_MS = 10 * 60 * 1000; // 10 минут
const GLOBAL_TTL_MS = 15 * 1000;      // 15 секунд

// Быстрые игровые действия: не перечитываем друзей, задания и историю выводов на каждый клик
const LITE_ACTIONS = new Set([
  'set_lang',
  'wordle_guess', 'wordle_hint', 'wordle_second_chance', 'wordle_unlock_bonus',
  'conn_guess', 'conn_hint', 'conn_second_chance',
  'zip_submit', 'zip_hint',
  'mines_start', 'mines_click', 'mines_cashout', 'mines_restore_rounds',
  'wheel_spin', 'claim_x2_boost', 'claim_daily_chest', 'adsgram_task_reward'
]);

const TON_PRICE_USD = 5.20;
const STARS_ITEMS = {
  vip_30d: {
    stars: 99,
    titleRu: 'VIP-пропуск (30 дней)',
    titleEn: 'VIP Pass (30 days)',
    descRu: 'x2 билетов в розыгрыше, бесплатные 2-е шансы, +1 жизнь в Связях и ставка до 500 IQ.',
    descEn: '2x raffle tickets, free 2nd chances, +1 Connections life, and 500 IQ max bet.'
  },
  streak_freeze: {
    stars: 25,
    titleRu: 'Заморозка стрика',
    titleEn: 'Streak Freeze',
    descRu: 'Сохранит твою серию активных дней, даже если пропустишь один день.',
    descEn: 'Protects your active streak if you miss a day.'
  },
  hints_10: {
    stars: 35,
    titleRu: 'Пакет 10 подсказок',
    titleEn: '10 Hints Pack',
    descRu: '10 мгновенных подсказок во всех 3 головоломках без просмотра видео.',
    descEn: '10 instant hints usable across all 3 daily puzzles without ads.'
  },
  test_1star: {
    stars: 1,
    titleRu: 'Тест оплаты (1 Star)',
    titleEn: 'Payment Test (1 Star)',
    descRu: 'Тестовая покупка владельца (+1 подсказка и проверка зачисления Stars).',
    descEn: 'Owner payment test (+1 hint & Stars verification).'
  }
};
const WHEEL_SECTORS = [
  { id: 'miss',    weight: 180, color: '#1e293b', text: '#94a3b8', type: 'iq',    amount: 0 },
  { id: 'mini',    weight: 250, color: '#0e3a4d', text: '#00f0ff', type: 'iq',    amount: 50 },
  { id: 'base',    weight: 220, color: '#2b1852', text: '#e0aaff', type: 'iq',    amount: 120 },
  { id: 'hint',    weight: 120, color: '#133a27', text: '#39ff14', type: 'hint',  amount: 1 },
  { id: 'plus',    weight: 120, color: '#0e3a4d', text: '#00f0ff', type: 'iq',    amount: 250 },
  { id: 'big',     weight: 70,  color: '#4c1130', text: '#ff85b8', type: 'iq',    amount: 500 },
  { id: 'boost',   weight: 25,  color: '#422f07', text: '#ffd700', type: 'boost', amount: 1 },
  { id: 'jackpot', weight: 15,  color: '#6b1240', text: '#ffd700', type: 'iq',    amount: 2000 }
];

/****************************************************************************
 * 1. SUPABASE REST & TELEGRAM BOT API HELPERS
 ****************************************************************************/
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

async function sbRpc(fnName, params = {}) {
  return sbFetch(`rpc/${fnName}`, { method: 'POST', body: params, prefer: '' });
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
 * 2. TELEGRAM INITDATA CRYPTO VERIFICATION
 ****************************************************************************/
function verifyTelegramInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');

    const checkString = Array.from(params.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const computed = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');

    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

    const authDate = Number(params.get('auth_date') || 0);
    if (Math.floor(Date.now() / 1000) - authDate > 86400) return null;

    const userStr = params.get('user');
    if (!userStr) return null;
    const user = JSON.parse(userStr);
    return {
      user,
      startParam: params.get('start_param') || ''
    };
  } catch (e) {
    return null;
  }
}

/****************************************************************************
 * 3. GAME MATH, LANGUAGE & UTILITY FUNCTIONS
 ****************************************************************************/
function utcDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

function utcWeekStartStr() {
  const now = new Date();
  const day = now.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  const mon = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMon));
  return mon.toISOString().slice(0, 10);
}

function detectInitialLang(tgUser) {
  const code = String(tgUser?.language_code || '').toLowerCase().slice(0, 2);
  return ['ru', 'uk', 'be', 'kk'].includes(code) ? 'ru' : 'en';
}

function L(lang, ruText, enText) {
  return lang === 'en' ? enText : ruText;
}

function isVipActive(user) {
  return Boolean(user.vip_until && new Date(user.vip_until).getTime() > Date.now());
}

function getStreakMultiplier(days) {
  if (days >= 14) return 1.5;
  if (days >= 7) return 1.3;
  if (days >= 4) return 1.15;
  return 1.0;
}

function getWordleSecrets(puzzle, lang) {
  if (lang === 'en' && puzzle.wordle_word_en) {
    return {
      main: String(puzzle.wordle_word_en).toUpperCase(),
      secret: String(puzzle.wordle_secret_word_en || 'SPARK').toUpperCase()
    };
  }
  return {
    main: String(puzzle.wordle_word).toUpperCase(),
    secret: String(puzzle.wordle_secret_word).toUpperCase()
  };
}

function getConnectionsGroups(puzzle, lang) {
  if (lang === 'en' && Array.isArray(puzzle.connections_json_en) && puzzle.connections_json_en.length === 4) {
    return puzzle.connections_json_en;
  }
  return puzzle.connections_json || [];
}

function evalWordle(guess, secret) {
  const res = Array(5).fill('absent');
  const counts = {};
  for (let i = 0; i < 5; i++) {
    if (guess[i] === secret[i]) {
      res[i] = 'correct';
    } else {
      counts[secret[i]] = (counts[secret[i]] || 0) + 1;
    }
  }
  for (let i = 0; i < 5; i++) {
    if (res[i] !== 'correct' && counts[guess[i]] > 0) {
      res[i] = 'present';
      counts[guess[i]]--;
    }
  }
  return res;
}

function seededShuffle(items, seedStr) {
  const arr = [...items];
  let hash = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    hash ^= seedStr.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let i = arr.length - 1; i > 0; i--) {
    hash = Math.imul(hash ^ (hash >>> 15), 2246822507);
    const j = Math.abs(hash) % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function calcMinesMultiplier(mineCount, safeOpened) {
  if (safeOpened <= 0) return 1.0;
  let prob = 1.0;
  for (let i = 0; i < safeOpened; i++) {
    prob *= (25 - mineCount - i) / (25 - i);
  }
  const raw = 0.92 / prob;
  const floored = Math.floor(raw * 100) / 100;
  return Math.min(10.0, Math.max(1.01, floored));
}

function hasWall(walls, r1, c1, r2, c2) {
  return (walls || []).some(([a, b, c, d]) =>
    (a === r1 && b === c1 && c === r2 && d === c2) ||
    (a === r2 && b === c2 && c === r1 && d === c1)
  );
}

function validateZipPath(path, zipData) {
  const size = zipData.size || 6;
  const totalCells = size * size;
  if (!Array.isArray(path) || path.length !== totalCells) return false;

  const seen = new Set();
  let highestCp = 0;
  const cps = zipData.checkpoints || {};
  const maxCp = zipData.maxCheckpoint || 6;

  for (let i = 0; i < path.length; i++) {
    const cell = path[i];
    if (!Array.isArray(cell) || cell.length !== 2) return false;
    const [r, c] = cell;
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= size || c < 0 || c >= size) return false;

    const key = `${r},${c}`;
    if (seen.has(key)) return false;
    seen.add(key);

    if (i > 0) {
      const [pr, pc] = path[i - 1];
      if (Math.abs(pr - r) + Math.abs(pc - c) !== 1) return false;
      if (hasWall(zipData.walls, pr, pc, r, c)) return false;
    }

    const cp = cps[key];
    if (i === 0 && cp !== 1) return false;
    if (cp) {
      if (cp !== highestCp + 1) return false;
      highestCp = cp;
    }
    if (i === path.length - 1 && cp !== maxCp) return false;
  }

  return highestCp === maxCp;
}

/****************************************************************************
 * 4. CORE DATA LOADERS & ECONOMY HELPERS
 ****************************************************************************/
async function getTodayPuzzle(todayStr) {
  const cached = MEM_CACHE.puzzles.get(todayStr);
  if (cached && Date.now() - cached.ts < PUZZLE_TTL_MS) return cached.data;

  const exact = await sbFetch(`daily_puzzles?puzzle_date=eq.${todayStr}&select=*`);
  if (exact && exact.length > 0) {
    MEM_CACHE.puzzles.set(todayStr, { data: exact[0], ts: Date.now() });
    return exact[0];
  }

  const all = await sbFetch(`daily_puzzles?select=*&order=day_number.asc`);
  if (!all || all.length === 0) throw new Error('No puzzles found in daily_puzzles');
  const dayIdx = Math.floor(Date.now() / 86400000) % all.length;
  const picked = all[dayIdx];
  MEM_CACHE.puzzles.set(todayStr, { data: picked, ts: Date.now() });
  return picked;
}

async function loadUserAndProgressFast(tgUser, startParam, todayStr) {
  const tgId = Number(tgUser.id);
  const [existingUsers, existingProgress, puzzle] = await Promise.all([
    sbFetch(`users?tg_id=eq.${tgId}&select=*`),
    sbFetch(`user_daily_progress?tg_id=eq.${tgId}&puzzle_date=eq.${todayStr}&select=*`),
    getTodayPuzzle(todayStr)
  ]);

  let user;
  if (existingUsers && existingUsers.length > 0) {
    user = existingUsers[0];
    if (user.username !== (tgUser.username || null) || user.first_name !== (tgUser.first_name || null)) {
      user.username = tgUser.username || null;
      user.first_name = tgUser.first_name || 'Player';
      sbFetch(`users?tg_id=eq.${tgId}`, {
        method: 'PATCH',
        body: {
          username: user.username,
          first_name: user.first_name,
          updated_at: new Date().toISOString()
        },
        prefer: ''
      }).catch(() => {});
    }
    if (!user.lang) user.lang = detectInitialLang(tgUser);
  } else {
    user = await getOrCreateUser(tgUser, startParam);
  }

  let progress = existingProgress && existingProgress.length > 0 ? existingProgress[0] : null;
  if (!progress) {
    progress = await getOrCreateProgress(user, todayStr);
  }

  return { user, progress, puzzle };
}

async function getOrCreateUser(tgUser, startParam) {
  const tgId = Number(tgUser.id);
  const existing = await sbFetch(`users?tg_id=eq.${tgId}&select=*`);

  if (existing && existing.length > 0) {
    const u = existing[0];
    if (u.username !== (tgUser.username || null) || u.first_name !== (tgUser.first_name || null)) {
      await sbFetch(`users?tg_id=eq.${tgId}`, {
        method: 'PATCH',
        body: {
          username: tgUser.username || null,
          first_name: tgUser.first_name || 'Player',
          updated_at: new Date().toISOString()
        }
      });
    }
    if (!u.lang) u.lang = detectInitialLang(tgUser);
    return u;
  }

  let utmSource = 'organic';
  let rootSource = 'organic';
  let referrerId = null;

  if (startParam) {
    const clean = String(startParam).trim().slice(0, 64);
    const refMatch = clean.match(/^(?:ref_|ch_)(\d+)$/);
    if (refMatch) {
      const candidateId = Number(refMatch[1]);
      if (candidateId && candidateId !== tgId) {
        const refs = await sbFetch(`users?tg_id=eq.${candidateId}&select=tg_id,root_source`);
        if (refs && refs.length > 0) {
          referrerId = candidateId;
          utmSource = `ref_${candidateId}`;
          rootSource = refs[0].root_source && refs[0].root_source !== 'organic'
            ? refs[0].root_source
            : 'referral';
        }
      }
    } else if (clean) {
      utmSource = clean;
      rootSource = clean;
    }
  }

  const initialLang = detectInitialLang(tgUser);
  const inserted = await sbFetch('users', {
    method: 'POST',
    body: {
      tg_id: tgId,
      username: tgUser.username || null,
      first_name: tgUser.first_name || 'Player',
      lang: initialLang,
      utm_source: utmSource,
      referrer_id: referrerId,
      root_source: rootSource,
      iq_today: 0,
      iq_weekly: 0,
      iq_hold: 0,
      usd_balance: 0,
      streak_days: 0,
      hints: 2
    }
  });
  return inserted[0];
}

async function getOrCreateProgress(user, todayStr) {
  const rows = await sbFetch(`user_daily_progress?tg_id=eq.${user.tg_id}&puzzle_date=eq.${todayStr}&select=*`);
  if (rows && rows.length > 0) return rows[0];

  const vip = isVipActive(user);
  const created = await sbFetch('user_daily_progress', {
    method: 'POST',
    body: {
      tg_id: user.tg_id,
      puzzle_date: todayStr,
      connections_state: {
        status: 'idle',
        solvedGroups: [],
        mistakesLeft: vip ? 5 : 4,
        secondChancesUsed: 0,
        guessHistory: [],
        hintWords: [],
        timeSec: 0
      }
    }
  });
  return created[0];
}

async function addIq(user, delta, reason, todayStr, meta = {}, countsForWeekly = true) {
  const curToday = Number(user.iq_today || 0);
  const curWeekly = Number(user.iq_weekly || 0);
  const nextToday = Math.max(0, curToday + delta);
  const nextWeekly = (countsForWeekly && delta > 0) ? (curWeekly + delta) : curWeekly;

  user.iq_today = nextToday;
  user.iq_weekly = nextWeekly;

  await Promise.all([
    sbFetch(`users?tg_id=eq.${user.tg_id}`, {
      method: 'PATCH',
      body: {
        iq_today: nextToday,
        iq_weekly: nextWeekly,
        updated_at: new Date().toISOString()
      },
      prefer: ''
    }),
    sbFetch('iq_ledger', {
      method: 'POST',
      body: {
        tg_id: user.tg_id,
        puzzle_date: todayStr,
        amount: delta,
        reason,
        meta
      },
      prefer: ''
    })
  ]);

  return nextToday;
}

async function payPassiveReferral(user, baseIq, todayStr, sourceReason) {
  if (!user.referrer_id || baseIq <= 0) return;
  const bonus = Math.floor(baseIq * 0.10);
  if (bonus <= 0) return;
  const refs = await sbFetch(`users?tg_id=eq.${user.referrer_id}&select=tg_id,iq_today,iq_weekly`);
  if (!refs || refs.length === 0) return;
  await addIq(refs[0], bonus, 'ref_passive_10', todayStr, { from_tg_id: user.tg_id, source: sourceReason }, true);
}

async function markActiveDayAndCheckRefBonus(user, todayStr) {
  let updatedStreak = user.streak_days;
  let updatedActiveCount = user.active_days_count;
  const patch = { updated_at: new Date().toISOString() };

  if (user.last_active_day !== todayStr) {
    const yesterdayStr = utcDateStr(-1);
    if (user.last_active_day === yesterdayStr) {
      updatedStreak = user.streak_days + 1;
    } else if (user.last_active_day && user.streak_frozen) {
      updatedStreak = user.streak_days + 1;
      patch.streak_frozen = false;
      user.streak_frozen = false;
    } else {
      updatedStreak = 1;
    }
    updatedActiveCount = user.active_days_count + 1;
    patch.streak_days = updatedStreak;
    patch.active_days_count = updatedActiveCount;
    patch.last_active_day = todayStr;
    user.streak_days = updatedStreak;
    user.active_days_count = updatedActiveCount;
    user.last_active_day = todayStr;

    await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
      method: 'PATCH',
      body: patch,
      prefer: ''
    });
  }

  if (user.referrer_id && !user.ref_bonus_paid && (user.active_days_count >= 3 || user.tasks_completed_count >= 1)) {
    const refs = await sbFetch(`users?tg_id=eq.${user.referrer_id}&select=tg_id,iq_today,iq_weekly`);
    if (refs && refs.length > 0) {
      await addIq(refs[0], 500, 'ref_activation_500', todayStr, { friend_tg_id: user.tg_id }, true);
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { ref_bonus_paid: true },
        prefer: ''
      });
      user.ref_bonus_paid = true;
    }
  }
}

async function checkPerfectDayBonus(user, progress, todayStr) {
  const all3 =
    progress.wordle_state?.status === 'won' &&
    progress.connections_state?.status === 'won' &&
    progress.zip_state?.status === 'won';

  if (all3 && !progress.perfect_day_claimed) {
    progress.perfect_day_claimed = true;
    await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
      method: 'PATCH',
      body: { perfect_day_claimed: true, updated_at: new Date().toISOString() },
      prefer: ''
    });
    await addIq(user, 250, 'perfect_day_bonus', todayStr, {}, true);
    return true;
  }
  return false;
}

async function logRevenue(tgId, todayStr, sourceType, grossUsd, meta = {}) {
  const netUsd = Number((grossUsd * 0.65).toFixed(6));
  MEM_CACHE.global.delete(todayStr);
  await sbFetch('revenue_events', {
    method: 'POST',
    body: {
      tg_id: tgId,
      event_date: todayStr,
      source_type: sourceType,
      gross_usd: grossUsd,
      net_usd: netUsd,
      meta
    },
    prefer: ''
  });
}

async function getSharedGlobalData(todayStr, forceFresh = false) {
  const cached = MEM_CACHE.global.get(todayStr);
  if (!forceFresh && cached && Date.now() - cached.ts < GLOBAL_TTL_MS) {
    return cached.data;
  }

  const weekStart = utcWeekStartStr();
  const [revRows, ticketUsers, burnedRows, weekPoolRows, tasks, topWeeklyRows, recentWinnerRows] = await Promise.all([
    sbFetch(`revenue_events?event_date=eq.${todayStr}&select=gross_usd`),
    sbFetch(`users?iq_today=gte.100&select=iq_today,vip_until`),
    sbFetch(`iq_ledger?puzzle_date=eq.${todayStr}&amount=lt.0&select=amount`),
    sbFetch(`weekly_pool?week_start=eq.${weekStart}&select=accumulated_usd,status`),
    sbFetch(`partner_tasks?is_active=eq.true&select=id,title,subtitle,icon,url,reward_iq,instant_pct&order=created_at.asc`),
    sbFetch(`users?iq_weekly=gt.0&select=tg_id,first_name,username,iq_weekly&order=iq_weekly.desc,updated_at.asc&limit=10`),
    sbFetch(`raffle_winners?select=draw_date,draw_type,rank,display_name,tickets,prize_usd&order=created_at.desc&limit=15`)
  ]);

  const grossToday = (revRows || []).reduce((s, r) => s + Number(r.gross_usd || 0), 0);
  const totalPrizePoolToday = Number((grossToday * 0.35).toFixed(2));
  const dailyRafflePoolUsd = Number((totalPrizePoolToday * 0.70).toFixed(2));
  const todayWeeklyAdd = Number((totalPrizePoolToday * 0.30).toFixed(2));

  const savedWeeklyUsd = Number(weekPoolRows?.[0]?.accumulated_usd || 0);
  const weeklyPoolUsd = Number((savedWeeklyUsd + todayWeeklyAdd).toFixed(2));

  const nowMs = Date.now();
  let totalTicketsToday = 0;
  let eligiblePlayers = 0;
  (ticketUsers || []).forEach(r => {
    const mult = (r.vip_until && new Date(r.vip_until).getTime() > nowMs) ? 2 : 1;
    const t = Math.floor(Number(r.iq_today || 0) / 100) * mult;
    if (t > 0) {
      totalTicketsToday += t;
      eligiblePlayers++;
    }
  });

  const burnedToday = (burnedRows || []).reduce((s, r) => s + Math.abs(Number(r.amount || 0)), 0);

  const data = {
    totalPrizePoolToday,
    dailyRafflePoolUsd,
    weeklyPoolUsd,
    totalTicketsToday,
    eligiblePlayers,
    burnedToday,
    tasks: tasks || [],
    topWeeklyRows: topWeeklyRows || [],
    recentWinnerRows: recentWinnerRows || []
  };
  MEM_CACHE.global.set(todayStr, { data, ts: Date.now() });
  return data;
}

function buildEconomyForUser(shared, user) {
  const myMult = isVipActive(user) ? 2 : 1;
  const myTickets = Math.floor(Number(user.iq_today || 0) / 100) * myMult;
  const totalTicketsToday = Math.max(shared.totalTicketsToday, myTickets);
  const eligiblePlayers = myTickets > 0 ? Math.max(shared.eligiblePlayers, 1) : shared.eligiblePlayers;

  let winChancePct = 0;
  if (myTickets > 0 && totalTicketsToday > 0) {
    if (eligiblePlayers <= 10) {
      winChancePct = 100;
    } else {
      const p1 = myTickets / totalTicketsToday;
      winChancePct = Math.min(99.5, Number(((1 - Math.pow(1 - p1, 10)) * 100).toFixed(1)));
    }
  }

  return {
    totalPrizePoolToday: shared.totalPrizePoolToday,
    dailyRafflePoolUsd: shared.dailyRafflePoolUsd,
    weeklyPoolUsd: shared.weeklyPoolUsd,
    totalTicketsToday,
    eligiblePlayers,
    myTickets,
    winChancePct,
    burnedToday: shared.burnedToday
  };
}

/****************************************************************************
 * 5. SAFE CLIENT PAYLOAD BUILDER (NO ANSWERS OR MINES LEAKED)
 ****************************************************************************/
async function buildClientState(user, progress, puzzle, todayStr, isAdmin, options = {}) {
  const { lite = false, forceGlobal = false } = options;
  const vip = isVipActive(user);
  const userLang = user.lang === 'en' ? 'en' : 'ru';

  const queries = [
    getSharedGlobalData(todayStr, forceGlobal),
    sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=id,bet,mine_count,revealed_cells,status&limit=1`),
    ADSGRAM_TASK_BLOCK_ID
      ? sbFetch(`iq_ledger?tg_id=eq.${user.tg_id}&puzzle_date=eq.${todayStr}&reason=eq.adsgram_task_reward&select=id`)
      : Promise.resolve([])
  ];
  if (!lite) {
    queries.push(
      sbFetch(`user_tasks?tg_id=eq.${user.tg_id}&select=task_id,instant_iq,hold_iq,status,release_at`),
      sbFetch(`users?referrer_id=eq.${user.tg_id}&select=tg_id,first_name,username,active_days_count,ref_bonus_paid&order=created_at.desc&limit=50`),
      sbFetch(`withdrawals?tg_id=eq.${user.tg_id}&select=id,amount_usd,method,status,created_at&order=created_at.desc&limit=10`)
    );
  }

  const [shared, activeMinesArr, adsgramTaskRows, userTasks, friends, withdrawals] = await Promise.all(queries);
  const economy = buildEconomyForUser(shared, user);

  // Wordle language: lock once first guess is submitted, otherwise follow userLang
  const ws = progress.wordle_state || {};
  const wordleLang = (ws.guesses && ws.guesses.length > 0 && ws.lang) ? ws.lang : userLang;
  const secrets = getWordleSecrets(puzzle, wordleLang);
  const evaluatedMain = (ws.guesses || []).map(word => ({
    word,
    eval: evalWordle(word, secrets.main)
  }));
  const evaluatedBonus = (ws.bonusGuesses || []).map(word => ({
    word,
    eval: evalWordle(word, secrets.secret)
  }));

  // Connections language: lock once first attempt is made, otherwise follow userLang
  const cs = progress.connections_state || {};
  const connLang = ((cs.guessHistory && cs.guessHistory.length > 0) || (cs.solvedGroups && cs.solvedGroups.length > 0)) && cs.lang
    ? cs.lang
    : userLang;
  const allGroups = getConnectionsGroups(puzzle, connLang);
  const allWords = allGroups.flatMap(g => g.words);
  const shuffledWords = seededShuffle(allWords, `${user.tg_id}_${todayStr}_${connLang}`);
  const solvedGroupDetails = (cs.solvedGroups || [])
    .map(id => allGroups.find(g => g.id === id))
    .filter(Boolean);

  // Zip board (language-agnostic)
  const zipSafe = {
    size: puzzle.zip_json?.size || 6,
    maxCheckpoint: puzzle.zip_json?.maxCheckpoint || 6,
    checkpoints: puzzle.zip_json?.checkpoints || {},
    walls: puzzle.zip_json?.walls || []
  };

  // Safe Mines view
  const activeMines = activeMinesArr?.[0] || null;
  const maxFreeRounds = vip ? 15 : 5;
  const totalAvailableRounds = maxFreeRounds + (progress.mines_video_restores || 0) * 5;
  const roundsLeft = Math.max(0, totalAvailableRounds - (progress.mines_rounds_used || 0));

  const baseState = {
    todayStr,
    dayNumber: puzzle.day_number,
    isAdmin,
    adsgramBlockId: ADSGRAM_BLOCK_ID,
    adsgramTaskBlockId: ADSGRAM_TASK_BLOCK_ID,
    adsgramTaskRewardIq: ADSGRAM_TASK_REWARD_IQ,
    adsgramTaskDailyLimit: ADSGRAM_TASK_DAILY_LIMIT,
    tonPriceUsd: TON_PRICE_USD,
    economy,
    user: {
      tgId: user.tg_id,
      firstName: user.first_name || 'Player',
      username: user.username,
      lang: userLang,
      iqToday: user.iq_today,
      iqWeekly: user.iq_weekly || 0,
      iqHold: user.iq_hold,
      usdBalance: Number(user.usd_balance || 0),
      streakDays: user.streak_days,
      streakMult: getStreakMultiplier(user.streak_days),
      activeDaysCount: user.active_days_count,
      tasksCompletedCount: user.tasks_completed_count,
      hints: user.hints,
      vip,
      vipUntil: user.vip_until,
      streakFrozen: user.streak_frozen,
      tomorrowBoost: user.tomorrow_boost,
      tonWallet: user.ton_wallet || '',
      trialWithdrawn: user.trial_withdrawn
    },
    progress: {
      perfectDayClaimed: progress.perfect_day_claimed,
      x2BoostClaimed: progress.x2_boost_claimed,
      chestsClaimed: progress.chests_claimed,
      adsgramTasksDoneToday: (adsgramTaskRows || []).length,
      wordle: {
        lang: wordleLang,
        status: ws.status || 'idle',
        guesses: evaluatedMain,
        maxRows: ws.maxRows || 6,
        secondChancesUsed: ws.secondChancesUsed || 0,
        revealedHints: ws.revealedHints || {},
        timeSec: ws.timeSec || 0,
        bonusUnlocked: Boolean(ws.bonusUnlocked),
        bonusStatus: ws.bonusStatus || 'locked',
        bonusGuesses: evaluatedBonus
      },
      connections: {
        lang: connLang,
        status: cs.status || 'idle',
        boardWords: shuffledWords,
        solvedGroups: cs.solvedGroups || [],
        solvedGroupDetails,
        mistakesLeft: cs.mistakesLeft ?? (vip ? 5 : 4),
        maxLives: vip ? 5 : 4,
        secondChancesUsed: cs.secondChancesUsed || 0,
        guessHistory: cs.guessHistory || [],
        hintWords: cs.hintWords || [],
        timeSec: cs.timeSec || 0
      },
      zip: {
        status: progress.zip_state?.status || 'idle',
        timeSec: progress.zip_state?.timeSec || 0,
        speedBonusWon: Boolean(progress.zip_state?.speedBonusWon),
        board: zipSafe
      }
    },
    arena: {
      mines: {
        activeSession: activeMines ? {
          id: activeMines.id,
          bet: activeMines.bet,
          mineCount: activeMines.mine_count,
          revealed: activeMines.revealed_cells || [],
          currentMult: calcMinesMultiplier(activeMines.mine_count, (activeMines.revealed_cells || []).length),
          nextMult: calcMinesMultiplier(activeMines.mine_count, (activeMines.revealed_cells || []).length + 1)
        } : null,
        roundsLeft,
        videoRestoresUsed: progress.mines_video_restores || 0,
        netProfitToday: progress.mines_net_profit || 0,
        maxBet: vip ? 500 : 300,
        profitCap: vip ? 2500 : 1500
      },
      wheel: {
        sectors: WHEEL_SECTORS.map(({ id, color, text, type, amount }) => ({ id, color, text, type, amount })),
        freeSpinUsed: progress.wheel_free_used,
        adSpinsUsed: progress.wheel_ad_spins || 0,
        iqSpinsUsed: progress.wheel_iq_spins || 0
      }
    }
  };

  if (lite) return baseState;

  const userTaskMap = {};
  (userTasks || []).forEach(ut => { userTaskMap[ut.task_id] = ut; });

  return {
    ...baseState,
    leaderboard: (shared.topWeeklyRows || []).map((r, idx) => ({
      rank: idx + 1,
      firstName: r.first_name || 'Player',
      username: r.username ? `@${r.username}` : '',
      iqWeekly: r.iq_weekly || 0,
      isMe: Number(r.tg_id) === Number(user.tg_id)
    })),
    recentWinners: (shared.recentWinnerRows || []).map(w => ({
      drawDate: w.draw_date,
      drawType: w.draw_type,
      rank: w.rank,
      displayName: w.display_name,
      tickets: w.tickets,
      prizeUsd: Number(w.prize_usd || 0)
    })),
    tasks: (shared.tasks || []).map(t => ({
      ...t,
      userTask: userTaskMap[t.id] || null
    })),
    friends: (friends || []).map(f => ({
      firstName: f.first_name || 'Player',
      username: f.username ? `@${f.username}` : '',
      activeDays: f.active_days_count,
      bonusPaid: f.ref_bonus_paid
    })),
    withdrawals: withdrawals || []
  };
}

/****************************************************************************
 * 6. CRON JOB: DAILY RAFFLE + 48H TASK HOLD RELEASE + SUNDAY WEEKLY PAYOUT
 ****************************************************************************/
async function handleNightlyCron(targetDate) {
  const nowIso = new Date().toISOString();
  const dueTasks = await sbFetch(`user_tasks?status=eq.holding&release_at=lte.${nowIso}&select=id,tg_id,task_id,hold_iq`);
  let releasedCount = 0;

  for (const ut of (dueTasks || [])) {
    const taskRows = await sbFetch(`partner_tasks?id=eq.${ut.task_id}&select=channel_id`);
    const channelId = taskRows?.[0]?.channel_id;
    let stillMember = true;

    if (channelId) {
      const check = await tgApi('getChatMember', { chat_id: channelId, user_id: ut.tg_id });
      const st = check?.result?.status;
      if (check?.ok && !['member', 'administrator', 'creator'].includes(st)) {
        stillMember = false;
      }
    }

    const uRows = await sbFetch(`users?tg_id=eq.${ut.tg_id}&select=tg_id,iq_today,iq_weekly,iq_hold`);
    if (!uRows || uRows.length === 0) continue;
    const u = uRows[0];
    const nextHold = Math.max(0, (u.iq_hold || 0) - ut.hold_iq);

    await sbFetch(`users?tg_id=eq.${ut.tg_id}`, {
      method: 'PATCH',
      body: { iq_hold: nextHold, updated_at: nowIso },
      prefer: ''
    });

    if (stillMember) {
      await addIq(u, ut.hold_iq, 'task_hold_released', utcDateStr(0), { task_id: ut.task_id }, true);
      await sbFetch(`user_tasks?id=eq.${ut.id}`, { method: 'PATCH', body: { status: 'released' }, prefer: '' });
      releasedCount++;
    } else {
      await sbFetch(`user_tasks?id=eq.${ut.id}`, { method: 'PATCH', body: { status: 'revoked' }, prefer: '' });
    }
  }

  const raffleResult = await sbRpc('run_daily_raffle', { target_date: targetDate });
  return { ok: true, releasedTasks: releasedCount, raffle: raffleResult };
}

/****************************************************************************
 * 7. MAIN VERCEL HANDLER
 ****************************************************************************/
module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (!SUPABASE_URL || !SUPABASE_KEY || !BOT_TOKEN) {
    return res.status(500).json({ error: 'Server environment variables are not configured' });
  }

  try {
    if (req.method === 'GET' && req.query?.cron === 'nightly') {
      const isVercelCron = Boolean(req.headers['x-vercel-cron']);
      if (!isVercelCron) return res.status(403).json({ error: 'Cron only' });
      const result = await handleNightlyCron(utcDateStr(-1));
      return res.status(200).json(result);
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const initData = req.headers['x-telegram-init-data'] || '';
    const auth = verifyTelegramInitData(initData);
    if (!auth) {
      return res.status(401).json({ error: 'Open TonLogic inside Telegram (@TonLogicAppBot)' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = body.action || 'bootstrap';
    const todayStr = utcDateStr(0);
    const isAdmin = Boolean(ADMIN_TG_ID && String(auth.user.id) === ADMIN_TG_ID);

    const { user, progress, puzzle } = await loadUserAndProgressFast(auth.user, auth.startParam, todayStr);

    const lang = user.lang === 'en' ? 'en' : 'ru';
    const vip = isVipActive(user);
    let extra = {};

    // ------------------------------------------------------------------
    // BOOTSTRAP & LANGUAGE SWITCH
    // ------------------------------------------------------------------
    if (action === 'bootstrap') {
      // Returns synced state
    }

    else if (action === 'set_lang') {
      const nextLang = body.lang === 'en' ? 'en' : 'ru';
      user.lang = nextLang;
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { lang: nextLang, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: nextLang === 'en' ? 'Language switched to English' : 'Язык переключён на русский', tone: 'cyan' };
    }

    // ------------------------------------------------------------------
    // GAME 1: WORDLE ("5 букв" / "5 Letters")
    // ------------------------------------------------------------------
    else if (action === 'wordle_guess') {
      const isBonus = Boolean(body.bonus);
      const ws = progress.wordle_state;
      const wLang = (ws.guesses && ws.guesses.length > 0 && ws.lang) ? ws.lang : lang;
      const secrets = getWordleSecrets(puzzle, wLang);
      const raw = String(body.word || '').toUpperCase().trim();
      const guess = wLang === 'ru' ? raw.replace(/Ё/g, 'Е') : raw;
      const validRe = wLang === 'ru' ? /^[А-Я]{5}$/ : /^[A-Z]{5}$/;

      if (!validRe.test(guess)) {
        return res.status(400).json({ error: L(wLang, 'Нужно слово из 5 русских букв', 'Enter a 5-letter English word') });
      }

      const timeSec = Math.max(0, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      ws.lang = wLang;
      ws.timeSec = Math.max(ws.timeSec || 0, timeSec);

      if (isBonus) {
        if (!ws.bonusUnlocked || ws.bonusStatus !== 'idle') {
          return res.status(400).json({ error: L(lang, 'Секретный раунд недоступен', 'Secret round unavailable') });
        }
        ws.bonusGuesses = [...(ws.bonusGuesses || []), guess];
        if (guess === secrets.secret) {
          ws.bonusStatus = 'won';
          await addIq(user, 120, 'wordle_bonus_win', todayStr);
          await payPassiveReferral(user, 120, todayStr, 'wordle_bonus');
          extra = { toast: L(lang, '🎉 Секретное слово угадано! +120 IQ', '🎉 Secret word solved! +120 IQ'), tone: 'lime' };
        } else if (ws.bonusGuesses.length >= 6) {
          ws.bonusStatus = 'lost';
          extra = { toast: L(lang, 'Попытки в секретном слове закончились', 'Out of tries on the secret word'), tone: 'magenta' };
        }
      } else {
        if (ws.status !== 'idle') return res.status(400).json({ error: L(lang, 'Основная игра уже завершена', 'Main puzzle already finished') });
        ws.guesses = [...(ws.guesses || []), guess];
        if (guess === secrets.main) {
          ws.status = 'won';
          await markActiveDayAndCheckRefBonus(user, todayStr);
          const reward = Math.round(150 * getStreakMultiplier(user.streak_days));
          await addIq(user, reward, 'wordle_win', todayStr, { timeSec });
          await payPassiveReferral(user, reward, todayStr, 'wordle');
          const perf = await checkPerfectDayBonus(user, progress, todayStr);
          extra = {
            toast: perf
              ? L(lang, `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!`, `🏆 Perfect Day! +${reward} IQ & +250 IQ bonus!`)
              : L(lang, `Победа! +${reward} IQ`, `Solved! +${reward} IQ`),
            tone: 'lime'
          };
        } else if (ws.guesses.length >= (ws.maxRows || 6)) {
          ws.status = 'lost';
          extra = { toast: L(lang, 'Попытки закончились! Возьми второй шанс', 'Out of tries! Grab a 2nd chance'), tone: 'magenta' };
        }
      }

      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
    }

    else if (action === 'wordle_hint') {
      const ws = progress.wordle_state;
      if (ws.status !== 'idle') return res.status(400).json({ error: L(lang, 'Игра уже завершена', 'Game already finished') });
      const wLang = (ws.guesses && ws.guesses.length > 0 && ws.lang) ? ws.lang : lang;
      const secret = getWordleSecrets(puzzle, wLang).main;

      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: L(lang, 'Нет подсказок — посмотри видео', 'No hints left — watch a video') });
        user.hints--;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else {
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wordle_hint' });
      }

      const unguessed = [];
      for (let i = 0; i < 5; i++) {
        const solved = (ws.guesses || []).some(g => g[i] === secret[i]);
        if (!solved && !ws.revealedHints?.[i]) unguessed.push(i);
      }
      if (unguessed.length === 0) return res.status(400).json({ error: L(lang, 'Все буквы уже известны', 'All letters already revealed') });

      const idx = unguessed[crypto.randomInt(0, unguessed.length)];
      ws.lang = wLang;
      ws.revealedHints = { ...(ws.revealedHints || {}), [idx]: secret[idx] };
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: L(lang, `Открыта ${idx + 1}-я буква: «${secret[idx]}»`, `Letter #${idx + 1} revealed: "${secret[idx]}"`), tone: 'cyan' };
    }

    else if (action === 'wordle_second_chance') {
      const ws = progress.wordle_state;
      if (ws.status !== 'lost' || (ws.secondChancesUsed || 0) >= 2) {
        return res.status(400).json({ error: L(lang, 'Второй шанс недоступен', 'Second chance unavailable') });
      }
      if (!vip) await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wordle_retry' });
      ws.secondChancesUsed = (ws.secondChancesUsed || 0) + 1;
      ws.maxRows = (ws.maxRows || 6) + 2;
      ws.status = 'idle';
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: L(lang, 'Добавлено +2 строки!', '+2 extra rows unlocked!'), tone: 'cyan' };
    }

    else if (action === 'wordle_unlock_bonus') {
      const ws = progress.wordle_state;
      if (ws.status !== 'won' || ws.bonusUnlocked) {
        return res.status(400).json({ error: L(lang, 'Секретное слово недоступно', 'Secret word unavailable') });
      }
      if (!vip) await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wordle_bonus' });
      ws.bonusUnlocked = true;
      ws.bonusStatus = 'idle';
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: L(lang, 'Секретное слово открыто!', 'Secret word unlocked!'), tone: 'cyan' };
    }

    // ------------------------------------------------------------------
    // GAME 2: CONNECTIONS ("Связи 4x4")
    // ------------------------------------------------------------------
    else if (action === 'conn_guess') {
      const words = Array.isArray(body.words) ? body.words : [];
      const timeSec = Math.max(0, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      if (words.length !== 4) return res.status(400).json({ error: L(lang, 'Выбери ровно 4 слова', 'Select exactly 4 words') });

      const cs = progress.connections_state;
      if (cs.status !== 'idle') return res.status(400).json({ error: L(lang, 'Игра уже завершена', 'Game already finished') });

      const cLang = ((cs.guessHistory && cs.guessHistory.length > 0) || (cs.solvedGroups && cs.solvedGroups.length > 0)) && cs.lang
        ? cs.lang
        : lang;
      cs.lang = cLang;
      cs.timeSec = Math.max(cs.timeSec || 0, timeSec);

      const groups = getConnectionsGroups(puzzle, cLang);
      const rowEmojis = words.map(w => groups.find(g => g.words.includes(w))?.emoji || '⬜').join('');
      cs.guessHistory = [...(cs.guessHistory || []), rowEmojis];

      const matched = groups.find(g =>
        !(cs.solvedGroups || []).includes(g.id) && words.every(w => g.words.includes(w))
      );

      if (matched) {
        cs.solvedGroups = [...(cs.solvedGroups || []), matched.id];
        cs.hintWords = [];
        if (cs.solvedGroups.length === groups.length) {
          cs.status = 'won';
          await markActiveDayAndCheckRefBonus(user, todayStr);
          const reward = Math.round(200 * getStreakMultiplier(user.streak_days));
          await addIq(user, reward, 'connections_win', todayStr, { timeSec });
          await payPassiveReferral(user, reward, todayStr, 'connections');
          const perf = await checkPerfectDayBonus(user, progress, todayStr);
          extra = {
            matched: true,
            toast: perf
              ? L(lang, `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!`, `🏆 Perfect Day! +${reward} IQ & +250 IQ bonus!`)
              : L(lang, `Все 4 группы найдены! +${reward} IQ`, `All 4 groups solved! +${reward} IQ`),
            tone: 'lime'
          };
        } else {
          extra = { matched: true, toast: L(lang, `Группа «${matched.title}» найдена!`, `Group "${matched.title}" found!`), tone: 'cyan' };
        }
      } else {
        const almost = groups.some(g =>
          !(cs.solvedGroups || []).includes(g.id) && words.filter(w => g.words.includes(w)).length === 3
        );
        cs.mistakesLeft = Math.max(0, (cs.mistakesLeft ?? 4) - 1);
        if (cs.mistakesLeft === 0) {
          cs.status = 'lost';
          extra = { matched: false, toast: L(lang, 'Жизни закончились! Возьми второй шанс', 'Out of lives! Grab a 2nd chance'), tone: 'magenta' };
        } else {
          extra = {
            matched: false,
            toast: almost
              ? L(lang, 'Почти! 3 из 4 верны', 'One away! 3 of 4 match')
              : L(lang, `Неверно · осталось ${cs.mistakesLeft}`, `Not a group · ${cs.mistakesLeft} left`),
            tone: almost ? 'gold' : 'magenta'
          };
        }
      }

      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { connections_state: cs, updated_at: new Date().toISOString() },
        prefer: ''
      });
    }

    else if (action === 'conn_hint') {
      const cs = progress.connections_state;
      if (cs.status !== 'idle') return res.status(400).json({ error: L(lang, 'Игра уже завершена', 'Game already finished') });
      const cLang = ((cs.guessHistory && cs.guessHistory.length > 0) || (cs.solvedGroups && cs.solvedGroups.length > 0)) && cs.lang
        ? cs.lang
        : lang;
      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: L(lang, 'Нет подсказок — посмотри видео', 'No hints left — watch a video') });
        user.hints--;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else {
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'conn_hint' });
      }
      const unsolved = getConnectionsGroups(puzzle, cLang).find(g => !(cs.solvedGroups || []).includes(g.id));
      if (unsolved) {
        cs.lang = cLang;
        cs.hintWords = unsolved.words.slice(0, 2);
        await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
          method: 'PATCH',
          body: { connections_state: cs, updated_at: new Date().toISOString() },
          prefer: ''
        });
        extra = { toast: L(lang, 'Подсвечены 2 слова из одной группы!', 'Highlighted 2 words from one group!'), tone: 'cyan' };
      }
    }

    else if (action === 'conn_second_chance') {
      const cs = progress.connections_state;
      if (cs.status !== 'lost' || (cs.secondChancesUsed || 0) >= 2) {
        return res.status(400).json({ error: L(lang, 'Второй шанс недоступен', 'Second chance unavailable') });
      }
      if (!vip) await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'conn_retry' });
      cs.secondChancesUsed = (cs.secondChancesUsed || 0) + 1;
      cs.mistakesLeft = 2;
      cs.status = 'idle';
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { connections_state: cs, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: L(lang, 'Добавлено +2 жизни!', '+2 extra lives unlocked!'), tone: 'cyan' };
    }

    // ------------------------------------------------------------------
    // GAME 3: ZIP ("Один путь 6x6" / "One Path 6x6")
    // ------------------------------------------------------------------
    else if (action === 'zip_submit') {
      const zs = progress.zip_state;
      if (zs.status === 'won') return res.status(400).json({ error: L(lang, 'Уровень уже пройден', 'Already completed') });

      const path = body.path;
      const timeSec = Math.max(1, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      if (!validateZipPath(path, puzzle.zip_json)) {
        return res.status(400).json({ error: L(lang, 'Путь не прошел проверку сервера', 'Invalid path') });
      }

      const speedBonus = timeSec >= 5 && timeSec <= 40;
      zs.status = 'won';
      zs.timeSec = timeSec;
      zs.speedBonusWon = speedBonus;

      await markActiveDayAndCheckRefBonus(user, todayStr);
      const base = speedBonus ? Math.round(150 * 1.5) : 150;
      const reward = Math.round(base * getStreakMultiplier(user.streak_days));
      await addIq(user, reward, 'zip_win', todayStr, { timeSec, speedBonus });
      await payPassiveReferral(user, reward, todayStr, 'zip');

      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { zip_state: zs, updated_at: new Date().toISOString() },
        prefer: ''
      });
      const perf = await checkPerfectDayBonus(user, progress, todayStr);
      extra = {
        toast: perf
          ? L(lang, `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!`, `🏆 Perfect Day! +${reward} IQ & +250 IQ bonus!`)
          : (speedBonus
              ? L(lang, `⚡ Спидран! +${reward} IQ (+50%)`, `⚡ Speedrun! +${reward} IQ (+50%)`)
              : L(lang, `Путь пройден! +${reward} IQ`, `Path completed! +${reward} IQ`)),
        tone: 'lime'
      };
    }

    else if (action === 'zip_hint') {
      if (progress.zip_state?.status === 'won') return res.status(400).json({ error: L(lang, 'Уже пройдено', 'Already solved') });
      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: L(lang, 'Нет подсказок — посмотри видео', 'No hints left — watch a video') });
        user.hints--;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else {
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'zip_hint' });
      }

      const userPath = Array.isArray(body.path) ? body.path : [[0, 0]];
      const sol = puzzle.zip_json?.solution || [];
      let matchLen = 0;
      while (
        matchLen < userPath.length &&
        matchLen < sol.length &&
        userPath[matchLen][0] === sol[matchLen][0] &&
        userPath[matchLen][1] === sol[matchLen][1]
      ) {
        matchLen++;
      }
      const nextLen = Math.min(sol.length, Math.max(1, matchLen) + 3);
      extra = {
        hintPath: sol.slice(0, nextLen),
        toast: L(lang, 'Проложено +3 верных шага!', '+3 correct steps added!'),
        tone: 'cyan'
      };
    }

    // ------------------------------------------------------------------
    // BOOSTS & ADS CHESTS
    // ------------------------------------------------------------------
    else if (action === 'claim_x2_boost') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: L(lang, 'Сначала пройди хотя бы 1 игру дня', 'Solve at least 1 puzzle first') });
      if (progress.x2_boost_claimed) return res.status(400).json({ error: L(lang, 'Буст уже получен сегодня', 'Boost already claimed today') });

      progress.x2_boost_claimed = true;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { x2_boost_claimed: true },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'x2_boost' });
      await addIq(user, 250, 'x2_boost_video', todayStr);
      await payPassiveReferral(user, 250, todayStr, 'x2_boost');
      extra = { toast: L(lang, 'Буст получен! +250 IQ (+2 билета)', 'Boost claimed! +250 IQ (+2 tickets)'), tone: 'lime' };
    }

    else if (action === 'claim_daily_chest') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: L(lang, 'Сначала пройди хотя бы 1 игру дня', 'Solve at least 1 puzzle first') });
      if ((progress.chests_claimed || 0) >= 2) return res.status(400).json({ error: L(lang, 'Лимит сундуков на сегодня (2/2)', 'Daily chest limit reached (2/2)') });

      progress.chests_claimed = (progress.chests_claimed || 0) + 1;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { chests_claimed: progress.chests_claimed },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'daily_chest' });
      await addIq(user, 200, 'daily_chest_video', todayStr);
      extra = { toast: L(lang, 'Сундук открыт! +200 IQ', 'Daily chest opened! +200 IQ'), tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // ADSGRAM TASK AD REWARD (AUTOMATIC SPONSORED TASKS)
    // ------------------------------------------------------------------
    else if (action === 'adsgram_task_reward') {
      if (!ADSGRAM_TASK_BLOCK_ID) {
        return res.status(400).json({ error: L(lang, 'Блок AdsGram Task ещё не подключён', 'AdsGram Task block is not configured yet') });
      }
      if (body.debug && isAdmin) {
        extra = {
          toast: L(
            lang,
            `🧪 Debug: reward получен! В бою начислится +${ADSGRAM_TASK_REWARD_IQ} IQ`,
            `🧪 Debug: reward fired! Live payout: +${ADSGRAM_TASK_REWARD_IQ} IQ`
          ),
          tone: 'cyan'
        };
      } else {
        const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
        if (done === 0) return res.status(400).json({ error: L(lang, 'Сначала пройди хотя бы 1 игру дня', 'Solve at least 1 puzzle first') });

        const todayRewards = await sbFetch(
          `iq_ledger?tg_id=eq.${user.tg_id}&puzzle_date=eq.${todayStr}&reason=eq.adsgram_task_reward&select=id,created_at&order=created_at.desc&limit=${ADSGRAM_TASK_DAILY_LIMIT + 1}`
        );
        const list = todayRewards || [];
        if (list.length >= ADSGRAM_TASK_DAILY_LIMIT) {
          return res.status(400).json({
            error: L(
              lang,
              `Дневной лимит авто-заданий (${ADSGRAM_TASK_DAILY_LIMIT}/${ADSGRAM_TASK_DAILY_LIMIT})`,
              `Daily sponsored task limit reached (${ADSGRAM_TASK_DAILY_LIMIT}/${ADSGRAM_TASK_DAILY_LIMIT})`
            )
          });
        }
        if (list.length > 0 && list[0].created_at) {
          const elapsed = Date.now() - new Date(list[0].created_at).getTime();
          if (elapsed >= 0 && elapsed < ADSGRAM_TASK_COOLDOWN_MS) {
            return res.status(429).json({
              error: L(lang, 'Слишком быстро — подожди пару секунд', 'Too fast — wait a few seconds')
            });
          }
        }

        await addIq(user, ADSGRAM_TASK_REWARD_IQ, 'adsgram_task_reward', todayStr, {
          block_id: ADSGRAM_TASK_BLOCK_ID,
          detail: String(body.detail || '').slice(0, 64)
        }, true);

        user.tasks_completed_count = (user.tasks_completed_count || 0) + 1;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
          method: 'PATCH',
          body: { tasks_completed_count: user.tasks_completed_count, updated_at: new Date().toISOString() },
          prefer: ''
        });

        await logRevenue(user.tg_id, todayStr, 'partner_task', ADSGRAM_TASK_GROSS_USD, {
          provider: 'adsgram_task',
          block_id: ADSGRAM_TASK_BLOCK_ID
        });
        await markActiveDayAndCheckRefBonus(user, todayStr);
        await payPassiveReferral(user, ADSGRAM_TASK_REWARD_IQ, todayStr, 'adsgram_task');

        const ticketsAdded = Math.floor(ADSGRAM_TASK_REWARD_IQ / 100);
        extra = {
          toast: L(
            lang,
            `⚡ Задание засчитано! +${ADSGRAM_TASK_REWARD_IQ} IQ (+${ticketsAdded} билета)`,
            `⚡ Task completed! +${ADSGRAM_TASK_REWARD_IQ} IQ (+${ticketsAdded} tickets)`
          ),
          tone: 'lime'
        };
      }
    }

    // ------------------------------------------------------------------
    // ARENA: SERVER-SIDE CYBER-MINES (DOES NOT WASH iq_weekly!)
    // ------------------------------------------------------------------
    else if (action === 'mines_start') {
      const bet = Math.floor(Number(body.bet || 0));
      const mineCount = Number(body.mineCount || 5);
      const maxBet = vip ? 500 : 300;
      const profitCap = vip ? 2500 : 1500;
      const maxRounds = (vip ? 15 : 5) + (progress.mines_video_restores || 0) * 5;

      if (![3, 5, 7].includes(mineCount)) return res.status(400).json({ error: 'Invalid mine count' });
      if (bet < 50 || bet > maxBet) return res.status(400).json({ error: L(lang, `Ставка от 50 до ${maxBet} IQ`, `Bet must be 50–${maxBet} IQ`) });
      if ((progress.mines_rounds_used || 0) >= maxRounds) return res.status(400).json({ error: L(lang, 'Раунды закончились — посмотри видео', 'Out of rounds — watch a video') });
      if ((progress.mines_net_profit || 0) >= profitCap) return res.status(400).json({ error: L(lang, `Достигнут лимит прибыли +${profitCap} IQ`, `Daily profit cap +${profitCap} IQ reached`) });
      if (user.iq_today < bet) return res.status(400).json({ error: L(lang, 'Недостаточно IQ на счете', 'Not enough IQ') });

      const existingActive = await sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=id`);
      if (existingActive && existingActive.length > 0) {
        return res.status(400).json({ error: L(lang, 'Сначала завершите текущий раунд', 'Finish current round first') });
      }

      const pool = Array.from({ length: 25 }, (_, i) => i);
      const minesPos = [];
      for (let i = 0; i < mineCount; i++) {
        const pickIdx = crypto.randomInt(0, pool.length);
        minesPos.push(pool.splice(pickIdx, 1)[0]);
      }

      progress.mines_rounds_used = (progress.mines_rounds_used || 0) + 1;
      await Promise.all([
        addIq(user, -bet, 'mines_bet', todayStr, { mineCount }, false),
        sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
          method: 'PATCH',
          body: { mines_rounds_used: progress.mines_rounds_used },
          prefer: ''
        }),
        sbFetch('mines_sessions', {
          method: 'POST',
          body: {
            tg_id: user.tg_id,
            puzzle_date: todayStr,
            bet,
            mine_count: mineCount,
            mines_positions: minesPos,
            revealed_cells: [],
            status: 'active'
          },
          prefer: ''
        })
      ]);
    }

    else if (action === 'mines_click') {
      const cellIdx = Number(body.cell);
      if (!Number.isInteger(cellIdx) || cellIdx < 0 || cellIdx > 24) {
        return res.status(400).json({ error: 'Invalid cell' });
      }

      const sessions = await sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=*&limit=1`);
      if (!sessions || sessions.length === 0) return res.status(400).json({ error: L(lang, 'Нет активного раунда', 'No active round') });
      const s = sessions[0];
      if ((s.revealed_cells || []).includes(cellIdx)) return res.status(400).json({ error: 'Already opened' });

      if ((s.mines_positions || []).includes(cellIdx)) {
        progress.mines_net_profit = (progress.mines_net_profit || 0) - s.bet;
        await Promise.all([
          sbFetch(`mines_sessions?id=eq.${s.id}`, {
            method: 'PATCH',
            body: { status: 'exploded', finished_at: new Date().toISOString() },
            prefer: ''
          }),
          sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
            method: 'PATCH',
            body: { mines_net_profit: progress.mines_net_profit },
            prefer: ''
          })
        ]);
        extra = {
          minesResult: { exploded: true, explodedAt: cellIdx, minesPositions: s.mines_positions, revealed: s.revealed_cells },
          toast: L(lang, `💥 Мина! -${s.bet} IQ сожжено`, `💥 Mine! -${s.bet} IQ burned`),
          tone: 'magenta'
        };
      } else {
        const revealed = [...(s.revealed_cells || []), cellIdx];
        const mult = calcMinesMultiplier(s.mine_count, revealed.length);
        if (mult >= 10.0 || revealed.length >= 25 - s.mine_count) {
          const profitCap = vip ? 2500 : 1500;
          let payout = Math.round(s.bet * mult);
          const netGain = payout - s.bet;
          if ((progress.mines_net_profit || 0) + netGain > profitCap) {
            payout = s.bet + Math.max(0, profitCap - (progress.mines_net_profit || 0));
          }
          progress.mines_net_profit = (progress.mines_net_profit || 0) + (payout - s.bet);
          await Promise.all([
            sbFetch(`mines_sessions?id=eq.${s.id}`, {
              method: 'PATCH',
              body: { revealed_cells: revealed, status: 'cashed_out', payout, finished_at: new Date().toISOString() },
              prefer: ''
            }),
            addIq(user, payout, 'mines_win', todayStr, { mult }, false),
            sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
              method: 'PATCH',
              body: { mines_net_profit: progress.mines_net_profit },
              prefer: ''
            })
          ]);
          extra = { toast: L(lang, `⚡ Авто-вывод ${mult}x! +${payout} IQ`, `⚡ Auto-cashout ${mult}x! +${payout} IQ`), tone: 'lime' };
        } else {
          await sbFetch(`mines_sessions?id=eq.${s.id}`, {
            method: 'PATCH',
            body: { revealed_cells: revealed },
            prefer: ''
          });
        }
      }
    }

    else if (action === 'mines_cashout') {
      const sessions = await sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=*&limit=1`);
      if (!sessions || sessions.length === 0) return res.status(400).json({ error: L(lang, 'Нет активного раунда', 'No active round') });
      const s = sessions[0];
      const count = (s.revealed_cells || []).length;
      if (count === 0) return res.status(400).json({ error: L(lang, 'Открой хотя бы 1 клетку', 'Open at least 1 cell') });

      const mult = calcMinesMultiplier(s.mine_count, count);
      const profitCap = vip ? 2500 : 1500;
      let payout = Math.round(s.bet * mult);
      const netGain = payout - s.bet;
      if ((progress.mines_net_profit || 0) + netGain > profitCap) {
        payout = s.bet + Math.max(0, profitCap - (progress.mines_net_profit || 0));
      }

      progress.mines_net_profit = (progress.mines_net_profit || 0) + (payout - s.bet);
      await Promise.all([
        sbFetch(`mines_sessions?id=eq.${s.id}`, {
          method: 'PATCH',
          body: { status: 'cashed_out', payout, finished_at: new Date().toISOString() },
          prefer: ''
        }),
        addIq(user, payout, 'mines_win', todayStr, { mult }, false),
        sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
          method: 'PATCH',
          body: { mines_net_profit: progress.mines_net_profit },
          prefer: ''
        })
      ]);
      extra = { toast: L(lang, `💰 Забрано +${payout} IQ (${mult.toFixed(2)}x)`, `💰 Cashed out +${payout} IQ (${mult.toFixed(2)}x)`), tone: 'lime' };
    }

    else if (action === 'mines_restore_rounds') {
      if ((progress.mines_video_restores || 0) >= 3) {
        return res.status(400).json({ error: L(lang, 'Лимит видео-раундов на сегодня (3/3)', 'Daily video round limit (3/3)') });
      }
      progress.mines_video_restores = (progress.mines_video_restores || 0) + 1;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { mines_video_restores: progress.mines_video_restores },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'mines_rounds' });
      extra = { toast: L(lang, '+5 раундов в «Кибер-Минах»!', '+5 Cyber-Mines rounds added!'), tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // ARENA: SERVER-SIDE WHEEL OF FORTUNE
    // ------------------------------------------------------------------
    else if (action === 'wheel_spin') {
      const mode = body.mode;
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;

      if (mode === 'free') {
        if (done < 3 || progress.wheel_free_used) return res.status(400).json({ error: L(lang, 'Бесплатный спин недоступен', 'Free spin unavailable') });
        progress.wheel_free_used = true;
      } else if (mode === 'ad') {
        if ((progress.wheel_ad_spins || 0) >= 3) return res.status(400).json({ error: L(lang, 'Лимит видео-спинов исчерпан (3/3)', 'Video spin limit reached (3/3)') });
        progress.wheel_ad_spins = (progress.wheel_ad_spins || 0) + 1;
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wheel_spin' });
      } else if (mode === 'iq') {
        if (user.iq_today < 250) return res.status(400).json({ error: L(lang, 'Нужно 250 IQ для риск-спина', 'Need 250 IQ to spin') });
        await addIq(user, -250, 'wheel_iq_burn', todayStr, {}, false);
        progress.wheel_iq_spins = (progress.wheel_iq_spins || 0) + 1;
      } else {
        return res.status(400).json({ error: 'Invalid wheel mode' });
      }

      let roll = crypto.randomInt(0, 1000);
      let winIdx = 0;
      for (let i = 0; i < WHEEL_SECTORS.length; i++) {
        roll -= WHEEL_SECTORS[i].weight;
        if (roll < 0) {
          winIdx = i;
          break;
        }
      }
      const sector = WHEEL_SECTORS[winIdx];

      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: {
          wheel_free_used: progress.wheel_free_used,
          wheel_ad_spins: progress.wheel_ad_spins,
          wheel_iq_spins: progress.wheel_iq_spins
        },
        prefer: ''
      });

      if (sector.type === 'iq' && sector.amount > 0) {
        await addIq(user, sector.amount, 'wheel_prize', todayStr, { sector: sector.id }, mode !== 'iq');
      } else if (sector.type === 'hint') {
        user.hints += sector.amount;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else if (sector.type === 'boost') {
        user.tomorrow_boost = true;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { tomorrow_boost: true }, prefer: '' });
      }

      extra = { wheelWin: { index: winIdx, sectorId: sector.id } };
    }

    // ------------------------------------------------------------------
    // PARTNER TASKS (REAL getChatMember + 48H HOLD)
    // ------------------------------------------------------------------
    else if (action === 'task_check') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: L(lang, 'Пройди хотя бы 1 игру дня', 'Solve at least 1 puzzle first') });

      const taskId = String(body.taskId || '');
      const taskRows = await sbFetch(`partner_tasks?id=eq.${encodeURIComponent(taskId)}&is_active=eq.true&select=*`);
      if (!taskRows || taskRows.length === 0) return res.status(404).json({ error: L(lang, 'Задание не найдено', 'Task not found') });
      const task = taskRows[0];

      const doneRows = await sbFetch(`user_tasks?tg_id=eq.${user.tg_id}&task_id=eq.${encodeURIComponent(taskId)}&select=id`);
      if (doneRows && doneRows.length > 0) return res.status(400).json({ error: L(lang, 'Задание уже выполнено', 'Task already completed') });

      if (task.channel_id) {
        const check = await tgApi('getChatMember', { chat_id: task.channel_id, user_id: user.tg_id });
        const st = check?.result?.status;
        if (!check?.ok || !['member', 'administrator', 'creator'].includes(st)) {
          return res.status(400).json({ error: L(lang, 'Подписка не найдена. Подпишись и нажми «Проверить»', 'Subscription not found. Join the channel and tap Verify') });
        }
      }

      const instantIq = Math.round(task.reward_iq * (task.instant_pct / 100));
      const holdIq = task.reward_iq - instantIq;
      const releaseAt = new Date(Date.now() + 48 * 3600 * 1000).toISOString();

      await sbFetch('user_tasks', {
        method: 'POST',
        body: {
          tg_id: user.tg_id,
          task_id: task.id,
          instant_iq: instantIq,
          hold_iq: holdIq,
          status: 'holding',
          release_at: releaseAt
        },
        prefer: ''
      });

      await addIq(user, instantIq, 'task_instant', todayStr, { task_id: task.id }, true);
      user.iq_hold = (user.iq_hold || 0) + holdIq;
      user.tasks_completed_count = (user.tasks_completed_count || 0) + 1;
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { iq_hold: user.iq_hold, tasks_completed_count: user.tasks_completed_count },
        prefer: ''
      });

      await logRevenue(user.tg_id, todayStr, 'partner_task', Number(task.payout_usd || 0.04), { task_id: task.id });
      await markActiveDayAndCheckRefBonus(user, todayStr);

      extra = {
        toast: L(lang, `+${instantIq} IQ сразу! Ещё +${holdIq} IQ в холде 48ч`, `+${instantIq} IQ now! +${holdIq} IQ held 48h`),
        tone: 'lime'
      };
    }

    // ------------------------------------------------------------------
    // WALLET & WITHDRAWALS
    // ------------------------------------------------------------------
    else if (action === 'save_wallet') {
      const wallet = String(body.wallet || '').trim();
      if (!/^[A-Za-z0-9_-]{32,68}$/.test(wallet)) {
        return res.status(400).json({ error: L(lang, 'Введи корректный адрес TON-кошелька', 'Enter a valid TON wallet address') });
      }
      if (user.ton_wallet && user.ton_wallet !== wallet) {
        return res.status(400).json({ error: L(lang, 'Кошелек уже привязан к аккаунту', 'Wallet already bound to this account') });
      }
      try {
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
          method: 'PATCH',
          body: { ton_wallet: wallet },
          prefer: ''
        });
        user.ton_wallet = wallet;
        extra = { toast: L(lang, 'TON-кошелек привязан!', 'TON wallet saved!'), tone: 'lime' };
      } catch (e) {
        return res.status(400).json({ error: L(lang, 'Этот кошелек уже занят другим аккаунтом', 'This wallet is already linked to another account') });
      }
    }

    else if (action === 'request_withdrawal') {
      const type = body.type;
      const bal = Number(user.usd_balance || 0);
      let amount = 0;
      let method = 'ton_cryptobot';
      let dest = user.ton_wallet || `@${user.username || user.tg_id}`;

      if (type === 'trial') {
        if (user.trial_withdrawn) return res.status(400).json({ error: L(lang, 'Пробный вывод доступен 1 раз', 'Trial payout can only be used once') });
        if (bal < 0.50) return res.status(400).json({ error: L(lang, 'Нужно минимум $0.50', 'Minimum $0.50 required') });
        if (user.active_days_count < 3) {
          return res.status(400).json({ error: L(lang, 'Нужно минимум 3 активных дня', 'At least 3 active days required') });
        }
        amount = 0.50;
        method = 'tg_gift';
      } else {
        if (bal < 2.50) return res.status(400).json({ error: L(lang, 'Минимальный вывод в TON — $2.50', 'Minimum TON withdrawal is $2.50') });
        if (!user.ton_wallet) return res.status(400).json({ error: L(lang, 'Сначала привяжи TON-кошелек', 'Bind your TON wallet first') });
        amount = Number(bal.toFixed(4));
        method = 'ton_cryptobot';
        dest = user.ton_wallet;
      }

      const nextBal = Number((bal - amount).toFixed(6));
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: {
          usd_balance: nextBal,
          trial_withdrawn: type === 'trial' ? true : user.trial_withdrawn
        },
        prefer: ''
      });
      user.usd_balance = nextBal;
      if (type === 'trial') user.trial_withdrawn = true;

      await sbFetch('withdrawals', {
        method: 'POST',
        body: { tg_id: user.tg_id, amount_usd: amount, method, destination: dest, status: 'pending' },
        prefer: ''
      });

      if (ADMIN_TG_ID) {
        await tgApi('sendMessage', {
          chat_id: ADMIN_TG_ID,
          text: `💸 Заявка на вывод TonLogic\nИгрок: ${user.first_name} (@${user.username || 'no_nick'}, ID: ${user.tg_id})\nСумма: $${amount}\nМетод: ${method}\nКуда: ${dest}`
        });
      }

      extra = { toast: L(lang, `Заявка на $${amount.toFixed(2)} создана!`, `Withdrawal request for $${amount.toFixed(2)} submitted!`), tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // TELEGRAM STARS INVOICE CREATION (REAL XTR PAYMENT)
    // ------------------------------------------------------------------
    else if (action === 'create_stars_invoice') {
      const itemKey = String(body.item || '');
      const item = STARS_ITEMS[itemKey];
      if (!item || (itemKey === 'test_1star' && !isAdmin)) {
        return res.status(400).json({ error: L(lang, 'Товар не найден', 'Product not found') });
      }

      const title = lang === 'en' ? item.titleEn : item.titleRu;
      const description = lang === 'en' ? item.descEn : item.descRu;
      const payload = `stars:${itemKey}:${user.tg_id}:${Date.now()}`;

      const inv = await tgApi('createInvoiceLink', {
        title,
        description,
        payload,
        provider_token: '',
        currency: 'XTR',
        prices: [{ label: title, amount: item.stars }]
      });

      if (!inv?.ok || !inv?.result) {
        return res.status(500).json({ error: inv?.description || L(lang, 'Не удалось создать счёт Stars', 'Failed to create Stars invoice') });
      }

      extra = { invoiceUrl: inv.result };
    }

    // ------------------------------------------------------------------
    // ADMIN-ONLY ACTIONS (OWNER ONLY)
    // ------------------------------------------------------------------
    else if (action === 'admin_setup_webhook') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'tonlogic-app.vercel.app';
      const webhookUrl = `https://${host}/api/bot`;
      const secretToken = crypto.createHash('sha256').update(`${BOT_TOKEN}:tonlogic_wh`).digest('hex').slice(0, 48);

      const whRes = await tgApi('setWebhook', {
        url: webhookUrl,
        secret_token: secretToken,
        allowed_updates: ['message', 'callback_query', 'pre_checkout_query']
      });

      if (!whRes?.ok) {
        return res.status(500).json({ error: whRes?.description || 'setWebhook failed' });
      }
      extra = { toast: '🤖 Вебхук @TonLogicAppBot подключён! Напиши боту /start', tone: 'lime' };
    }

    else if (action === 'admin_test_remind') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'tonlogic-app.vercel.app';
      const appUrl = `https://${host}`;
      const text = lang === 'en'
        ? '🔥 <b>Test Daily Reminder!</b>\n\nToday’s 3 new puzzles are live. Solve them in 2 minutes and join tonight’s TON prize raffle 🎟'
        : '🔥 <b>Тест утреннего напоминания!</b>\n\nВышли 3 новые головоломки дня. Пройди их за 2 минуты и забери билеты в вечерний розыгрыш банка 🎟';

      await tgApi('sendMessage', {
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
      extra = { toast: '🔔 Тестовый пуш отправлен тебе в чат бота!', tone: 'cyan' };
    }

    else if (action === 'admin_add_iq') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      await addIq(user, 500, 'admin_test_grant', todayStr, {}, true);
      extra = { toast: 'Admin: +500 IQ (+5 билетов + рейтинг)', tone: 'cyan' };
    }

    else if (action === 'admin_toggle_vip') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      const nextVip = vip ? null : new Date(Date.now() + 30 * 86400000).toISOString();
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { vip_until: nextVip },
        prefer: ''
      });
      user.vip_until = nextVip;
      extra = { toast: nextVip ? 'Admin: VIP ON (x2 tickets)' : 'Admin: VIP OFF', tone: 'gold' };
    }

    else if (action === 'admin_run_nightly') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      const target = body.date === 'today' ? todayStr : utcDateStr(-1);
      const resCron = await handleNightlyCron(target);
      const refreshed = await sbFetch(`users?tg_id=eq.${user.tg_id}&select=*`);
      if (refreshed?.[0]) Object.assign(user, refreshed[0]);
      extra = {
        toast: resCron.raffle?.ok
          ? `Розыгрыш проведен! Победителей: ${resCron.raffle.winners_count}, банк: $${resCron.raffle.raffle_pool_usd}`
          : `Инфо: ${resCron.raffle?.message || 'Done'}`,
        tone: 'lime'
      };
    }

    else if (action === 'admin_run_weekly') {
      if (!isAdmin) return res.status(403).json({ error: 'Forbidden' });
      const resWeek = await sbRpc('run_weekly_payout', { target_week_start: utcWeekStartStr() });
      const refreshed = await sbFetch(`users?tg_id=eq.${user.tg_id}&select=*`);
      if (refreshed?.[0]) Object.assign(user, refreshed[0]);
      extra = {
        toast: resWeek?.ok
          ? `Топ недели выплачен! Победителей: ${resWeek.winners_paid}, пул: $${resWeek.pool_usd}`
          : `Инфо: ${resWeek?.message || 'Done'}`,
        tone: 'lime'
      };
    }

    else {
      return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    const forceGlobal = action.startsWith('admin_') || action === 'task_check';
    if (forceGlobal) MEM_CACHE.global.delete(todayStr);

    const clientState = await buildClientState(user, progress, puzzle, todayStr, isAdmin, {
      lite: LITE_ACTIONS.has(action),
      forceGlobal
    });
    return res.status(200).json({ ok: true, state: clientState, ...extra });
  } catch (err) {
    console.error('[TonLogic API Error]', err);
    return res.status(500).json({ error: err.message || 'Internal Server Error' });
  }
};
