// rokid-head-pointer 0.3.1 | Portable ESM for AIUI Pages. No host side effects on import.
// SPDX-License-Identifier: 0BSD
// The copy helper embeds page-specific position rules for Ink hosts without DOMRect.
const hpLayouts = {"pages/capture/index":[[".screen",{"display":"flex"}],[".screen-hidden",{"visibility":"hidden"}],[".preview-frame",{"display":"flex"}],[".photo-hidden",{"visibility":"hidden"}],[".recognition-progress",{"margin-top":"6px","display":"flex"}],[".recognition-progress-head",{"display":"flex"}],[".recognition-track",{"margin-top":"5px"}],[".recognition-meta",{"margin-top":"4px"}],[".hint",{"margin-top":"8px"}],[".retry",{"margin-top":"8px"}],[".authorization",{"display":"flex"}],[".authorization-url",{"margin-top":"4px"}],[".authorization-code",{"margin-top":"8px"}],[".bill-screen",{"position":"relative"}],[".stage-layer",{"position":"absolute","left":"0","top":"0"}],[".pt-abs",{"position":"absolute"}],[".top-bar",{"display":"flex"}],[".top-status",{"display":"block"}],[".dwell-track",{"margin-top":"2px"}],[".pt-card",{"display":"flex"}],[".pt-btn",{"display":"flex"}],[".field-text",{"display":"inline-block"}],[".field-badge",{"margin-left":"4px"}],[".merchant-text",{"display":"block"}],[".total",{"display":"flex"}],[".currency-code",{"margin-left":"4px"}],[".currency-notice",{"margin-left":"4px"}],[".editor-header",{"display":"flex"}],[".editor-meta",{"display":"flex"}],[".keypad-readout",{"display":"flex"}],[".keypad-value",{"margin-left":"4px"}],[".date-header",{"display":"flex"}],[".date-value-box",{"display":"flex"}],[".choice-empty",{"display":"flex"}],[".voice-header",{"display":"flex"}],[".voice-text",{"display":"block"}],[".pointer-cursor",{"position":"absolute","margin-left":"-7px","margin-top":"-7px"}],[".recognition-progress",{"margin-top":"3px"}],[".recognition-track",{"margin-top":"3px"}],[".recognition-meta",{"margin-top":"2px"}],[".dwell-track",{"margin-top":"1px"}]]};

// Older Ink hosts expose Page queries but no Entity.matches().
function hpMatches(node, selector, root, attributes) {
  if (typeof node.matches === 'function') return node.matches(selector);
  if (/^\.[\w-]+$/.test(selector)) {
    return String(attributes.class || '').split(/\s+/).includes(selector.slice(1));
  }
  if (/^#[\w-]+$/.test(selector)) return (attributes.id || node.id) === selector.slice(1);
  if (/^[\w-]+$/.test(selector)) return node.tagName === selector;
  if (!root || typeof root.querySelectorAll !== 'function') {
    throw new Error('Complex selector requires querySelectorAll: '+selector);
  }
  const list = root.querySelectorAll(selector);
  for (let i=0;i<list.length;i++) {
    const candidate = typeof list.item === 'function' ? list.item(i) : list[i];
    if (candidate === node || (node.entityId != null && candidate.entityId === node.entityId)) return true;
  }
  return false;
}

function hpInkStyle(node, rules, root) {
  const props = {};
  const attributes = node.attributes || {};
  for (const [selector,style] of rules) {
    if (hpMatches(node,selector,root,attributes)) Object.assign(props,style);
  }
  const inline = attributes.style;
  if (typeof inline === 'string') {
    for (const part of inline.split(';')) {
      const sep = part.indexOf(':');
      if (sep > 0) props[part.slice(0,sep).trim()] = part.slice(sep+1).trim();
    }
  }
  return props;
}

function hpLength(value, span) {
  if (value === '0') return 0;
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:px|%)$/.test(value)) return NaN;
  return parseFloat(value) * (value.endsWith('%') ? span/100 : 1);
}

