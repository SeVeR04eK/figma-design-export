// Sandbox half of the plugin. Runs inside Figma's plugin sandbox: it has the `figma`
// API but no DOM, no fetch, no file system and maybe no TextEncoder, so it only
// gathers data and streams finished files (strings or Uint8Array) to ui.html, which
// builds the zip. The syntax is kept conservative (no `?.`, `??`, object spread)
// because the sandbox's JS engine version is not guaranteed.
//
// The manifest uses "documentAccess": "dynamic-page", so only the async document
// APIs are allowed: pages must be loaded with loadAsync(), instances resolved with
// getMainComponentAsync(), styles and variables fetched with the *Async getters.

'use strict';

const GENERATOR = 'figma-design-export';
const VERSION = '0.1.0';

// Yield back to Figma every N nodes so the editor stays responsive on big files.
const YIELD_EVERY = 250;
const MAX_PNG_SIDE = 8192;
// Screens taller or wider than this (at 1x) are also exported in parts, because one
// huge PNG is hard to read for people and models alike.
const PARTS_THRESHOLD = 4096;
const SVG_MAX_SIDE = 256;
const ALIAS_MAX_DEPTH = 20;
const SLUG_MAX = 60;

const SHAPE_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON', 'RECTANGLE']);
const SVG_CONTAINER_TYPES = new Set(['FRAME', 'GROUP', 'COMPONENT', 'INSTANCE']);
const PNG_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'GROUP']);
const STYLE_ID_PROPS = ['fillStyleId', 'strokeStyleId', 'effectStyleId', 'gridStyleId', 'textStyleId'];
const TEXT_MIXABLE_PROPS = ['fontName', 'fontSize', 'fontWeight', 'fills', 'fillStyleId', 'textStyleId',
  'textDecoration', 'textCase', 'letterSpacing', 'lineHeight', 'hyperlink'];

// getStyledTextSegments rejects field names the installed Figma version does not
// know, so the full list is tried once and the basic list is the fallback.
const SEGMENT_FIELDS_FULL = ['fontName', 'fontSize', 'fontWeight', 'fills', 'fillStyleId', 'textStyleId',
  'textDecoration', 'textCase', 'letterSpacing', 'lineHeight', 'hyperlink', 'listOptions', 'indentation',
  'boundVariables'];
const SEGMENT_FIELDS_BASIC = ['fontName', 'fontSize', 'fontWeight', 'fills', 'textDecoration', 'textCase',
  'letterSpacing', 'lineHeight'];

// ---------------------------------------------------------------------------------
// Property table. Each entry is [name] (always written when present) or
// [name, default]. A default is a plain value compared after serialization, or a
// predicate made with pred(). Values equal to their default are omitted from the
// output, which keeps screen JSON small; the zip's README lists these defaults.

function pred(label, test) {
  test.label = label;
  return test;
}

const isDefaultBlend = pred('PASS_THROUGH or NORMAL', function (v) {
  return v === 'PASS_THROUGH' || v === 'NORMAL';
});
const isFullEllipse = pred('full ellipse (0 → 2π, innerRadius 0)', function (v) {
  return !!v && v.startingAngle === 0 && v.innerRadius === 0 &&
    typeof v.endingAngle === 'number' && Math.abs(v.endingAngle - 2 * Math.PI) < 1e-3;
});

const PROPERTY_GROUPS = [
  {
    name: 'Base',
    props: [
      ['visible', true], ['opacity', 1], ['blendMode', isDefaultBlend], ['isMask', false],
      ['maskType', 'ALPHA'], ['x'], ['y'], ['width'], ['height'], ['rotation', 0],
      ['absoluteBoundingBox'], ['constraints', { horizontal: 'MIN', vertical: 'MIN' }],
      ['minWidth', null], ['maxWidth', null], ['minHeight', null], ['maxHeight', null],
      ['layoutAlign', 'INHERIT'], ['layoutGrow', 0], ['layoutPositioning', 'AUTO'],
      ['layoutSizingHorizontal', 'FIXED'], ['layoutSizingVertical', 'FIXED']
    ]
  },
  {
    name: 'Container',
    props: [
      ['layoutMode', 'NONE'], ['clipsContent'], ['layoutGrids', []], ['gridStyleId', ''],
      ['overflowDirection', 'NONE'], ['numberOfFixedChildren', 0]
    ]
  },
  {
    name: 'Auto layout',
    when: 'layoutMode is not NONE',
    test: function (node) {
      const mode = readProp(node, 'layoutMode');
      return mode !== MISSING && mode !== 'NONE';
    },
    props: [
      ['layoutWrap'], ['primaryAxisSizingMode'], ['counterAxisSizingMode'], ['primaryAxisAlignItems'],
      ['counterAxisAlignItems'], ['counterAxisAlignContent'], ['paddingLeft'], ['paddingRight'],
      ['paddingTop'], ['paddingBottom'], ['itemSpacing'], ['counterAxisSpacing'], ['itemReverseZIndex'],
      ['strokesIncludedInLayout']
    ]
  },
  {
    name: 'Grid layout',
    when: 'layoutMode is GRID',
    test: function (node) { return readProp(node, 'layoutMode') === 'GRID'; },
    props: [
      ['gridRowCount'], ['gridColumnCount'], ['gridRowGap'], ['gridColumnGap'], ['gridRowSizes'],
      ['gridColumnSizes']
    ]
  },
  {
    name: 'Grid child',
    when: 'parent layoutMode is GRID',
    test: function (node, parentLayoutMode) { return parentLayoutMode === 'GRID'; },
    props: [
      ['gridRowAnchorIndex'], ['gridColumnAnchorIndex'], ['gridRowSpan'], ['gridColumnSpan'],
      ['gridChildHorizontalAlign'], ['gridChildVerticalAlign']
    ]
  },
  {
    name: 'Fills',
    props: [['fills', []], ['fillStyleId', '']]
  },
  {
    name: 'Strokes',
    when: 'strokes is not empty',
    test: function (node) {
      const strokes = readProp(node, 'strokes');
      return strokes === figma.mixed || (Array.isArray(strokes) && strokes.length > 0);
    },
    props: [
      ['strokes'], ['strokeStyleId', ''], ['strokeWeight'], ['strokeTopWeight'], ['strokeRightWeight'],
      ['strokeBottomWeight'], ['strokeLeftWeight'], ['strokeAlign'], ['strokeCap'], ['strokeJoin'],
      ['strokeMiterLimit'], ['dashPattern', []]
    ]
  },
  {
    name: 'Corners',
    props: [['cornerRadius', 0], ['cornerSmoothing', 0]]
  },
  {
    name: 'Corner detail',
    when: 'cornerRadius is MIXED',
    test: function (node) { return readProp(node, 'cornerRadius') === figma.mixed; },
    props: [['topLeftRadius'], ['topRightRadius'], ['bottomLeftRadius'], ['bottomRightRadius']]
  },
  {
    name: 'Effects',
    props: [['effects', []], ['effectStyleId', '']]
  },
  {
    name: 'Variables',
    props: [['boundVariables', {}], ['explicitVariableModes', {}]]
  },
  {
    name: 'Components',
    props: [
      ['key'], ['description', ''], ['remote', false], ['componentPropertyDefinitions', {}],
      ['componentPropertyReferences', {}], ['variantProperties', null], ['componentProperties', {}],
      ['overrides', []], ['isExposedInstance', false]
    ]
  },
  {
    name: 'Text',
    props: [
      ['characters'], ['fontName'], ['fontSize'], ['fontWeight'], ['textAlignHorizontal'],
      ['textAlignVertical'], ['textAutoResize'], ['textTruncation', 'DISABLED'], ['maxLines', null],
      ['textCase', 'ORIGINAL'], ['textDecoration', 'NONE'], ['letterSpacing'], ['lineHeight'],
      ['paragraphSpacing', 0], ['paragraphIndent', 0], ['listSpacing', 0], ['leadingTrim', 'NONE'],
      ['textStyleId', ''], ['hyperlink', null]
    ]
  },
  {
    name: 'Shapes',
    props: [['booleanOperation'], ['arcData', isFullEllipse], ['pointCount']]
  },
  {
    name: 'Prototype/handoff',
    props: [['reactions', []], ['devStatus', null]]
  }
];

