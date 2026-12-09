# Turbulence

An iPhone web app that answers "How bumpy will my flight be?"

- **Plan a trip**: enter From, To and the departure time from your ticket, up to 15 days ahead. You get a 1–5 bumpiness rating, a one-line summary, a takeoff, cruise and landing breakdown, and when to expect bumps.
- **Pilot reports**: a live feed of what pilots are reporting right now ("Moderate bumps · 35,000 ft · 60 mi NE of Denver · Boeing 737 · 4 min ago"). Newest first, updates every minute, and can be filtered to bumpy reports only or to reports near your trip.
- **Live flight**: enter a flight number (e.g. `DL173`). If it's in the air, it's tracked live with the forecast for the rest of the trip. If it hasn't taken off yet (up to ~2 days ahead, needs the FlightAware key), you get the forecast for its scheduled takeoff, and the page switches to live tracking by itself once it's airborne.
- **Future radar**: for planned and upcoming flights, the Weather radar switch shows forecast rain and storms for the flight's own hours, with a slider that moves the plane through the trip. US flights within ~15–18 h get NOAA's detailed HRRR simulated radar (via the Iowa Environmental Mesonet); otherwise a rougher GFS-based forecast is shown.

## Where the forecast comes from

- **Weather forecast** (NOAA GFS model via Open-Meteo, free): winds at every altitude along your route at the time you'll be there. Sharp changes in wind with height near the jet stream are the main cause of clear-air turbulence. The forecast also checks for thunderstorms, unstable air, and gusty winds at both airports.
- **Official turbulence forecast** (NOAA G-AIRMETs, US, now to +12 hours): forecasters' maps of where moderate turbulence is expected. Where the weather model shows bumps but forecasters don't expect any, the bumps are toned down to light; where both agree, it's moderate.
- **Strong or Severe** only appear when pilots actually report it nearby or there's an official warning. A weather model alone shows at most Moderate.
- **Live reports** (NOAA Aviation Weather Center): every pilot report of turbulence from the last 3 hours (plus smooth-ride reports at cruising height) and official turbulence and thunderstorm warnings. These are used for flights leaving within the next few hours: reports within about 170 miles and 6,000 ft count, and smoother reports pull a bumpy forecast down as well as bumpier ones pushing it up. They refresh every 5 minutes.
- **Weather radar** (RainViewer, free for personal use): rain and storms from the last few minutes, as an optional map layer.
- **Live positions and routes** (adsb.lol, with airplanes.live and adsb.fi as backups; OpenSky as a last resort). Free, no key needed, and they work from hosting services like Render.

Confidence is highest on the day of travel and drops for trips more than 2–4 days out. Turbulence can't be predicted perfectly, so this is for peace of mind, not flight operations.

## Airports

Any 3-letter airport code on a ticket works worldwide, from a built-in list of 5,300+ airports (OurAirports, public domain). Smaller US airports not in the list are looked up from NOAA.

## Run it on your Mac

You need Node.js 18 or newer (nodejs.org → macOS Installer). Then, in Terminal:

```
cd ~/Downloads/turbulence-app
node server.js
```

Leave Terminal open. It prints an address like `http://192.168.1.23:3000`.

## Open it on your iPhone

1. Connect your iPhone to the same Wi‑Fi as your Mac.
2. In Safari, type the address Terminal printed (`http://192.168.x.x:3000`).
3. Optional: tap Share → **Add to Home Screen**. It then opens like an app.

It only works while your Mac is on, awake, and running `node server.js`, and while your iPhone is on the same Wi‑Fi. To use it anywhere, it needs hosting online.

## Optional: real flight paths (FlightAware, paid)

With a FlightAware AeroAPI key, Live flight shows the plane's **actual track** since takeoff and the airline's **filed flight plan** ahead, and the turbulence forecast follows that real route. The Personal plan has no monthly fee and includes $5 of free usage a month. This app uses about 3 lookups per tracked flight (cached).

1. Sign up at flightaware.com/aeroapi (Personal tier) and create an API key.
2. On Render: your service → **Environment** → **Add Environment Variable**: `FLIGHTAWARE_API_KEY` = your key → **Save**.
   On your Mac instead: `FLIGHTAWARE_API_KEY=your-key node server.js`

Without a key, everything still works and the paths are estimated.

## Optional: more live-flight lookups

Without an account, OpenSky allows about 400 lookups a day. A free account raises that to 4,000 and allows 15‑second updates. Create an API client on your OpenSky account page, then start the server like this:

```
OPENSKY_CLIENT_ID=your-id OPENSKY_CLIENT_SECRET=your-secret node server.js
```

## Files

- `server.js`: web server; fetches and caches all the data
- `lib/plan.js`: flight path, bumpiness scoring and the plain-English summary
- `lib/weather.js`: weather forecast along the route
- `lib/normalize.js`: pilot reports and warnings
- `public/`: the iPhone web app
- `test/`: offline tests (`node test/test.js`)

## App Store mode (iPhone app with a subscription)

Set these on Render (your service → Environment). Without them the site runs as a personal project, exactly as before.

| Setting | What it's for |
|---|---|
| `MAPKIT_TOKEN` | Apple Maps: a MapKit JS token from developer.apple.com, limited to your website's address. Without it, the regular map is used. |
| `MAP_STYLE` | Apple Maps look: `dark` (default), `light`, or `auto` (follows the phone's Dark Mode). |
| `PAYWALL` | `app` (default): in the iPhone app, people without Pro see the overall rating and how many bumpy patches, with the map blurred; their first flight shows everything. The website in a browser stays free. `all`: the website too. `off`: no limits. |
| `PRO_SECRET` | Any long random text. Signs the Pro passes. Without it, passes reset when the server restarts (the app quietly gets a new one). |
| `PRO_TEST_DEVICES` | Phone IDs that get Pro free (you, Summer, testers), separated by commas. The ID is in the app under Settings → Phone ID. |
| `FREE_FIRST_FLIGHT` | `1` gives each phone its first flight with everything. Off by default: people start Pro's 3-day free trial instead (set the trial up in App Store Connect). |
| `COMMERCIAL` = `1` | Uses only data sources that allow commercial use (needed because the app has a subscription). |
| `APP_NAME` | The app's public name, shown on the site and in the app. |
| `SUPPORT_EMAIL` | Shown on the Support, Privacy and Terms pages. |
| `OPEN_METEO_API_KEY` | Paid weather-forecast plan (required for commercial use). |
| `ARCGIS_API_KEY` | Map background (free ArcGIS Location Platform account; 2M map tiles a month free). |
| `FLIGHTAWARE_API_KEY` | Your FlightAware key, on the Standard tier for a public app. |
| `APP_BUNDLE_ID` | The app's bundle ID from Xcode, e.g. `com.justinroberts.turbulenceguide`. |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY` | Apple push-notification key (paste the whole .p8 file into `APNS_KEY`). |
| `PRO_PRODUCT_IDS` | Subscription product IDs (default `pro.monthly,pro.yearly`). |
| `ALLOW_SANDBOX_PURCHASES` | `1` while testing with TestFlight; set to `0` after launch. |
| `DATA_DIR` | A Render persistent disk path (e.g. `/var/data`) so flight alerts survive restarts. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Shared storage, only needed when running 2+ servers. |

Pages for the App Store: `/privacy`, `/terms`, `/support`, `/about`. Health check: `/healthz`. Status: `/api/status`.

Tests: `npm test`.