// Ink 0.22 exposes client sizes and selectors but no native position getter.
// Only resolve explicit positioned boxes, never guess flow layout coordinates.
function hpInkBox(node, rules, root) {
  const width = node.clientWidth, height = node.clientHeight;
  if (!width || !height) return null;
  let x = 0, y = 0;
  for (let el=node; el && el.tagName !== 'fragment'; el=el.parentNode) {
    const parent = el.parentNode;
    const style = hpInkStyle(el,rules,root);
    if (style.display === 'none' || style.visibility === 'hidden' || el.attributes.hidden === true) return null;
    if (style.transform && style.transform !== 'none') throw new Error('Transformed Ink layout requires measure()');
    if (parent && parent.tagName === 'fragment' && !['absolute','fixed'].includes(style.position)) break;
    if (!parent || !['absolute','fixed'].includes(style.position)) {
      throw new Error('Ink flow layout requires measure() or manual bounds');
    }
    const w = parent.clientWidth, h = parent.clientHeight;
    const dx = style.left != null ? hpLength(style.left,w) : w-el.clientWidth-hpLength(style.right,w);
    const dy = style.top != null ? hpLength(style.top,h) : h-el.clientHeight-hpLength(style.bottom,h);
    x += dx + hpLength(style['margin-left'] || '0',w) - (parent.scrollLeft || 0);
    y += dy + hpLength(style['margin-top'] || '0',h) - (parent.scrollTop || 0);
    if (style.position === 'fixed') break;
  }
  return {x,y,width,height};
}

function hpMeasure(node, root, rules, measure) {
  let box;
  if (measure) box = measure(node,root);
  else if (typeof node.getBoundingClientRect === 'function') {
    const rect = node.getBoundingClientRect();
    const base = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
    const win = node.ownerDocument && node.ownerDocument.defaultView;
    if (win && win.getComputedStyle(node).visibility === 'hidden') return null;
    box = {x:rect.left-(base ? base.left : 0),y:rect.top-(base ? base.top : 0),
      width:rect.width,height:rect.height};
  } else box = hpInkBox(node,rules,root);
  if (!box || box.width === 0 || box.height === 0) return null;
  const {x,y,width,height} = box;
  if (![x,y,width,height].every(Number.isFinite) || width < 0 || height < 0) {
    throw new Error('Cannot resolve target bounds. Refresh the WXSS copy, supply measure(), or use manual bounds.');
  }
  return box;
}

function hpListen(owner,dispose) {
  if (!owner) return () => {};
  const events = ['destroy','detached'];
  if (typeof owner.addEventListener === 'function' && typeof owner.removeEventListener === 'function') {
    const handle = event => { if (!event || !event.target || event.target === owner) dispose(); };
    for (const name of events) owner.addEventListener(name,handle);
    return () => { for (const name of events) owner.removeEventListener(name,handle); };
  }
  if (typeof owner.on === 'function' && typeof owner.off === 'function') {
    for (const name of events) owner.on(name,dispose);
    return () => { for (const name of events) owner.off(name,dispose); };
  }
  return () => {};
}
const hpDefaults = {
  autoClick: false, dwellMs: 1000, activationDelayMs: 0,
  gain: 1, horizontalGain: 1.5, verticalGain: 2, deadZone: 0.015,
  maxGapMs: 100, frequency: 60
};

function hpPositive(n, name, zero = false) {
  if (!Number.isFinite(n) || (zero ? n < 0 : n <= 0)) throw new RangeError(name);
}

function hpOptions(current, patch) {
  for (const key of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(hpDefaults, key)) throw new TypeError('Unknown setting: ' + key);
  }
  const next = { ...current, ...patch };
  if (typeof next.autoClick !== 'boolean') throw new TypeError('autoClick must be boolean');
  for (const key of ['dwellMs','gain','horizontalGain','verticalGain','maxGapMs','frequency']) {
    hpPositive(next[key],key);
  }
  hpPositive(next.activationDelayMs,'activationDelayMs',true);
  hpPositive(next.deadZone,'deadZone',true);
  return next;
}

function hpId(id) {
  if ((typeof id === 'string' && id.length) || Number.isFinite(id)) return id;
  throw new TypeError('Expected a nonempty string or finite numeric target id');
}

