import { describe, it, expect } from 'vitest';
import { adviceLabel } from './advice';

describe('adviceLabel', () => {
  it.each([
    ['BUY', 'below_usual', 'Good price'],
    ['WAIT', 'above_usual', 'High price'],
    ['HOLD', 'at_usual', 'Usual price'],
    ['HOLD', 'gathering_data', 'Not enough history yet'],
  ] as const)('%s with %s reads "%s"', (tier, key, words) => {
    expect(adviceLabel(tier, key)).toBe(words);
  });
});
