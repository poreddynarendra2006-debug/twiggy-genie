/**
 * Reads two things out of the user's own words, in code rather than by the LLM:
 *  1. classifyReply: is this message a clear yes to the preview we just showed?
 *  2. extractRestrictions: did they state an allergy or diet ("no peanuts, I'm vegetarian")?
 */
import { normalizeAllergens, type Diet, type ExtraRestrictions } from '../domain/diet';

/** At least one of these must be present ... */
const YES_WORDS = new Set(['yes', 'yeah', 'yep', 'yup', 'ya', 'haan', 'han', 'haa', 'ji', 'sure', 'ok', 'okay', 'confirm', 'confirmed',
  'proceed', 'place', 'go', 'do', 'order', 'absolutely', 'definitely', 'bilkul']);
/** ... and every other word must be one of these. Any unknown word means "not a clear yes". */
const FILLER_WORDS = new Set(['please', 'pls', 'it', 'the', 'this', 'that', 'now', 'ahead', 'i', 'we', 'am', 'to', 'all', 'fine', 'good',
  'looks', 'sounds', 'perfect', 'great', 'thanks', 'thank', 'you', 'kar', 'kardo', 'karo', 'theek', 'thik', 'hai', 'my']);
const NO_WORDS = new Set(['no', 'nope', 'nah', 'nahi', 'cancel', 'stop', 'dont', 'wait']);

/**
 * Deliberately strict: "yes but make it two" is 'other', so the agent edits the
 * cart and previews again. A false 'other' costs one extra question; a false
 * 'yes' would spend the user's money.
 */
export function classifyReply(text: string): 'yes' | 'no' | 'other' {
  const words = text.toLowerCase().replace(/👍/gu, ' yes ').replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length || words.length > 10) return 'other';
  if (words.every((w) => YES_WORDS.has(w) || FILLER_WORDS.has(w)) && words.some((w) => YES_WORDS.has(w))) return 'yes';
  return NO_WORDS.has(words[0] ?? '') ? 'no' : 'other';
}

const WORD = '(?:peanuts?|groundnuts?|tree[ -]?nuts?|cashews?|almonds?|walnuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|shellfish|prawns?|shrimps?|crabs?)';
const LIST = `${WORD}(?:\\s*(?:,|/|&|\\bor\\b|\\band\\b)\\s*(?:no\\s+|any\\s+)?${WORD})*`;
const ALLERGEN_PATTERNS = [
  // "no peanuts", "without dairy or gluten", "allergic to nuts" (but not "not allergic to", "no nut allergy")
  new RegExp(`(?<!\\bnot\\s)\\b(?:no|without|avoid|exclude|skip|allergic to|allergy to|can['’]?t (?:eat|have)|cannot (?:eat|have)|don['’]?t eat)\\s+(?:any\\s+)?(${LIST})\\b(?!\\s+allerg)`, 'gi'),
  new RegExp(`\\b(${WORD})[ -]free\\b`, 'gi'),
  new RegExp(`(?<!\\bno\\s)\\b(${WORD})[ -](?:allerg\\w+|intoleran\\w+)`, 'gi'),
];
const DIET_PATTERN = /\b(?:i['’]?m|i am|we['’]?re|we are)\s+(?:an?\s+|pure\s+|strictly\s+|strict\s+)*(vegetarian|veg|jain|vegan|eggetarian)\b/i;

export function extractRestrictions(text: string): ExtraRestrictions {
  const words: string[] = [];
  for (const re of ALLERGEN_PATTERNS) {
    for (const m of text.matchAll(re)) words.push(...(m[1].match(new RegExp(WORD, 'gi')) ?? []));
  }
  let diet: Diet | undefined;
  const d = DIET_PATTERN.exec(text)?.[1].toLowerCase();
  if (d === 'vegan') {
    diet = 'veg';
    words.push('dairy', 'egg');
  } else if (d) {
    diet = d === 'vegetarian' ? 'veg' : (d as Diet);
  }
  // Singular forms are what the alias table knows best.
  const allergens = normalizeAllergens(words.map((w) => w.toLowerCase().replace(/s$/, '')));
  return { ...(diet ? { diet } : {}), allergens };
}
