// Apple Maps (MapKit JS) behind the small part of the Leaflet API that app.js uses.
// app.js keeps drawing routes, pins, radar and the plane the same way; this file turns those
// calls into MapKit JS overlays, annotations and tile overlays.
(function () {
  'use strict';
  const mk = window.mapkit;
  const C = (ll) => new mk.Coordinate(+ll[0], +ll[1]);
  const toLL = (p) => (Array.isArray(p) ? [+p[0], +p[1]] : [p.lat, p.lng != null ? p.lng : p.lon]);
  const dash = (d) => (d ? String(d).split(/[ ,]+/).map(Number).filter((n) => n > 0) : []);

  // If Apple turns the token down (wrong website, expired), fall back to the regular map for this visit.
  mk.addEventListener('error', () => {
    try { sessionStorage.setItem('noMapKit', '1'); } catch (e) { /* private mode */ }
    location.reload();
  });

  // ---------- small popup for tapped route stretches, reports and warnings ----------
  let popupEl = null, lastPoint = null;
  function showPopup(map, html, point) {
    if (!popupEl) {
      popupEl = document.createElement('div');
      popupEl.className = 'mk-popup';
      map._el.appendChild(popupEl);
    }
    popupEl.innerHTML = html;
    const r = map._el.getBoundingClientRect();
    const p = point || lastPoint || { x: r.left + r.width / 2, y: r.top + r.height / 3 };
    popupEl.style.left = `${Math.max(12, Math.min(r.width - 12, p.x - r.left))}px`;
    popupEl.style.top = `${Math.max(60, p.y - r.top)}px`;
    popupEl.classList.add('show');
  }
  function hidePopup() { if (popupEl) popupEl.classList.remove('show'); }

  // ---------- bounds ----------
  class Bounds {
    constructor(points) { this.s = 90; this.n = -90; this.w = 180; this.e = -180; (points || []).forEach((p) => this.extend(p)); }
    extend(p) {
      if (p instanceof Bounds) { this.extend([p.s, p.w]); this.extend([p.n, p.e]); return this; }
      const [la, lo] = toLL(p);
      this.s = Math.min(this.s, la); this.n = Math.max(this.n, la); this.w = Math.min(this.w, lo); this.e = Math.max(this.e, lo);
      return this;
    }
    pad(f) { const dl = (this.n - this.s) * f, dw = (this.e - this.w) * f; const b = new Bounds(); b.s = this.s - dl; b.n = this.n + dl; b.w = this.w - dw; b.e = this.e + dw; return b; }
    isValid() { return this.n >= this.s && this.e >= this.w; }
  }

  // ---------- layers ----------
  class Layer {
    addTo(target) { if (target instanceof Group) target.addLayer(this); else this._add(target); return this; }
    remove() { if (this._map) this._remove(); return this; }
    bindPopup(html) { this._popup = html; return this; }
    bindTooltip(text, opts) { this._tip = { text, opts: opts || {} }; return this; }
  }

  class Group extends Layer {
    constructor(layers) { super(); this._layers = new Set(); (layers || []).forEach((l) => this.addLayer(l)); }
    addLayer(l) { this._layers.add(l); if (this._map) l._add(this._map); return this; }
    removeLayer(l) { if (this._layers.delete(l) && l._map) l._remove(); return this; }
    hasLayer(l) { return this._layers.has(l); }
    clearLayers() { for (const l of this._layers) if (l._map) l._remove(); this._layers.clear(); return this; }
    _add(map) { this._map = map; for (const l of this._layers) l._add(map); }
    _remove() { for (const l of this._layers) if (l._map) l._remove(); this._map = null; }
  }

  class Shape extends Layer {
    constructor(make, opts) { super(); this._make = make; this._opts = opts || {}; }
    _style() {
      const o = this._opts;
      return new mk.Style({
        strokeColor: o.color || '#3388ff',
        strokeOpacity: o.stroke === false ? 0 : (o.opacity != null ? o.opacity : 1),
        lineWidth: o.stroke === false ? 0 : (o.weight != null ? o.weight : 3),
        lineCap: o.lineCap || 'round', lineJoin: o.lineJoin || 'round', lineDash: dash(o.dashArray),
        fillColor: o.fillColor || o.color || '#3388ff',
        fillOpacity: o.fill === false ? 0 : (o.fillOpacity != null ? o.fillOpacity : 0.2),
      });
    }
    _add(map) {
      this._map = map;
      this._ov = this._make(this._style());
      this._ov.enabled = Boolean(this._popup);
      this._ov._shim = this;
      map._mk.addOverlay(this._ov);
    }
    _remove() { if (this._ov) this._map._mk.removeOverlay(this._ov); this._ov = null; this._map = null; }
  }

  class Tiles extends Layer {
    constructor(url, opts) { super(); this._url = url; this._opts = opts || {}; this._opacity = this._opts.opacity != null ? this._opts.opacity : 1; }
    _add(map) {
      this._map = map;
      this._ov = new mk.TileOverlay(this._url, { opacity: this._opacity, maximumZ: this._opts.maxNativeZoom || this._opts.maxZoom || 20 });
      map._mk.addTileOverlay(this._ov);
    }
    _remove() { if (this._ov) this._map._mk.removeTileOverlay(this._ov); this._ov = null; this._map = null; }
    setOpacity(v) { this._opacity = v; if (this._ov) this._ov.opacity = v; return this; }
  }

  // A marker is an annotation holding our own HTML (pins, the plane, report dots).
  class Marker extends Layer {
    constructor(latlng, opts) { super(); this._ll = toLL(latlng); this._opts = opts || {}; this._icon = this._opts.icon; }
    _build() {
      const ic = this._icon || { html: '<div class="ap-pin"></div>', iconSize: [14, 14], iconAnchor: [7, 7] };
      const [w, h] = ic.iconSize || [12, 12];
      const [ax, ay] = ic.iconAnchor || [w / 2, h / 2];
      this._wrap.innerHTML = '';
      const inner = document.createElement('div');
      inner.className = ic.className || '';
      inner.style.cssText = `position:absolute;left:${-ax}px;top:${-ay}px;width:${w}px;height:${h}px;`;
      inner.innerHTML = ic.html || '';
      this._wrap.appendChild(inner);
      if (this._tip) {
        const t = document.createElement('span');
        const right = this._tip.opts.direction === 'right';
        t.className = 'mk-tip';
        t.textContent = this._tip.text;
        t.style.cssText = right ? `left:${w - ax + 6}px` : `right:${ax + 6}px`;
        this._wrap.appendChild(t);
      }
    }
    _add(map) {
      this._map = map;
      this._wrap = document.createElement('div');
      this._wrap.style.cssText = 'position:relative;width:0;height:0;';
      this._build();
      if (this._popup) {
        this._wrap.style.pointerEvents = 'auto';
        this._wrap.addEventListener('click', (e) => { e.stopPropagation(); showPopup(map, this._popup, { x: e.clientX, y: e.clientY }); });
      }
      this._ann = new mk.Annotation(C(this._ll), () => this._wrap, {
        calloutEnabled: false, enabled: Boolean(this._popup), animates: false,
        displayPriority: mk.Annotation.DisplayPriority.Required,
      });
      map._mk.addAnnotation(this._ann);
    }
    _remove() { if (this._ann) this._map._mk.removeAnnotation(this._ann); this._ann = null; this._map = null; }
    setLatLng(ll) { this._ll = toLL(ll); if (this._ann) this._ann.coordinate = C(this._ll); return this; }
    setIcon(icon) { this._icon = icon; if (this._wrap) this._build(); return this; }
  }

  // ---------- the map ----------
  class MapAdapter {
    static scheme() {
      const style = (window.APP_CONFIG || {}).mapStyle || 'dark';
      const dark = style === 'dark' || (style === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('darkmap', dark);
      return dark ? mk.Map.ColorSchemes.Dark : mk.Map.ColorSchemes.Light;
    }
    constructor(id) {
      this._el = typeof id === 'string' ? document.getElementById(id) : id;
      this._el.classList.add('mk-host');
      this._mk = new mk.Map(this._el, {
        mapType: mk.Map.MapTypes.MutedStandard,
        colorScheme: MapAdapter.scheme(),
        showsCompass: mk.FeatureVisibility.Hidden,
        showsScale: mk.FeatureVisibility.Hidden,
        showsZoomControl: false,
        showsMapTypeControl: false,
        showsUserLocationControl: false,
        isRotationEnabled: false,
        pointOfInterestFilter: mk.PointOfInterestFilter.excludingAllCategories,
      });
      // 'dark' (default), 'light', or 'auto' (follows the phone's Dark Mode), set by MAP_STYLE on the server.
      if ((window.APP_CONFIG || {}).mapStyle === 'auto' && window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { this._mk.colorScheme = MapAdapter.scheme(); });
      }
      this._gestures();
      this.attributionControl = { setPosition() {} };
      const toggle = (prop) => ({ enable: () => { this._mk[prop] = true; }, disable: () => { this._mk[prop] = false; } });
      this.dragging = toggle('isScrollEnabled');
      this.touchZoom = toggle('isZoomEnabled');
      this.doubleClickZoom = toggle('isZoomEnabled');
      this.scrollWheelZoom = toggle('isZoomEnabled');
      this._panes = {};
      // Tapping a route stretch or warning area shows its popup.
      this._el.addEventListener('pointerdown', (e) => { lastPoint = { x: e.clientX, y: e.clientY }; hidePopup(); }, true);
      this._mk.addEventListener('select', (e) => {
        const shim = e.overlay && e.overlay._shim;
        if (shim && shim._popup) showPopup(this, shim._popup);
        if (e.overlay) setTimeout(() => { this._mk.selectedOverlay = null; }, 0);
      });
    }
    // Keep Apple's logo and legal link visible above the sheet.
    // Apple Maps touch gestures: double-tap zooms in where you tap, a two-finger tap zooms out, and
    // double-tap-and-hold then sliding one finger down (in) or up (out) zooms smoothly.
    _gestures() {
      const el = this._el, m = this._mk;
      let lastTap = 0, lastX = 0, lastY = 0, tap = null, drag = null, two = null;
      const now = () => Date.now();
      // Zoom by resizing the visible area around a point in one step (MapKit drops one of two changes
      // made together, and setting a smaller region doesn't zoom). The point stays under the finger.
      const scaled = (r, p, f) => new mk.MapRect(p.x - (p.x - r.origin.x) / f, p.y - (p.y - r.origin.y) / f, r.size.width / f, r.size.height / f);
      const pointAt = (pageX, pageY) => {
        try { return m.convertPointOnPageToCoordinate(new DOMPoint(pageX, pageY)).toMapPoint(); } catch (e) { return null; }
      };
      const middle = (r) => ({ x: r.origin.x + r.size.width / 2, y: r.origin.y + r.size.height / 2 });
      const zoomAt = (pageX, pageY, f) => {
        const r = m.visibleMapRect;
        if (r.size.width / f > 1.2 || r.size.width / f < 1e-6) return; // whole world / closest zoom
        m.setVisibleMapRectAnimated(scaled(r, pointAt(pageX, pageY) || middle(r), f), true);
      };
      const stop = (e) => { if (e.cancelable) e.preventDefault(); e.stopPropagation(); };
      el.addEventListener('touchstart', (e) => {
        const t = e.touches[0];
        if (e.touches.length === 2) { two = { t: now(), moved: false }; drag = null; tap = null; return; }
        if (e.touches.length !== 1) return;
        if (now() - lastTap < 320 && Math.hypot(t.pageX - lastX, t.pageY - lastY) < 40) {
          drag = { x: t.pageX, y: t.pageY, rect: m.visibleMapRect, anchor: pointAt(t.pageX, t.pageY), moved: false };
          stop(e);
          return;
        }
        tap = { x: t.pageX, y: t.pageY, t: now() };
      }, { capture: true, passive: false });
      el.addEventListener('touchmove', (e) => {
        if (two) two.moved = true;
        const t = e.touches[0];
        if (tap && t && Math.hypot(t.pageX - tap.x, t.pageY - tap.y) > 10) tap = null;
        if (!drag || !t) return;
        const dy = t.pageY - drag.y;
        if (Math.abs(dy) > 6) drag.moved = true;
        if (drag.moved) { // finger down = closer, up = farther, around the spot you tapped
          const f = Math.exp(dy / 110);
          if (drag.rect.size.width / f < 1.2 && drag.rect.size.width / f > 1e-6) m.setVisibleMapRectAnimated(scaled(drag.rect, drag.anchor || middle(drag.rect), f), false);
        }
        stop(e);
      }, { capture: true, passive: false });
      el.addEventListener('touchend', (e) => {
        if (two && e.touches.length === 0) {
          if (!two.moved && now() - two.t < 300) { const r = m.visibleMapRect; if (r.size.width * 2 < 1.2) m.setVisibleMapRectAnimated(scaled(r, middle(r), 0.5), true); }
          two = null;
          return;
        }
        if (drag) {
          if (!drag.moved) zoomAt(drag.x, drag.y, 2);
          drag = null; lastTap = 0;
          stop(e);
          return;
        }
        if (tap && now() - tap.t < 250) { lastTap = now(); lastX = tap.x; lastY = tap.y; } else lastTap = 0;
        tap = null;
      }, { capture: true, passive: false });
      el.addEventListener('touchcancel', () => { drag = null; two = null; tap = null; }, { capture: true });
      // With a mouse or trackpad (the website on a computer): double-click zooms in.
      el.addEventListener('dblclick', (e) => { zoomAt(e.pageX, e.pageY, 2); stop(e); }, { capture: true });
    }

    setControlInsets(top, bottom) { this._mk.padding = new mk.Padding(top || 0, 0, bottom || 0, 0); }
    setView(ll, z) { const [la, lo] = toLL(ll); const b = new Bounds([[la, lo]]); this._fit(b, { zoom: z }); return this; }
    fitBounds(b, o) { if (!(b instanceof Bounds)) b = new Bounds(b); this._fit(b, o || {}); return this; }
    _fit(b, o) {
      // MapKit fits the rect inside its own padding (kept clear of the sheet for Apple's logo), so work
      // inside that area: otherwise the sheet is counted twice and the route ends up tiny and far away.
      const mp = this._mk.padding || { top: 0, bottom: 0, left: 0, right: 0 };
      const W = (this._el.clientWidth || window.innerWidth) - (mp.left || 0) - (mp.right || 0);
      const H = (this._el.clientHeight || window.innerHeight) - (mp.top || 0) - (mp.bottom || 0);
      let [pl, pt] = o.paddingTopLeft || [20, 20], [pr, pb] = o.paddingBottomRight || [20, 20];
      pl = Math.max(12, pl - (mp.left || 0)); pr = Math.max(12, pr - (mp.right || 0));
      pt = Math.max(12, pt - (mp.top || 0)); pb = Math.max(12, pb - (mp.bottom || 0));
      const aw = Math.max(60, W - pl - pr), ah = Math.max(60, H - pt - pb);
      const p1 = C([b.n, b.w]).toMapPoint(), p2 = C([b.s, b.e]).toMapPoint();
      const x0 = Math.min(p1.x, p2.x), y0 = Math.min(p1.y, p2.y);
      const w = Math.abs(p2.x - p1.x), h = Math.abs(p2.y - p1.y);
      // map units per screen pixel: the bigger of what width and height need, but no closer than maxZoom
      let scale = o.zoom != null ? 1 / (256 * 2 ** o.zoom) : Math.max(w / aw, h / ah);
      const maxZ = o.maxZoom != null ? o.maxZoom : 12;
      scale = Math.max(scale, 1 / (256 * 2 ** maxZ));
      const cx = x0 + w / 2, cy = y0 + h / 2;
      const rect = new mk.MapRect(cx - (pl + aw / 2) * scale, cy - (pt + ah / 2) * scale, W * scale, H * scale);
      this._mk.setVisibleMapRectAnimated(rect, o.animate !== false);
    }
    invalidateSize() { return this; }
    removeLayer(l) { if (l && l._map) l._remove(); return this; }
    addLayer(l) { l._add(this); return this; }
    hasLayer(l) { return Boolean(l && l._map === this); }
    createPane(name) { this._panes[name] = { style: {} }; return this._panes[name]; }
    getPane(name) { return this._panes[name] || this.createPane(name); }
    on() { return this; }
  }

  window.L = {
    isMapKit: true,
    map: (id) => new MapAdapter(id),
    tileLayer: (url, opts) => new Tiles(url, opts),
    layerGroup: (layers) => new Group(layers),
    latLngBounds: (pts) => new Bounds(pts),
    divIcon: (o) => o,
    marker: (ll, o) => new Marker(ll, o),
    polyline: (lls, o) => new Shape((style) => new mk.PolylineOverlay(lls.map((p) => C(toLL(p))), { style }), o),
    polygon: (lls, o) => new Shape((style) => new mk.PolygonOverlay(lls.map((p) => C(toLL(p))), { style }), o),
    circle: (ll, o) => new Shape((style) => new mk.CircleOverlay(C(toLL(ll)), (o && o.radius) || 1000, { style }), o),
    circleMarker: (ll, o) => {
      o = o || {};
      const r = o.radius || 5, d = r * 2;
      const html = `<div style="width:${d}px;height:${d}px;border-radius:50%;background:${o.fillColor || o.color};opacity:${o.fillOpacity != null ? o.fillOpacity : 1};box-shadow:0 0 0 ${o.weight || 1}px ${o.color || '#fff'}"></div>`;
      return new Marker(ll, { icon: { html, iconSize: [d, d], iconAnchor: [r, r] } });
    },
  };
})();
