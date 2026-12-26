/** Deterministic language helpers shared by the controller and the offline planner. English and Hinglish. */

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, fifteen: 15, twenty: 20, ek: 1, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5,
};

export const toNumber = (s: string): number | undefined =>
  /^\d+$/.test(s) ? Number(s) : s === 'do' ? 2 : NUMBER_WORDS[s];

const normalise = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ').trim();

// Whole-message matches only: "yes but make it spicier" must not place an order.
const YES = /^(?:(?:yes|yeah|yep|yup|ya|y|ok|okay|sure|confirm(?:ed)?|haan|haa|han|ji haan|theek hai|thik hai)[,!. ]*)?(?:(?:yes|please|confirm|confirmed|go ahead|do it|place (?:it|the order|my order|order)|order (?:it|karo|kar do)|kar do|karo|haan)[,!. ]*)*$/;
const NO = /^(?:no|nope|nah|nahi|nahin|mat karo|don'?t(?: order| place it)?|do not(?: order)?|stop|not now|cancel(?: it| that)?|rehne do)(?:[,!. ]*(?:thanks|thank you|please))?[!. ]*$/;

export const isYes = (text: string) => {
  const t = normalise(text);
  return t.length > 0 && YES.test(t);
};
export const isNo = (text: string) => NO.test(normalise(text));

export function maxPrice(text: string): number | undefined {
  const t = normalise(text).replace(/,(?=\d{3})/g, '');
  const m =
    t.match(/(?:under|below|less than|within|max(?:imum)?|up ?to|budget(?: of| is)?|not more than)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})(?!\d|\s*(?:min|mins|minutes))/) ??
    t.match(/(?:₹|rs\.?\s*)?(\d{2,5})\s*(?:rupees |rs )?(?:ke andar|se kam|tak|or less|max)\b/);
  return m ? Number(m[1]) : undefined;
}

export const maxEta = (text: string) => {
  const m = normalise(text).match(/(\d{1,3})\s*(?:min|mins|minutes|minute)\b/);
  return m ? Number(m[1]) : undefined;
};

export function statedDiet(text: string): 'veg' | 'jain' | undefined {
  const t = normalise(text);
  if (/\bjain\b/.test(t)) return 'jain';
  if (/\b(?:vegetarian|veg only|pure veg|shakahari)\b/.test(t)) return 'veg';
  return undefined;
}

export function quantity(text: string): number | undefined {
  // Prices and durations are not quantities.
  const t = normalise(text)
    .replace(/(?:under|below|less than|within|max|up ?to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*[\d,]+/g, ' ')
    .replace(/(?:₹|rs\.?\s*)\s*[\d,]+|[\d,]+\s*(?:rupees|rs\b|ke andar|se kam|tak|min\w*)/g, ' ');
  const word = `(\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})`;
  const people =
    t.match(new RegExp(`\\b(?:for|we'?re|we are)\\s+${word}\\b`)) ?? t.match(/\b(\d{1,2}|do|teen|chaar) (?:people|log|logon)\b/);
  if (people) return toNumber(people[1]);
  const plates = t.match(/\bdo (?:plate|plates)\b/);
  if (plates) return 2;
  // A trailing number is usually part of a name ("Spice House 7").
  const count = t.replace(/from [a-z' ]+ \d+/g, ' ').match(new RegExp(`\\b${word}\\b(?!\\s*(?:one|of (?:the|these|those)))`));
  return count ? toNumber(count[1]) : undefined;
}

/** Removes what the user ruled out ("no peanuts", "dairy free", "mungfali nahi") so it is not searched for. */
export const withoutExclusions = (text: string) =>
  normalise(text)
    .replace(/\b(?:no|without|avoid|skip(?: anything with)?|allergic to|allergy to|can'?t (?:have|eat)|cannot (?:have|eat)|free of)\s+(?:any\s+|the\s+)?(?:tree[ -])?[a-z]+(?:\s+(?:and|or)\s+[a-z]+)?/g, ' ')
    .replace(/\b(?:tree[ -])?[a-z]+[ -](?:free|allergy|allergic|intolerant|nahi|nahin|mat)\b/g, ' ');
