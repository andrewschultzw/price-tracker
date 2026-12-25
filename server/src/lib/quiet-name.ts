/** Far more than a name keeps (200), so that a page with an endless title costs nothing. */
const READ_AT_MOST = 2_000;

/** Again until nothing changes: taking one thing out can put another together. */
function settled(text: string, step: (t: string) => string): string {
  for (let before = ''; before !== text;) {
    before = text;
    text = step(text);
  }
  return text;
}

// [text](address), the innermost first
const unlinked = (text: string): string => text.replace(/!?\[([^[\]]*)\]\([^)]*\)/g, '$1');

const once = (text: string): string => settled(text, unlinked)
  .replace(/<[@#:/!?a-z][^<>]*>/gi, ' ') // <@123>, <#123>, <:name:123>, <b>
  .replace(/\|\||[<>*`~\\]/g, '')
  .replace(/[a-z0-9+._-]*:?\/\/\S*/gi, ' ') // https://shop.example, //shop.example
  .replace(/\b(?:(?:www\.|(?:mailto|tel|sms):)\S+|(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*)/gi, ' ') // shop.example/page
  .replace(/@/g, ' ')
  .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '') // _this_, not PART_12
  .replace(/^(?:#+|-)\s+(?=\S)/, '') // a heading or a list, not #1
  .replace(/\s+/g, ' ')
  .trim();

/**
 * A page's title as the name of an item another app added, without what a
 * chat or mail app would act on: mentions, links and markup. The page may be
 * anyone's, and its title goes into the owner's alerts. '' when nothing is left.
 */
export function quietName(title: string): string {
  return settled(title.slice(0, READ_AT_MOST), once);
}
