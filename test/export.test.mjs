import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createFakeFigma } from './fake-figma.mjs';

const CODE = readFileSync(new URL('../code.js', import.meta.url), 'utf8');

// Values created inside the vm context have that realm's prototypes; a JSON round
// trip makes them comparable with deepStrictEqual.
const plain = (v) => JSON.parse(JSON.stringify(v));

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function run(options = {}, setup) {
  const fake = createFakeFigma();
  if (setup) setup(fake);
  const context = vm.createContext({ figma: fake.figma, __html__: '<html></html>', setTimeout, console });
  vm.runInContext(CODE, context, { filename: 'code.js' });
  fake.figma.ui.onmessage({ type: 'start', options });
  const end = await waitFor(() => fake.messages.find((m) => m.type === 'done' || m.type === 'error'));
  if (end.type === 'error') throw new Error('export failed: ' + end.message + '\n' + end.stack);
  const files = new Map();
  for (const m of fake.messages) if (m.type === 'file') files.set(m.path, m.data);
  const json = (path) => {
    assert.ok(files.has(path), 'missing file ' + path + '\nhave: ' + [...files.keys()].join(', '));
    return JSON.parse(files.get(path));
  };
  return { fake, files, json, done: plain(end) };
}

const findNode = (tree, id) => {
  if (tree.id === id) return tree;
  for (const c of tree.children || []) {
    const f = findNode(c, id);
    if (f) return f;
  }
  return null;
};

const LOGIN = 'screens/main-page/login-screen--2-2.json';
const HUGE = 'screens/main-page/design-system--3-1.json';

test('posts init with file name and selection count, and selection updates', () => {
  const fake = createFakeFigma();
  vm.runInContext(CODE, vm.createContext({ figma: fake.figma, __html__: '', setTimeout, console }));
  assert.deepEqual(plain(fake.messages[0]), { type: 'init', fileName: 'Cubiland — UX/UI Design', selectionCount: 0 });
  assert.deepEqual(plain(fake.figma._ui), { width: 360, height: 440, themeColors: true });
  fake.pages[0].selection = [fake.nodes.get('2:2')];
  fake.fire('selectionchange');
  assert.deepEqual(plain(fake.messages.at(-1)), { type: 'selection', count: 1 });
  fake.figma.ui.onmessage({ type: 'close' });
  assert.equal(fake.figma.closed, true);
});

test('splits pages into sections and screens in document.json', async () => {
  const { json, fake, done } = await run();
  assert.ok(fake.pages.every((p) => p.loaded), 'all pages loaded with loadAsync');
  const doc = json('document.json');
  assert.equal(doc.fileName, 'Cubiland — UX/UI Design');
  assert.deepEqual(doc.pages.map((p) => p.name), ['Main Page', 'Components']);
  const [section, huge] = doc.pages[0].children;
  assert.equal(section.kind, 'section');
  assert.equal(section.fills[0].color.hex, '#FFFFFF');
  assert.equal(section.children[0].kind, 'screen');
  assert.equal(section.children[0].file, LOGIN);
  assert.equal(section.children[0].png, 'png/main-page/login-screen--2-2.png');
  assert.equal(huge.file, HUGE);
  assert.equal(doc.pages[0].backgrounds[0].color.hex, '#F5F5F5');
  assert.deepEqual(doc.pages[1].children.map((c) => c.file), [
    'screens/components/icon-home--10-1.json',
    'screens/components/button--11-0.json'
  ]);
  assert.equal(done.summary.counts.screens, 4);
});

test('omits defaults and keeps always-written properties', async () => {
  const { json } = await run();
  const login = json(LOGIN);
  assert.deepEqual(Object.keys(login).slice(0, 3), ['id', 'name', 'type']);
  for (const k of ['visible', 'opacity', 'rotation', 'blendMode', 'constraints', 'effects', 'reactions', 'isMask']) {
    assert.ok(!(k in login), k + ' should be omitted');
  }
  assert.equal(login.clipsContent, true);
  assert.equal(login.strokesIncludedInLayout, false);
  assert.equal(login.layoutMode, 'VERTICAL');
  assert.equal(login.paddingTop, 48);
  assert.equal(login.itemSpacing, 16);
  assert.equal(login.strokeAlign, 'INSIDE');
  assert.equal(login.strokes[0].color.hex, '#000000');
  // Auto-layout props are not written for non auto-layout frames.
  const huge = json(HUGE);
  assert.ok(!('layoutMode' in huge) && !('paddingTop' in huge) && !('itemSpacing' in huge));
  assert.equal(Object.keys(login).at(-1), 'children');
});

test('handles MIXED, rounding, hex and corner detail', async () => {
  const { json } = await run();
  const login = json(LOGIN);
  assert.equal(login.cornerRadius, 'MIXED');
  assert.equal(login.topLeftRadius, 8);
  const fill = login.fills[0];
  assert.equal(fill.color.hex, '#3B82F6');
  assert.equal(fill.color.r, 0.231);
  assert.deepEqual(fill.boundVariables.color, { type: 'VARIABLE_ALIAS', id: 'VariableID:remote/1' });
  const title = findNode(login, '2:3');
  assert.equal(title.fontName, 'MIXED');
  assert.equal(title.fontWeight, 'MIXED');
  assert.equal(title.x, 10.123);
  assert.equal(title.y, 0.3);
  assert.equal(title.segments.length, 2);
  assert.deepEqual(title.segments[0].fontName, { family: 'Inter', style: 'Bold' });
  assert.equal(title.segments[1].characters, 'world');
});