// Getters that are expected to throw on some node kinds (componentPropertyDefinitions
// throws on variants and instances by design), so failures are not worth a warning.
const QUIET_GETTERS = new Set(['componentPropertyDefinitions']);

const MISSING = { missing: true };

// ---------------------------------------------------------------------------------
// Small helpers.

function tick() {
  return new Promise(function (resolve) { setTimeout(resolve, 0); });
}

function post(msg) {
  figma.ui.postMessage(msg);
}

function slugify(name) {
  const slug = String(name == null ? '' : name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return slug || 'node';
}

function safeId(id) {
  return String(id).replace(/[^A-Za-z0-9]/g, '-');
}

function fileStem(name, id) {
  return slugify(name) + '--' + safeId(id);
}

function roundNum(n) {
  if (!isFinite(n) || Number.isInteger(n)) return n;
  const r = Math.round(n * 1000) / 1000;
  return r === 0 ? 0 : r; // avoid -0 in JSON
}

function hex2(c) {
  const v = Math.max(0, Math.min(255, Math.round(c * 255)));
  return (v < 16 ? '0' : '') + v.toString(16).toUpperCase();
}

function isColor(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (typeof v.r !== 'number' || typeof v.g !== 'number' || typeof v.b !== 'number') return false;
  const keys = Object.keys(v);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== 'r' && keys[i] !== 'g' && keys[i] !== 'b' && keys[i] !== 'a') return false;
  }
  return true;
}

// Computed from the unrounded channels so the hex is exact even though r/g/b are
// rounded to 3 decimals.
function toHex(c) {
  let h = '#' + hex2(c.r) + hex2(c.g) + hex2(c.b);
  if (typeof c.a === 'number' && c.a < 1) h += hex2(c.a);
  return h;
}

function isAlias(v) {
  return !!v && typeof v === 'object' && v.type === 'VARIABLE_ALIAS' && typeof v.id === 'string';
}

