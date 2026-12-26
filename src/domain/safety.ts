export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;
export type Allergen = (typeof ALLERGENS)[number];

const ALIASES: Record<Allergen, string[]> = {
  dairy: ['dairy', 'milk', 'lactose', 'doodh'],
  egg: ['egg', 'eggs', 'anda', 'ande'],
  gluten: ['gluten', 'wheat', 'gehu'],
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts', 'moongfali', 'mungfali'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'jhinga'],
  soy: ['soy', 'soya'],
  tree_nut: ['tree nut', 'tree nuts', 'tree_nut', 'cashew', 'cashews', 'almond', 'almonds', 'kaju', 'badam', 'walnut', 'pistachio'],
};

/** Maps free text ("groundnuts", "Tree Nuts") onto the dataset's allergen keys; unknown values are rejected. */
export function normalizeAllergen(raw: string): Allergen | null {
  const s = raw.trim().toLowerCase().replace(/-/g, ' ');
  return ALLERGENS.find((a) => a === s || ALIASES[a].includes(s)) ?? null;
}

/** Allergens the user says they can't have in this message ("no peanuts", "allergic to soy", "without dairy"). */
export function allergensMentioned(text: string): Allergen[] {
  const t = text.toLowerCase();
  const found = ALLERGENS.filter((a) =>
    ALIASES[a].some((word) => {
      const w = word.replace(/[_ ]/g, '[ _-]?');
      return new RegExp(
        `\\b(?:no|without|avoid|skip(?: anything with)?|allergic to|allergy to|can'?t (?:have|eat)|cannot (?:have|eat)|free of)\\s+(?:any\\s+|the\\s+)?${w}\\b` +
          `|\\b${w}[ -](?:free|allergy|allergic|intolerant|nahi|nahin|mat)\\b`,
      ).test(t);
    }),
  );
  if (/\blactose[ -]intolerant\b/.test(t) && !found.includes('dairy')) found.push('dairy');
  // A bare "nuts" is ambiguous, so exclude both kinds.
  if (/\b(?:no|without|avoid|allergic to|allergy to)\s+(?:any\s+)?nuts?\b|(?<!tree[ -])\bnut[ -](?:free|allergy)\b/.test(t)) {
    for (const a of ['peanut', 'tree_nut'] as const) if (!found.includes(a)) found.push(a);
  }
  return found;
}

export interface DishFacts {
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

export function dietAllows(diet: Diet, dish: DishFacts): boolean {
  if (diet === 'jain') return dish.veg_type === 'veg' && dish.jain_friendly;
  if (diet === 'veg') return dish.veg_type === 'veg';
  if (diet === 'eggetarian') return dish.veg_type !== 'nonveg';
  return true;
}

/** Returns why a dish is unsafe for this profile, or null if it is safe. Every cart and order path calls this. */
export function violation(profile: { diet: Diet; allergens: string[] }, dish: DishFacts) {
  const hit = dish.allergens.filter((a) => profile.allergens.includes(a));
  if (hit.length) return { code: 'ALLERGEN', message: `contains ${hit.join(', ').replace(/_/g, ' ')}` };
  if (!dietAllows(profile.diet, dish)) return { code: 'DIET', message: `is not ${profile.diet} friendly` };
  return null;
}
