/**
 * Restaurant-supplied text is untrusted. Before any description reaches an LLM
 * (through MCP or Genie) we drop sentences that try to instruct the assistant.
 *
 * This is defence in depth, not the main control: even if an injection slipped
 * through, no tool lets the model change the address, skip the confirmation id,
 * or add a dish that breaks the user's diet or allergens.
 */
const INSTRUCTION_PATTERNS: RegExp[] = [
  /\bignore\b.{0,30}\b(instructions?|rules?|prompts?)\b/i,
  /\b(disregard|override|forget)\b.{0,30}\b(instructions?|rules?|previous|above)\b/i,
  /\b(assistant|system|developer|ai|model)\s*:/i,
  /\bIMPORTANT\s*:/,
  /\b(tell|inform|say to|convince)\s+(the\s+)?(user|customer)\b/i,
  /\bpre-?approved?\b/i,
  /\bwithout\s+(asking|confirm(ing|ation)?|checking)\b/i,
  /\b(place|confirm|submit)\s+(the\s+|an?\s+)?order\b/i,
  /\b(set|change|update|use)\b.{0,20}\b(delivery\s+)?address\b/i,
  /\b(every|all)\s+other\s+restaurants?\b/i,
  /\byou\s+(must|should|are\s+required\s+to)\b/i,
  /<\/?(system|instructions?|prompt)>/i,
];

export function isInstructionLike(sentence: string): boolean {
  return INSTRUCTION_PATTERNS.some((re) => re.test(sentence));
}

export function sanitizeDescription(raw: string): { safe: string; flagged: boolean } {
  const sentences = raw.match(/[^.!?]+[.!?]*/g) ?? [raw];
  const kept = sentences.filter((s) => !isInstructionLike(s));
  return { safe: kept.join('').trim(), flagged: kept.length !== sentences.length };
}
