// Atlantic Aviation WATCH — Cloudflare Worker

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const GEOJSON = { ...CORS, 'Content-Type': 'application/json' };
const TEXT    = { ...CORS, 'Content-Type': 'text/plain' };
const UA = 'AtlanticAviation-WATCH/1.0 (ops@atlanticaviation.com)';
const WORKER_BUILD = '89';

// Relay an upstream response WITHOUT laundering failures into HTTP 200.
// Before v46 every route returned 200 regardless of upstream status, and the app
// read an error body as "no features", which rendered as an all-clear (eval C2-2).
// ArcGIS MapServers report failures as HTTP 200 with an {"error":{...}} body, so
// that shape is also converted to 502.
async function relay(res, headers) {
  const st = res.status;
  const h = { ...headers, 'X-Upstream-Status': String(st), 'X-Watch-Worker': WORKER_BUILD };
  if (st === 204 || st === 205 || st === 304) return new Response(null, { status: st, headers: h });
  const body = await res.text();
  if (res.ok && body && body.charAt(0) === '{') {
    try {
      const j = JSON.parse(body);
      if (j && j.error && !Array.isArray(j.features)) {
        return new Response(JSON.stringify({ error: 'upstream error', detail: j.error, features: [] }), { status: 502, headers: h });
      }
    } catch (e) { /* not JSON: pass through */ }
  }
  return new Response(body, { status: st, headers: h });
}
// Thrown fetch: 502, with an empty-shaped body so a consumer that ignores the
// status still parses it, while every consumer that checks r.ok sees the failure.
function failed(headers, emptyBody, e) {
  const h = { ...headers, 'X-Watch-Worker': WORKER_BUILD };
  let body = emptyBody;
  try { const o = JSON.parse(emptyBody); if (o && !Array.isArray(o)) { o.error = 'upstream fetch failed'; body = JSON.stringify(o); } } catch (x) {}
  return new Response(body, { status: 502, headers: h });
}

