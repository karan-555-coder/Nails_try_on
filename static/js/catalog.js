// Design catalog: every design is generated from colours × art styles × finishes,
// and every design works with every shape and length.

export const SHAPES = [
  { id: 'squoval', name: 'Squoval' },
  { id: 'square', name: 'Square' },
  { id: 'round', name: 'Round' },
  { id: 'oval', name: 'Oval' },
  { id: 'almond', name: 'Almond' },
  { id: 'stiletto', name: 'Stiletto' },
  { id: 'coffin', name: 'Coffin' },
  { id: 'ballerina', name: 'Ballerina' },
  { id: 'lipstick', name: 'Lipstick' },
  { id: 'edge', name: 'Edge' },
  { id: 'mountain', name: 'Mountain Peak' },
  { id: 'flare', name: 'Flare (Duck)' },
];

export const LENGTHS = [
  { id: 'natural', name: 'Natural', ext: 0 },
  { id: 'short', name: 'Short', ext: 0.3 },
  { id: 'medium', name: 'Medium', ext: 0.65 },
  { id: 'long', name: 'Long', ext: 1.05 },
  { id: 'xl', name: 'Extra Long', ext: 1.5 },
];

// Extension systems. `rim` adds a visible free-edge line (thicker builds);
// `lengths` are the lengths that system is usually worn at.
export const EXTENSION_TYPES = [
  { id: 'natural', name: 'Natural Nails', rim: 0, lengths: ['natural'], shapes: ['squoval', 'square', 'round', 'oval', 'almond'] },
  { id: 'acrylic', name: 'Acrylic', rim: 1, lengths: ['short', 'medium', 'long', 'xl'] },
  { id: 'gelx', name: 'Gel-X / Soft Gel Tips', rim: 0.4, lengths: ['short', 'medium', 'long', 'xl'] },
  { id: 'hardgel', name: 'Hard Gel / Builder Gel', rim: 0.7, lengths: ['short', 'medium', 'long'] },
  { id: 'polygel', name: 'Polygel', rim: 0.6, lengths: ['short', 'medium', 'long'] },
  { id: 'presson', name: 'Press-On Nails', rim: 0.5, lengths: ['short', 'medium', 'long', 'xl'] },
  { id: 'dip', name: 'Dip Powder', rim: 0.5, lengths: ['natural', 'short', 'medium'] },
  { id: 'fiberglass', name: 'Fiberglass / Silk Wrap', rim: 0.3, lengths: ['natural', 'short', 'medium'] },
  { id: 'biab', name: 'BIAB Overlay', rim: 0.3, lengths: ['natural', 'short'] },
];