function isEmptyContainer(v) {
  if (Array.isArray(v)) return v.length === 0;
  return !!v && typeof v === 'object' && Object.keys(v).length === 0;
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Moves `children` to the end after adding a key, so the JSON keeps "children last".
function setBeforeChildren(obj, key, value) {
  const kids = obj.children;
  if (kids !== undefined) delete obj.children;
  obj[key] = value;
  if (kids !== undefined) obj.children = kids;
}

function imageExtension(bytes) {
  if (!bytes || bytes.length < 4) return 'bin';
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  return 'bin';
}

function localDate(d) {
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function errorText(e) {
  if (e && e.message) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------------
// Export state: everything collected while walking, shared by all phases.

function createState(options) {
  return {
    options: options,
    files: [],          // [{ path, data }] JSON files, emitted at the end
    warnings: [],
    getterErrors: new Map(),
    nodeCount: 0,
    variableIds: new Set(),
    styleIds: new Set(),
    imageHashes: new Set(),
    fonts: new Map(),
    masters: new Map(),       // component id -> { node, page, file }
    referenced: new Map(),    // component id -> main component node from instances
    instanceCounts: new Map(),
    svgGroups: new Map(),     // dedupe key -> { node, outs, componentId, name }
    segmentFields: null,
    segmentsBroken: false,
    currentPage: null,
    currentFile: null,
    counts: { png: 0, svg: 0, images: 0 }
  };
}

function warn(st, message) {
  st.warnings.push(message);
}

function readProp(node, name, st) {
  try {
    if (!(name in node)) return MISSING;
  } catch (e) {
    return MISSING;
  }
  try {
    return node[name];
  } catch (e) {
    if (st && !QUIET_GETTERS.has(name)) {
      const rec = st.getterErrors.get(name);
      if (rec) rec.count++;
      else st.getterErrors.set(name, { count: 1, nodeId: node.id, message: errorText(e) });
    }
    return MISSING;
  }
}

// Converts Plugin API values into plain JSON: figma.mixed -> "MIXED", numbers rounded,
// colours get `hex`. It also records variable ids and image hashes as it goes, so
// any value that passes through here is covered by variables.json and images/.
function serialize(value, st, depth) {
  depth = depth || 0;
  if (value === figma.mixed) return 'MIXED';
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number') return roundNum(value);
  if (t === 'string' || t === 'boolean') return value;
  if (t !== 'object' || depth > 40) return undefined;
  if (value instanceof Uint8Array) return undefined;
  if (Array.isArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const s = serialize(value[i], st, depth + 1);
      arr.push(s === undefined ? null : s);
    }
    return arr;
  }
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const s = serialize(value[keys[i]], st, depth + 1);
    if (s !== undefined) out[keys[i]] = s;
  }
  if (isColor(value)) out.hex = toHex(value);
  if (st) {
    if (isAlias(value)) st.variableIds.add(value.id);
    if (value.type === 'IMAGE' && typeof value.imageHash === 'string') st.imageHashes.add(value.imageHash);
  }
  return out;
}

function isDefault(value, def, hasDefault) {
  if (value === undefined || value === null) return true;
  if (!hasDefault) return false;
  if (typeof def === 'function') return def(value);
  if (isEmptyContainer(def)) return isEmptyContainer(value);
  return sameJson(value, def);
}

function readProperties(node, parentLayoutMode, out, st) {
  for (let g = 0; g < PROPERTY_GROUPS.length; g++) {
    const group = PROPERTY_GROUPS[g];
    if (group.test && !group.test(node, parentLayoutMode)) continue;
    for (let i = 0; i < group.props.length; i++) {
      const prop = group.props[i];
      const raw = readProp(node, prop[0], st);
      if (raw === MISSING) continue;
      const value = serialize(raw, st);
      if (isDefault(value, prop[1], prop.length > 1)) continue;
      out[prop[0]] = value;
    }
  }
}

function addFont(st, fontName) {
  if (!fontName || typeof fontName !== 'object' || typeof fontName.family !== 'string') return;
  const key = fontName.family + '\u0000' + fontName.style;
  if (!st.fonts.has(key)) st.fonts.set(key, { family: fontName.family, style: fontName.style });
}

function collectStyleIds(obj, st) {
  for (let i = 0; i < STYLE_ID_PROPS.length; i++) {
    const v = obj[STYLE_ID_PROPS[i]];
    if (typeof v === 'string' && v !== '' && v !== 'MIXED') st.styleIds.add(v);
  }
}

function pageOf(node) {
  let n = node;
  try {
    while (n && n.type !== 'PAGE') n = n.parent;
  } catch (e) {
    return null;
  }
  return n || null;
}

function componentSetOf(node) {
  try {
    const p = node.parent;
    if (p && p.type === 'COMPONENT_SET') return p;
  } catch (e) { /* remote components may have no readable parent */ }
  return null;
}

// ---------------------------------------------------------------------------------
// Phase 1: walk the layers.

async function addMainComponent(node, out, st) {
  let main = null;
  try {
    main = await node.getMainComponentAsync();
  } catch (e) {
    warn(st, 'Could not resolve main component of instance ' + node.id + ': ' + errorText(e));
  }
  if (!main) return;
  const set = componentSetOf(main);
  const info = { id: main.id, name: main.name };
  const key = readProp(main, 'key', st);
  if (key !== MISSING && key) info.key = key;
  info.remote = readProp(main, 'remote', st) === true;
  if (set) {
    info.componentSetId = set.id;
    info.componentSetName = set.name;
  }
  out.mainComponent = info;
  st.instanceCounts.set(main.id, (st.instanceCounts.get(main.id) || 0) + 1);
  if (!st.referenced.has(main.id)) st.referenced.set(main.id, main);
}

function readSegments(node, out, st) {
  if (st.segmentsBroken || typeof node.getStyledTextSegments !== 'function') return;
  let segs = null;
  if (st.segmentFields) {
    try {
      segs = node.getStyledTextSegments(st.segmentFields);
    } catch (e) {
      warn(st, 'getStyledTextSegments failed on ' + node.id + ': ' + errorText(e));
      return;
    }
  } else {
    const lists = [SEGMENT_FIELDS_FULL, SEGMENT_FIELDS_BASIC];
    for (let i = 0; i < lists.length && !segs; i++) {
      try {
        segs = node.getStyledTextSegments(lists[i]);
        st.segmentFields = lists[i];
      } catch (e) { /* try the next, smaller field list */ }
    }
    if (!segs) {
      st.segmentsBroken = true;
      warn(st, 'getStyledTextSegments is not usable in this Figma version; text segments are omitted.');
      return;
    }
  }
  let mixed = false;
  for (let i = 0; i < TEXT_MIXABLE_PROPS.length; i++) {
    if (out[TEXT_MIXABLE_PROPS[i]] === 'MIXED') mixed = true;
  }
  if (!mixed && segs.length <= 1) return;
  out.segments = segs.map(function (s) {
    const seg = serialize(s, st);
    collectStyleIds(seg, st);
    addFont(st, s.fontName);
    return seg;
  });
}

function hasMediaPaint(paints) {
  if (!Array.isArray(paints)) return false;
  for (let i = 0; i < paints.length; i++) {
    const p = paints[i];
    if (p && (p.type === 'IMAGE' || p.type === 'VIDEO')) return true;
  }
  return false;
}

// Bottom-up SVG candidacy (see README "Asset rules"): computed from the children's
// results so no subtree is scanned twice.
function svgInfo(node, out, childInfos) {
  if (out.visible === false) return { ok: true, nonRect: false, candidate: false };
  const type = node.type;
  const isShape = SHAPE_TYPES.has(type);
  if (!isShape && !SVG_CONTAINER_TYPES.has(type)) return { ok: false, nonRect: false, candidate: false };
  let ok = !hasMediaPaint(out.fills) && !hasMediaPaint(out.strokes);
  let nonRect = isShape && type !== 'RECTANGLE';
  for (let i = 0; i < childInfos.length; i++) {
    if (!childInfos[i].ok) ok = false;
    if (childInfos[i].nonRect) nonRect = true;
  }
  const side = Math.max(Number(out.width) || 0, Number(out.height) || 0);
  return { ok: ok, nonRect: nonRect, candidate: ok && nonRect && side <= SVG_MAX_SIDE };
}

function registerSvgRoot(node, out, st) {
  if (!st.options.svg) return;
  let key, componentId = null, name = node.name;
  if (node.type === 'INSTANCE' && out.mainComponent) {
    componentId = out.mainComponent.id;
    name = out.mainComponent.componentSetName
      ? out.mainComponent.componentSetName + ' ' + out.mainComponent.name
      : out.mainComponent.name;
  } else if (node.type === 'COMPONENT') {
    componentId = node.id;
    const set = componentSetOf(node);
    if (set) name = set.name + ' ' + node.name;
  }
  key = componentId ? 'main:' + componentId : 'node:' + node.id;
  let group = st.svgGroups.get(key);
  if (!group) {
    group = { node: node, outs: [], componentId: componentId, name: name, width: out.width, height: out.height };
    st.svgGroups.set(key, group);
  }
  group.outs.push(out);
}

async function walk(node, parentLayoutMode, st) {
  st.nodeCount++;
  if (st.nodeCount % YIELD_EVERY === 0) await tick();

  const out = { id: node.id, name: node.name, type: node.type };
  readProperties(node, parentLayoutMode, out, st);
  collectStyleIds(out, st);
  addFont(st, out.fontName);

  if (node.type === 'INSTANCE') await addMainComponent(node, out, st);
  if (node.type === 'TEXT') readSegments(node, out, st);
  if ((node.type === 'COMPONENT' || node.type === 'COMPONENT_SET') && !st.masters.has(node.id)) {
    st.masters.set(node.id, { node: node, page: st.currentPage, file: st.currentFile });
  }

  const childInfos = [];
  const kids = readProp(node, 'children', st);
  if (kids !== MISSING && kids && kids.length) {
    const layoutMode = out.layoutMode || 'NONE';
    const children = [];
    for (let i = 0; i < kids.length; i++) {
      const r = await walk(kids[i], layoutMode, st);
      children.push(r.out);
      childInfos.push({ node: kids[i], out: r.out, ok: r.svg.ok, nonRect: r.svg.nonRect, candidate: r.svg.candidate });
    }
    out.children = children;
  }

  const info = svgInfo(node, out, childInfos);
  if (!info.candidate) {
    // This node cannot be one SVG, so each candidate child is a topmost candidate.
    for (let i = 0; i < childInfos.length; i++) {
      if (childInfos[i].candidate) registerSvgRoot(childInfos[i].node, childInfos[i].out, st);
    }
  }
  return { out: out, svg: info };
}

// ---------------------------------------------------------------------------------
// document.json: pages -> sections -> screens.

function screenEntry(node, pageSlug, st, tasks, parentLayoutMode) {
  const stem = fileStem(node.name, node.id);
  const entry = {
    kind: 'screen', id: node.id, name: node.name, type: node.type,
    x: roundNum(node.x), y: roundNum(node.y), width: roundNum(node.width), height: roundNum(node.height),
    file: 'screens/' + pageSlug + '/' + stem + '.json'
  };
  tasks.push({ node: node, entry: entry, pageSlug: pageSlug, stem: stem, parentLayoutMode: parentLayoutMode || 'NONE' });
  return entry;
}

function sectionEntry(node, pageSlug, st, tasks) {
  const entry = {
    kind: 'section', id: node.id, name: node.name,
    x: roundNum(node.x), y: roundNum(node.y), width: roundNum(node.width), height: roundNum(node.height)
  };
  const fills = serialize(readProp(node, 'fills', st) === MISSING ? [] : node.fills, st);
  entry.fills = Array.isArray(fills) ? fills : [];
  entry.children = collectEntries(node.children, pageSlug, st, tasks);
  return entry;
}

function collectEntries(children, pageSlug, st, tasks) {
  const entries = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'SECTION') entries.push(sectionEntry(child, pageSlug, st, tasks));
    else entries.push(screenEntry(child, pageSlug, st, tasks, 'NONE'));
  }
  return entries;
}