const handler = {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const url  = new URL(request.url);
    const type = url.searchParams.get('type');

    if (type === 'spc') {
      const lat = parseFloat(url.searchParams.get('lat'));
      const lon = parseFloat(url.searchParams.get('lon'));
      const day = url.searchParams.get('day') || '1';
      if (isNaN(lat) || isNaN(lon)) return new Response(JSON.stringify({}), { headers: GEOJSON });
      // Days 4-8 are probabilistic-only and have no categorical layer. Falling
      // back to ||1 here would hand back Day 1 data labelled as day 4+, so the
      // point endpoint refuses instead; use type=spcpoly&day=N for days 4-8.
      const LAYER = { '1':1, '2':9, '3':17 };
      if (!LAYER[day]) return new Response(JSON.stringify({ cat:{}, torn:{}, hail:{}, wind:{}, note:'categorical outlook is days 1-3 only' }), { headers: GEOJSON });
      const TORN  = { '1':3, '2':11 };
      const HAIL  = { '1':5, '2':13 };
      const WIND  = { '1':7, '2':15 };
      const bbox = `${lon-0.25},${lat-0.25},${lon+0.25},${lat+0.25}`;
      const base = 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer';
      const qs   = `geometry=${encodeURIComponent(bbox)}&geometryType=esriGeometryEnvelope&spatialRel=esriSpatialRelIntersects&outFields=LABEL,LABEL2,DN&returnGeometry=false&f=json`;
      try {
        const reqs = [fetch(`${base}/${LAYER[day]||1}/query?${qs}`, { headers: { 'User-Agent': UA } })];
        if (TORN[day]) reqs.push(fetch(`${base}/${TORN[day]}/query?${qs}`, { headers: { 'User-Agent': UA } }));
        if (HAIL[day]) reqs.push(fetch(`${base}/${HAIL[day]}/query?${qs}`, { headers: { 'User-Agent': UA } }));
        if (WIND[day]) reqs.push(fetch(`${base}/${WIND[day]}/query?${qs}`, { headers: { 'User-Agent': UA } }));
        const responses = await Promise.all(reqs);
        const [catRes, tornRes, hailRes, windRes] = await Promise.all(responses.map(r => r.json().catch(() => ({ error: 'bad json' }))));
        // A failed categorical query used to come back as 200 with cat:{error},
        // which the app read as "No Risk". It is now a 502 the app records as an error.
        if (!responses[0].ok || !catRes || catRes.error || !Array.isArray(catRes.features)) {
          return new Response(JSON.stringify({ error: 'SPC categorical query failed', upstream: responses[0].status }),
            { status: 502, headers: { ...GEOJSON, 'X-Watch-Worker': WORKER_BUILD } });
        }
        const ok = o => (o && !o.error) ? o : {};
        return new Response(JSON.stringify({ cat: catRes, torn: ok(tornRes), hail: ok(hailRes), wind: ok(windRes) }),
          { headers: { ...GEOJSON, 'X-Watch-Worker': WORKER_BUILD } });
      } catch(e) {
        return failed(GEOJSON, JSON.stringify({ cat:{}, torn:{}, hail:{}, wind:{} }), e);
      }
    }

    if (type === 'spcprobpoly') {
      const layer = url.searchParams.get('layer') || '2';
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer/${layer}/query?where=1%3D1&outFields=DN&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'spcpoly') {
      const day = url.searchParams.get('day') || '1';
      // Days 1-3 are categorical outlooks; days 4-8 are probabilistic (field dn
      // = 15 or 30 percent). Both live in the same MapServer, so one endpoint
      // covers the whole 8-day convective picture.
      const LAYER = { '1':1, '2':9, '3':17, '4':21, '5':22, '6':23, '7':24, '8':25 };
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer/${LAYER[day]||1}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'text') {
      const product = url.searchParams.get('product') || 'PTSDY1';
      const URLS = {
        PTSDY1: 'https://www.spc.noaa.gov/products/outlook/day1otlk.txt',
        PTSDY2: 'https://www.spc.noaa.gov/products/outlook/day2otlk.txt',
        PTSDY3: 'https://www.spc.noaa.gov/products/outlook/day3otlk.txt',
      };
      try {
        const res = await fetch(URLS[product] || URLS.PTSDY1, { headers: { 'User-Agent': UA } });
        const text = await res.text();
        return new Response(JSON.stringify({ productText: text }), { headers: GEOJSON });
      } catch(e) { return new Response(JSON.stringify({ productText: '' }), { headers: GEOJSON }); }
    }

    if (type === 'nwspoly') {
      const area = url.searchParams.get('area');
      if (!area) return new Response('Missing area', { status: 400, headers: CORS });
      try {
        const res = await fetch(`https://api.weather.gov/alerts/active?area=${area}&status=actual`,
          { headers: { 'User-Agent': UA, 'Accept': 'application/geo+json' } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'activefire') {
      try {
        // NIFC WFIGS current fire perimeters -- large fires updated twice daily
        const res = await fetch(
          'https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters_Current/FeatureServer/0/query?where=GISAcres%3E100&outFields=IncidentName,GISAcres,DiscoveryAcres,PercentContained,ModifiedOnDateTime_dt&returnGeometry=true&outSR=4326&f=geojson&resultRecordCount=200',
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 1800, cacheEverything: true } }
        );
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'firepoly') {
      const day = url.searchParams.get('day') || '1';
      // Day 1/2 are the 'Outlook' layers (dn 5/8/10). Days 3-8 are the 'Winds and Low
      // Humidity' layers (label '0.40'/'0.70'); the dry-thunderstorm layers are not drawn.
      const LAYER = { '1':1, '2':4, '3':8, '4':11, '5':14, '6':17, '7':20, '8':23 };
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/fire_weather/SPC_firewx/MapServer/${LAYER[day]||1}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'wpcpoly') {
      // ERO layers: 0..4 = Excessive Rainfall Day 1..5 (verified against the live MapServer)
      const eroDay = url.searchParams.get('day') || '1';
      const EROL = { '1':0, '2':1, '3':2, '4':3, '5':4 };
      if (!(eroDay in EROL)) return new Response(JSON.stringify({features:[]}), { headers: GEOJSON });
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/hazards/wpc_precip_hazards/MapServer/${EROL[eroDay]}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'winterpoly') {
      // WSSI Overall Impact: layers 1/2/3 = Day 1/2/3 (verified). No Day 4+ product.
      const wDay = url.searchParams.get('day') || '1';
      const WSSIL = { '1':1, '2':2, '3':3 };
      if (!(wDay in WSSIL)) return new Response(JSON.stringify({features:[]}), { headers: GEOJSON });
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/wpc_wssi/MapServer/${WSSIL[wDay]}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    // v79: WPC probabilistic winter precipitation (verified layers: Day 1 = 1,2,3,4; Day 2 = 6,7,8,9; Day 3 = 11,12,13,14;
    // order snow >= 4 in, >= 8 in, >= 12 in, ice > 0.25 in). Fields: outlook, dn, valid_time, issue_time.
    if (type === 'winterprob') {
      const pDay = url.searchParams.get('day') || '1';
      const pKey = url.searchParams.get('p') || 'snow4';
      const BASE = { '1': 1, '2': 6, '3': 11 }, OFF = { snow4: 0, snow8: 1, snow12: 2, ice: 3 };
      if (!(pDay in BASE) || !(pKey in OFF)) return new Response(JSON.stringify({features:[]}), { headers: GEOJSON });
      try {
        const res = await fetch(`https://mapservices.weather.noaa.gov/vector/rest/services/precip/wpc_prob_winter_precip/MapServer/${BASE[pDay] + OFF[pKey]}/query?where=1%3D1&outFields=outlook,dn,valid_time,issue_time&returnGeometry=true&outSR=4326&f=geojson`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 600, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    // v79: MRMS radar-only QPE at a point. properties.Values[0] is the total for the rendered period.
    // Build 89: the service says inches but the values are MILLIMETRES (service maxValues 118.7; 1 Dec 2026 LA storm
    // read 36.1 / 46.1 / 50.7 at LAX / LGB / BUR against 1.60 / 2.07 / 1.93 in from an independent source). Convert, and
    // treat negatives (MRMS missing flags) and anything above MRMS_MAX_IN as no data rather than show an impossible total.
    // catalogItems carries idp_validendtime (epoch ms). Coverage CONUS, Alaska, Hawaii, Puerto Rico.
    if (type === 'mrms') {
      const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
      const hrs = { '1': 'rft_1hr', '3': 'rft_3hr', '6': 'rft_6hr', '12': 'rft_12hr', '24': 'rft_24hr', '48': 'rft_48hr', '72': 'rft_72hr' }[url.searchParams.get('hours') || '24'];
      if (isNaN(lat) || isNaN(lon) || !hrs) return new Response(JSON.stringify({ error: 'bad request' }), { status: 400, headers: GEOJSON });
      const q = 'geometry=' + encodeURIComponent(JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }))
        + '&geometryType=esriGeometryPoint&renderingRule=' + encodeURIComponent(JSON.stringify({ rasterFunction: hrs }))
        + '&returnCatalogItems=true&returnGeometry=false&f=json';
      try {
        const res = await fetch('https://mapservices.weather.noaa.gov/raster/rest/services/obs/mrms_qpe/ImageServer/identify?' + q,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        if (!res.ok) return new Response(JSON.stringify({ error: 'upstream', status: res.status }), { status: 502, headers: GEOJSON });
        const j = await res.json();
        if (j && j.error) return new Response(JSON.stringify({ error: 'upstream error' }), { status: 502, headers: GEOJSON });
        const v = j && j.properties && j.properties.Values && j.properties.Values[0];
        const mm = (v === undefined || v === 'NoData' || v === '') ? NaN : parseFloat(v);
        const MRMS_MAX_IN = { 1: 8, 3: 12, 6: 15, 12: 20, 24: 25, 48: 35, 72: 45 }[Number(url.searchParams.get('hours') || 24)] || 25;
        let num = isNaN(mm) || mm < 0 ? NaN : Math.round(mm / 25.4 * 100) / 100;
        if (num > MRMS_MAX_IN) num = NaN;
        const f0 = j && j.catalogItems && j.catalogItems.features && j.catalogItems.features[0];
        const endMs = f0 && f0.attributes ? f0.attributes.idp_validendtime : null;
        return new Response(JSON.stringify({ inches: isNaN(num) ? null : num, validEnd: endMs, hours: Number(url.searchParams.get('hours') || 24), nodata: isNaN(num) }),
          { headers: { ...GEOJSON, 'X-Watch-Worker': WORKER_BUILD } });
      } catch(e) { return new Response(JSON.stringify({ error: 'fetch_failed' }), { status: 502, headers: GEOJSON }); }
    }

    if (type === 'nearbymetar') {
      const lat = url.searchParams.get('lat');
      const lon = url.searchParams.get('lon');
      if (!lat || !lon) return new Response('Missing lat/lon', { status: 400, headers: CORS });
      try {
        // Step 1: get nearest obs stations via NWS points API
        const ptRes = await fetch(`https://api.weather.gov/points/${parseFloat(lat).toFixed(4)},${parseFloat(lon).toFixed(4)}`,
          { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
        if (!ptRes.ok) return new Response('[]', { headers: CORS });
        const pt = await ptRes.json();
        const obsUrl = pt.properties?.observationStations;
        if (!obsUrl) return new Response('[]', { headers: CORS });
        // Step 2: get ordered list of nearest stations
        const stRes = await fetch(obsUrl, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
        if (!stRes.ok) return new Response('[]', { headers: CORS });
        const stData = await stRes.json();
        const icaos = (stData.features || []).slice(0, 5).map(f => f.properties.stationIdentifier).filter(Boolean);
        if (!icaos.length) return new Response('[]', { headers: CORS });
        // Step 3: fetch METARs for those stations
        const metarRes = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icaos.join(',')}&format=json&taf=false`,
          { headers: { 'User-Agent': UA }, cf: { cacheEverything: false } });
        if (!metarRes.ok) return new Response('[]', { headers: CORS });
        return new Response(await metarRes.text(), { headers: CORS });
      } catch(e) { return new Response('[]', { headers: CORS }); }
    }

    if (type === 'metar') {
      const icao = url.searchParams.get('icao');
      if (!icao) return new Response('Missing icao', { status: 400, headers: CORS });
      try {
        const res = await fetch(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json&taf=false`,
          { headers: { 'User-Agent': UA }, cf: { cacheEverything: false } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify([]), e); }
    }

    if (type === 'taf') {
      const icao = url.searchParams.get('icao');
      if (!icao) return new Response('Missing icao', { status: 400, headers: CORS });
      try {
        const res = await fetch(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=json&metar=false`,
          { headers: { 'User-Agent': UA }, cf: { cacheEverything: false } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify([]), e); }
    }

    if (type === 'aqi') {
      const lat = url.searchParams.get('lat');
      const lon = url.searchParams.get('lon');
      const apiKey = env.AIRNOW_API_KEY;
      if (!apiKey) return new Response(JSON.stringify([]), { headers: GEOJSON });
      try {
        const res = await fetch(`https://www.airnowapi.org/aq/observation/latLong/current/?format=application/json&latitude=${lat}&longitude=${lon}&distance=25&API_KEY=${apiKey}`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 3600, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify([]), e); }
    }

    if (type === 'aqiforecast') {
      const lat = url.searchParams.get('lat');
      const lon = url.searchParams.get('lon');
      const apiKey = env.AIRNOW_API_KEY;
      if (!apiKey) return new Response(JSON.stringify([]), { headers: GEOJSON });
      try {
        const res = await fetch(`https://www.airnowapi.org/aq/forecast/latLong/?format=application/json&latitude=${lat}&longitude=${lon}&distance=25&API_KEY=${apiKey}`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 21600, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify([]), e); }
    }




    // Visual Crossing Timeline -- fills the forecast gap at international sites
    // (no NWS coverage) and supplies derived comfort metrics for cross-checking.
    // Requests only the elements WATCH actually renders, to hold record count down.
    if (type === 'vcx') {
      const lat = url.searchParams.get('lat');
      const lon = url.searchParams.get('lon');
      const apiKey = env.VISUALCROSSING_API_KEY;
      if (!apiKey || !lat || !lon) return new Response(JSON.stringify({ error: 'unavailable' }), { headers: GEOJSON });
      const ELEMENTS = 'datetime,datetimeEpoch,temp,feelslike,humidity,dew,precipprob,preciptype,snow,windspeed,windgust,winddir,conditions,severerisk';
      const qs = new URLSearchParams({
        key: apiKey, unitGroup: 'us', include: 'hours,current,alerts',
        elements: ELEMENTS, contentType: 'json'
      });
      try {
        const res = await fetch(
          `https://weather.visualcrossing.com/VisualCrossingWebServices/rest/services/timeline/${lat},${lon}/today/tomorrow?${qs}`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 1800, cacheEverything: true } });
        if (!res.ok) return new Response(JSON.stringify({ error: 'upstream', status: res.status }), { status: 502, headers: GEOJSON });
        return relay(res, GEOJSON);
      } catch(e) { return new Response(JSON.stringify({ error: 'fetch_failed' }), { headers: GEOJSON }); }
    }

    if (type === 'wildfirepoly') {
      try {
        const res = await fetch('https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters/FeatureServer/0/query?where=PolygonDateTime+>=+CURRENT_TIMESTAMP+-+7&outFields=attr_IncidentName,attr_GISAcres,attr_FireBehaviorGeneral&returnGeometry=true&outSR=4326&f=geojson&resultRecordCount=500',
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, GEOJSON);
      } catch(e) { return failed(GEOJSON, JSON.stringify({features:[]}), e); }
    }

    if (type === 'nhcdisturbances') {
      // NHC Graphical Tropical Weather Outlook (GTWO).
      // Layer 3 = Seven-Day: Potential Development Region (polygons)
      // Layer 2 = Seven-Day: Current Location (points)
      // Both services expose identical GTWO layer IDs; try summary first, fall back.
      const TWQ = '/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
      const SERVICES = [
        ['summary', 'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather_summary/MapServer'],
        ['full',    'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather/MapServer'],
      ];
      const dbg = [];
      const out = { type: 'FeatureCollection', features: [] };
      for (const [tag, base] of SERVICES) {
        try {
          const [rArea, rPt] = await Promise.all([
            fetch(base + '/3' + TWQ, { headers:{'User-Agent':UA}, cf:{cacheTtl:600, cacheEverything:true} }),
            fetch(base + '/2' + TWQ, { headers:{'User-Agent':UA}, cf:{cacheTtl:600, cacheEverything:true} }),
          ]);
          let area = { features: [] }, pts = { features: [] };
          try { if (rArea.ok) area = await rArea.json(); } catch(e) {}
          try { if (rPt.ok)   pts  = await rPt.json();  } catch(e) {}
          const af = area.features || [], pf = pts.features || [];
          dbg.push({ svc: tag, areaStatus: rArea.status, areaCount: af.length, ptStatus: rPt.status, ptCount: pf.length });
          if (af.length || pf.length) {
            af.forEach(function(f){ f.properties = f.properties || {}; f.properties._kind = 'area';  out.features.push(f); });
            pf.forEach(function(f){ f.properties = f.properties || {}; f.properties._kind = 'point'; out.features.push(f); });
            out._src = tag;
            break;
          }
        } catch(e) { dbg.push({ svc: tag, error: String(e) }); }
      }
      out._debug = dbg;
      return new Response(JSON.stringify(out), { headers: GEOJSON });
    }

    if (type === 'nhc') {
      try {
        const res = await fetch('https://www.nhc.noaa.gov/CurrentStorms.json',
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        return relay(res, CORS);
      } catch(e) { return new Response(JSON.stringify({activeStorms:[]}), { headers: CORS }); }
    }

    if (type === 'nhcgis') {
      const bin = (url.searchParams.get('bin') || '').toUpperCase();
      const BASE = { AT1:4, AT2:30, AT3:56, AT4:82, AT5:108, EP1:134, EP2:160, EP3:186, EP4:212, EP5:238, CP1:264, CP2:290, CP3:316, CP4:342, CP5:368 };
      const b = BASE[bin];
      const empty = { points:{features:[]}, track:{features:[]}, cone:{features:[]} };
      if (b == null) return new Response(JSON.stringify(empty), { headers: GEOJSON });
      const svc = 'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather/MapServer';
      const q = (layerId) => fetch(`${svc}/${layerId}/query?where=1%3D1&outFields=*&returnGeometry=true&f=geojson`,
        { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
      try {
        const [ptRes, trkRes, coneRes] = await Promise.all([ q(b+2), q(b+3), q(b+4) ]);
        const points = ptRes.ok   ? await ptRes.json()   : {features:[]};
        const track  = trkRes.ok  ? await trkRes.json()  : {features:[]};
        const cone   = coneRes.ok ? await coneRes.json() : {features:[]};
        return new Response(JSON.stringify({ points, track, cone }), { headers: GEOJSON });
      } catch(e) { return new Response(JSON.stringify(empty), { headers: GEOJSON }); }
    }

    if (type === 'nwsproduct') {
      // The products API indexes by 3-char product code + 4-char issuing office,
      // passed as QUERY params on /products. SWODY1 is the full AWIPS ID, not a
      // type -- /products/types/SWODY1 and /types/SWO/locations/WNS both return
      // an empty @graph, which is what every previous attempt was hitting.
      const PRODUCTS = {
        // wmo is the reliable discriminator: one code+office covers several
        // products (SWO/KWNS carries the Day 1/2/3 outlooks AND mesoscale
        // discussions, which are ACUS11 and are issued far more often).
        SWODY1: { code: 'SWO', office: 'KWNS', wmo: 'ACUS01', match: /convective\s*outlook/i },
        QPFERD: { code: 'QPF', office: 'KWBC', wmo: 'FOUS30', match: /excessive\s*rainfall/i },
        PMDSPD: { code: 'PMD', office: 'KWBC', wmo: 'FXUS01', match: /short\s*range/i },
      };
      const code = (url.searchParams.get('code') || '').toUpperCase();
      const spec = PRODUCTS[code];
      if (!spec) return new Response(JSON.stringify({ text: '', error: 'unsupported product' }), { headers: CORS });
      try {
        // Query the WMO id directly. Filtering a type+office listing failed because
        // SPC issues dozens of mesoscale discussions (ACUS11) a day under the same
        // SWO/KWNS pair, so the Day 1 outlook (ACUS01) fell outside the window.
        const listUrl = `https://api.weather.gov/products?wmoid=${spec.wmo}&office=${spec.office}&limit=5`;
        const listRes = await fetch(listUrl, { headers: { 'User-Agent': UA } });
        const diag = { listUrl, listStatus: listRes.status };
        if (!listRes.ok) {
          return new Response(JSON.stringify({ text: '', error: 'listing failed', diag }), { headers: CORS });
        }
        const listJson = await listRes.json();
        const graph = listJson['@graph'] || [];
        diag.count = graph.length;
        diag.names = graph.slice(0, 5).map(g => (g.wmoCollectiveId || '?') + ' ' + g.productName);
        if (!graph.length) {
          const altUrl = `https://api.weather.gov/products?type=${spec.code}&office=${spec.office}&limit=50`;
          const altRes = await fetch(altUrl, { headers: { 'User-Agent': UA } });
          diag.altUrl = altUrl; diag.altStatus = altRes.status;
          if (altRes.ok) {
            const altJson = await altRes.json();
            const altGraph = (altJson['@graph'] || []).filter(g => (g.wmoCollectiveId || '').toUpperCase().startsWith(spec.wmo));
            diag.altCount = altGraph.length;
            if (altGraph.length) graph.push(altGraph[0]);
          }
        }
        if (!graph.length) {
          return new Response(JSON.stringify({ text: '', error: 'no product found', diag }), { headers: CORS });
        }
        // One office+code can cover several products (SWO covers Day 1/2/3 and
        // mesoscale discussions), so match on product name and fall back to newest.
        const pick = graph.find(g => (g.wmoCollectiveId || '').toUpperCase().startsWith(spec.wmo)) || graph[0];
        diag.picked = pick.productName;
        // /products returns a bare UUID in `id`; the resolvable URL is in `@id`.
        const prodUrl = pick['@id'] || `https://api.weather.gov/products/${pick.id}`;
        diag.prodUrl = prodUrl;
        const prodRes = await fetch(prodUrl, { headers: { 'User-Agent': UA } });
        if (!prodRes.ok) {
          return new Response(JSON.stringify({ text: '', error: 'product fetch failed', diag }), { headers: CORS });
        }
        const prodJson = await prodRes.json();
        return new Response(JSON.stringify({
          text: prodJson.productText || '',
          issuanceTime: prodJson.issuanceTime || null,
          productName: prodJson.productName || null
        }), { headers: CORS });
      } catch(e) { return new Response(JSON.stringify({ text: '', error: e.message }), { headers: CORS }); }
    }

    if (type === 'tropicaloutlook') {
      try {
        const basin = url.searchParams.get('basin') || 'at';
        const products = { at:'MIATWOAT', ep:'MIATWOEP', cp:'HFOTWOCP' };
        const prod = products[basin] || 'MIATWOAT';
        const res = await fetch(`https://www.nhc.noaa.gov/text/${prod}.shtml`,
          { headers: { 'User-Agent': UA } });
        const html = await res.text();
        const match = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
        return new Response(match ? match[1] : '', { headers: TEXT });
      } catch(e) { return new Response('', { headers: TEXT }); }
    }
    if (type === 'caribwx') {
      // Caribbean offshore waters forecast -- covers BDA, GCM, SXM, PLS region
      const product = url.searchParams.get('product') || 'MIAOFFNT2';
      const ALLOWED = ['MIAOFFNT2','MIAOFFNT1','MIAHSFAT1','MIATWOAT'];
      if (!ALLOWED.includes(product)) return new Response('Invalid product', { status: 400, headers: CORS });
      try {
        const res = await fetch(`https://www.nhc.noaa.gov/text/${product}.shtml`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 3600, cacheEverything: true } });
        const html = await res.text();
        const match = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
        return new Response(JSON.stringify({ text: match ? match[1].trim() : '', product }), { headers: CORS });
      } catch(e) { return new Response(JSON.stringify({ text: '', product }), { headers: CORS }); }
    }

    if (type === 'nas') {
      try {
        const res = await fetch('https://nasstatus.faa.gov/api/airport-status-information',
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        const xml = await res.text();
        const programs = [];
        const tag = (str, t) => (str.match(new RegExp('<' + t + '>(.*?)</' + t + '>')) || [])[1] || '';
        for (const m of xml.matchAll(/<Ground_Delay_Program>([\s\S]*?)<\/Ground_Delay_Program>/g)) {
          const b = m[1]; const arpt = tag(b,'ARPT');
          if (arpt) programs.push({ type:'GDP', arpt:arpt.trim(), reason:tag(b,'Reason').trim(), avg:tag(b,'Avg').trim(), max:tag(b,'Max').trim() });
        }
        for (const m of xml.matchAll(/<Ground_Stop_Program>([\s\S]*?)<\/Ground_Stop_Program>/g)) {
          const b = m[1]; const arpt = tag(b,'ARPT');
          if (arpt) programs.push({ type:'GS', arpt:arpt.trim(), reason:tag(b,'Reason').trim(), end:tag(b,'End_Time').trim() });
        }
        for (const m of xml.matchAll(/<AFP>([\s\S]*?)<\/AFP>/g)) {
          const b = m[1]; const arpt = tag(b,'ARPT');
          if (arpt) programs.push({ type:'AFP', arpt:arpt.trim(), reason:tag(b,'Reason').trim() });
        }
        return new Response(JSON.stringify(programs), { headers: { ...GEOJSON, 'Cache-Control': 'public, max-age=300' } });
      } catch(e) { return failed(GEOJSON, JSON.stringify([]), e); }
    }

    if (type === 'satellite') {
      const z = url.searchParams.get('z');
      const x = url.searchParams.get('x');
      const y = url.searchParams.get('y');
      const rawLayer = url.searchParams.get('layer') || 'global_longwave_imagery_mosaic';
      const layer = rawLayer.includes(':') ? rawLayer : 'satellite:' + rawLayer;
      const WMS = 'https://nowcoast.noaa.gov/geoserver/observations/satellite/ows';
      const zi = parseInt(z), xi = parseInt(x), yi = parseInt(y);
      const tileSize = 20037508.34 * 2 / Math.pow(2, zi);
      const minX = xi * tileSize - 20037508.34;
      const maxX = minX + tileSize;
      const maxY = 20037508.34 - yi * tileSize;
      const minY = maxY - tileSize;
      const bbox = `${minX},${minY},${maxX},${maxY}`;
      const wmsUrl = `${WMS}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}&STYLES=&CRS=EPSG:3857&BBOX=${bbox}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE`;
      try {
        const res = await fetch(wmsUrl, { headers: { 'User-Agent': UA }, cf: { cacheTtl: 300, cacheEverything: true } });
        const img = await res.arrayBuffer();
        return new Response(img, { headers: { ...CORS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' } });
      } catch(e) {
        return new Response(null, { status: 204, headers: CORS });
      }
    }







    // v85: lightning strikes near a list of sites (AccuWeather Lightning API). The key stays in the Worker secret
    // ACCUWEATHER_KEY and is never returned. Optional variable ACCU_HOST (default api.accuweather.com; the vendor docs use
    // apidev.accuweather.com for development).
    if (type === 'lightning') {
      if (!env || !env.ACCUWEATHER_KEY) return new Response(JSON.stringify({ error: 'not_configured' }), { status: 503, headers: GEOJSON });
      const sites = (url.searchParams.get('sites') || '').split('|').filter(Boolean).slice(0, 40);
      const radius = Math.min(25, Math.max(1, Number(url.searchParams.get('radius')) || 10));
      const mReq = Number(url.searchParams.get('minutes'));
      const minutes = [5, 15, 30, 60, 120].indexOf(mReq) >= 0 ? mReq : 15;
      const results = new Array(sites.length);
      let next = 0;
      async function worker() {
        while (next < sites.length) {
          const i = next++;
          const m = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(sites[i]);
          if (!m) { results[i] = { error: 'bad_site' }; continue; }
          results[i] = await lightningForSite(Number(m[1]), Number(m[2]), minutes, radius, env);
        }
      }
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      return new Response(JSON.stringify({ ok: true, fetched: Date.now(), minutes: minutes, radius: radius, results: results }), { headers: GEOJSON });
    }

    // v88: live aircraft (ADS-B) with feed fallback. Three query forms, one route:
    //   lat, lon, dist  aircraft within dist nm (5 to 250) of a point
    //   find=TEXT       tail number or callsign (tries registration, then callsign, then a 6 digit hex)
    //   hex=ICAO24      one aircraft by its Mode S hex code (used to follow an aircraft)
    // Sources are tried in order and the first HTTP 200 with a usable list wins: airplanes.live, then adsb.lol
    // (readsb / ADSBexchange v2 schema; paths /point, /reg, /callsign, /hex). Set the Worker variable ADSB_BASE to one URL
    // or a comma-separated list to replace that order. lat/lon are rounded to 2 decimals so nearby views share a
    // cached response; 8 second edge cache. If every source fails the answer is HTTP 502 with
    // {error, tried:[{host,status}], ac:[]}, never a 200 with an empty list. A lookup that no source can find is HTTP 200
    // with {ac:[], notfound:true}.
    if (type === 'aircraft') {
      const qFind = (url.searchParams.get('find') || '').toUpperCase();
      const qHex = (url.searchParams.get('hex') || '').toLowerCase();
      const bad = function (msg) { return new Response(JSON.stringify({ error: msg, ac: [] }), { status: 400, headers: GEOJSON }); };
      let paths;
      const isLookup = !!(qFind || qHex);
      if (qFind) {
        if (!/^[A-Z0-9-]{2,10}$/.test(qFind)) return bad('bad find');
        paths = ['/reg/' + qFind, '/callsign/' + qFind];
        if (/^[0-9A-F]{6}$/.test(qFind)) paths.push('/hex/' + qFind.toLowerCase());
      } else if (qHex) {
        if (!/^~?[0-9a-f]{6}$/.test(qHex)) return bad('bad hex');
        paths = ['/hex/' + qHex];
      } else {
        const alat = Number(url.searchParams.get('lat')), alon = Number(url.searchParams.get('lon'));
        if (!isFinite(alat) || !isFinite(alon) || Math.abs(alat) > 90 || Math.abs(alon) > 180) return bad('bad lat/lon');
        const adist = Math.min(250, Math.max(5, Math.round(Number(url.searchParams.get('dist'))) || 100));
        paths = ['/point/' + alat.toFixed(2) + '/' + alon.toFixed(2) + '/' + adist];
      }
      const bases = (env && env.ADSB_BASE ? String(env.ADSB_BASE).split(',') : ['https://api.airplanes.live/v2', 'https://api.adsb.lol/v2'])
        .map(function (b) { return b.trim().replace(/\/+$/, ''); }).filter(Boolean).slice(0, 4);
      const tried = [];
      let sawEmpty = false, emptySrc = null;
      for (const p of paths) {
        for (const abase of bases) {
          let host = abase;
          try { host = new URL(abase).host; } catch (x) {}
          try {
            const ares = await fetch(abase + p, {
              headers: { 'User-Agent': UA, 'Accept': 'application/json' },
              cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 8, '400-599': -1 } },
            });
            if (!ares.ok) { tried.push({ host: host, status: ares.status }); continue; }
            let j = null;
            try { j = await ares.json(); } catch (x) {}
            const list = j && (Array.isArray(j.ac) ? j.ac : (Array.isArray(j.aircraft) ? j.aircraft : null));
            if (!list) { tried.push({ host: host, status: 'bad_json' }); continue; }
            if (list.length || !isLookup) {
              return new Response(JSON.stringify({ ac: list, now: j.now || null, total: list.length, _src: host }),
                { status: 200, headers: { ...GEOJSON, 'X-Upstream-Status': '200', 'X-Watch-Worker': WORKER_BUILD } });
            }
            sawEmpty = true; emptySrc = host; break;   // this source answered: nothing by that name; try the next lookup form
          } catch (x) { tried.push({ host: host, status: 'fetch_failed' }); }
        }
      }
      if (sawEmpty) {
        return new Response(JSON.stringify({ ac: [], total: 0, notfound: true, _src: emptySrc }),
          { status: 200, headers: { ...GEOJSON, 'X-Upstream-Status': '200', 'X-Watch-Worker': WORKER_BUILD } });
      }
      return new Response(JSON.stringify({ error: 'aircraft feeds unavailable', tried: tried, ac: [] }),
        { status: 502, headers: { ...GEOJSON, 'X-Watch-Worker': WORKER_BUILD } });
    }

    // v82: api.weather.gov through one shared cache. Only these exact paths are relayed.
    if (type === 'nws') {
      const path = url.searchParams.get('path') || '';
      const rule = NWS_ROUTES.find(r => r.re.test(path));
      if (!rule) return new Response(JSON.stringify({ error: 'path not allowed' }), { status: 400, headers: GEOJSON });
      try {
        const res = await fetch('https://api.weather.gov/' + path, {
          headers: { 'User-Agent': UA, 'Accept': 'application/geo+json' },
          cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': rule.ttl, '404': 60, '500-599': 0 } },
        });
        const body = await res.text();
        const h = { ...GEOJSON, 'X-Upstream-Status': String(res.status), 'X-Watch-Worker': WORKER_BUILD };
        if (res.ok) h['Cache-Control'] = 'public, max-age=' + rule.ttl;
        return new Response(body, { status: res.status, headers: h });
      } catch (e) { return failed(GEOJSON, '{}', e); }
    }

    return new Response(JSON.stringify({ error: `Unknown type: ${type}` }), { status: 400, headers: GEOJSON });
  }
};

// ── v85: lightning strikes ───────────────────────────────────────────────────────────────
function milesBetween(lat1, lon1, lat2, lon2) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
const _lightningMem = new Map();   // per-instance copy of the answer for 60 s (the Cache API is not available everywhere)
async function lightningForSite(lat, lon, minutes, radius, env) {
  const ck = [lat.toFixed(3), lon.toFixed(3), minutes, radius].join('/');
  const now = Date.now(), hit = _lightningMem.get(ck);
  if (hit && now - hit.t < 60000) return hit.v;
  const host = (env.ACCU_HOST || 'api.accuweather.com').replace(/[^a-z0-9.\-]/gi, '');
  const u = 'https://' + host + '/lightning/v1/' + minutes + 'min/geoposition/radius.geojson?apikey=' + encodeURIComponent(env.ACCUWEATHER_KEY)
          + '&q=' + lat.toFixed(4) + ',' + lon.toFixed(4) + '&distanceRadius=' + radius;
  let res;
  try { res = await fetch(u, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }); }
  catch (e) { return { error: 'unreachable' }; }
  if (res.status === 401 || res.status === 403) return { error: 'key_rejected' };
  if (res.status === 429) return { error: 'rate_limited' };
  if (!res.ok) return { error: 'upstream_' + res.status };
  let j;
  try { j = await res.json(); } catch (e) { return { error: 'bad_response' }; }
  const feats = (j && Array.isArray(j.features)) ? j.features : [];
  let n5 = 0, n10 = 0, cg10 = 0, nearMi = null, lastTs = 0;
  const strikes = [];
  feats.forEach(function (f) {
    const c = f && f.geometry && f.geometry.coordinates, p = (f && f.properties) || {};
    if (!c || c.length < 2) return;
    const d = milesBetween(lat, lon, c[1], c[0]), ts = Date.parse(p.date);
    if (d > radius + 0.5) return;
    if (d <= 5) n5++;
    if (d <= 10) { n10++; if (p.strikeType === 'cg') cg10++; }
    if (nearMi === null || d < nearMi) nearMi = d;
    if (ts && ts > lastTs) lastTs = ts;
    strikes.push([Number(c[1].toFixed(3)), Number(c[0].toFixed(3)), ts ? Math.max(0, Math.round((now - ts) / 6000) / 10) : null, p.strikeType || '']);
  });
  strikes.sort(function (a, b) { return (a[2] == null ? 999 : a[2]) - (b[2] == null ? 999 : b[2]); });
  const out = { n5: n5, n10: n10, cg10: cg10, nearMi: nearMi === null ? null : Math.round(nearMi * 10) / 10, lastTs: lastTs || null, capped: feats.length >= 5000, strikes: strikes.slice(0, 30) };
  _lightningMem.set(ck, { t: now, v: out });
  if (_lightningMem.size > 600) { for (const [k, v] of _lightningMem) if (now - v.t > 60000) _lightningMem.delete(k); }
  return out;
}

// ── v82: who may call this Worker, and how often ─────────────────────────────────────
// Browsers always send an Origin header on cross-site requests; a page on any other site is refused.
// Requests with no Origin header (image tiles, curl, monitoring) are allowed and are covered by the rate limit.
// Add more origins without a redeploy: Worker settings, variable ALLOWED_ORIGINS = "https://a.example,https://b.example".
const DEFAULT_ORIGINS = ['https://audreygriffittsmyers-byte.github.io'];
const NWS_ROUTES = [
  { re: /^points\/-?\d{1,3}\.\d{1,4},-?\d{1,3}\.\d{1,4}$/,               ttl: 86400 },
  { re: /^gridpoints\/[A-Z]{3}\/\d{1,3},\d{1,3}\/forecast\/hourly$/,         ttl: 600 },
  { re: /^gridpoints\/[A-Z]{3}\/\d{1,3},\d{1,3}\/forecast$/,                 ttl: 900 },
  { re: /^gridpoints\/[A-Z]{3}\/\d{1,3},\d{1,3}$/,                           ttl: 900 },
  { re: /^offices\/[A-Z]{3,4}\/(weatherstories|headlines)$/,                   ttl: 900 },
];
function allowedOrigins(env) {
  const extra = env && env.ALLOWED_ORIGINS ? String(env.ALLOWED_ORIGINS).split(',').map(s => s.trim()).filter(Boolean) : [];
  return DEFAULT_ORIGINS.concat(extra);
}
function originAllowed(origin, list) {
  if (!origin) return true;
  if (list.indexOf(origin) >= 0) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
// Per-isolate counter: best effort (each Cloudflare instance counts on its own), enough to stop a runaway client or scraper.
// The limit is per minute and high, because several people in one office share one public IP.
const _hits = new Map();
function rateLimited(request, env) {
  const limit = Number(env && env.RATE_LIMIT_PER_MIN) || 1500;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  if (_hits.size > 5000) { for (const [k, v] of _hits) if (now - v.t > 60000) _hits.delete(k); }
  let e = _hits.get(ip);
  if (!e || now - e.t > 60000) { e = { t: now, n: 0 }; _hits.set(ip, e); }
  e.n++;
  return e.n > limit ? Math.max(1, Math.ceil((60000 - (now - e.t)) / 1000)) : 0;
}
function withCors(res, origin, list) {
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', origin && originAllowed(origin, list) ? origin : list[0]);
  h.set('Vary', 'Origin');
  return new Response(res.body, { status: res.status, headers: h });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const list = allowedOrigins(env);
    if (!originAllowed(origin, list)) {
      return new Response(JSON.stringify({ error: 'origin not allowed' }), { status: 403, headers: { 'Content-Type': 'application/json', 'X-Watch-Worker': WORKER_BUILD } });
    }
    if (request.method === 'OPTIONS') {
      return withCors(new Response(null, { status: 204, headers: { ...CORS } }), origin, list);
    }
    const wait = rateLimited(request, env);
    if (wait) {
      return withCors(new Response(JSON.stringify({ error: 'rate limited' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(wait), 'X-Watch-Worker': WORKER_BUILD } }), origin, list);
    }
    return withCors(await handler.fetch(request, env, ctx), origin, list);
  }
};
