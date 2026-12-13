/**
 * Fuzzy subsequence match. Returns null if `query` is not a subsequence of
 * `label.toLowerCase()`. Score: lower = better. Penalizes gaps between matched
 * characters and rewards matches near the start. O(L × Q) where L is label
 * length and Q is query length — trivial for our 30-item list.
 */
export function fuzzyScore(label: string, query: string): number | null {
  if (!query) return 0
  const hay = label.toLowerCase()
  const q = query.toLowerCase()
  let qi = 0
  let prev = -1
  let score = 0
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) {
      // Penalize the gap from the previous match.
      score += i - prev
      prev = i
      qi++
    }
  }
  if (qi !== q.length) return null
  // Bonus for an early first-match.
  return score
}