function pageEntry(page, st) {
  const entry = { id: page.id, name: page.name };
  const bg = readProp(page, 'backgrounds', st);
  entry.backgrounds = bg === MISSING ? [] : serialize(bg, st);
  const fsp = readProp(page, 'flowStartingPoints', st);
  entry.flowStartingPoints = fsp === MISSING ? [] : serialize(fsp, st);
  return entry;
}

async function buildDocument(st) {
  const tasks = [];
  const pages = [];
  if (st.options.scope === 'selection') {
    const page = figma.currentPage;
    const pageSlug = slugify(page.name);
    const entry = pageEntry(page, st);
    entry.children = [];
    const selection = page.selection;
    for (let i = 0; i < selection.length; i++) {
      const node = selection[i];
      if (node.type === 'SECTION') {
        entry.children.push(sectionEntry(node, pageSlug, st, tasks));
      } else {
        let parentMode = 'NONE';
        try {
          if (node.parent && 'layoutMode' in node.parent) parentMode = node.parent.layoutMode;
        } catch (e) { /* keep NONE */ }
        entry.children.push(screenEntry(node, pageSlug, st, tasks, parentMode));
      }
    }
    pages.push({ page: page, entry: entry });
  } else {
    const all = figma.root.children;
    for (let i = 0; i < all.length; i++) {
      const page = all[i];
      post({ type: 'progress', phase: 'Loading pages', done: i, total: all.length, label: page.name });
      await page.loadAsync();
      const pageSlug = slugify(page.name);
      const entry = pageEntry(page, st);
      const before = tasks.length;
      entry.children = collectEntries(page.children, pageSlug, st, tasks);
      for (let t = before; t < tasks.length; t++) tasks[t].page = page;
      pages.push({ page: page, entry: entry });
    }
  }
  for (let t = 0; t < tasks.length; t++) {
    if (!tasks[t].page) tasks[t].page = figma.currentPage;
  }
  return { doc: { fileName: figma.root.name, pages: pages.map(function (p) { return p.entry; }) }, tasks: tasks };
}

