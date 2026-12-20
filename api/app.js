const crypto = require('crypto');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_TG_ID = String(process.env.ADMIN_TG_ID || '').trim();

const TON_PRICE_USD = 5.20;
const WHEEL_SECTORS = [
  { id: 'miss',    label: 'МИМО',    sub: '0 IQ',      weight: 180, color: '#1e293b', text: '#94a3b8', type: 'iq',    amount: 0 },
  { id: 'mini',    label: '+50 IQ',  sub: 'Мини',      weight: 250, color: '#0e3a4d', text: '#00f0ff', type: 'iq',    amount: 50 },
  { id: 'base',    label: '+120 IQ', sub: 'База',      weight: 220, color: '#2b1852', text: '#e0aaff', type: 'iq',    amount: 120 },
  { id: 'hint',    label: '💡 +1',   sub: 'Подсказка', weight: 120, color: '#133a27', text: '#39ff14', type: 'hint',  amount: 1 },
  { id: 'plus',    label: '+250 IQ', sub: 'Плюс',      weight: 120, color: '#0e3a4d', text: '#00f0ff', type: 'iq',    amount: 250 },
  { id: 'big',     label: '+500 IQ', sub: 'Крупный',   weight: 70,  color: '#4c1130', text: '#ff85b8', type: 'iq',    amount: 500 },
  { id: 'boost',   label: 'x1.5 ⚡', sub: 'На завтра', weight: 25,  color: '#422f07', text: '#ffd700', type: 'boost', amount: 1 },
  { id: 'jackpot', label: '+2000',   sub: 'ДЖЕКПОТ',   weight: 15,  color: '#6b1240', text: '#ffd700', type: 'iq',    amount: 2000 }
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
 * 3. GAME MATH & UTILITY FUNCTIONS
 ****************************************************************************/
function utcDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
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
  const exact = await sbFetch(`daily_puzzles?puzzle_date=eq.${todayStr}&select=*`);
  if (exact && exact.length > 0) return exact[0];

  const all = await sbFetch(`daily_puzzles?select=*&order=day_number.asc`);
  if (!all || all.length === 0) throw new Error('В таблице daily_puzzles нет головоломок');
  const dayIdx = Math.floor(Date.now() / 86400000) % all.length;
  return all[dayIdx];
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
          first_name: tgUser.first_name || 'Игрок',
          updated_at: new Date().toISOString()
        }
      });
    }
    return u;
  }

  // First-time registration: lock attribution forever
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

  const inserted = await sbFetch('users', {
    method: 'POST',
    body: {
      tg_id: tgId,
      username: tgUser.username || null,
      first_name: tgUser.first_name || 'Игрок',
      utm_source: utmSource,
      referrer_id: referrerId,
      root_source: rootSource,
      iq_today: 0,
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

async function addIq(user, delta, reason, todayStr, meta = {}) {
  const freshRows = await sbFetch(`users?tg_id=eq.${user.tg_id}&select=iq_today`);
  const current = freshRows?.[0]?.iq_today ?? user.iq_today;
  const next = Math.max(0, current + delta);

  await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
    method: 'PATCH',
    body: { iq_today: next, updated_at: new Date().toISOString() },
    prefer: ''
  });
  user.iq_today = next;

  await sbFetch('iq_ledger', {
    method: 'POST',
    body: {
      tg_id: user.tg_id,
      puzzle_date: todayStr,
      amount: delta,
      reason,
      meta
    },
    prefer: ''
  });

  return next;
}

async function payPassiveReferral(user, baseIq, todayStr, sourceReason) {
  if (!user.referrer_id || baseIq <= 0) return;
  const bonus = Math.floor(baseIq * 0.10);
  if (bonus <= 0) return;
  const refs = await sbFetch(`users?tg_id=eq.${user.referrer_id}&select=tg_id,iq_today`);
  if (!refs || refs.length === 0) return;
  await addIq(refs[0], bonus, 'ref_passive_10', todayStr, { from_tg_id: user.tg_id, source: sourceReason });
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

  // Referral activation bonus (+500 IQ once when friend reaches 3 active days or 1 task)
  if (user.referrer_id && !user.ref_bonus_paid && (user.active_days_count >= 3 || user.tasks_completed_count >= 1)) {
    const refs = await sbFetch(`users?tg_id=eq.${user.referrer_id}&select=tg_id,iq_today`);
    if (refs && refs.length > 0) {
      await addIq(refs[0], 500, 'ref_activation_500', todayStr, { friend_tg_id: user.tg_id });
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
    await addIq(user, 250, 'perfect_day_bonus', todayStr);
    return true;
  }
  return false;
}

async function logRevenue(tgId, todayStr, sourceType, grossUsd, meta = {}) {
  const netUsd = Number((grossUsd * 0.65).toFixed(6));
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

async function getEconomySnapshot(todayStr) {
  const [revRows, usersIqRows, burnedRows] = await Promise.all([
    sbFetch(`revenue_events?event_date=eq.${todayStr}&select=gross_usd`),
    sbFetch(`users?iq_today=gt.0&select=iq_today`),
    sbFetch(`iq_ledger?puzzle_date=eq.${todayStr}&amount=lt.0&select=amount`)
  ]);

  const grossToday = (revRows || []).reduce((s, r) => s + Number(r.gross_usd || 0), 0);
  const prizePoolUsd = Number((grossToday * 0.35).toFixed(2));
  const totalIqToday = (usersIqRows || []).reduce((s, r) => s + Number(r.iq_today || 0), 0);
  const burnedToday = (burnedRows || []).reduce((s, r) => s + Math.abs(Number(r.amount || 0)), 0);

  let estRatePer1000 = 0.0103;
  if (totalIqToday > 0 && prizePoolUsd > 0) {
    estRatePer1000 = Math.min(0.025, Number(((prizePoolUsd / totalIqToday) * 1000).toFixed(5)));
  }

  return {
    prizePoolUsd,
    totalIqToday,
    burnedToday,
    estRatePer1000
  };
}

/****************************************************************************
 * 5. SAFE CLIENT PAYLOAD BUILDER (NEVER LEAKS ANSWERS OR MINES)
 ****************************************************************************/
async function buildClientState(user, progress, puzzle, todayStr, isAdmin) {
  const vip = isVipActive(user);
  const [economy, activeMinesArr, tasks, userTasks, friends, withdrawals] = await Promise.all([
    getEconomySnapshot(todayStr),
    sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=id,bet,mine_count,revealed_cells,status&limit=1`),
    sbFetch(`partner_tasks?is_active=eq.true&select=id,title,subtitle,icon,url,reward_iq,instant_pct&order=created_at.asc`),
    sbFetch(`user_tasks?tg_id=eq.${user.tg_id}&select=task_id,instant_iq,hold_iq,status,release_at`),
    sbFetch(`users?referrer_id=eq.${user.tg_id}&select=tg_id,first_name,username,active_days_count,ref_bonus_paid&order=created_at.desc&limit=50`),
    sbFetch(`withdrawals?tg_id=eq.${user.tg_id}&select=id,amount_usd,method,status,created_at&order=created_at.desc&limit=10`)
  ]);

  // Safe Wordle view (pre-evaluated colors, NO secret words sent)
  const ws = progress.wordle_state || {};
  const evaluatedMain = (ws.guesses || []).map(word => ({
    word,
    eval: evalWordle(word, puzzle.wordle_word)
  }));
  const evaluatedBonus = (ws.bonusGuesses || []).map(word => ({
    word,
    eval: evalWordle(word, puzzle.wordle_secret_word)
  }));

  // Safe Connections view (16 shuffled words + ONLY solved group details)
  const cs = progress.connections_state || {};
  const allGroups = puzzle.connections_json || [];
  const allWords = allGroups.flatMap(g => g.words);
  const shuffledWords = seededShuffle(allWords, `${user.tg_id}_${todayStr}`);
  const solvedGroupDetails = (cs.solvedGroups || [])
    .map(id => allGroups.find(g => g.id === id))
    .filter(Boolean);

  // Safe Zip view (grid, checkpoints & laser walls — NO solution array!)
  const zipSafe = {
    size: puzzle.zip_json?.size || 6,
    maxCheckpoint: puzzle.zip_json?.maxCheckpoint || 6,
    checkpoints: puzzle.zip_json?.checkpoints || {},
    walls: puzzle.zip_json?.walls || []
  };

  // Safe Mines view (NO mines_positions while active!)
  const activeMines = activeMinesArr?.[0] || null;
  const maxFreeRounds = vip ? 15 : 5;
  const totalAvailableRounds = maxFreeRounds + (progress.mines_video_restores || 0) * 5;
  const roundsLeft = Math.max(0, totalAvailableRounds - (progress.mines_rounds_used || 0));

  const userTaskMap = {};
  (userTasks || []).forEach(ut => { userTaskMap[ut.task_id] = ut; });

  return {
    todayStr,
    dayNumber: puzzle.day_number,
    isAdmin,
    tonPriceUsd: TON_PRICE_USD,
    economy,
    user: {
      tgId: user.tg_id,
      firstName: user.first_name || 'Игрок',
      username: user.username,
      iqToday: user.iq_today,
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
      wordle: {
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
        sectors: WHEEL_SECTORS.map(({ id, label, sub, color, text }) => ({ id, label, sub, color, text })),
        freeSpinUsed: progress.wheel_free_used,
        adSpinsUsed: progress.wheel_ad_spins || 0,
        iqSpinsUsed: progress.wheel_iq_spins || 0
      }
    },
    tasks: (tasks || []).map(t => ({
      ...t,
      userTask: userTaskMap[t.id] || null
    })),
    friends: (friends || []).map(f => ({
      firstName: f.first_name || 'Игрок',
      username: f.username ? `@${f.username}` : '',
      activeDays: f.active_days_count,
      bonusPaid: f.ref_bonus_paid
    })),
    withdrawals: withdrawals || []
  };
}

/****************************************************************************
 * 6. CRON JOB: NIGHTLY CONVERSION + 48H TASK HOLD RELEASE
 ****************************************************************************/
async function handleNightlyCron(targetDate) {
  // 1. Release 48h held partner tasks after re-checking subscription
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

    const uRows = await sbFetch(`users?tg_id=eq.${ut.tg_id}&select=tg_id,iq_today,iq_hold`);
    if (!uRows || uRows.length === 0) continue;
    const u = uRows[0];
    const nextHold = Math.max(0, (u.iq_hold || 0) - ut.hold_iq);

    await sbFetch(`users?tg_id=eq.${ut.tg_id}`, {
      method: 'PATCH',
      body: { iq_hold: nextHold, updated_at: nowIso },
      prefer: ''
    });

    if (stillMember) {
      await addIq(u, ut.hold_iq, 'task_hold_released', utcDateStr(0), { task_id: ut.task_id });
      await sbFetch(`user_tasks?id=eq.${ut.id}`, { method: 'PATCH', body: { status: 'released' }, prefer: '' });
      releasedCount++;
    } else {
      await sbFetch(`user_tasks?id=eq.${ut.id}`, { method: 'PATCH', body: { status: 'revoked' }, prefer: '' });
    }
  }

  // 2. Run SQL nightly conversion function (35% revenue -> USD balance)
  const conversionResult = await sbRpc('run_nightly_conversion', { target_date: targetDate });
  return { ok: true, releasedTasks: releasedCount, conversion: conversionResult };
}

/****************************************************************************
 * 7. MAIN VERCEL HANDLER
 ****************************************************************************/
module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (!SUPABASE_URL || !SUPABASE_KEY || !BOT_TOKEN) {
    return res.status(500).json({ error: 'На сервере Vercel не заданы переменные окружения' });
  }

  try {
    // Handle Vercel Scheduled Cron (GET /api/app?cron=nightly)
    if (req.method === 'GET' && req.query?.cron === 'nightly') {
      const isVercelCron = Boolean(req.headers['x-vercel-cron']);
      if (!isVercelCron) {
        return res.status(403).json({ error: 'Cron only' });
      }
      const result = await handleNightlyCron(utcDateStr(-1));
      return res.status(200).json(result);
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const initData = req.headers['x-telegram-init-data'] || '';
    const auth = verifyTelegramInitData(initData);
    if (!auth) {
      return res.status(401).json({ error: 'Откройте TonLogic внутри Telegram (@TonLogicAppBot)' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = body.action || 'bootstrap';
    const todayStr = utcDateStr(0);
    const isAdmin = Boolean(ADMIN_TG_ID && String(auth.user.id) === ADMIN_TG_ID);

    const user = await getOrCreateUser(auth.user, auth.startParam);
    const [puzzle, progress] = await Promise.all([
      getTodayPuzzle(todayStr),
      getOrCreateProgress(user, todayStr)
    ]);

    const vip = isVipActive(user);
    let extra = {};

    // ------------------------------------------------------------------
    // BOOTSTRAP
    // ------------------------------------------------------------------
    if (action === 'bootstrap') {
      // Nothing to mutate, returns full synced state below
    }

    // ------------------------------------------------------------------
    // GAME 1: WORDLE ("5 букв")
    // ------------------------------------------------------------------
    else if (action === 'wordle_guess') {
      const isBonus = Boolean(body.bonus);
      const guess = String(body.word || '').toUpperCase().replace(/Ё/g, 'Е').trim();
      const timeSec = Math.max(0, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      if (!/^[А-Я]{5}$/.test(guess)) return res.status(400).json({ error: 'Нужно слово из 5 русских букв' });

      const ws = progress.wordle_state;
      ws.timeSec = Math.max(ws.timeSec || 0, timeSec);

      if (isBonus) {
        if (!ws.bonusUnlocked || ws.bonusStatus !== 'idle') {
          return res.status(400).json({ error: 'Секретный раунд недоступен' });
        }
        ws.bonusGuesses = [...(ws.bonusGuesses || []), guess];
        if (guess === puzzle.wordle_secret_word) {
          ws.bonusStatus = 'won';
          await addIq(user, 120, 'wordle_bonus_win', todayStr);
          await payPassiveReferral(user, 120, todayStr, 'wordle_bonus');
          extra = { toast: '🎉 Секретное слово угадано! +120 IQ', tone: 'lime' };
        } else if (ws.bonusGuesses.length >= 6) {
          ws.bonusStatus = 'lost';
          extra = { toast: 'Попытки в секретном слове закончились', tone: 'magenta' };
        }
      } else {
        if (ws.status !== 'idle') return res.status(400).json({ error: 'Основная игра уже завершена' });
        ws.guesses = [...(ws.guesses || []), guess];
        if (guess === puzzle.wordle_word) {
          ws.status = 'won';
          await markActiveDayAndCheckRefBonus(user, todayStr);
          const reward = Math.round(150 * getStreakMultiplier(user.streak_days));
          await addIq(user, reward, 'wordle_win', todayStr, { timeSec });
          await payPassiveReferral(user, reward, todayStr, 'wordle');
          const perf = await checkPerfectDayBonus(user, progress, todayStr);
          extra = {
            toast: perf ? `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!` : `Победа в «5 букв»! +${reward} IQ`,
            tone: 'lime'
          };
        } else if (ws.guesses.length >= (ws.maxRows || 6)) {
          ws.status = 'lost';
          extra = { toast: 'Попытки закончились! Возьми второй шанс', tone: 'magenta' };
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
      if (ws.status !== 'idle') return res.status(400).json({ error: 'Игра уже завершена' });
      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: 'Нет подсказок — посмотри видео' });
        user.hints--;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else {
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wordle_hint' });
      }

      const secret = puzzle.wordle_word;
      const unguessed = [];
      for (let i = 0; i < 5; i++) {
        const solved = (ws.guesses || []).some(g => g[i] === secret[i]);
        if (!solved && !ws.revealedHints?.[i]) unguessed.push(i);
      }
      if (unguessed.length === 0) return res.status(400).json({ error: 'Все буквы уже известны' });

      const idx = unguessed[crypto.randomInt(0, unguessed.length)];
      ws.revealedHints = { ...(ws.revealedHints || {}), [idx]: secret[idx] };
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: `Открыта ${idx + 1}-я буква: «${secret[idx]}»`, tone: 'cyan' };
    }

    else if (action === 'wordle_second_chance') {
      const ws = progress.wordle_state;
      if (ws.status !== 'lost' || (ws.secondChancesUsed || 0) >= 2) {
        return res.status(400).json({ error: 'Второй шанс недоступен' });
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
      extra = { toast: 'Добавлено +2 строки! Продолжай', tone: 'cyan' };
    }

    else if (action === 'wordle_unlock_bonus') {
      const ws = progress.wordle_state;
      if (ws.status !== 'won' || ws.bonusUnlocked) {
        return res.status(400).json({ error: 'Секретное слово недоступно' });
      }
      if (!vip) await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wordle_bonus' });
      ws.bonusUnlocked = true;
      ws.bonusStatus = 'idle';
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { wordle_state: ws, updated_at: new Date().toISOString() },
        prefer: ''
      });
      extra = { toast: 'Секретное слово открыто!', tone: 'cyan' };
    }

    // ------------------------------------------------------------------
    // GAME 2: CONNECTIONS ("Связи 4x4")
    // ------------------------------------------------------------------
    else if (action === 'conn_guess') {
      const words = Array.isArray(body.words) ? body.words : [];
      const timeSec = Math.max(0, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      if (words.length !== 4) return res.status(400).json({ error: 'Выбери ровно 4 слова' });

      const cs = progress.connections_state;
      if (cs.status !== 'idle') return res.status(400).json({ error: 'Игра уже завершена' });
      cs.timeSec = Math.max(cs.timeSec || 0, timeSec);

      const groups = puzzle.connections_json || [];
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
            toast: perf ? `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!` : `Все 4 группы найдены! +${reward} IQ`,
            tone: 'lime'
          };
        } else {
          extra = { matched: true, toast: `Группа «${matched.title}» найдена!`, tone: 'cyan' };
        }
      } else {
        const almost = groups.some(g =>
          !(cs.solvedGroups || []).includes(g.id) && words.filter(w => g.words.includes(w)).length === 3
        );
        cs.mistakesLeft = Math.max(0, (cs.mistakesLeft ?? 4) - 1);
        if (cs.mistakesLeft === 0) {
          cs.status = 'lost';
          extra = { matched: false, toast: 'Жизни закончились! Возьми второй шанс', tone: 'magenta' };
        } else {
          extra = {
            matched: false,
            toast: almost ? 'Почти! 3 из 4 верны' : `Неверно · осталось ${cs.mistakesLeft}`,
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
      if (cs.status !== 'idle') return res.status(400).json({ error: 'Игра уже завершена' });
      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: 'Нет подсказок — посмотри видео' });
        user.hints--;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else {
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'conn_hint' });
      }
      const unsolved = (puzzle.connections_json || []).find(g => !(cs.solvedGroups || []).includes(g.id));
      if (unsolved) {
        cs.hintWords = unsolved.words.slice(0, 2);
        await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
          method: 'PATCH',
          body: { connections_state: cs, updated_at: new Date().toISOString() },
          prefer: ''
        });
        extra = { toast: 'Подсвечены 2 слова из одной группы!', tone: 'cyan' };
      }
    }

    else if (action === 'conn_second_chance') {
      const cs = progress.connections_state;
      if (cs.status !== 'lost' || (cs.secondChancesUsed || 0) >= 2) {
        return res.status(400).json({ error: 'Второй шанс недоступен' });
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
      extra = { toast: 'Добавлено +2 жизни!', tone: 'cyan' };
    }

    // ------------------------------------------------------------------
    // GAME 3: ZIP ("Один путь 6x6")
    // ------------------------------------------------------------------
    else if (action === 'zip_submit') {
      const zs = progress.zip_state;
      if (zs.status === 'won') return res.status(400).json({ error: 'Уровень уже пройден' });

      const path = body.path;
      const timeSec = Math.max(1, Math.min(7200, Math.floor(Number(body.timeSec || 0))));
      if (!validateZipPath(path, puzzle.zip_json)) {
        return res.status(400).json({ error: 'Путь не прошел проверку сервера' });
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
          ? `🏆 Идеальный день! +${reward} IQ и +250 IQ бонус!`
          : (speedBonus ? `⚡ Спидран! +${reward} IQ (+50%)` : `Путь пройден! +${reward} IQ`),
        tone: 'lime'
      };
    }

    else if (action === 'zip_hint') {
      if (progress.zip_state?.status === 'won') return res.status(400).json({ error: 'Уже пройдено' });
      const viaAd = Boolean(body.viaAd);
      if (!viaAd) {
        if (user.hints <= 0) return res.status(400).json({ error: 'Нет подсказок — посмотри видео' });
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
        toast: 'Проложено +3 верных шага!',
        tone: 'cyan'
      };
    }

    // ------------------------------------------------------------------
    // BOOSTS & ADS CHESTS
    // ------------------------------------------------------------------
    else if (action === 'claim_x2_boost') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: 'Сначала пройди хотя бы 1 игру дня' });
      if (progress.x2_boost_claimed) return res.status(400).json({ error: 'Буст уже получен сегодня' });

      progress.x2_boost_claimed = true;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { x2_boost_claimed: true },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'x2_boost' });
      await addIq(user, 250, 'x2_boost_video', todayStr);
      await payPassiveReferral(user, 250, todayStr, 'x2_boost');
      extra = { toast: 'Буст x2 получен! +250 IQ', tone: 'lime' };
    }

    else if (action === 'claim_daily_chest') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: 'Сначала пройди хотя бы 1 игру дня' });
      if ((progress.chests_claimed || 0) >= 2) return res.status(400).json({ error: 'Лимит сундуков на сегодня (2/2)' });

      progress.chests_claimed = (progress.chests_claimed || 0) + 1;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { chests_claimed: progress.chests_claimed },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'daily_chest' });
      await addIq(user, 200, 'daily_chest_video', todayStr);
      extra = { toast: 'Сундук дня открыт! +200 IQ', tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // ARENA: SERVER-SIDE CYBER-MINES (RTP 92%, STRICT LIMITS)
    // ------------------------------------------------------------------
    else if (action === 'mines_start') {
      const bet = Math.floor(Number(body.bet || 0));
      const mineCount = Number(body.mineCount || 5);
      const maxBet = vip ? 500 : 300;
      const profitCap = vip ? 2500 : 1500;
      const maxRounds = (vip ? 15 : 5) + (progress.mines_video_restores || 0) * 5;

      if (![3, 5, 7].includes(mineCount)) return res.status(400).json({ error: 'Неверное число мин' });
      if (bet < 50 || bet > maxBet) return res.status(400).json({ error: `Ставка от 50 до ${maxBet} IQ` });
      if ((progress.mines_rounds_used || 0) >= maxRounds) return res.status(400).json({ error: 'Раунды закончились — посмотри видео' });
      if ((progress.mines_net_profit || 0) >= profitCap) return res.status(400).json({ error: `Достигнут лимит прибыли +${profitCap} IQ` });
      if (user.iq_today < bet) return res.status(400).json({ error: 'Недостаточно IQ на счете' });

      const existingActive = await sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=id`);
      if (existingActive && existingActive.length > 0) {
        return res.status(400).json({ error: 'Сначала завершите текущий раунд' });
      }

      // Generate mines cryptographically on server
      const pool = Array.from({ length: 25 }, (_, i) => i);
      const minesPos = [];
      for (let i = 0; i < mineCount; i++) {
        const pickIdx = crypto.randomInt(0, pool.length);
        minesPos.push(pool.splice(pickIdx, 1)[0]);
      }

      await addIq(user, -bet, 'mines_bet', todayStr, { mineCount });
      progress.mines_rounds_used = (progress.mines_rounds_used || 0) + 1;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { mines_rounds_used: progress.mines_rounds_used },
        prefer: ''
      });

      await sbFetch('mines_sessions', {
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
      });
    }

    else if (action === 'mines_click') {
      const cellIdx = Number(body.cell);
      if (!Number.isInteger(cellIdx) || cellIdx < 0 || cellIdx > 24) {
        return res.status(400).json({ error: 'Неверная клетка' });
      }

      const sessions = await sbFetch(`mines_sessions?tg_id=eq.${user.tg_id}&status=eq.active&select=*&limit=1`);
      if (!sessions || sessions.length === 0) return res.status(400).json({ error: 'Нет активного раунда' });
      const s = sessions[0];
      if ((s.revealed_cells || []).includes(cellIdx)) return res.status(400).json({ error: 'Клетка уже открыта' });

      if ((s.mines_positions || []).includes(cellIdx)) {
        // Exploded
        await sbFetch(`mines_sessions?id=eq.${s.id}`, {
          method: 'PATCH',
          body: { status: 'exploded', finished_at: new Date().toISOString() },
          prefer: ''
        });
        progress.mines_net_profit = (progress.mines_net_profit || 0) - s.bet;
        await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
          method: 'PATCH',
          body: { mines_net_profit: progress.mines_net_profit },
          prefer: ''
        });
        extra = {
          minesResult: { exploded: true, explodedAt: cellIdx, minesPositions: s.mines_positions, revealed: s.revealed_cells },
          toast: `💥 Мина! -${s.bet} IQ сожжено в пользу курса`,
          tone: 'magenta'
        };
      } else {
        const revealed = [...(s.revealed_cells || []), cellIdx];
        const mult = calcMinesMultiplier(s.mine_count, revealed.length);
        if (mult >= 10.0 || revealed.length >= 25 - s.mine_count) {
          // Auto cashout at max multiplier
          const profitCap = vip ? 2500 : 1500;
          let payout = Math.round(s.bet * mult);
          const netGain = payout - s.bet;
          if ((progress.mines_net_profit || 0) + netGain > profitCap) {
            payout = s.bet + Math.max(0, profitCap - (progress.mines_net_profit || 0));
          }
          await sbFetch(`mines_sessions?id=eq.${s.id}`, {
            method: 'PATCH',
            body: { revealed_cells: revealed, status: 'cashed_out', payout, finished_at: new Date().toISOString() },
            prefer: ''
          });
          await addIq(user, payout, 'mines_win', todayStr, { mult });
          progress.mines_net_profit = (progress.mines_net_profit || 0) + (payout - s.bet);
          await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
            method: 'PATCH',
            body: { mines_net_profit: progress.mines_net_profit },
            prefer: ''
          });
          extra = { toast: `⚡ Авто-вывод ${mult}x! +${payout} IQ`, tone: 'lime' };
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
      if (!sessions || sessions.length === 0) return res.status(400).json({ error: 'Нет активного раунда' });
      const s = sessions[0];
      const count = (s.revealed_cells || []).length;
      if (count === 0) return res.status(400).json({ error: 'Открой хотя бы 1 клетку' });

      const mult = calcMinesMultiplier(s.mine_count, count);
      const profitCap = vip ? 2500 : 1500;
      let payout = Math.round(s.bet * mult);
      const netGain = payout - s.bet;
      if ((progress.mines_net_profit || 0) + netGain > profitCap) {
        payout = s.bet + Math.max(0, profitCap - (progress.mines_net_profit || 0));
      }

      await sbFetch(`mines_sessions?id=eq.${s.id}`, {
        method: 'PATCH',
        body: { status: 'cashed_out', payout, finished_at: new Date().toISOString() },
        prefer: ''
      });
      await addIq(user, payout, 'mines_win', todayStr, { mult });
      progress.mines_net_profit = (progress.mines_net_profit || 0) + (payout - s.bet);
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { mines_net_profit: progress.mines_net_profit },
        prefer: ''
      });
      extra = { toast: `💰 Забрано +${payout} IQ (${mult.toFixed(2)}x)`, tone: 'lime' };
    }

    else if (action === 'mines_restore_rounds') {
      if ((progress.mines_video_restores || 0) >= 3) {
        return res.status(400).json({ error: 'Лимит видео-раундов на сегодня исчерпан (3/3)' });
      }
      progress.mines_video_restores = (progress.mines_video_restores || 0) + 1;
      await sbFetch(`user_daily_progress?id=eq.${progress.id}`, {
        method: 'PATCH',
        body: { mines_video_restores: progress.mines_video_restores },
        prefer: ''
      });
      await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'mines_rounds' });
      extra = { toast: '+5 раундов в «Кибер-Минах» добавлено!', tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // ARENA: SERVER-SIDE WHEEL OF FORTUNE
    // ------------------------------------------------------------------
    else if (action === 'wheel_spin') {
      const mode = body.mode;
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;

      if (mode === 'free') {
        if (done < 3 || progress.wheel_free_used) return res.status(400).json({ error: 'Бесплатный спин недоступен' });
        progress.wheel_free_used = true;
      } else if (mode === 'ad') {
        if ((progress.wheel_ad_spins || 0) >= 3) return res.status(400).json({ error: 'Лимит видео-спинов исчерпан (3/3)' });
        progress.wheel_ad_spins = (progress.wheel_ad_spins || 0) + 1;
        await logRevenue(user.tg_id, todayStr, 'adsgram_rewarded', 0.004, { place: 'wheel_spin' });
      } else if (mode === 'iq') {
        if (user.iq_today < 250) return res.status(400).json({ error: 'Нужно 250 IQ для риск-спина' });
        await addIq(user, -250, 'wheel_iq_burn', todayStr);
        progress.wheel_iq_spins = (progress.wheel_iq_spins || 0) + 1;
      } else {
        return res.status(400).json({ error: 'Неверный режим колеса' });
      }

      // Weighted RNG on server (sum = 1000)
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
        await addIq(user, sector.amount, 'wheel_prize', todayStr, { sector: sector.id });
      } else if (sector.type === 'hint') {
        user.hints += sector.amount;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { hints: user.hints }, prefer: '' });
      } else if (sector.type === 'boost') {
        user.tomorrow_boost = true;
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, { method: 'PATCH', body: { tomorrow_boost: true }, prefer: '' });
      }

      extra = { wheelWin: { index: winIdx, sector } };
    }

    // ------------------------------------------------------------------
    // PARTNER TASKS (REAL getChatMember + 48H HOLD)
    // ------------------------------------------------------------------
    else if (action === 'task_check') {
      const done = [progress.wordle_state?.status, progress.connections_state?.status, progress.zip_state?.status].filter(s => s === 'won').length;
      if (done === 0) return res.status(400).json({ error: 'Пройди хотя бы 1 игру дня, чтобы открыть задания' });

      const taskId = String(body.taskId || '');
      const taskRows = await sbFetch(`partner_tasks?id=eq.${encodeURIComponent(taskId)}&is_active=eq.true&select=*`);
      if (!taskRows || taskRows.length === 0) return res.status(404).json({ error: 'Задание не найдено' });
      const task = taskRows[0];

      const doneRows = await sbFetch(`user_tasks?tg_id=eq.${user.tg_id}&task_id=eq.${encodeURIComponent(taskId)}&select=id`);
      if (doneRows && doneRows.length > 0) return res.status(400).json({ error: 'Задание уже выполнено' });

      if (task.channel_id) {
        const check = await tgApi('getChatMember', { chat_id: task.channel_id, user_id: user.tg_id });
        const st = check?.result?.status;
        if (!check?.ok || !['member', 'administrator', 'creator'].includes(st)) {
          return res.status(400).json({ error: 'Подписка не найдена. Перейди в канал, подпишись и нажми «Проверить»' });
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

      await addIq(user, instantIq, 'task_instant', todayStr, { task_id: task.id });
      user.iq_hold = (user.iq_hold || 0) + holdIq;
      user.tasks_completed_count = (user.tasks_completed_count || 0) + 1;
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { iq_hold: user.iq_hold, tasks_completed_count: user.tasks_completed_count },
        prefer: ''
      });

      await logRevenue(user.tg_id, todayStr, 'partner_task', Number(task.payout_usd || 0.04), { task_id: task.id });
      await markActiveDayAndCheckRefBonus(user, todayStr);

      extra = { toast: `+${instantIq} IQ сразу! Ещё +${holdIq} IQ в холде 48ч`, tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // WALLET & WITHDRAWALS
    // ------------------------------------------------------------------
    else if (action === 'save_wallet') {
      const wallet = String(body.wallet || '').trim();
      if (!/^[A-Za-z0-9_-]{32,68}$/.test(wallet)) {
        return res.status(400).json({ error: 'Введи корректный адрес TON-кошелька' });
      }
      if (user.ton_wallet && user.ton_wallet !== wallet) {
        return res.status(400).json({ error: 'Кошелек уже привязан к аккаунту (защита от мультиаккаунтов)' });
      }
      try {
        await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
          method: 'PATCH',
          body: { ton_wallet: wallet },
          prefer: ''
        });
        user.ton_wallet = wallet;
        extra = { toast: 'TON-кошелек привязан!', tone: 'lime' };
      } catch (e) {
        return res.status(400).json({ error: 'Этот кошелек уже привязан к другому аккаунту' });
      }
    }

    else if (action === 'request_withdrawal') {
      const type = body.type; // 'trial' | 'main'
      const bal = Number(user.usd_balance || 0);
      let amount = 0;
      let method = 'ton_cryptobot';
      let dest = user.ton_wallet || `@${user.username || user.tg_id}`;

      if (type === 'trial') {
        if (user.trial_withdrawn) return res.status(400).json({ error: 'Пробный вывод доступен только 1 раз' });
        if (bal < 0.50) return res.status(400).json({ error: 'Для пробного вывода нужно минимум $0.50' });
        if (user.active_days_count < 7 || user.tasks_completed_count < 3) {
          return res.status(400).json({ error: 'Нужно минимум 7 активных дней и 3 задания' });
        }
        amount = 0.50;
        method = 'tg_gift';
      } else {
        if (bal < 2.50) return res.status(400).json({ error: 'Минимальный основной вывод — $2.50' });
        if (!user.ton_wallet) return res.status(400).json({ error: 'Сначала привяжи свой TON-кошелек' });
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
          text: `💸 Новая заявка на вывод TonLogic\nИгрок: ${user.first_name} (@${user.username || 'без_ника'}, ID: ${user.tg_id})\nСумма: $${amount}\nМетод: ${method}\nКуда: ${dest}`
        });
      }

      extra = { toast: `Заявка на $${amount.toFixed(2)} создана! Проверка до 24ч`, tone: 'lime' };
    }

    // ------------------------------------------------------------------
    // ADMIN-ONLY ACTIONS (STRICTLY GUARDED BY ADMIN_TG_ID)
    // ------------------------------------------------------------------
    else if (action === 'admin_add_iq') {
      if (!isAdmin) return res.status(403).json({ error: 'Доступ запрещен' });
      await addIq(user, 500, 'admin_test_grant', todayStr);
      extra = { toast: 'Админ: +500 IQ начислено в Supabase', tone: 'cyan' };
    }

    else if (action === 'admin_toggle_vip') {
      if (!isAdmin) return res.status(403).json({ error: 'Доступ запрещен' });
      const nextVip = vip ? null : new Date(Date.now() + 30 * 86400000).toISOString();
      await sbFetch(`users?tg_id=eq.${user.tg_id}`, {
        method: 'PATCH',
        body: { vip_until: nextVip },
        prefer: ''
      });
      user.vip_until = nextVip;
      extra = { toast: nextVip ? 'Админ: VIP включен на 30 дней' : 'Админ: VIP отключен', tone: 'gold' };
    }

    else if (action === 'admin_run_nightly') {
      if (!isAdmin) return res.status(403).json({ error: 'Доступ запрещен' });
      const target = body.date === 'today' ? todayStr : utcDateStr(-1);
      const resCron = await handleNightlyCron(target);
      const refreshed = await sbFetch(`users?tg_id=eq.${user.tg_id}&select=*`);
      if (refreshed?.[0]) Object.assign(user, refreshed[0]);
      extra = {
        toast: resCron.conversion?.ok
          ? `Пересчет за ${target}: курс $${resCron.conversion.rate_per_1000_iq}/1000 IQ`
          : `Инфо: ${resCron.conversion?.message || 'Готово'}`,
        tone: 'lime'
      };
    }

    else {
      return res.status(400).json({ error: `Неизвестное действие: ${action}` });
    }

    const clientState = await buildClientState(user, progress, puzzle, todayStr, isAdmin);
    return res.status(200).json({ ok: true, state: clientState, ...extra });
  } catch (err) {
    console.error('[TonLogic API Error]', err);
    return res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
  }
};
