// A minimal fake of the Figma Plugin API, just enough to run code.js under node:vm,
// plus a small sample document that exercises the exporter's edge cases.

const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

export function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

export function solid(hex, extra = {}) {
  return { type: 'SOLID', visible: true, opacity: 1, blendMode: 'NORMAL', color: rgb(hex), ...extra };
}

export function createFakeFigma() {
  const mixed = Symbol('figma.mixed');
  const messages = [];
  const handlers = {};
  let nextId = 1;
  const byId = new Map();

  function node(type, props = {}, children) {
    const id = props.id || '1:' + nextId++;
    const n = {
      id, type, name: type.toLowerCase(),
      visible: true, opacity: 1, blendMode: 'PASS_THROUGH', isMask: false,
      x: 0, y: 0, width: 100, height: 100, rotation: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' },
      fills: [], strokes: [], effects: [], fillStyleId: '', effectStyleId: '',
      boundVariables: {}, reactions: [],
      ...props
    };
    n.absoluteBoundingBox = { x: n.x, y: n.y, width: n.width, height: n.height };
    if (type === 'FRAME' || type === 'COMPONENT' || type === 'INSTANCE' || type === 'COMPONENT_SET') {
      if (!('layoutMode' in props)) n.layoutMode = 'NONE';
      if (!('clipsContent' in props)) n.clipsContent = true;
    }
    if (children) {
      n.children = children;
      for (const c of children) c.parent = n;
    }
    n.exportAsync = async (opts) => {
      if (n.failExport) throw new Error('export failed');
      if (opts.format === 'SVG') return new TextEncoder().encode('<svg id="' + n.id + '"></svg>');
      return new Uint8Array([...PNG_MAGIC, opts.constraint ? Math.round(opts.constraint.value * 10) : 0]);
    };
    byId.set(id, n);
    return n;
  }

  function page(name, children, props = {}) {
    const p = { id: props.id || '0:' + nextId++, type: 'PAGE', name, selection: [],
      backgrounds: [solid('#F5F5F5')], flowStartingPoints: [], loaded: false, ...props };
    p.children = children;
    for (const c of children) c.parent = p;
    p.loadAsync = async () => { p.loaded = true; };
    return p;
  }

  // ---- Sample document --------------------------------------------------------

  const iconMaster = node('COMPONENT', { id: '10:1', name: 'Icon/Home', width: 24, height: 24, key: 'k-icon',
    description: 'Home icon' }, [
    node('VECTOR', { id: '10:2', name: 'Vector', width: 20, height: 18, fills: [solid('#111111')] }),
    node('RECTANGLE', { id: '10:3', name: 'Bounds', width: 24, height: 24, visible: false })
  ]);
  const small = node('COMPONENT', { id: '11:1', name: 'Size=Small', width: 80, height: 32, key: 'k-small',
    variantProperties: { Size: 'Small' } }, [
    node('TEXT', { id: '11:2', name: 'Label', characters: 'OK', fontName: { family: 'Inter', style: 'Medium' },
      fontSize: 14, fontWeight: 500, fills: [solid('#FFFFFF')] })
  ]);
  Object.defineProperty(small, 'componentPropertyDefinitions', {
    enumerable: true, get() { throw new Error('Can only get component property definitions of a component set or non-variant component'); }
  });
  const buttonSet = node('COMPONENT_SET', { id: '11:0', name: 'Button', width: 200, height: 50, key: 'k-button',
    componentPropertyDefinitions: { Size: { type: 'VARIANT', defaultValue: 'Small', variantOptions: ['Small'] } } },
  [small]);

  function instanceOf(main, props) {
    const inst = node('INSTANCE', { width: main.width, height: main.height, name: main.name, ...props }, [
      node('VECTOR', { id: props.id + ';v', name: 'Vector', width: 20, height: 18, fills: [solid('#111111')] })
    ]);
    inst.getMainComponentAsync = async () => main;
    Object.defineProperty(inst, 'mainComponent', { get() { throw new Error('use getMainComponentAsync'); } });
    return inst;
  }

  const title = node('TEXT', {
    id: '2:3', name: 'Title', characters: 'Hello world', fontName: mixed, fontSize: 24, fontWeight: mixed,
    textAlignHorizontal: 'LEFT', textAlignVertical: 'TOP', textAutoResize: 'WIDTH_AND_HEIGHT',
    letterSpacing: { unit: 'PERCENT', value: 0 }, lineHeight: { unit: 'AUTO' }, textStyleId: 'S:text1,',
    fills: [solid('#222222')], x: 10.123456, y: 0.1 + 0.2
  });
  title.getStyledTextSegments = (fields) => {
    if (fields.includes('listOptions')) throw new Error('Unknown field listOptions');
    return [
      { characters: 'Hello ', start: 0, end: 6, fontName: { family: 'Inter', style: 'Bold' }, fontSize: 24, fontWeight: 700 },
      { characters: 'world', start: 6, end: 11, fontName: { family: 'Inter', style: 'Regular' }, fontSize: 24, fontWeight: 400 }
    ];
  };

  const broken = node('FRAME', { id: '2:6', name: 'Broken', width: 50, height: 50 });
  Object.defineProperty(broken, 'opacity', { enumerable: true, get() { throw new Error('getter exploded'); } });

  const login = node('FRAME', {
    id: '2:2', name: 'Login Screen', width: 390, height: 844, layoutMode: 'VERTICAL', layoutWrap: 'NO_WRAP',
    primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', primaryAxisAlignItems: 'MIN',
    counterAxisAlignItems: 'CENTER', paddingLeft: 24, paddingRight: 24, paddingTop: 48, paddingBottom: 32,
    itemSpacing: 16, counterAxisSpacing: 0, itemReverseZIndex: false, strokesIncludedInLayout: false,
    fills: [solid('#3B82F6', { boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'VariableID:remote/1' } } })],
    fillStyleId: 'S:paint1,', cornerRadius: mixed, topLeftRadius: 8, topRightRadius: 8, bottomLeftRadius: 0,
    bottomRightRadius: 0, strokes: [solid('#000000', { opacity: 0.5 })], strokeWeight: 1, strokeAlign: 'INSIDE',
    effectStyleId: 'S:missing,'
  }, [
    title,
    instanceOf(iconMaster, { id: '2:4' }),
    node('RECTANGLE', { id: '2:5', name: 'Photo', width: 300, height: 200,
      fills: [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: 'abc123', visible: true, opacity: 1, blendMode: 'NORMAL' }] }),
    broken
  ]);

  const onboarding = node('SECTION', { id: '2:1', name: 'Onboarding', width: 1000, height: 1000,
    fills: [solid('#FFFFFF')] }, [login]);

  const huge = node('FRAME', { id: '3:1', name: 'Design System', width: 1600, height: 13753 }, [
    node('FRAME', { id: '3:2', name: 'Colors', width: 1600, height: 4000 }, [
      instanceOf(iconMaster, { id: '3:4' })
    ]),
    node('FRAME', { id: '3:3', name: 'Hidden part', width: 1600, height: 4000, visible: false }),
    node('TEXT', { id: '3:5', name: 'Note', characters: 'note', fontName: { family: 'Inter', style: 'Regular' },
      fontSize: 12, fontWeight: 400 })
  ]);

  const page1 = page('Main Page', [onboarding, huge], { id: '0:1' });
  const page2 = page('Components', [iconMaster, buttonSet], { id: '0:2' });

  // ---- Variables -------------------------------------------------------------

  const collections = [
    { id: 'VC:prim', name: 'Primitives', key: 'kc1', remote: false, defaultModeId: 'm1',
      modes: [{ modeId: 'm1', name: 'Value' }] },
    { id: 'VC:sem', name: 'Semantic', key: 'kc2', remote: false, defaultModeId: 'm2',
      modes: [{ modeId: 'm2', name: 'Light' }, { modeId: 'm3', name: 'Dark' }] },
    { id: 'VC:lib', name: 'Library', key: 'kc3', remote: true, defaultModeId: 'm9',
      modes: [{ modeId: 'm9', name: 'Default' }] }
  ];
  const alias = (id) => ({ type: 'VARIABLE_ALIAS', id });
  const variable = (id, name, collectionId, resolvedType, valuesByMode, extra = {}) => ({
    id, name, key: 'key-' + id, remote: false, variableCollectionId: collectionId, resolvedType,
    description: '', scopes: ['ALL_SCOPES'], codeSyntax: {}, valuesByMode, ...extra
  });
  const localVariables = [
    variable('V:blue', 'Brand/Primary Blue', 'VC:prim', 'COLOR', { m1: { ...rgb('#3B82F6'), a: 1 } }),
    variable('V:space', 'Space/4', 'VC:prim', 'FLOAT', { m1: 16.000001 }),
    variable('V:primary', 'Color/Primary', 'VC:sem', 'COLOR', { m2: alias('V:blue'), m3: alias('V:dark') }),
    variable('V:dark', 'Color/Dark', 'VC:sem', 'COLOR', { m2: { r: 0, g: 0, b: 0, a: 0.5 }, m3: { r: 1, g: 1, b: 1, a: 1 } }),
    variable('V:cycA', 'Cycle/A', 'VC:sem', 'FLOAT', { m2: alias('V:cycB'), m3: 1 }),
    variable('V:cycB', 'Cycle/B', 'VC:sem', 'FLOAT', { m2: alias('V:cycA'), m3: 2 })
  ];
  const remoteVariables = [
    variable('VariableID:remote/1', 'Lib/Accent', 'VC:lib', 'COLOR', { m9: alias('V:blue') }, { remote: true })
  ];
  const allVariables = new Map([...localVariables, ...remoteVariables].map((v) => [v.id, v]));

  // ---- Styles ----------------------------------------------------------------

  const paintStyle = { id: 'S:paint1,', type: 'PAINT', name: 'Brand/Primary', key: 'ks1', description: '',
    remote: false, boundVariables: {}, paints: [solid('#3B82F6')] };
  const textStyle = { id: 'S:text1,', type: 'TEXT', name: 'Heading/H1', key: 'ks2', description: 'Big',
    remote: true, boundVariables: {}, fontName: { family: 'Poppins', style: 'SemiBold' }, fontSize: 32,
    letterSpacing: { unit: 'PIXELS', value: 0 }, lineHeight: { unit: 'PIXELS', value: 40 }, leadingTrim: 'NONE',
    paragraphIndent: 0, paragraphSpacing: 0, listSpacing: 0, textCase: 'ORIGINAL', textDecoration: 'NONE' };
  const styles = new Map([[paintStyle.id, paintStyle], [textStyle.id, textStyle]]);

  const figma = {
    mixed,
    root: { name: 'Cubiland — UX/UI Design', type: 'DOCUMENT', children: [page1, page2] },
    currentPage: page1,
    showUI(html, opts) { figma._ui = opts; },
    ui: {
      postMessage(msg) { messages.push(msg); },
      onmessage: null
    },
    on(event, fn) { handlers[event] = fn; },
    closePlugin() { figma.closed = true; },
    getLocalPaintStylesAsync: async () => [paintStyle],
    getLocalTextStylesAsync: async () => [],
    getLocalEffectStylesAsync: async () => [],
    getLocalGridStylesAsync: async () => { throw new Error('grid styles unavailable'); },
    getStyleByIdAsync: async (id) => styles.get(id) || null,
    getNodeByIdAsync: async (id) => byId.get(id) || null,
    getImageByHash(hash) {
      if (hash !== 'abc123') return null;
      return { hash, getBytesAsync: async () => new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3]) };
    },
    variables: {
      getLocalVariableCollectionsAsync: async () => collections.filter((c) => !c.remote),
      getLocalVariablesAsync: async () => localVariables,
      getVariableByIdAsync: async (id) => allVariables.get(id) || null,
      getVariableCollectionByIdAsync: async (id) => collections.find((c) => c.id === id) || null
    }
  };

  return { figma, messages, handlers, nodes: byId, pages: [page1, page2], fire: (e) => handlers[e] && handlers[e]() };
}