export const COLORS = [
  // nudes & neutrals
  ['Ballet Slipper', '#F3D6D3'], ['Milky White', '#F4EFEA'], ['Bare Nude', '#E3BCA8'], ['Sand', '#D9B99B'],
  ['Caramel', '#B9835A'], ['Mocha', '#8A5A44'], ['Espresso', '#4B2E24'], ['Greige', '#B8ADA3'],
  // pinks
  ['Blush', '#F4B6C2'], ['Baby Pink', '#F9C9D4'], ['Rose', '#C08081'], ['Dusty Rose', '#B5737D'],
  ['Bubblegum', '#FF85A9'], ['Hot Pink', '#FF3E8A'], ['Fuchsia', '#D3197B'], ['Mauve', '#A66E8A'],
  // reds & berries
  ['Classic Red', '#C1121F'], ['Cherry', '#A4161A'], ['Coral', '#FF6F61'], ['Tomato', '#E5383B'],
  ['Burgundy', '#722F37'], ['Wine', '#5C1A2B'], ['Berry', '#8E1F4F'], ['Oxblood', '#4A0E17'],
  // oranges & yellows
  ['Peach', '#FFB38A'], ['Tangerine', '#FF8C42'], ['Rust', '#CC5500'], ['Terracotta', '#C8664B'],
  ['Butter', '#FBE7A1'], ['Lemon', '#FFE14D'], ['Mustard', '#D8A31A'], ['Honey', '#E0A43A'],
  // greens
  ['Mint', '#AEE6CF'], ['Pistachio', '#B9D7A1'], ['Sage', '#A3B899'], ['Matcha', '#8DA05A'],
  ['Olive', '#6B7A3A'], ['Emerald', '#0F8A5F'], ['Forest', '#1F5135'], ['Teal', '#008080'],
  // blues
  ['Baby Blue', '#AFD3F2'], ['Sky', '#6EC1E4'], ['Cornflower', '#6A8FD8'], ['Cobalt', '#1F4DB8'],
  ['Navy', '#1B2A4A'], ['Denim', '#4A6C8F'], ['Periwinkle', '#9DA8E8'], ['Aqua', '#3FD0D4'],
  // purples
  ['Lavender', '#C9B6E4'], ['Lilac', '#B79CD9'], ['Orchid', '#B565A7'], ['Violet', '#7A3FB0'],
  ['Plum', '#5E2A5E'], ['Eggplant', '#3B1F3F'],
  // darks, metals
  ['Charcoal', '#3A3A3C'], ['Jet Black', '#141414'], ['Pure White', '#FAFAFA'], ['Silver', '#C0C4CC'],
  ['Gold', '#D4AF37'], ['Rose Gold', '#D8A39D'], ['Bronze', '#A86B32'], ['Copper', '#B87333'],
].map(([name, hex]) => ({ name, hex }));

const C = Object.fromEntries(COLORS.map(c => [c.name, c.hex]));

// Multi-colour palettes used by art styles.
export const PALETTES = [
  ['Classic Noir', ['#FAFAFA', '#141414', '#D4AF37']],
  ['Ink & Pearl', ['#141414', '#FAFAFA', '#C0C4CC']],
  ['Blush Gold', ['#F4B6C2', '#D4AF37', '#FAFAFA']],
  ['Nude Chic', ['#E3BCA8', '#4B2E24', '#FAFAFA']],
  ['Milky Rose', ['#F4EFEA', '#C08081', '#D8A39D']],
  ['Red Carpet', ['#C1121F', '#141414', '#D4AF37']],
  ['Cherry Pop', ['#FAFAFA', '#A4161A', '#1F5135']],
  ['Berry Bliss', ['#8E1F4F', '#F4B6C2', '#FAFAFA']],
  ['Barbie Dream', ['#FF85A9', '#FF3E8A', '#FAFAFA']],
  ['Sunset Glow', ['#FF8C42', '#FF3E8A', '#7A3FB0']],
  ['Peach Fizz', ['#FFB38A', '#FF6F61', '#FBE7A1']],
  ['Citrus Zest', ['#FFE14D', '#FF8C42', '#0F8A5F']],
  ['Honey Bee', ['#FBE7A1', '#D8A31A', '#141414']],
  ['Mint Mojito', ['#AEE6CF', '#0F8A5F', '#FAFAFA']],
  ['Sage Garden', ['#F4EFEA', '#A3B899', '#6B7A3A']],
  ['Emerald City', ['#1F5135', '#0F8A5F', '#D4AF37']],
  ['Ocean Breeze', ['#AFD3F2', '#1F4DB8', '#FAFAFA']],
  ['Denim Days', ['#4A6C8F', '#1B2A4A', '#FAFAFA']],
  ['Aqua Lagoon', ['#3FD0D4', '#008080', '#FAFAFA']],
  ['Lavender Haze', ['#C9B6E4', '#7A3FB0', '#FAFAFA']],
  ['Lilac Dream', ['#F3D6D3', '#B79CD9', '#9DA8E8']],
  ['Royal Plum', ['#5E2A5E', '#D4AF37', '#C9B6E4']],
  ['Midnight', ['#1B2A4A', '#C0C4CC', '#6A8FD8']],
  ['Cotton Candy', ['#F9C9D4', '#AFD3F2', '#C9B6E4']],
  ['Pastel Rainbow', ['#FBE7A1', '#AEE6CF', '#C9B6E4']],
  ['Autumn Spice', ['#C8664B', '#8A5A44', '#E0A43A']],
  ['Mocha Latte', ['#D9B99B', '#4B2E24', '#F4EFEA']],
  ['Terracotta Sun', ['#F4EFEA', '#C8664B', '#B9835A']],
  ['Wine Velvet', ['#5C1A2B', '#B5737D', '#D4AF37']],
  ['Silver Frost', ['#C0C4CC', '#FAFAFA', '#6EC1E4']],
].map(([name, colors]) => ({ name, colors }));

