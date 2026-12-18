// SRZH TARGET — серверная часть: забирает данные из Meta Ads по токену из Vercel.
// Переменные окружения:
//   META_ACCESS_TOKEN  — токен системного пользователя (обязательно)
//   META_AD_ACCOUNT_ID — id кабинета (необязательно; иначе ищется кабинет «Target S-14»)
//   META_API_VERSION   — версия Graph API (необязательно, по умолчанию v24.0)
//   REPORT_KEY         — пароль для ссылки ?key=... (необязательно)

const API_VERSION = process.env.META_API_VERSION || 'v24.0';
const GRAPH = 'https://graph.facebook.com/' + API_VERSION;
const PRESETS = new Set(['today', 'yesterday', 'last_7d', 'last_14d', 'last_30d', 'this_month', 'last_month', 'maximum']);

const MSG = ['onsite_conversion.messaging_conversation_started_7d'];
const SITE = ['lead', 'offsite_conversion.fb_pixel_lead', 'onsite_web_lead'];

const num = (v) => (v == null || v === '' ? 0 : Number(v) || 0);
const r2 = (n) => Math.round(n * 100) / 100;

function act(actions, types) {
  if (!Array.isArray(actions)) return 0;
  for (const t of types) {
    const a = actions.find((x) => x.action_type === t);
    if (a) return num(a.value);
  }
  return 0;
}
const contacts = (row) => act(row.actions, MSG);
const leadsOf = (row) => contacts(row) + act(row.actions, SITE);

// Проект по названию кампании; кампании других клиентов в кабинете (null) в отчёт не попадают.
function brandOf(name) {
  const n = (name || '').toLowerCase();
  if (/акниет|акният|akniyet|akniet/.test(n)) return 'AKNIYET ENGLISH';
  if (/ниен?т|niet|nient/.test(n)) return 'NIET ENGLISH';
  if (/инглиш|english/.test(n)) return 'ENGLISH';
  return null;
}

function channelOf(name, objective, row) {
  const n = (name || '').toLowerCase();
  if (/whats|ватс|вотс|\bwa\b/.test(n)) return 'WhatsApp';
  if (/direct|директ|директа|инст|insta/.test(n)) return 'Direct';
  if (/сайт|site|лендинг|landing/.test(n)) return 'Сайт';
  if (/охват|reach|awareness/.test(n)) return 'Охват';
  if (/трафик|traffic/.test(n)) return 'Трафик';
  if (row) {
    if (contacts(row) > 0) return 'Переписки';
    if (act(row.actions, SITE) > 0) return 'Сайт';
  }
  return ({
    OUTCOME_AWARENESS: 'Охват', REACH: 'Охват', BRAND_AWARENESS: 'Охват',
    OUTCOME_TRAFFIC: 'Трафик', LINK_CLICKS: 'Трафик',
    OUTCOME_ENGAGEMENT: 'Переписки', MESSAGES: 'Переписки',
    OUTCOME_LEADS: 'Сайт', LEAD_GENERATION: 'Сайт', OUTCOME_SALES: 'Сайт', CONVERSIONS: 'Сайт'
  })[objective] || 'Кампания';
}

class MetaError extends Error {}

