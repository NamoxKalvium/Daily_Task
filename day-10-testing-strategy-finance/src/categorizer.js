/**
 * Expense categorization rules for the personal finance tracker.
 *
 * Rules are ordered from most specific to most general so multi-word
 * merchants (e.g. "Uber Eats") are not misclassified by shorter
 * substrings (e.g. "Uber").
 */

const CATEGORY_RULES = [
  { category: 'Dining', keywords: ['uber eats', 'doordash', 'grubhub', 'starbucks', 'cafe', 'restaurant', 'bistro', 'pizza'] },
  { category: 'Groceries', keywords: ['whole foods', 'trader joe', 'aldi', 'kroger', 'safeway', 'grocery', 'supermarket'] },
  { category: 'Transport', keywords: ['uber', 'lyft', 'metro', 'transit', 'shell', 'chevron', 'gas station', 'parking'] },
  { category: 'Utilities', keywords: ['electric', 'water bill', 'internet', 'comcast', 'verizon', 'at&t', 'power'] },
  { category: 'Entertainment', keywords: ['netflix', 'spotify', 'cinema', 'movie', 'theater', 'steam'] },
];

const CANONICAL_CATEGORIES = new Map([
  ['dining', 'Dining'],
  ['groceries', 'Groceries'],
  ['transport', 'Transport'],
  ['utilities', 'Utilities'],
  ['entertainment', 'Entertainment'],
  ['uncategorized', 'Uncategorized'],
]);

/**
 * Normalizes a category name to its canonical title-case form.
 * Custom categories are trimmed and title-cased if not in the built-in set.
 */
export function normalizeCategory(rawCategory) {
  if (typeof rawCategory !== 'string') return 'Uncategorized';
  const trimmed = rawCategory.trim();
  if (!trimmed) return 'Uncategorized';

  const canonical = CANONICAL_CATEGORIES.get(trimmed.toLowerCase());
  if (canonical) return canonical;

  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

/**
 * Categorizes an expense using an explicit category override if provided,
 * otherwise matching merchant and description against ordered keyword rules.
 */
export function categorizeExpense({ merchant = '', description = '', category } = {}) {
  if (typeof category === 'string' && category.trim().length > 0) {
    return normalizeCategory(category);
  }

  const haystack = `${merchant} ${description}`.trim().toLowerCase();
  if (!haystack) {
    return 'Uncategorized';
  }

  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((keyword) => haystack.includes(keyword))) {
      return rule.category;
    }
  }

  return 'Uncategorized';
}