const P = Object.fromEntries(PALETTES.map(p => [p.name, p.colors]));

// Animal-print palettes: [base, spot, outline]
const ANIMAL_PALETTES = [
  ['Natural', ['#D9B99B', '#8A5A44', '#141414']],
  ['Caramel', ['#E0A43A', '#B9835A', '#141414']],
  ['Pink', ['#F4B6C2', '#FF3E8A', '#141414']],
  ['Snow', ['#FAFAFA', '#C0C4CC', '#141414']],
  ['Noir', ['#3A3A3C', '#141414', '#D4AF37']],
  ['Red', ['#C1121F', '#4A0E17', '#141414']],
  ['Lilac', ['#C9B6E4', '#7A3FB0', '#3B1F3F']],
  ['Mint', ['#AEE6CF', '#0F8A5F', '#1F5135']],
  ['Classic', ['#FAFAFA', '#141414', '#141414']],
  ['Amber', ['#C8664B', '#4B2E24', '#141414']],
].map(([name, colors]) => ({ name, colors }));

const FINISH_NAMES = { gloss: 'Gloss', matte: 'Matte', shimmer: 'Shimmer', jelly: 'Jelly', pearl: 'Pearl' };

export const CATEGORIES = [
  { id: 'all', name: 'All' },
  { id: 'solid', name: 'Solid Colours' },
  { id: 'french', name: 'French' },
  { id: 'ombre', name: 'Ombré & Aura' },
  { id: 'glitter', name: 'Glitter' },
  { id: 'chrome', name: 'Chrome & Metallic' },
  { id: 'cateye', name: 'Cat Eye & Velvet' },
  { id: 'marble', name: 'Marble & Stone' },
  { id: 'dots', name: 'Dots' },
  { id: 'geometric', name: 'Geometric' },
  { id: 'animal', name: 'Animal Print' },
  { id: 'floral', name: 'Floral' },
  { id: 'cute', name: 'Cute & Icons' },
  { id: 'abstract', name: 'Abstract' },
  { id: 'gems', name: 'Gems & 3D' },
  { id: 'seasonal', name: 'Seasonal' },
];