async function graph(path, params, token) {
  const url = new URL(path.startsWith('http') ? path : GRAPH + path);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  if (!url.searchParams.has('access_token')) url.searchParams.set('access_token', token);
  const r = await fetch(url, { cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = j.error || {};
    let msg = e.message || ('Meta вернула ошибку ' + r.status);
    if (e.code === 190) msg = 'Токен Meta недействителен или истёк: ' + msg;
    else if (e.code === 10 || e.code === 200 || e.code === 100 && /permission/i.test(msg)) msg = 'Нет доступа к кабинету (нужно разрешение ads_read): ' + msg;
    else if (e.code === 2635 || /version/i.test(msg)) msg = 'Устаревшая версия API — задайте META_API_VERSION: ' + msg;
    throw new MetaError(msg);
  }
  return j;
}

async function all(path, params, token) {
  const out = [];
  let j = await graph(path, params, token);
  for (let i = 0; i < 50; i++) {
    out.push(...(j.data || []));
    const next = j.paging && j.paging.next;
    if (!next) break;
    j = await graph(next, {}, token);
  }
  return out;
}

let cachedAccount = null;
async function accountId(token) {
  if (process.env.META_AD_ACCOUNT_ID) {
    const id = process.env.META_AD_ACCOUNT_ID.trim();
    return id.startsWith('act_') ? id : 'act_' + id;
  }
  if (cachedAccount) return cachedAccount;
  const list = await all('/me/adaccounts', { fields: 'name,account_id', limit: '200' }, token);
  if (!list.length) throw new MetaError('У токена нет доступа ни к одному рекламному кабинету.');
  const hit = list.find((a) => /s\s*-?\s*14/i.test(a.name || '')) || (list.length === 1 ? list[0] : null);
  if (!hit) throw new MetaError('Не нашёл кабинет «Target S-14». Доступные: ' + list.map((a) => a.name + ' (' + a.account_id + ')').join(', ') + '. Задайте META_AD_ACCOUNT_ID.');
  cachedAccount = hit.id;
  return hit.id;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const send = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); };

  try {
    const q = new URL(req.url, 'http://x').searchParams;
    const need = process.env.REPORT_KEY;
    if (need && q.get('key') !== need) return send(401, { error: 'Нужна ссылка с паролем (?key=...).' });

    const token = process.env.META_ACCESS_TOKEN;
    if (!token) return send(500, { error: 'Не задан META_ACCESS_TOKEN в настройках Vercel.' });

    const time = {};
    const since = q.get('since'), until = q.get('until');
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (since || until) {
      if (!iso.test(since || '') || !iso.test(until || '') || since > until) return send(400, { error: 'Неверный период.' });
      time.time_range = { since, until };
    } else {
      const p = q.get('period') || 'maximum';
      if (!PRESETS.has(p)) return send(400, { error: 'Неизвестный период: ' + p });
      time.date_preset = p;
    }

    const acc = await accountId(token);
    const ins = (extra) => all('/' + acc + '/insights', Object.assign({ limit: '500' }, time, extra), token);
    const base = 'spend,impressions,reach,clicks,actions';

    const [campInfo, campRows, acctRows, acctDaily, dailyRows, adRows, demoRows, geoRows] = await Promise.all([
      all('/' + acc + '/campaigns', { fields: 'name,objective,effective_status', limit: '500' }, token),
      ins({ level: 'campaign', fields: 'campaign_id,campaign_name,' + base }),
      ins({ level: 'account', fields: 'spend,impressions,reach' }),
      ins({ level: 'account', fields: 'spend,impressions,reach', time_increment: '1' }),
      ins({ level: 'campaign', fields: 'campaign_id,campaign_name,' + base, time_increment: '1' }),
      ins({ level: 'ad', fields: 'ad_id,ad_name,adset_name,campaign_id,campaign_name,spend,impressions,clicks,actions' }),
      ins({ level: 'campaign', fields: 'campaign_id,spend,actions', breakdowns: 'age,gender' }),
      ins({ level: 'campaign', fields: 'campaign_id,spend,actions,inline_link_clicks', breakdowns: 'region' })
    ]);

    const info = new Map(campInfo.map((c) => [c.id, c]));
    const meta = new Map();
    const camp = campRows.filter((r) => brandOf(r.campaign_name || (info.get(r.campaign_id) || {}).name)).map((r) => {
      const ci = info.get(r.campaign_id) || {};
      const name = r.campaign_name || ci.name || '';
      const row = {
        campaign_id: r.campaign_id,
        campaign: name,
        brand: brandOf(name),
        channel: channelOf(name, ci.objective, r),
        active: ci.effective_status === 'ACTIVE',
        leads: leadsOf(r),
        spend: r2(num(r.spend)),
        impressions: num(r.impressions),
        reach: num(r.reach),
        clicks: num(r.clicks)
      };
      meta.set(r.campaign_id, row);
      return row;
    });

    const acct = acctRows.map((r) => ({ spend: r2(num(r.spend)), impressions: num(r.impressions), reach: num(r.reach) }));
    const acctdaily = acctDaily.map((r) => ({ date: r.date_start, spend: r2(num(r.spend)), impressions: num(r.impressions), reach: num(r.reach) }));

    const mine = (r) => meta.has(r.campaign_id);
    const daily = dailyRows.filter(mine).map((r) => ({
      date: r.date_start,
      campaign_id: r.campaign_id,
      brand: meta.get(r.campaign_id).brand,
      leads: leadsOf(r),
      spend: num(r.spend),
      impressions: num(r.impressions),
      reach: num(r.reach),
      clicks: num(r.clicks)
    }));

    const ads = adRows.filter(mine).map((r) => {
      const c = meta.get(r.campaign_id);
      return {
        ad_id: r.ad_id,
        ad: r.ad_name,
        adset: r.adset_name,
        campaign_id: r.campaign_id,
        group: c.brand + ' · ' + c.channel,
        leads: leadsOf(r),
        spend: r2(num(r.spend)),
        impressions: num(r.impressions),
        clicks: num(r.clicks)
      };
    });

    // Креативы для объявлений с лидами
    const creatives = {};
    let creativesError = null;
    const top = ads.filter((a) => a.leads > 0).sort((a, b) => b.leads - a.leads).slice(0, 30).map((a) => a.ad_id);
    for (let i = 0; i < top.length; i += 25) {
      const part = top.slice(i, i + 25);
      try {
        const j = await graph('', { ids: part.join(','), fields: 'creative{object_type,body,title,effective_object_story_id,asset_feed_spec}' }, token);
        for (const id of part) {
          const cr = j[id] && j[id].creative;
          if (!cr) continue;
          const story = cr.effective_object_story_id || '';
          const m = /^(\d+)_(\d+)$/.exec(story);
          const bodies = cr.asset_feed_spec && cr.asset_feed_spec.bodies;
          creatives[id] = {
            type: ({ VIDEO: 'Видео', PHOTO: 'Фото', SHARE: 'Фото', STATUS: 'Текст' })[cr.object_type] || null,
            text: cr.body || (bodies && bodies[0] && bodies[0].text) || cr.title || null,
            post_url: m ? 'https://www.facebook.com/' + m[1] + '/posts/' + m[2] : null
          };
        }
      } catch (e) { creativesError = e.message; /* креативы необязательны */ }
    }

    const demo = demoRows.filter(mine).map((r) => ({
      campaign_id: r.campaign_id,
      gender: r.gender,
      age: r.age,
      leads: leadsOf(r),
      spend: num(r.spend)
    }));

    const geo = geoRows.filter(mine).map((r) => ({
      campaign_id: r.campaign_id,
      region: r.region,
      contacts: contacts(r),
      link_clicks: num(r.inline_link_clicks),
      spend: num(r.spend)
    }));

    send(200, { updated_at: new Date().toISOString(), account: acc, camp, acct, acctdaily, daily, ads, creatives, creatives_error: creativesError, demo, geo });
  } catch (e) {
    send(e instanceof MetaError ? 502 : 500, { error: e.message || String(e) });
  }
}