// The first region wins overlaps. Rectangles use top-left coordinates, circles use centers.
export function createHitTest(targets) {
  if (!Array.isArray(targets)) throw new TypeError('targets must be an array');
  const ids = new Set();
  const regions = targets.map(t => {
    const {id,x,y,radius,width,height} = t;
    hpId(id);
    if (ids.has(id)) throw new TypeError('Duplicate target id: ' + id);
    ids.add(id);
    if (![x,y].every(Number.isFinite)) throw new TypeError('Invalid target coordinates');
    if (radius !== undefined) {
      hpPositive(radius,'radius');
      return {id, contains: (a,b) => (a-x)**2 + (b-y)**2 <= radius**2};
    }
    hpPositive(width,'width');
    hpPositive(height,'height');
    return {id, contains: (a,b) => a >= x && a < x+width && b >= y && b < y+height};
  });
  return (x,y) => {
    for (const region of regions) if (region.contains(x,y)) return region.id;
    return null;
  };
}

export function createHeadPointer(options = {}) {
  const {bounds = {}, targets, hitTest, root = typeof document === 'undefined' ? null : document,
    pagePath, onHoverChange, onActivate, onDeactivate,
    onClick, onFrame, onError, onReading, sensorFactory, ...settings} = options;
  const {left = 0, top = 0, width = 480, height = 352} = bounds;
  hpPositive(width,'bounds.width');
  hpPositive(height,'bounds.height');
  if (![left,top].every(Number.isFinite)) throw new TypeError('Invalid bounds');
  if (targets !== undefined && hitTest !== undefined) throw new TypeError('Choose targets or hitTest');
  if (hitTest !== undefined && typeof hitTest !== 'function') throw new TypeError('hitTest must be a function');
  let fallback = hitTest;
  const entries = new Map();
  const paths = Object.keys(hpLayouts);
  const rules = hpLayouts[pagePath || (paths.length === 1 ? paths[0] : '')] || [];
  let observer = null, sweep = null, destroyed = false;
  let config = hpOptions(hpDefaults,settings);
  let u = 0.5, v = 0.5, previous = null, lastTick = null, entered = null;
  let hoverId = null, activeId = null, locked = false, progress = 0;
  let sensor = null, detach = null, lastFrame = null, canAutoStart = true;
  const x = () => Math.round(left + width*u);
  const y = () => Math.round(top + height*v);
  const clamp = n => Math.max(0, Math.min(1,n));

  function snapshot() {
    return {x:x(), y:y(), hoverId, activeId, progress, gain:config.gain};
  }

  function publish() {
    if (!onFrame) return;
    const s = snapshot();
    if (lastFrame && s.x === lastFrame.x && s.y === lastFrame.y &&
        s.hoverId === lastFrame.hoverId && s.activeId === lastFrame.activeId &&
        s.progress === lastFrame.progress && s.gain === lastFrame.gain) return;
    lastFrame = s;
    onFrame(s);
  }

  function cancel() {
    entered = null;
    progress = 0;
  }

  function deactivate(id) {
    if (id === null) return;
    const entry = entries.get(id);
    if (entry && entry.onDeactivate) entry.onDeactivate(id);
    if (onDeactivate) onDeactivate(id);
  }

  function transition(id) {
    if (id === hoverId) return;
    const old = hoverId, active = activeId;
    hoverId = id;
    activeId = null;
    locked = false;
    cancel();
    deactivate(active);
    if (onHoverChange) onHoverChange(id,old);
  }

  function unwatch() {
    if (observer) observer.disconnect();
    if (sweep !== null) clearInterval(sweep);
    observer = sweep = null;
  }

  function watch() {
    unwatch();
    let needsPoll = false;
    for (const item of entries.values()) {
      for (const node of item.sources) {
        const doc = node.ownerDocument;
        const Observer = doc && doc.defaultView && doc.defaultView.MutationObserver;
        if (Observer) {
          if (!observer) observer = new Observer(refreshTargets);
          observer.observe(doc,{subtree:true,childList:true,attributes:true});
        } else if (item.selector || 'isConnected' in node) needsPoll = true;
      }
    }
    // Ink nodes are not DOM nodes. Re-query their identity even while the gyro is idle.
    if (needsPoll) {
      sweep = setInterval(refreshTargets,200);
      if (sweep && sweep.unref) sweep.unref();
    }
  }

  function removeTarget(id) {
    const item = entries.get(id);
    if (!item || item.removing) return false;
    item.removing = true;
    for (const off of item.cleanups) off();
    try {
      if (hoverId === id) { transition(null); publish(); }
    } finally {
      entries.delete(id);
      watch();
    }
    return true;
  }

  function refreshTargets() {
    for (const item of entries.values()) {
      if (item.removing || !item.node) continue;
      const {node,selector,scope,id} = item;
      const current = selector ? scope.querySelector(selector) : node;
      if (!current || item.sources.some(source => source.isConnected === false) ||
          (current !== node && (node.entityId == null || current.entityId !== node.entityId))) {
        removeTarget(id);
        continue;
      }
      if (item.measureNode) {
        try { item.box = item.measureNode(); }
        catch (error) {
          removeTarget(id);
          if (onError) onError(error);
          else throw error;
          continue;
        }
        if (id === hoverId && !item.contains(x(),y())) { transition(null); publish(); }
      }
    }
  }

  function addTarget(input, handlers = {}) {
    if (destroyed) throw new Error('Pointer destroyed');
    const target = typeof input === 'string' ? {...handlers,selector:input} : {...input,...handlers};
    const {selector,owner,measure} = target;
    const id = hpId(target.id === undefined ? selector : target.id);
    if (entries.has(id)) throw new TypeError('Duplicate target id: ' + id);
    const scope = target.root || root;
    if (selector !== undefined && (typeof selector !== 'string' || !selector.trim() ||
        !scope || typeof scope.querySelector !== 'function')) throw new TypeError('Expected selector and query root');
    const node = selector ? scope.querySelector(selector) : target.element;
    if (selector && !node) throw new Error('Target not mounted: ' + selector);
    const sources = [...new Set([node,owner].filter(Boolean))];
    if (sources.some(obj => typeof obj !== 'object' || obj.isConnected === false)) {
      throw new TypeError('Expected a mounted target or owner');
    }
    const item = {id,scope,selector,node:node || owner,sources,cleanups:[],onActivate:target.onActivate,
      onDeactivate:target.onDeactivate,onClick:target.onClick};
    if (node) {
      item.measureNode = () => hpMeasure(node,scope,rules,measure);
      item.box = item.measureNode();
      item.contains = (a,b) => {
        const r = item.box;
        return !!r && a >= r.x && a < r.x+r.width && b >= r.y && b < r.y+r.height;
      };
    } else {
      const test = createHitTest([{...target,id}]);
      item.contains = (a,b) => test(a,b) !== null;
    }
    const dispose = () => entries.get(id)?.dispose === dispose && removeTarget(id);
    item.dispose = dispose;
    entries.set(id,item);
    for (const obj of sources) item.cleanups.push(hpListen(obj,dispose));
    watch();
    return dispose;
  }

  function aim() {
    refreshTargets();
    const a = x(), b = y();
    for (const item of entries.values()) {
      if (!item.removing && item.contains(a,b)) { transition(item.id); return; }
    }
    const id = fallback ? fallback(a,b) : null;
    transition(id == null ? null : hpId(id));
  }

  function leave() {
    transition(null);
    lastTick = previous = null;
    publish();
  }

  function center() {
    u = v = 0.5;
    lastTick = previous = null;
    cancel();
    aim();
    publish();
  }

  function configure(patch) {
    const next = hpOptions(config,patch);
    if (sensor && next.frequency !== config.frequency) throw new Error('Stop before changing frequency');
    const activationChanged = config.activationDelayMs !== next.activationDelayMs;
    const resetTimer = config.autoClick !== next.autoClick || config.dwellMs !== next.dwellMs;
    config = next;
    if (activationChanged || resetTimer) cancel();
    if (activationChanged && activeId !== null) {
      const old = activeId;
      activeId = null;
      deactivate(old);
    }
    publish();
  }

  function setTargets(list) {
    createHitTest(list);
    fallback = undefined;
    leave();
    for (const id of Array.from(entries.keys())) removeTarget(id);
    for (const item of list) addTarget(item);
  }

  // Motion and clock can be driven separately by a replay or a desktop simulator.
  function integrate(ms,pitch,yaw) {
    if (![ms,pitch,yaw].every(Number.isFinite) || (previous !== null && ms <= previous)) return false;
    const dt = previous === null ? 0 : ms - previous;
    previous = ms;
    if (dt > 0 && dt <= config.maxGapMs) {
      const k = dt * config.gain / 1000;
      if (Math.abs(yaw) > config.deadZone) u = clamp(u - config.horizontalGain*yaw*k);
      if (Math.abs(pitch) > config.deadZone) v = clamp(v - config.verticalGain*pitch*k);
    }
    return true;
  }

  function move(ms,pitch,yaw) {
    if (!integrate(ms,pitch,yaw)) return false;
    aim();
    return true;
  }

  function click(source,elapsedMs) {
    if (hoverId === null) return null;
    const id = hoverId;
    locked = true;
    cancel();
    const entry = entries.get(id);
    if (entry && entry.onClick) entry.onClick(id,{source,elapsedMs,x:x(),y:y()});
    if (onClick) onClick(id,{source,elapsedMs,x:x(),y:y()});
    return id;
  }

  function confirm() {
    refreshTargets();
    const id = click('manual',0);
    publish();
    return id;
  }

  function tick(now) {
    if (!Number.isFinite(now)) return null;
    if (lastTick !== null && (now < lastTick || now-lastTick > config.maxGapMs)) cancel();
    lastTick = now;
    aim();
    let clicked = null;
    if (hoverId !== null) {
      if (entered === null) entered = now;
      const delay = activeId === null ? config.activationDelayMs : 0;
      if (activeId === null && now-entered >= delay) {
        activeId = hoverId;
        entered += delay;
        const entry = entries.get(activeId);
        if (entry && entry.onActivate) entry.onActivate(activeId);
        if (activeId !== null && onActivate) onActivate(activeId);
      }
      if (entered !== null && activeId !== null && config.autoClick && !locked) {
        const elapsed = now-entered;
        if (elapsed >= config.dwellMs) clicked = click('dwell',elapsed);
        else progress = elapsed/config.dwellMs;
      }
    }
    publish();
    return clicked;
  }

  function sample(ms,pitch,yaw) {
    if (!integrate(ms,pitch,yaw)) return false;
    const clicked = tick(ms);
    if (onReading) onReading(ms,clicked);
    return true;
  }

  function stop() {
    canAutoStart = false;
    const old = sensor, cleanup = detach;
    sensor = detach = null;
    try {
      if (cleanup) cleanup();
    } finally {
      try { if (old) old.stop(); }
      finally { leave(); lastFrame = null; }
    }
  }

  function fail(error) {
    stop();
    if (onError) onError(error);
    else throw error;
  }

  // Ink may issue another onShow when moving the same Page to an assistant
  // card, even without a matching onHide. Only the first show may opt in.
  function startOnShow() {
    if (destroyed) return null;
    if (canAutoStart) return start();
    stop();
    return null;
  }

  function start() {
    if (destroyed) throw new Error('Pointer destroyed');
    canAutoStart = false;
    if (sensor) return sensor;
    try {
      const opts = {frequency:config.frequency};
      if (!sensorFactory && typeof Gyroscope !== 'function') throw new Error('Gyroscope unavailable');
      const current = sensorFactory ? sensorFactory(opts) : new Gyroscope(opts);
      sensor = current;
      const read = () => {
        if (detach === cleanup && current.hasReading !== false) sample(current.timestamp,current.x,current.y);
      };
      const error = e => {
        if (detach === cleanup) fail(new Error(String(e && (e.message || e.error) || 'Gyroscope error')));
      };
      // Check subscription identity even if a factory returns the same device.
      const cleanup = () => {
        if (typeof current.removeEventListener === 'function') {
          current.removeEventListener('reading',read);
          current.removeEventListener('error',error);
        }
      };
      detach = cleanup;
      current.addEventListener('reading',read);
      current.addEventListener('error',error);
      current.start();
      return sensor;
    } catch (error) {
      fail(error);
      return null;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try { stop(); }
    finally {
      fallback = undefined;
      for (const id of Array.from(entries.keys())) removeTarget(id);
      unwatch();
    }
  }
  if (targets !== undefined) {
    createHitTest(targets);
    for (const item of targets) addTarget(item);
  }
  return {start,startOnShow,stop,destroy,sample,move,tick,confirm,center,leave,configure,
    addTarget,removeTarget,refreshTargets,setTargets,snapshot};
}
// Generated by rokid-head-pointer. SHA256 bdfb21e9d8519f5efe31e03c742e9145d4b0719ed20a0af6ccccfc6eae655000
