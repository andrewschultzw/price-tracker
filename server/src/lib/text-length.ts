import { z } from 'zod';

/**
 * Text of `min` to `max` characters, counted as String.length and the pages'
 * own minLength and maxLength count them: an emoji is two. zod's min() and
 * max() count it as one, so the server and the page would disagree.
 */
export const textOf = (min: number, max = Infinity) => z.string().refine(
  s => s.length >= min && s.length <= max,
  max === Infinity ? `Must be at least ${min} characters` : `Must be ${min} to ${max} characters`,
);
