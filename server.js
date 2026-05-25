const express    = require('express');
const cors       = require('cors');
const { Pool }   = require('pg');
const fetch      = require('node-fetch');

const app  = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'changeme';
const ACTIVE_SECONDS     = 90;

app.use(cors({
  origin: ['https://www.selluminate.com', 'https://selluminate.com'],
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-dashboard-password'],
}));
app.options('*', cors({
  origin: ['https://www.selluminate.com', 'https://selluminate.com'],
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-dashboard-password'],
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── DB SETUP ──────────────────────────────────────────────────────────────────

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS smt_visits (
      id              BIGSERIAL PRIMARY KEY,
      session_id      VARCHAR(64) NOT NULL,
      ip              VARCHAR(45),
      country         VARCHAR(100),
      country_code    VARCHAR(10),
      city            VARCHAR(100),
      region          VARCHAR(100),
      isp             VARCHAR(200),
      latitude        DECIMAL(10,6),
      longitude       DECIMAL(10,6),
      device_type     VARCHAR(20),
      browser         VARCHAR(100),
      os              VARCHAR(100),
      screen_width    INT,
      screen_height   INT,
      referrer        TEXT,
      referrer_source VARCHAR(100),
      utm_source      VARCHAR(100),
      utm_medium      VARCHAR(100),
      utm_campaign    VARCHAR(100),
      utm_content     VARCHAR(100),
      landing_page    TEXT,
      current_page    TEXT,
      current_page_title VARCHAR(255),
      exit_page       TEXT,
      pages_viewed    INT DEFAULT 1,
      total_time_seconds INT DEFAULT 0,
      bounced         SMALLINT DEFAULT 1,
      last_heartbeat  TIMESTAMPTZ DEFAULT NOW(),
      first_seen      TIMESTAMPTZ DEFAULT NOW(),
      last_seen       TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_smt_session   ON smt_visits(session_id);
    CREATE INDEX IF NOT EXISTS idx_smt_date      ON smt_visits(first_seen);
    CREATE INDEX IF NOT EXISTS idx_smt_heartbeat ON smt_visits(last_heartbeat);

    CREATE TABLE IF NOT EXISTS smt_events (
      id           BIGSERIAL PRIMARY KEY,
      session_id   VARCHAR(64) NOT NULL,
      event_type   VARCHAR(50),
      page_url     TEXT,
      page_title   VARCHAR(255),
      element_tag  VARCHAR(50),
      element_text VARCHAR(500),
      element_href TEXT,
      click_x      INT,
      click_y      INT,
      viewport_w   INT,
      viewport_h   INT,
      scroll_depth INT,
      time_on_page INT,
      extra_data   TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_smt_ev_session ON smt_events(session_id);
    CREATE INDEX IF NOT EXISTS idx_smt_ev_type    ON smt_events(event_type);
    CREATE INDEX IF NOT EXISTS idx_smt_ev_date    ON smt_events(created_at);
  `);
  console.log('DB ready');
}

// ── HELPERS ───────────────────────────────────────────────────────────────────

function getBrowser(ua = '') {
  if (ua.includes('Edg'))     return 'Edge';
  if (ua.includes('Chrome'))  return 'Chrome';
  if (ua.includes('Firefox')) return 'Firefox';
  if (ua.includes('Safari'))  return 'Safari';
  if (ua.includes('Opera'))   return 'Opera';
  return 'Other';
}

function getOS(ua = '') {
  if (ua.includes('Windows'))  return 'Windows';
  if (ua.includes('iPhone'))   return 'iOS';
  if (ua.includes('iPad'))     return 'iPadOS';
  if (ua.includes('Mac OS X')) return 'macOS';
  if (ua.includes('Android'))  return 'Android';
  if (ua.includes('Linux'))    return 'Linux';
  return 'Other';
}

function getRealIP(req) {
  const candidates = [
    req.headers['cf-connecting-ip'],
    req.headers['x-real-ip'],
    (req.headers['x-forwarded-for'] || '').split(',')[0],
    req.socket.remoteAddress,
  ];
  for (const raw of candidates) {
    if (raw && raw.trim()) return raw.trim();
  }
  return '';
}

const geoCache = new Map();
async function getGeo(ip) {
  if (!ip || ip === '127.0.0.1' || ip.startsWith('192.168') || ip.startsWith('10.') || ip === '::1') {
    return { country: 'Local', country_code: 'LO', city: 'Local', region: '', isp: 'Local Network', lat: null, lon: null };
  }
  if (geoCache.has(ip)) return geoCache.get(ip);
  try {
    const r = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,regionName,city,isp,lat,lon`, { timeout: 3000 });
    const d = await r.json();
    if (d.status === 'success') {
      const result = { country: d.country, country_code: d.countryCode, city: d.city, region: d.regionName, isp: d.isp, lat: d.lat, lon: d.lon };
      geoCache.set(ip, result);
      setTimeout(() => geoCache.delete(ip), 86400000);
      return result;
    }
  } catch (e) {}
  return {};
}

// ── TRACK VISIT ───────────────────────────────────────────────────────────────

app.post('/api/visit', async (req, res) => {
  res.sendStatus(200);
  const b   = req.body;
  const sid = b.session_id;
  if (!sid) return;

  const existing = await pool.query('SELECT id FROM smt_visits WHERE session_id=$1', [sid]);
  if (existing.rows.length) {
    await pool.query(
      `UPDATE smt_visits SET last_seen=NOW(), last_heartbeat=NOW(),
       pages_viewed=pages_viewed+1, bounced=0,
       current_page=$1, current_page_title=$2 WHERE session_id=$3`,
      [b.current_page, b.current_page_title, sid]
    );
    return;
  }

  const ip  = getRealIP(req);
  const geo = await getGeo(ip);
  const ua  = req.headers['user-agent'] || '';

  await pool.query(
    `INSERT INTO smt_visits
     (session_id,ip,country,country_code,city,region,isp,latitude,longitude,
      device_type,browser,os,screen_width,screen_height,
      referrer,referrer_source,utm_source,utm_medium,utm_campaign,utm_content,
      landing_page,current_page,current_page_title,bounced,last_heartbeat,first_seen,last_seen)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,1,NOW(),NOW(),NOW())`,
    [sid, ip, geo.country||'', geo.country_code||'', geo.city||'', geo.region||'', geo.isp||'',
     geo.lat||null, geo.lon||null,
     b.device_type, getBrowser(ua), getOS(ua),
     parseInt(b.screen_width)||0, parseInt(b.screen_height)||0,
     b.referrer||'', b.referrer_source||'',
     b.utm_source||'', b.utm_medium||'', b.utm_campaign||'', b.utm_content||'',
     b.landing_page||'', b.current_page||'', b.current_page_title||'']
  );
});

// ── TRACK EVENT ───────────────────────────────────────────────────────────────

app.post('/api/event', async (req, res) => {
  res.sendStatus(200);
  const b = req.body;
  if (!b.session_id) return;
  await pool.query(
    `INSERT INTO smt_events
     (session_id,event_type,page_url,page_title,element_tag,element_text,element_href,
      click_x,click_y,viewport_w,viewport_h,scroll_depth,time_on_page,extra_data)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [b.session_id, b.event_type||'', b.page_url||'', b.page_title||'',
     b.element_tag||'', b.element_text||'', b.element_href||'',
     parseInt(b.click_x)||0, parseInt(b.click_y)||0,
     parseInt(b.viewport_w)||0, parseInt(b.viewport_h)||0,
     parseInt(b.scroll_depth)||0, parseInt(b.time_on_page)||0,
     b.extra_data||'']
  );
  if (parseInt(b.time_on_page) > 0) {
    await pool.query(
      'UPDATE smt_visits SET total_time_seconds=total_time_seconds+$1, last_seen=NOW() WHERE session_id=$2',
      [parseInt(b.time_on_page), b.session_id]
    );
  }
});

// ── HEARTBEAT ─────────────────────────────────────────────────────────────────

app.post('/api/heartbeat', async (req, res) => {
  res.sendStatus(200);
  const b = req.body;
  if (!b.session_id) return;
  await pool.query(
    'UPDATE smt_visits SET last_heartbeat=NOW(), last_seen=NOW(), current_page=$1, current_page_title=$2 WHERE session_id=$3',
    [b.current_page||'', b.current_page_title||'', b.session_id]
  );
});

// ── EXIT ──────────────────────────────────────────────────────────────────────

app.post('/api/exit', async (req, res) => {
  res.sendStatus(200);
  const b = req.body;
  if (!b.session_id) return;
  await pool.query(
    'UPDATE smt_visits SET exit_page=$1, total_time_seconds=$2, last_seen=NOW() WHERE session_id=$3',
    [b.exit_page||'', parseInt(b.total_time)||0, b.session_id]
  );
});

// ── LIVE STATS (dashboard) ────────────────────────────────────────────────────

app.get('/api/stats', async (req, res) => {
  if (req.headers['x-dashboard-password'] !== DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const range = parseInt(req.query.range) || 7;
  const since = new Date(Date.now() - range * 86400000).toISOString();

  const [
    total, bounced, uniqueIPs, clicks, rageClicks, avgTime,
    mobile, desktop, tablet, activeSessions,
    recent, referrers, countries, pages, exits, topClicks, browsers, daily
  ] = await Promise.all([
    pool.query('SELECT COUNT(*) FROM smt_visits WHERE first_seen>=$1', [since]),
    pool.query('SELECT COUNT(*) FROM smt_visits WHERE first_seen>=$1 AND bounced=1', [since]),
    pool.query('SELECT COUNT(DISTINCT ip) FROM smt_visits WHERE first_seen>=$1', [since]),
    pool.query("SELECT COUNT(*) FROM smt_events WHERE event_type='click' AND created_at>=$1", [since]),
    pool.query("SELECT COUNT(*) FROM smt_events WHERE event_type='rage_click' AND created_at>=$1", [since]),
    pool.query('SELECT AVG(total_time_seconds) FROM smt_visits WHERE first_seen>=$1 AND total_time_seconds>0', [since]),
    pool.query("SELECT COUNT(*) FROM smt_visits WHERE device_type='mobile' AND first_seen>=$1", [since]),
    pool.query("SELECT COUNT(*) FROM smt_visits WHERE device_type='desktop' AND first_seen>=$1", [since]),
    pool.query("SELECT COUNT(*) FROM smt_visits WHERE device_type='tablet' AND first_seen>=$1", [since]),
    pool.query(`SELECT session_id,ip,city,country,device_type,browser,os,referrer_source,current_page,current_page_title,pages_viewed,total_time_seconds,first_seen,last_heartbeat FROM smt_visits WHERE last_heartbeat >= NOW() - INTERVAL '${ACTIVE_SECONDS} seconds' ORDER BY last_heartbeat DESC`),
    pool.query('SELECT session_id,ip,city,country,device_type,browser,os,referrer_source,landing_page,current_page,exit_page,total_time_seconds,pages_viewed,bounced,first_seen,last_heartbeat FROM smt_visits WHERE first_seen>=$1 ORDER BY first_seen DESC LIMIT 25', [since]),
    pool.query('SELECT referrer_source, COUNT(*) as cnt FROM smt_visits WHERE first_seen>=$1 GROUP BY referrer_source ORDER BY cnt DESC LIMIT 8', [since]),
    pool.query("SELECT country, COUNT(*) as cnt FROM smt_visits WHERE first_seen>=$1 AND country!='' GROUP BY country ORDER BY cnt DESC LIMIT 8", [since]),
    pool.query("SELECT page_url, COUNT(*) as cnt FROM smt_events WHERE event_type='pageview' AND created_at>=$1 GROUP BY page_url ORDER BY cnt DESC LIMIT 8", [since]),
    pool.query("SELECT exit_page, COUNT(*) as cnt FROM smt_visits WHERE first_seen>=$1 AND exit_page IS NOT NULL AND exit_page!='' GROUP BY exit_page ORDER BY cnt DESC LIMIT 6", [since]),
    pool.query("SELECT element_text, element_href, COUNT(*) as cnt FROM smt_events WHERE event_type='click' AND created_at>=$1 AND element_text!='' GROUP BY element_text,element_href ORDER BY cnt DESC LIMIT 8", [since]),
    pool.query('SELECT browser, COUNT(*) as cnt FROM smt_visits WHERE first_seen>=$1 GROUP BY browser ORDER BY cnt DESC', [since]),
    pool.query('SELECT DATE(first_seen) as day, COUNT(*) as cnt FROM smt_visits WHERE first_seen>=$1 GROUP BY day ORDER BY day ASC', [since]),
  ]);

  const t = parseInt(total.rows[0].count);
  const b2 = parseInt(bounced.rows[0].count);

  res.json({
    active_now:      activeSessions.rows.length,
    active_sessions: activeSessions.rows,
    total_visits:    t,
    unique_ips:      parseInt(uniqueIPs.rows[0].count),
    total_clicks:    parseInt(clicks.rows[0].count),
    rage_clicks:     parseInt(rageClicks.rows[0].count),
    avg_time:        Math.round(parseFloat(avgTime.rows[0].avg) || 0),
    bounce_rate:     t > 0 ? Math.round((b2 / t) * 100) : 0,
    mobile:          parseInt(mobile.rows[0].count),
    desktop:         parseInt(desktop.rows[0].count),
    tablet:          parseInt(tablet.rows[0].count),
    recent:          recent.rows,
    top_referrers:   referrers.rows,
    top_countries:   countries.rows,
    top_pages:       pages.rows,
    top_exits:       exits.rows,
    top_clicks:      topClicks.rows,
    browsers:        browsers.rows,
    daily:           daily.rows,
  });
});

// ── CSV EXPORT ────────────────────────────────────────────────────────────────

app.get('/api/export/sessions', async (req, res) => {
  if (req.headers['x-dashboard-password'] !== DASHBOARD_PASSWORD) return res.status(401).end();
  const rows = (await pool.query('SELECT * FROM smt_visits ORDER BY first_seen DESC')).rows;
  const headers = ['Session ID','First Seen','Last Seen','IP','City','Region','Country','ISP','Device','Browser','OS','Referrer','Landing Page','Exit Page','Pages Viewed','Duration (s)','Bounced'];
  const csv = [headers, ...rows.map(r => [
    r.session_id, r.first_seen, r.last_seen, r.ip, r.city, r.region, r.country, r.isp,
    r.device_type, r.browser, r.os, r.referrer_source, r.landing_page, r.exit_page,
    r.pages_viewed, r.total_time_seconds, r.bounced ? 'Yes' : 'No'
  ])].map(row => row.map(v => `"${(v||'').toString().replace(/"/g,'""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=selluminate_sessions_${new Date().toISOString().slice(0,10)}.csv`);
  res.send(csv);
});

app.get('/api/export/events', async (req, res) => {
  if (req.headers['x-dashboard-password'] !== DASHBOARD_PASSWORD) return res.status(401).end();
  const rows = (await pool.query('SELECT * FROM smt_events ORDER BY created_at DESC')).rows;
  const headers = ['Time','Session ID','Event Type','Page URL','Element Text','Element Tag','Href','Click X','Click Y','Viewport','Scroll %','Time on Page'];
  const csv = [headers, ...rows.map(r => [
    r.created_at, r.session_id, r.event_type, r.page_url,
    r.element_text, r.element_tag, r.element_href,
    r.click_x, r.click_y,
    r.viewport_w ? `${r.viewport_w}x${r.viewport_h}` : '',
    r.scroll_depth, r.time_on_page
  ])].map(row => row.map(v => `"${(v||'').toString().replace(/"/g,'""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=selluminate_events_${new Date().toISOString().slice(0,10)}.csv`);
  res.send(csv);
});

app.get('/health', (_, res) => res.send('ok'));

initDB().then(() => {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => console.log(`Tracker API running on ${PORT}`));
});
