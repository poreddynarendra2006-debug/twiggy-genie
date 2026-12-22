/**
 * Diet and allergen rules. This is the single source of truth: search, menus,
 * add_to_cart, preview_order and place_order all call `checkDish`.
 */
export const DIETS = ['veg', 'eggetarian', 'jain', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface DishFacts {
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

export interface Restrictions {
  diet: Diet;
  allergens: string[];
}

/** Map loose user/LLM wording ("peanuts", "nuts", "milk") onto dataset allergen keys. */
const ALLERGEN_ALIASES: Record<string, Allergen[]> = {
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], cheese: ['dairy'], paneer: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'],
  soy: ['soy'], soya: ['soy'],
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'],
  tree_nut: ['tree_nut'], tree_nuts: ['tree_nut'], treenut: ['tree_nut'], treenuts: ['tree_nut'], cashew: ['tree_nut'], cashews: ['tree_nut'],
  almond: ['tree_nut'], almonds: ['tree_nut'], walnut: ['tree_nut'], nuts: ['peanut', 'tree_nut'], nut: ['peanut', 'tree_nut'],
  egg: ['egg'], eggs: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'],
  shrimps: ['shellfish'],
  crab: ['shellfish'], lobster: ['shellfish'],
};

/**
 * Known words map onto dataset keys; unknown ones (e.g. "sesame") are kept as-is
 * rather than silently dropped, so the profile never loses an allergy.
 */
export function normalizeAllergens(input: readonly string[] | undefined | null): string[] {
  const out = new Set<string>();
  for (const raw of input ?? []) {
    const key = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) continue;
    for (const a of ALLERGEN_ALIASES[key] ?? [key]) out.add(a);
  }
  return [...out];
}

export function normalizeDiet(input: string | undefined | null): Diet | null {
  const v = (input ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (['veg', 'vegetarian', 'pureveg'].includes(v)) return 'veg';
  if (['eggetarian', 'egg', 'ovo', 'ovovegetarian'].includes(v)) return 'eggetarian';
  if (v === 'jain') return 'jain';
  if (['nonveg', 'nonvegetarian', 'any', 'omnivore'].includes(v)) return 'nonveg';
  return null;
}

export type BlockReason =
  | { code: 'DIET'; message: string }
  | { code: 'ALLERGEN'; allergen: string; message: string };

export function dietAllows(diet: Diet, dish: DishFacts): boolean {
  switch (diet) {
    case 'nonveg':
      return true;
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'veg':
      return dish.veg_type === 'veg';
    case 'jain':
      return dish.veg_type === 'veg' && dish.jain_friendly;
  }
}

/** Every reason this dish is not allowed for these restrictions (empty = allowed). */
export function checkDish(r: Restrictions, dish: DishFacts): BlockReason[] {
  const reasons: BlockReason[] = [];
  if (!dietAllows(r.diet, dish)) {
    const what = dish.veg_type === 'veg' ? 'not Jain-friendly' : dish.veg_type === 'egg' ? 'contains egg' : 'non-vegetarian';
    reasons.push({ code: 'DIET', message: `Dish is ${what}; your diet is ${r.diet}.` });
  }
  const mine = new Set(normalizeAllergens(r.allergens));
  for (const a of dish.allergens) {
    if (mine.has(a as Allergen)) reasons.push({ code: 'ALLERGEN', allergen: a, message: `Contains ${a}, which is in your allergens.` });
  }
  return reasons;
}

/** Limits stated in a conversation, on top of the saved profile. */
export interface ExtraRestrictions {
  diet?: Diet;
  allergens: string[];
}

/** Each diet's allowed dishes are a subset of the one before it. */
const STRICTNESS: Diet[] = ['nonveg', 'eggetarian', 'veg', 'jain'];

/** Combine restrictions. Can only tighten: the stricter diet wins and allergens are unioned. */
export function narrow<T extends Restrictions>(base: T, extra: ExtraRestrictions): T {
  const diet = extra.diet && STRICTNESS.indexOf(extra.diet) > STRICTNESS.indexOf(base.diet) ? extra.diet : base.diet;
  return { ...base, diet, allergens: [...new Set([...base.allergens, ...normalizeAllergens(extra.allergens)])] };
}