async function walkScreens(tasks, st) {
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    post({ type: 'progress', phase: 'Reading layers', done: i, total: tasks.length, label: task.node.name });
    st.currentPage = task.page;
    st.currentFile = task.entry.file;
    const r = await walk(task.node, task.parentLayoutMode, st);
    if (r.svg.candidate) registerSvgRoot(task.node, r.out, st);
    task.tree = r.out;
  }
}

// ---------------------------------------------------------------------------------
// Phase 2: components.json.

function buildComponents(st) {
  const list = [];
  const seen = new Set();
  const add = function (id, node, page, file) {
    if (seen.has(id)) return;
    seen.add(id);
    const entry = { id: id, name: node.name, type: node.type };
    const props = ['key', 'description', 'remote'];
    for (let i = 0; i < props.length; i++) {
      const v = readProp(node, props[i], st);
      if (v !== MISSING && v !== null && v !== undefined) entry[props[i]] = v;
    }
    if (entry.remote === undefined) entry.remote = false;
    const pg = page || (entry.remote ? null : pageOf(node));
    if (pg) entry.page = pg.name;
    if (file) entry.file = file;
    const set = node.type === 'COMPONENT' ? componentSetOf(node) : null;
    if (set) {
      entry.componentSetId = set.id;
      entry.componentSetName = set.name;
    }
    const vp = readProp(node, 'variantProperties', st);
    if (vp !== MISSING && vp) entry.variantProperties = serialize(vp, st);
    const defs = readProp(node, 'componentPropertyDefinitions', st);
    if (defs !== MISSING && defs && !isEmptyContainer(defs)) entry.componentPropertyDefinitions = serialize(defs, st);
    entry.instanceCount = st.instanceCounts.get(id) || 0;
    const group = st.svgGroups.get('main:' + id);
    if (group && group.path) entry.svg = group.path;
    list.push(entry);
  };
  st.masters.forEach(function (m, id) { add(id, m.node, m.page, m.file); });
  st.referenced.forEach(function (node, id) { add(id, node, null, null); });
  return list;
}

// ---------------------------------------------------------------------------------
// Styles (run before variables so variables bound in styles are included too).

const STYLE_KINDS = [
  { type: 'PAINT', key: 'paint', getter: 'getLocalPaintStylesAsync', fields: ['paints'] },
  {
    type: 'TEXT', key: 'text', getter: 'getLocalTextStylesAsync',
    fields: ['fontName', 'fontSize', 'letterSpacing', 'lineHeight', 'leadingTrim', 'paragraphIndent',
      'paragraphSpacing', 'listSpacing', 'textCase', 'textDecoration']
  },
  { type: 'EFFECT', key: 'effect', getter: 'getLocalEffectStylesAsync', fields: ['effects'] },
  { type: 'GRID', key: 'grid', getter: 'getLocalGridStylesAsync', fields: ['layoutGrids'] }
];

function styleEntry(style, kind, st) {
  const entry = { id: style.id, name: style.name };
  const base = ['key', 'description', 'remote'];
  for (let i = 0; i < base.length; i++) {
    const v = readProp(style, base[i], st);
    if (v !== MISSING && v !== undefined && v !== null) entry[base[i]] = v;
  }
  const bv = readProp(style, 'boundVariables', st);
  entry.boundVariables = bv === MISSING || !bv ? {} : serialize(bv, st);
  for (let i = 0; i < kind.fields.length; i++) {
    const v = readProp(style, kind.fields[i], st);
    if (v !== MISSING && v !== undefined) entry[kind.fields[i]] = serialize(v, st);
  }
  if (kind.type === 'TEXT') addFont(st, entry.fontName);
  return entry;
}

async function exportStyles(st) {
  const result = { paint: [], text: [], effect: [], grid: [] };
  const seen = new Set();
  for (let k = 0; k < STYLE_KINDS.length; k++) {
    const kind = STYLE_KINDS[k];
    let styles = [];
    try {
      styles = await figma[kind.getter]();
    } catch (e) {
      warn(st, 'Could not read local ' + kind.key + ' styles: ' + errorText(e));
    }
    for (let i = 0; i < styles.length; i++) {
      seen.add(styles[i].id);
      result[kind.key].push(styleEntry(styles[i], kind, st));
    }
  }
  const ids = Array.from(st.styleIds);
  for (let i = 0; i < ids.length; i++) {
    if (seen.has(ids[i])) continue;
    seen.add(ids[i]);
    let style = null;
    try {
      style = await figma.getStyleByIdAsync(ids[i]);
    } catch (e) {
      warn(st, 'Could not read style ' + ids[i] + ': ' + errorText(e));
      continue;
    }
    if (!style) {
      warn(st, 'Style ' + ids[i] + ' is referenced but could not be found (missing library?).');
      continue;
    }
    const kind = STYLE_KINDS.filter(function (s) { return s.type === style.type; })[0];
    if (!kind) continue;
    result[kind.key].push(styleEntry(style, kind, st));
  }
  return result;
}

// ---------------------------------------------------------------------------------
// Variables.