function buildDesigns() {
  const out = [];
  const add = (cat, art, artName, colors, label, finish = 'gloss', tags = '') => {
    const id = `${art}~${colors.join('').replace(/#/g, '')}~${finish}`;
    out.push({ id, cat, art, colors, finish, name: `${artName} · ${label}`, tags: `${artName} ${label} ${finish} ${tags}`.toLowerCase() });
  };

  // Solid colours × finishes
  for (const fin of ['gloss', 'matte', 'shimmer', 'jelly', 'pearl'])
    for (const col of COLORS) add('solid', 'solid', col.name, [col.hex], FINISH_NAMES[fin], fin, 'solid plain polish');

  // French family
  const frenchBases = [['Nude', C['Bare Nude']], ['Pink', C['Ballet Slipper']], ['Milky', C['Milky White']]];
  const frenchTips = ['Pure White', 'Jet Black', 'Classic Red', 'Gold', 'Silver', 'Hot Pink', 'Baby Pink', 'Lavender',
    'Baby Blue', 'Cobalt', 'Mint', 'Emerald', 'Coral', 'Lemon', 'Burgundy', 'Navy', 'Chocolate', 'Rose Gold'];
  const frenchStyles = [['frenchClassic', 'Classic French'], ['frenchDeep', 'Deep French'], ['frenchMicro', 'Micro French'],
    ['frenchSkinny', 'Skinny French'], ['frenchDouble', 'Double French'], ['frenchReverse', 'Half-Moon'],
    ['frenchV', 'V French'], ['frenchSide', 'Side French'], ['frenchGlitter', 'Glitter French']];
  frenchStyles.forEach(([art, name], si) => {
    frenchTips.forEach((tip, ti) => {
      const tipHex = C[tip] || '#4B2E24';
      const [bn, bh] = frenchBases[(si + ti) % frenchBases.length];
      add('french', art, name, [bh, tipHex, C['Gold']], `${tip} on ${bn}`, 'gloss', 'french tip manicure');
    });
  });
  for (const [bn, bh] of frenchBases) for (const tip of ['Pure White', 'Milky White', 'Baby Pink'])
    add('french', 'babyBoomer', 'Baby Boomer', [bh, C[tip]], `${tip} on ${bn}`, 'gloss', 'ombre french');

  // Ombré & aura
  for (const [art, name] of [['ombreV', 'Vertical Ombré'], ['ombreH', 'Side Ombré'], ['aura', 'Aura'], ['sunset', 'Sunset Gradient']])
    for (const p of PALETTES) add('ombre', art, name, p.colors, p.name, 'gloss', 'gradient');

  // Glitter
  const glitterCols = ['Gold', 'Silver', 'Rose Gold', 'Hot Pink', 'Classic Red', 'Cobalt', 'Emerald', 'Violet',
    'Jet Black', 'Pure White', 'Copper', 'Aqua', 'Lavender', 'Bronze', 'Fuchsia', 'Navy'];
  for (const n of glitterCols) {
    add('glitter', 'glitter', 'Full Glitter', [C[n]], n, 'gloss', 'sparkle');
    add('glitter', 'glitterFade', 'Glitter Fade', [C['Ballet Slipper'], C[n]], n, 'gloss', 'sparkle gradient');
    add('glitter', 'chunkyGlitter', 'Chunky Glitter', [C['Milky White'], C[n], C['Silver']], n, 'gloss', 'sparkle flakes');
    add('glitter', 'frenchGlitter', 'Glitter Tip', [C['Bare Nude'], C[n]], n, 'gloss', 'french sparkle');
  }

  // Chrome & metallic
  const chromeTints = ['Silver', 'Gold', 'Rose Gold', 'Copper', 'Bronze', 'Cobalt', 'Emerald', 'Violet', 'Hot Pink',
    'Classic Red', 'Aqua', 'Lavender', 'Charcoal', 'Lilac', 'Mint', 'Peach'];
  for (const n of chromeTints) add('chrome', 'chrome', 'Mirror Chrome', [C[n]], n, 'chrome', 'metallic');
  for (const n of ['Milky White', 'Ballet Slipper', 'Baby Pink', 'Lavender', 'Baby Blue', 'Mint', 'Butter', 'Bare Nude', 'Peach', 'Jet Black'])
    add('chrome', 'glazed', 'Glazed Donut', [C[n]], n, 'pearl', 'pearl chrome hailey');
  for (const n of ['Silver', 'Pure White', 'Jet Black', 'Baby Pink', 'Lavender', 'Navy'])
    add('chrome', 'holo', 'Holographic', [C[n]], n, 'chrome', 'rainbow');
  for (const p of ['Cotton Candy', 'Lilac Dream', 'Ocean Breeze', 'Sunset Glow', 'Mint Mojito', 'Silver Frost', 'Pastel Rainbow', 'Midnight'])
    add('chrome', 'aurora', 'Aurora', P[p], p, 'pearl', 'iridescent');
  for (const [b, f] of [['Jet Black', 'Gold'], ['Milky White', 'Gold'], ['Bare Nude', 'Gold'], ['Navy', 'Silver'], ['Burgundy', 'Gold'],
    ['Emerald', 'Gold'], ['Baby Pink', 'Rose Gold'], ['Pure White', 'Silver'], ['Plum', 'Copper'], ['Charcoal', 'Copper']])
    add('chrome', 'foil', 'Gold Leaf Foil', [C[b], C[f]], `${f} on ${b}`, 'gloss', 'flakes metallic');

  // Cat eye & velvet
  const catEyes = [['Jet Black', 'Silver'], ['Jet Black', 'Gold'], ['Navy', 'Baby Blue'], ['Burgundy', 'Rose Gold'], ['Emerald', 'Mint'],
    ['Plum', 'Lilac'], ['Charcoal', 'Silver'], ['Wine', 'Hot Pink'], ['Cobalt', 'Aqua'], ['Eggplant', 'Lavender'],
    ['Espresso', 'Honey'], ['Forest', 'Gold'], ['Oxblood', 'Coral'], ['Violet', 'Periwinkle'], ['Teal', 'Mint'],
    ['Mauve', 'Blush'], ['Denim', 'Silver'], ['Berry', 'Peach'], ['Navy', 'Gold'], ['Jet Black', 'Hot Pink']];
  for (const [b, s] of catEyes) add('cateye', 'catEye', 'Cat Eye', [C[b], C[s]], `${s} on ${b}`, 'gloss', 'magnetic');
  for (const n of ['Burgundy', 'Navy', 'Emerald', 'Plum', 'Wine', 'Charcoal', 'Hot Pink', 'Cobalt', 'Mocha', 'Violet', 'Teal', 'Classic Red'])
    add('cateye', 'velvet', 'Velvet', [C[n]], n, 'gloss', 'magnetic suede');

  // Pattern categories × palettes
  const patternCats = [
    ['marble', [['marble', 'Marble'], ['smoke', 'Smoke'], ['quartz', 'Rose Quartz']], PALETTES],
    ['dots', [['polka', 'Polka Dots'], ['microDots', 'Micro Dots'], ['gradientDots', 'Gradient Dots']], PALETTES],
    ['geometric', [['stripesV', 'Stripes'], ['stripesD', 'Diagonal Stripes'], ['pinstripe', 'Pinstripe'], ['chevron', 'Chevron'],
      ['checker', 'Checkerboard'], ['plaid', 'Plaid'], ['triangles', 'Triangles'], ['colorBlock', 'Colour Block'],
      ['negativeSpace', 'Negative Space'], ['grid', 'Grid']], PALETTES.slice(0, 20)],
    ['floral', [['daisy', 'Daisy'], ['roses', 'Roses'], ['cherryBlossom', 'Cherry Blossom'], ['leaves', 'Leaves'],
      ['tinyFlowers', 'Ditsy Flowers'], ['sunflower', 'Sunflower']], PALETTES.slice(0, 18)],
    ['cute', [['hearts', 'Hearts'], ['stars', 'Stars'], ['moons', 'Moon & Stars'], ['butterflies', 'Butterfly'], ['smiley', 'Smiley'],
      ['cherries', 'Cherries'], ['clouds', 'Clouds'], ['lightning', 'Lightning']], PALETTES.slice(0, 16)],
    ['abstract', [['swirl', 'Swirl'], ['waves', 'Waves'], ['blobs', 'Abstract Blobs'], ['tieDye', 'Tie-Dye'], ['galaxy', 'Galaxy'],
      ['lines', 'Line Art'], ['brush', 'Brush Strokes']], PALETTES.slice(0, 18)],
    ['gems', [['gemCuticle', 'Cuticle Gems'], ['centerGem', 'Centre Jewel'], ['pearls', 'Pearl Line'], ['studs', 'Gold Studs'],
      ['rhinestoneTip', 'Rhinestone Tip'], ['crystalFull', 'Full Crystal']], PALETTES.slice(0, 14)],
  ];
  for (const [cat, arts, pals] of patternCats)
    for (const [art, name] of arts)
      for (const p of pals) {
        const colors = art === 'smiley' ? [p.colors[0], C['Lemon'], p.colors[1]] : p.colors;
        add(cat, art, name, colors, p.name, 'gloss', cat);
      }

  // Animal prints
  for (const [art, name] of [['leopard', 'Leopard'], ['zebra', 'Zebra'], ['tiger', 'Tiger'], ['snake', 'Snakeskin'],
    ['cow', 'Cow Print'], ['tortoise', 'Tortoiseshell'], ['dalmatian', 'Dalmatian']])
    for (const p of ANIMAL_PALETTES) add('animal', art, name, p.colors, p.name, 'gloss', 'animal print');

  // Seasonal
  const seasonal = [
    ['candyCane', 'Candy Cane', [['Classic', ['#FAFAFA', '#C1121F', '#C1121F']], ['Mint', ['#FAFAFA', '#0F8A5F', '#C1121F']], ['Pink', ['#FAFAFA', '#FF3E8A', '#FF85A9']]]],
    ['snowflakes', 'Snowflakes', [['Ice Blue', ['#AFD3F2', '#FAFAFA']], ['Navy', ['#1B2A4A', '#FAFAFA']], ['Red', ['#A4161A', '#FAFAFA']], ['Silver', ['#C0C4CC', '#FAFAFA']]]],
    ['christmas', 'Christmas Tree', [['Red', ['#A4161A', '#1F5135', '#D4AF37']], ['Snow', ['#FAFAFA', '#1F5135', '#D4AF37']], ['Night', ['#1B2A4A', '#0F8A5F', '#D4AF37']]]],
    ['valentine', 'Valentine Hearts', [['Pink', ['#F9C9D4', '#C1121F', '#FF3E8A']], ['Red', ['#C1121F', '#FAFAFA', '#F4B6C2']], ['Nude', ['#E3BCA8', '#A4161A', '#FF85A9']]]],
    ['spiderWeb', 'Spider Web', [['Noir', ['#141414', '#FAFAFA']], ['Pumpkin', ['#FF8C42', '#141414']], ['Purple', ['#5E2A5E', '#C9B6E4']]]],
    ['autumnLeaves', 'Autumn Leaves', [['Cream', ['#F4EFEA', '#CC5500', '#D8A31A']], ['Mocha', ['#8A5A44', '#E0A43A', '#C8664B']], ['Olive', ['#6B7A3A', '#CC5500', '#E0A43A']]]],
    ['easter', 'Pastel Spring', [['Candy', ['#F9C9D4', '#FBE7A1', '#AEE6CF']], ['Sky', ['#AFD3F2', '#C9B6E4', '#F9C9D4']], ['Mint', ['#AEE6CF', '#FBE7A1', '#FFB38A']]]],
  ];
  for (const [art, name, pals] of seasonal) for (const [pn, cols] of pals) add('seasonal', art, name, cols, pn, 'gloss', 'holiday festive');

  return out;
}

export const DESIGNS = buildDesigns();

/** Extension presets: system × shape × length (natural nails only in natural shapes). */
export function buildExtensionPresets() {
  const out = [];
  for (const t of EXTENSION_TYPES) {
    const shapes = t.shapes ? SHAPES.filter(s => t.shapes.includes(s.id)) : SHAPES;
    for (const s of shapes) for (const lid of t.lengths) {
      const l = LENGTHS.find(x => x.id === lid);
      out.push({ id: `${t.id}-${s.id}-${l.id}`, type: t, shape: s, length: l, name: `${l.name} ${s.name}`, sub: t.name });
    }
  }
  return out;
}

export const EXTENSION_PRESETS = buildExtensionPresets();