test('instances get mainComponent and icons are exported once as SVG', async () => {
  const { json, files } = await run();
  const login = json(LOGIN);
  const inst = findNode(login, '2:4');
  assert.deepEqual(inst.mainComponent, { id: '10:1', name: 'Icon/Home', key: 'k-icon', remote: false });
  const svgPath = 'svg/icon-home--10-1.svg';
  assert.equal(inst.svg, svgPath);
  assert.deepEqual(Object.keys(inst).slice(-2), ['svg', 'children']);
  assert.equal(findNode(json(HUGE), '3:4').svg, svgPath);
  assert.equal(json('screens/components/icon-home--10-1.json').svg, svgPath);
  const svgFiles = [...files.keys()].filter((p) => p.startsWith('svg/'));
  assert.deepEqual(svgFiles, [svgPath]);
  // Frames holding text, or bigger than 256 px, are never SVG candidates.
  assert.ok(!('svg' in login));
  assert.ok(!('svg' in findNode(login, '2:3')));
  const assets = json('assets.json');
  assert.equal(assets.svg.length, 1);
  assert.equal(assets.svg[0].componentId, '10:1');
  assert.equal(assets.svg[0].width, 24);
});

test('exports PNG screens, parts for very tall screens, and image fills', async () => {
  const { json, files } = await run({ pngScale: 2 });
  const doc = json('document.json');
  const huge = doc.pages[0].children[1];
  assert.equal(huge.png, 'png/main-page/design-system--3-1.png');
  // The scale is capped so the longest side stays within 8192 px.
  assert.equal(files.get(huge.png).at(-1), Math.round((8192 / 13753) * 10));
  assert.deepEqual(huge.parts, [
    { id: '3:2', name: 'Colors', png: 'png/main-page/design-system--3-1/colors--3-2.png' }
  ]);
  assert.ok(files.has('png/main-page/design-system--3-1/colors--3-2.png'));
  assert.equal(files.get('png/main-page/login-screen--2-2.png').at(-1), 20);
  const img = files.get('images/abc123.jpg');
  assert.ok(img, 'image exported with extension from magic bytes');
  assert.deepEqual(json('assets.json').images, [{ hash: 'abc123', path: 'images/abc123.jpg', format: 'jpg' }]);
});

test('respects asset options', async () => {
  const { files, json } = await run({ png: false, svg: false, images: false });
  const paths = [...files.keys()];
  assert.ok(!paths.some((p) => p.startsWith('png/') || p.startsWith('svg/') || p.startsWith('images/')));
  assert.ok(!('png' in json('document.json').pages[0].children[1]));
  assert.ok(!('svg' in findNode(json(LOGIN), '2:4')));
  assert.deepEqual(json('export.json').counts.png, 0);
});

test('resolves variables across collections, detects cycles, includes library variables', async () => {
  const { json } = await run();
  const vars = json('variables.json');
  assert.deepEqual(vars.collections.map((c) => c.name), ['Primitives', 'Semantic', 'Library']);
  assert.equal(vars.collections[1].defaultMode, 'Light');
  const byName = Object.fromEntries(vars.variables.map((v) => [v.name, v]));
  assert.equal(byName['Brand/Primary Blue'].resolvedValuesByMode.Value.hex, '#3B82F6');
  assert.equal(byName['Space/4'].valuesByMode.Value, 16);
  const primary = byName['Color/Primary'];
  assert.deepEqual(primary.valuesByMode.Light, { type: 'VARIABLE_ALIAS', id: 'V:blue', name: 'Brand/Primary Blue' });
  assert.equal(primary.resolvedValuesByMode.Light.hex, '#3B82F6');
  assert.equal(primary.resolvedValuesByMode.Dark.hex, '#FFFFFF');
  assert.equal(primary.crossCollectionDefaultMode, true);
  assert.equal(byName['Color/Dark'].resolvedValuesByMode.Light.hex, '#00000080');
  assert.equal(byName['Cycle/A'].resolvedValuesByMode.Light, null);
  assert.equal(byName['Cycle/A'].resolvedValuesByMode.Dark, 1);
  const lib = byName['Lib/Accent'];
  assert.equal(lib.remote, true);
  assert.equal(lib.collection, 'Library');
  assert.equal(lib.resolvedValuesByMode.Default.hex, '#3B82F6');
  const warnings = json('export.json').warnings;
  assert.ok(warnings.some((w) => w.includes('cycle')), 'cycle warning');
});