async function exportVariables(st) {
  const variables = new Map();   // id -> Variable or null when unreadable
  const order = [];
  const collections = new Map(); // id -> VariableCollection or null
  const collectionOrder = [];

  const addVariable = function (v) {
    if (!v || variables.has(v.id)) return;
    variables.set(v.id, v);
    order.push(v.id);
  };
  const getVariable = async function (id) {
    if (variables.has(id)) return variables.get(id);
    let v = null;
    try {
      v = await figma.variables.getVariableByIdAsync(id);
    } catch (e) {
      warn(st, 'Could not read variable ' + id + ': ' + errorText(e));
    }
    if (!v) {
      if (!variables.has(id)) warn(st, 'Variable ' + id + ' is referenced but could not be found (missing library?).');
      variables.set(id, null);
      return null;
    }
    addVariable(v);
    return v;
  };
  const getCollection = async function (id) {
    if (collections.has(id)) return collections.get(id);
    let c = null;
    try {
      c = await figma.variables.getVariableCollectionByIdAsync(id);
    } catch (e) {
      warn(st, 'Could not read variable collection ' + id + ': ' + errorText(e));
    }
    if (!c) warn(st, 'Variable collection ' + id + ' could not be found.');
    collections.set(id, c || null);
    if (c) collectionOrder.push(id);
    return c;
  };

  try {
    const local = await figma.variables.getLocalVariableCollectionsAsync();
    for (let i = 0; i < local.length; i++) {
      collections.set(local[i].id, local[i]);
      collectionOrder.push(local[i].id);
    }
  } catch (e) {
    warn(st, 'Could not read local variable collections: ' + errorText(e));
  }
  try {
    const local = await figma.variables.getLocalVariablesAsync();
    for (let i = 0; i < local.length; i++) addVariable(local[i]);
  } catch (e) {
    warn(st, 'Could not read local variables: ' + errorText(e));
  }
  const referenced = Array.from(st.variableIds);
  for (let i = 0; i < referenced.length; i++) await getVariable(referenced[i]);

  const modeName = function (collection, modeId) {
    if (collection && collection.modes) {
      for (let i = 0; i < collection.modes.length; i++) {
        if (collection.modes[i].modeId === modeId) return collection.modes[i].name;
      }
    }
    return modeId;
  };

  // Follows aliases. Same collection keeps the mode; another collection has no
  // way to know the consumer's mode here, so its default mode is used.
  const resolve = async function (variable, modeId, ownerName) {
    let current = variable;
    let mode = modeId;
    let cross = false;
    const visited = new Set();
    for (let depth = 0; depth <= ALIAS_MAX_DEPTH; depth++) {
      const key = current.id + '/' + mode;
      if (visited.has(key)) {
        warn(st, 'Variable alias cycle at "' + ownerName + '" (' + key + ').');
        return { value: null, cross: cross };
      }
      visited.add(key);
      const values = current.valuesByMode || {};
      let value = values[mode];
      if (value === undefined) {
        const c = await getCollection(current.variableCollectionId);
        if (c && values[c.defaultModeId] !== undefined) value = values[c.defaultModeId];
      }
      if (value === undefined) return { value: null, cross: cross };
      if (!isAlias(value)) return { value: serialize(value, null), cross: cross };
      const target = await getVariable(value.id);
      if (!target) return { value: null, cross: cross };
      if (target.variableCollectionId !== current.variableCollectionId) {
        const c = await getCollection(target.variableCollectionId);
        if (c) mode = c.defaultModeId;
        cross = true;
      }
      current = target;
    }
    warn(st, 'Variable alias chain deeper than ' + ALIAS_MAX_DEPTH + ' at "' + ownerName + '".');
    return { value: null, cross: cross };
  };

  const out = [];
  // `order` can grow while resolving (aliases into library variables), so index it.
  for (let i = 0; i < order.length; i++) {
    const v = variables.get(order[i]);
    if (!v) continue;
    const collection = await getCollection(v.variableCollectionId);
    const entry = {
      id: v.id, name: v.name, key: v.key, remote: v.remote === true,
      collection: collection ? collection.name : null, collectionId: v.variableCollectionId,
      resolvedType: v.resolvedType, description: v.description || '',
      scopes: serialize(v.scopes || [], null), codeSyntax: serialize(v.codeSyntax || {}, null),
      valuesByMode: {}, resolvedValuesByMode: {}
    };
    const values = v.valuesByMode || {};
    const modeIds = Object.keys(values);
    let crossAny = false;
    for (let m = 0; m < modeIds.length; m++) {
      const name = modeName(collection, modeIds[m]);
      const raw = values[modeIds[m]];
      if (isAlias(raw)) {
        const target = await getVariable(raw.id);
        entry.valuesByMode[name] = { type: 'VARIABLE_ALIAS', id: raw.id, name: target ? target.name : null };
      } else {
        entry.valuesByMode[name] = serialize(raw, null);
      }
      const r = await resolve(v, modeIds[m], v.name);
      entry.resolvedValuesByMode[name] = r.value;
      if (r.cross) crossAny = true;
    }
    if (crossAny) entry.crossCollectionDefaultMode = true;
    out.push(entry);
  }

  const outCollections = [];
  for (let i = 0; i < collectionOrder.length; i++) {
    const c = collections.get(collectionOrder[i]);
    if (!c) continue;
    outCollections.push({
      id: c.id, name: c.name, key: c.key, remote: c.remote === true,
      defaultMode: modeName(c, c.defaultModeId),
      modes: (c.modes || []).map(function (m) { return { modeId: m.modeId, name: m.name }; })
    });
  }
  return { collections: outCollections, variables: out };
}

// ---------------------------------------------------------------------------------
// Assets.

async function exportPngs(tasks, st) {
  const scale = st.options.pngScale || 2;
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const node = task.node;
    post({ type: 'progress', phase: 'Exporting PNG', done: i, total: tasks.length, label: node.name });
    if (!PNG_TYPES.has(node.type) || task.tree.visible === false) continue;
    const longest = Math.max(node.width, node.height);
    if (!(longest > 0)) continue;
    const path = 'png/' + task.pageSlug + '/' + task.stem + '.png';
    if (await exportPng(node, path, Math.min(scale, MAX_PNG_SIDE / longest), st)) task.entry.png = path;
    if (longest <= PARTS_THRESHOLD) continue;
    const kids = readProp(node, 'children', st);
    if (kids === MISSING || !kids) continue;
    const parts = [];
    for (let k = 0; k < kids.length; k++) {
      const child = kids[k];
      if (!PNG_TYPES.has(child.type) || readProp(child, 'visible', st) === false) continue;
      const side = Math.max(child.width, child.height);
      if (!(side > 0)) continue;
      const partPath = 'png/' + task.pageSlug + '/' + task.stem + '/' + fileStem(child.name, child.id) + '.png';
      if (await exportPng(child, partPath, Math.min(scale, MAX_PNG_SIDE / side), st)) {
        parts.push({ id: child.id, name: child.name, png: partPath });
      }
    }
    if (parts.length) task.entry.parts = parts;
  }
}

