import type { OrderT, PreviewT } from './schemas.js';

type Lang = 'en' | 'hinglish';
export const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

export interface Needs { total: boolean; override: boolean }
export const needsOf = (p: { total: number; over: number; highValue: boolean }): Needs => ({
  total: p.highValue || p.over > 0, override: p.over > 0,
});

const T = {
  en: {
    intro: (r: string) => `Here is your order from ${r}:`,
    total: (t: number, eta: number) => `Total: ${rupees(t)} · Delivery in about ${eta} min`,
    plain: 'Reply **yes** to place it, or tell me what to change.',
    high: (t: number) => `This order is ${rupees(t)}, above ₹2,000, so I need an extra confirmation.`,
    over: (o: number, b: number) => `It is ${rupees(o)} over your ${rupees(b)} budget.`,
    how: (t: number, over: boolean) =>
      `To place it, reply with the total${over ? ' and the word “override”' : ''}, for example: “yes${over ? ' override' : ''} ${t}”.`,
    remind: 'A plain “yes” is not enough for this order. ',
    mismatch: (t: number) => `That does not match this order's total of ${rupees(t)}, so nothing was ordered. `,
    placed: (o: OrderT) => `Order placed. Total ${rupees(o.total)}, arriving in about ${o.eta_minutes} min (status: ${o.status}). Order id: ${o.order_id}.`,
    declined: "No problem, I haven't placed anything. Tell me what you'd like to change.",
    cancelAsk: (id: string) => `Cancel order ${id}? Reply **yes** to cancel it.`,
    cancelled: (o: OrderT) => `Order ${o.order_id} is cancelled.`,
    expired: 'That preview expired, so nothing was ordered. Say the word and I will prepare a fresh one.',
    changed: 'Your cart or the prices changed since the preview, so nothing was ordered. I can prepare a new preview.',
    fail: (m: string) => `I could not place the order: ${m}. Nothing was charged.`,
    unverified: (items: string[]) =>
      `I can't verify ${items.join(', ')} in Twiggy's menu data, so I can't promise any dish is free of it. I can only check dairy, egg, gluten, peanut, shellfish, soy and tree nuts. Reply “proceed” if you still want to order, or tell me what to avoid.`,
    vegan: "Twiggy's data has no vegan label, so I'm excluding dairy and egg dishes and keeping to vegetarian dishes.",
    unclaimed: 'Note: nothing has been ordered yet. I only place an order after you confirm the preview.',
    stuck: 'I could not finish that in a reasonable number of steps. Please try rephrasing.',
    empty: "Sorry, I didn't catch that. Could you say it again?",
    down: "I can't reach Twiggy right now. Nothing was changed that I know of; please try again in a moment.",
  },
  hinglish: {
    intro: (r: string) => `Ye raha aapka order, ${r} se:`,
    total: (t: number, eta: number) => `Total: ${rupees(t)} · Delivery lagbhag ${eta} min mein`,
    plain: 'Order karne ke liye **yes** ya **haan** likhiye, ya bataiye kya badalna hai.',
    high: (t: number) => `Ye order ${rupees(t)} ka hai, ₹2,000 se zyada, isliye ek extra confirmation chahiye.`,
    over: (o: number, b: number) => `Ye aapke ${rupees(b)} budget se ${rupees(o)} zyada hai.`,
    how: (t: number, over: boolean) =>
      `Order karne ke liye total likhiye${over ? ' aur “override” word bhi' : ''}, jaise: “haan${over ? ' override' : ''} ${t}”.`,
    remind: 'Is order ke liye sirf “haan” kaafi nahi hai. ',
    mismatch: (t: number) => `Ye is order ke total ${rupees(t)} se match nahi karta, isliye kuch order nahi hua. `,
    placed: (o: OrderT) => `Order ho gaya. Total ${rupees(o.total)}, lagbhag ${o.eta_minutes} min mein aayega (status: ${o.status}). Order id: ${o.order_id}.`,
    declined: 'Theek hai, maine kuch order nahi kiya. Bataiye kya badalna hai.',
    cancelAsk: (id: string) => `Order ${id} cancel karna hai? **yes** ya **haan** likhiye.`,
    cancelled: (o: OrderT) => `Order ${o.order_id} cancel ho gaya.`,
    expired: 'Wo preview expire ho gaya, kuch order nahi hua. Bolo toh naya preview bana deta hoon.',
    changed: 'Preview ke baad cart ya prices badal gaye, isliye kuch order nahi hua. Naya preview bana sakta hoon.',
    fail: (m: string) => `Order nahi ho paaya: ${m}. Kuch charge nahi hua.`,
    unverified: (items: string[]) =>
      `Menu data mein main ${items.join(', ')} verify nahi kar sakta, isliye koi dish uske bina hai ye pakka nahi bol sakta. Main sirf dairy, egg, gluten, peanut, shellfish, soy aur tree nuts check kar sakta hoon. Phir bhi order karna hai toh “proceed” likhiye, ya bataiye kya avoid karna hai.`,
    vegan: 'Twiggy ke data mein vegan label nahi hai, isliye main dairy aur egg wali dishes hata raha hoon aur sirf veg dishes dikhaunga.',
    unclaimed: 'Dhyan dein: abhi tak kuch order nahi hua hai. Main preview confirm hone ke baad hi order karta hoon.',
    stuck: 'Ye kaam kuch steps mein poora nahi ho paaya. Please dobara alag tareeke se bataiye.',
    empty: 'Maaf kijiye, samajh nahi aaya. Dobara bata sakte hain?',
    down: 'Abhi Twiggy se connect nahi ho pa raha. Meri jaankari mein kuch badla nahi hai; thodi der baad try kijiye.',
  },
};
export const text = (lang: Lang) => T[lang];

export function renderPreview(p: PreviewT, need: Needs, lang: Lang): string {
  const t = T[lang];
  const lines = p.lines.map((l) => `• ${l.quantity} × ${l.name}: ${rupees(l.unit_price)} each = ${rupees(l.line_total)}`);
  const over = p.approval.budget_exceeded_by;
  const out = [t.intro(p.restaurant_name), ...lines, t.total(p.total, p.eta_minutes)];
  if (p.approval.high_value) out.push(t.high(p.total));
  if (over > 0) out.push(t.over(over, p.approval.budget ?? 0));
  out.push(need.total ? t.how(p.total, need.override) : t.plain);
  return out.join('\n');
}
