// All settings come from environment variables (Render → your service → Environment).
// Nothing secret is ever sent to the browser or the app.
'use strict';

const env = process.env;
const bool = (v) => /^(1|true|yes|on)$/i.test(String(v || ''));

// Commercial mode: the app has a subscription, so only data sources whose terms allow
// commercial use are switched on. (Free sources for personal use only are switched off.)
const commercial = bool(env.COMMERCIAL);

const config = {
  commercial,
  appName: env.APP_NAME || 'Summer’s Flight',
  supportEmail: env.SUPPORT_EMAIL || '',
  companyName: env.COMPANY_NAME || env.APP_NAME || 'Summer’s Flight',

  // Weather forecast (Open-Meteo). With a paid API key, calls go to the customer servers.
  openMeteoKey: env.OPEN_METEO_API_KEY || '',

  // Apple Maps on the website and in the app: a MapKit JS token from developer.apple.com, limited to your
  // website's address. It's meant to be public (it only works on your site), so it's sent to the page.
  mapkitToken: env.MAPKIT_TOKEN || '',

  // Map background: ArcGIS (Esri) with a free ArcGIS Location Platform key (2M tiles/month free).
  arcgisKey: env.ARCGIS_API_KEY || '',

  // Live plane positions. adsb.lol's data is ODbL (commercial use allowed with credit).
  // airplanes.live and adsb.fi are for personal, non-commercial use, so commercial mode leaves them out.
  adsbSources: (env.ADSB_SOURCES || (commercial
    ? 'https://api.adsb.lol/v2'
    : 'https://api.adsb.lol/v2,https://api.airplanes.live/v2,https://opendata.adsb.fi/api/v2'))
    .split(',').map((s) => s.trim()).filter(Boolean),
  // OpenSky's free data is for non-commercial use only.
  openskyAllowed: !commercial,

  liveRadar: env.LIVE_RADAR || 'nexrad', // animated NOAA radar; set LIVE_RADAR=rainviewer for RainViewer (personal use only)

  // Behind Render's proxy the visitor's address is in X-Forwarded-For.
  trustProxy: env.TRUST_PROXY ? bool(env.TRUST_PROXY) : Boolean(env.RENDER),

  // Requests per minute per visitor (protects paid data plans from runaway use).
  rateLimitPerMin: Number(env.RATE_LIMIT_PER_MIN) || 60,
  lookupLimitPerMin: Number(env.LOOKUP_LIMIT_PER_MIN) || 20,

  // ---- iPhone app ----
  bundleId: env.APP_BUNDLE_ID || '',
  appStoreId: env.APP_STORE_ID || '',
  proProductIds: (env.PRO_PRODUCT_IDS || 'pro.monthly,pro.yearly').split(',').map((s) => s.trim()).filter(Boolean),
  // Lets testers use Pro features without paying (TestFlight / Xcode builds). Off in the real store.
  allowSandboxPurchases: env.ALLOW_SANDBOX_PURCHASES ? bool(env.ALLOW_SANDBOX_PURCHASES) : true,

  // Apple Maps look: 'dark' (default), 'light', or 'auto' (follows the phone's Dark Mode).
  mapStyle: ['dark', 'light', 'auto'].includes(String(env.MAP_STYLE || '').toLowerCase()) ? String(env.MAP_STYLE).toLowerCase() : 'dark',

  // Paywall. 'app' (default): only the iPhone app is limited for non-subscribers, the website stays fully free.
  // 'all': the website too. 'off': nobody is limited.
  paywall: ['off', 'app', 'all'].includes(String(env.PAYWALL || '').toLowerCase()) ? String(env.PAYWALL).toLowerCase() : 'app',
  // Give each phone its first flight with everything (off: people start Pro's 3-day free trial instead).
  freeFirstFlight: bool(env.FREE_FIRST_FLIGHT),
  // Any long random text. Signs the Pro passes the server hands out (without it they reset on restart).
  proSecret: env.PRO_SECRET || '',
  // Phones that get Pro free (you, Summer, testers). The ID is shown in the app under Settings.
  proTestDevices: (env.PRO_TEST_DEVICES || '').split(',').map((s) => s.trim()).filter(Boolean),

  // Apple push notifications (APNs), token-based. Key from developer.apple.com → Keys.
  apns: {
    keyId: env.APNS_KEY_ID || '',
    teamId: env.APNS_TEAM_ID || '',
    // Paste the whole .p8 file into APNS_KEY (line breaks are fine), or base64 of it into APNS_KEY_BASE64.
    key: env.APNS_KEY ? env.APNS_KEY.replace(/\\n/g, '\n')
      : env.APNS_KEY_BASE64 ? Buffer.from(env.APNS_KEY_BASE64, 'base64').toString('utf8') : '',
  },

  // Saved notification sign-ups. Without these, they live in memory (lost when the server restarts).
  // DATA_DIR: a Render persistent disk path, e.g. /var/data.   UPSTASH_*: a shared Redis (needed for 2+ servers).
  dataDir: env.DATA_DIR || '',
  upstashUrl: env.UPSTASH_REDIS_REST_URL || '',
  upstashToken: env.UPSTASH_REDIS_REST_TOKEN || '',
};

config.apns.enabled = Boolean(config.apns.keyId && config.apns.teamId && config.apns.key && config.bundleId);

// What the page needs to know (no secrets except the ArcGIS key, which is designed to be public
// and should be limited to your website's address in the ArcGIS dashboard).
function publicConfig() {
  const basemap = config.arcgisKey
    ? {
      url: `https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/light-gray/static/tile/{z}/{y}/{x}?token=${encodeURIComponent(config.arcgisKey)}`,
      darkUrl: `https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/dark-gray/static/tile/{z}/{y}/{x}?token=${encodeURIComponent(config.arcgisKey)}`,
      tileSize: 512, zoomOffset: -1,
      attribution: 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener">Esri</a> | Esri, TomTom, Garmin, © OpenStreetMap contributors',
    }
    : {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      darkUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      tileSize: 256, zoomOffset: 0,
      attribution: 'Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors',
    };
  return { appName: config.appName, commercial: config.commercial, liveRadar: config.liveRadar, basemap, notifications: config.apns.enabled, paywall: config.paywall, mapStyle: config.mapStyle, mapkitToken: config.mapkitToken || undefined };
}

module.exports = { config, publicConfig, bool };