test('exports local and referenced styles, warns about missing ones', async () => {
  const { json } = await run();
  const styles = json('styles.json');
  assert.equal(styles.paint[0].name, 'Brand/Primary');
  assert.equal(styles.paint[0].paints[0].color.hex, '#3B82F6');
  assert.equal(styles.text[0].name, 'Heading/H1');
  assert.equal(styles.text[0].remote, true);
  assert.equal(styles.text[0].fontSize, 32);
  assert.deepEqual(styles.effect, []);
  const warnings = json('export.json').warnings;
  assert.ok(warnings.some((w) => w.includes('S:missing,')));
  assert.ok(warnings.some((w) => w.includes('grid styles')));
});

test('components.json covers masters, variants and instance counts', async () => {
  const { json } = await run();
  const comps = json('components.json');
  const byId = Object.fromEntries(comps.map((c) => [c.id, c]));
  assert.equal(byId['10:1'].instanceCount, 2);
  assert.equal(byId['10:1'].svg, 'svg/icon-home--10-1.svg');
  assert.equal(byId['10:1'].page, 'Components');
  assert.equal(byId['10:1'].file, 'screens/components/icon-home--10-1.json');
  assert.equal(byId['10:1'].description, 'Home icon');
  assert.equal(byId['11:0'].type, 'COMPONENT_SET');
  assert.ok(byId['11:0'].componentPropertyDefinitions.Size);
  assert.equal(byId['11:1'].componentSetName, 'Button');
  assert.deepEqual(byId['11:1'].variantProperties, { Size: 'Small' });
  assert.ok(!('componentPropertyDefinitions' in byId['11:1']));
});

test('a throwing getter becomes one warning and the export continues', async () => {
  const { json } = await run();
  const broken = findNode(json(LOGIN), '2:6');
  assert.equal(broken.name, 'Broken');
  assert.ok(!('opacity' in broken));
  const warnings = json('export.json').warnings;
  assert.ok(warnings.some((w) => w.includes('`opacity`') && w.includes('getter exploded')));
  // Expected failures (variants) do not produce warnings.
  assert.ok(!warnings.some((w) => w.includes('componentPropertyDefinitions')));
});

test('export.json has counts, fonts and metadata; README documents defaults', async () => {
  const { json, files, done } = await run();
  const meta = json('export.json');
  assert.equal(meta.generator, 'figma-design-export');
  assert.equal(meta.scope, 'file');
  assert.deepEqual(meta.fonts, [
    { family: 'Inter', style: 'Bold' }, { family: 'Inter', style: 'Medium' },
    { family: 'Inter', style: 'Regular' }, { family: 'Poppins', style: 'SemiBold' }
  ]);
  assert.equal(meta.counts.svg, 1);
  assert.equal(meta.counts.images, 1);
  assert.equal(meta.counts.png, 5);
  assert.equal(meta.counts.variables, 7);
  assert.equal(meta.counts.styles, 2);
  assert.ok(meta.counts.nodes >= 15);
  const readme = files.get('README.md');
  assert.match(readme, /\| `layoutSizingHorizontal` \| "FIXED" \|/);
  assert.match(readme, /`blendMode` \| PASS_THROUGH or NORMAL/);
  assert.match(done.zipName, /^cubiland-ux-ui-design-\d{4}-\d{2}-\d{2}\.zip$/);
});

test('selection export: selected nodes are screens, sections are expanded', async () => {
  const { json, done } = await run({ scope: 'selection' }, (fake) => {
    fake.pages[0].selection = [fake.nodes.get('2:1'), fake.nodes.get('3:2')];
  });
  const doc = json('document.json');
  assert.equal(doc.pages.length, 1);
  const [section, colors] = doc.pages[0].children;
  assert.equal(section.kind, 'section');
  assert.equal(section.children[0].id, '2:2');
  assert.equal(colors.file, 'screens/main-page/colors--3-2.json');
  assert.equal(done.summary.counts.screens, 2);
  assert.equal(json('export.json').scope, 'selection');
});

test('selection export with nothing selected reports an error', async () => {
  const fake = createFakeFigma();
  vm.runInContext(CODE, vm.createContext({ figma: fake.figma, __html__: '', setTimeout, console }));
  fake.figma.ui.onmessage({ type: 'start', options: { scope: 'selection' } });
  const end = await waitFor(() => fake.messages.find((m) => m.type === 'error' || m.type === 'done'));
  assert.equal(end.type, 'error');
  assert.match(end.message, /selection is empty/);
});

test('an asset that fails to export becomes a warning', async () => {
  const { json, files } = await run({}, (fake) => { fake.nodes.get('2:2').failExport = true; });
  assert.ok(!files.has('png/main-page/login-screen--2-2.png'));
  assert.ok(!('png' in json('document.json').pages[0].children[0].children[0]));
  assert.ok(json('export.json').warnings.some((w) => w.includes('PNG export failed for 2:2')));
});

test('slug and id conventions', async () => {
  const { files } = await run({}, (fake) => {
    fake.nodes.get('3:1').name = '  Ünïcode / Screen!!  ' + 'x'.repeat(80);
    fake.nodes.get('10:1').name = 'Иконка';
  });
  const paths = [...files.keys()];
  assert.ok(paths.includes('screens/main-page/n-code-screen-' + 'x'.repeat(46) + '--3-1.json'), paths.join('\n'));
  assert.ok(paths.includes('screens/components/node--10-1.json'));
});