async function exportPng(node, path, scale, st) {
  try {
    const bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
    post({ type: 'file', path: path, data: bytes });
    st.counts.png++;
    return true;
  } catch (e) {
    warn(st, 'PNG export failed for ' + node.id + ' (' + node.name + '): ' + errorText(e));
    return false;
  }
}

async function exportSvgs(st) {
  const list = [];
  const groups = Array.from(st.svgGroups.values());
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    post({ type: 'progress', phase: 'Exporting SVG', done: i, total: groups.length, label: g.name });
    const path = 'svg/' + fileStem(g.name, g.componentId || g.node.id) + '.svg';
    try {
      const bytes = await g.node.exportAsync({ format: 'SVG' });
      post({ type: 'file', path: path, data: bytes });
    } catch (e) {
      warn(st, 'SVG export failed for ' + g.node.id + ' (' + g.name + '): ' + errorText(e));
      continue;
    }
    g.path = path;
    st.counts.svg++;
    for (let k = 0; k < g.outs.length; k++) setBeforeChildren(g.outs[k], 'svg', path);
    const entry = { path: path, nodeId: g.node.id, name: g.name };
    if (g.componentId) entry.componentId = g.componentId;
    entry.width = g.width;
    entry.height = g.height;
    list.push(entry);
    if (i % 20 === 19) await tick();
  }
  return list;
}

async function exportImages(st) {
  const list = [];
  const hashes = Array.from(st.imageHashes);
  for (let i = 0; i < hashes.length; i++) {
    const hash = hashes[i];
    post({ type: 'progress', phase: 'Exporting images', done: i, total: hashes.length, label: hash });
    try {
      const image = figma.getImageByHash(hash);
      if (!image) {
        warn(st, 'Image ' + hash + ' could not be found.');
        continue;
      }
      const bytes = await image.getBytesAsync();
      const format = imageExtension(bytes);
      const path = 'images/' + hash + '.' + format;
      post({ type: 'file', path: path, data: bytes });
      st.counts.images++;
      list.push({ hash: hash, path: path, format: format });
    } catch (e) {
      warn(st, 'Image export failed for ' + hash + ': ' + errorText(e));
    }
  }
  return list;
}

// ---------------------------------------------------------------------------------
// README.md inside the zip, generated from the same tables the exporter uses.

function describeDefault(prop) {
  if (prop.length < 2) return 'always written';
  const d = prop[1];
  if (typeof d === 'function') return d.label;
  return JSON.stringify(d);
}

function buildReadme(meta) {
  const lines = [];
  const L = function (s) { lines.push(s === undefined ? '' : s); };
  L('# Design export: ' + meta.fileName);
  L();
  L('Exported by ' + GENERATOR + ' ' + VERSION + ' on ' + meta.exportedAt + ' (scope: ' + meta.scope + ').');
  L('This folder is a read-only snapshot of a Figma file, made for scripts and AI agents that');
  L('rebuild the UI. Start with `document.json`, then open the screen JSON and PNG you need.');
  L();
  L('## Files');
  L();
  L('- `export.json`: metadata, counts, fonts used, warnings raised during export.');
  L('- `document.json`: pages → sections → screens. Each screen links its `file` (node tree),');
  L('  `png` (render) and, for very large screens, `parts` (one PNG per top-level child).');
  L('- `screens/<page>/<screen>--<id>.json`: the full node tree of one screen.');
  L('- `components.json`: component masters and sets (local ones found while walking, plus');
  L('  every master referenced by an instance), with variant and property definitions.');
  L('- `variables.json`: variable collections, modes and variables, with raw values per mode');
  L('  (`valuesByMode`, aliases kept) and final values (`resolvedValuesByMode`).');
  L('- `styles.json`: paint, text, effect and grid styles (local plus referenced).');
  L('- `assets.json`: index of `svg/` and `images/`.');
  L('- `png/`: screen renders. `svg/`: icons and logos. `images/<hash>.<ext>`: image fills,');
  L('  matched by the `imageHash` of IMAGE paints.');
  L();
  L('## Conventions');
  L();
  L('- Ids are Figma node ids. File names are `<slug>--<safe-id>`: slug = lowercase ASCII with');
  L('  other characters replaced by `-` (max ' + SLUG_MAX + ', `node` if empty); safe-id = the id with');
  L('  non-alphanumerics replaced by `-` (`65:12314` → `65-12314`).');
  L('- A missing property means its default value (table below). `"MIXED"` means the value');
  L('  differs across the node (e.g. several fonts in one text); see `segments`.');
  L('- Non-integer numbers are rounded to 3 decimals. Colours `{ r, g, b[, a] }` are 0–1 and');
  L('  carry `hex` (`#RRGGBB`, or `#RRGGBBAA` when alpha < 1), computed before rounding.');
  L('- `children` are in Figma layer order: the first child is the bottom-most layer.');
  L('- `x`/`y` are relative to the parent; `absoluteBoundingBox` is in canvas coordinates.');
  L('- Paths inside JSON files are relative to the root of this folder.');
  L('- `{ "type": "VARIABLE_ALIAS", "id": … }` in `boundVariables`, paints or values points to');
  L('  an entry of `variables.json`. `*StyleId` values point to `styles.json`.');
  L('- Instances carry `mainComponent` (id, name, key, remote, component set). Text nodes');
  L('  carry `segments` when their styling varies. Nodes exported as SVG carry `svg`.');
  L();
  L('## Node properties and defaults');
  L();
  L('| Group | Applies when | Property | Default (omitted when equal) |');
  L('|---|---|---|---|');
  for (let g = 0; g < PROPERTY_GROUPS.length; g++) {
    const group = PROPERTY_GROUPS[g];
    for (let i = 0; i < group.props.length; i++) {
      const p = group.props[i];
      L('| ' + (i === 0 ? group.name : '') + ' | ' + (i === 0 ? (group.when || 'always') : '') + ' | `' +
        p[0] + '` | ' + describeDefault(p) + ' |');
    }
  }
  L();
  L('Values that are `null` or absent on a node type are never written.');
  L();
  L('## Variables');
  L();
  L('`resolvedValuesByMode` follows alias chains (max depth ' + ALIAS_MAX_DEPTH + '). An alias into the same');
  L('collection keeps the mode; an alias into another collection uses that collection\'s default');
  L('mode, and the variable is marked `"crossCollectionDefaultMode": true`. A cycle or an');
  L('unreadable variable resolves to `null` (see warnings in `export.json`).');
  L();
  L('## Asset rules');
  L();
  L('- PNG: every visible FRAME, COMPONENT, COMPONENT_SET, INSTANCE or GROUP screen, at the');
  L('  chosen scale, capped so the longest side is at most ' + MAX_PNG_SIDE + ' px. Screens longer than');
  L('  ' + PARTS_THRESHOLD + ' px at 1× also get one PNG per visible frame-like child (`parts`).');
  L('- SVG: the topmost visible node of at most ' + SVG_MAX_SIDE + ' px whose subtree contains only vector');
  L('  shapes inside frames, groups, components or instances, with no text and no image/video');
  L('  fills, and at least one shape that is not a rectangle. Instances share the file of their');
  L('  main component.');
  L('- Images: the original bytes of every IMAGE fill; the extension comes from the file header.');
  L();
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------
// Export driver.

function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

async function runExport(rawOptions) {
  const options = {
    scope: rawOptions && rawOptions.scope === 'selection' ? 'selection' : 'file',
    png: !(rawOptions && rawOptions.png === false),
    pngScale: rawOptions && rawOptions.pngScale === 1 ? 1 : 2,
    svg: !(rawOptions && rawOptions.svg === false),
    images: !(rawOptions && rawOptions.images === false)
  };
  const st = createState(options);
  const started = new Date();

  const built = await buildDocument(st);
  const tasks = built.tasks;
  if (!tasks.length) throw new Error(options.scope === 'selection'
    ? 'Nothing to export: the selection is empty.'
    : 'Nothing to export: the file has no layers.');

  await walkScreens(tasks, st);

  post({ type: 'progress', phase: 'Reading styles', done: 0, total: 1, label: '' });
  const styles = await exportStyles(st);
  post({ type: 'progress', phase: 'Reading variables', done: 0, total: 1, label: '' });
  const variables = await exportVariables(st);

  if (options.png) await exportPngs(tasks, st);
  const svgList = options.svg ? await exportSvgs(st) : [];
  const imageList = options.images ? await exportImages(st) : [];
  const components = buildComponents(st);

  st.getterErrors.forEach(function (rec, name) {
    warn(st, 'Could not read `' + name + '` on ' + rec.count + ' node(s), e.g. ' + rec.nodeId + ': ' + rec.message);
  });

  post({ type: 'progress', phase: 'Writing JSON', done: 0, total: 1, label: '' });
  for (let i = 0; i < tasks.length; i++) {
    post({ type: 'file', path: tasks[i].entry.file, data: json(tasks[i].tree) });
  }
  const fonts = Array.from(st.fonts.values()).sort(function (a, b) {
    return a.family < b.family ? -1 : a.family > b.family ? 1 : (a.style < b.style ? -1 : a.style > b.style ? 1 : 0);
  });
  const styleCount = styles.paint.length + styles.text.length + styles.effect.length + styles.grid.length;
  const meta = {
    generator: GENERATOR,
    version: VERSION,
    exportedAt: started.toISOString(),
    fileName: figma.root.name,
    scope: options.scope,
    options: { png: options.png, pngScale: options.pngScale, svg: options.svg, images: options.images },
    counts: {
      nodes: st.nodeCount,
      screens: tasks.length,
      components: components.length,
      variables: variables.variables.length,
      styles: styleCount,
      png: st.counts.png,
      svg: st.counts.svg,
      images: st.counts.images
    },
    fonts: fonts,
    warnings: st.warnings
  };
  post({ type: 'file', path: 'document.json', data: json(built.doc) });
  post({ type: 'file', path: 'components.json', data: json(components) });
  post({ type: 'file', path: 'variables.json', data: json(variables) });
  post({ type: 'file', path: 'styles.json', data: json(styles) });
  post({ type: 'file', path: 'assets.json', data: json({ svg: svgList, images: imageList }) });
  post({ type: 'file', path: 'export.json', data: json(meta) });
  post({ type: 'file', path: 'README.md', data: buildReadme(meta) });

  const zipName = slugify(figma.root.name) + '-' + localDate(started) + '.zip';
  post({ type: 'done', zipName: zipName, summary: { counts: meta.counts, warnings: st.warnings } });
}

// ---------------------------------------------------------------------------------
// Plugin entry.

let running = false;

figma.showUI(__html__, { width: 360, height: 440, themeColors: true });
post({ type: 'init', fileName: figma.root.name, selectionCount: figma.currentPage.selection.length });

figma.on('selectionchange', function () {
  post({ type: 'selection', count: figma.currentPage.selection.length });
});

figma.ui.onmessage = function (msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'close') {
    figma.closePlugin();
  } else if (msg.type === 'start') {
    if (running) return;
    running = true;
    runExport(msg.options).then(function () {
      running = false;
    }, function (e) {
      running = false;
      post({ type: 'error', message: errorText(e), stack: e && e.stack ? String(e.stack) : '' });
    });
  }
};
