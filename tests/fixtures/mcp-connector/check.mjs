// One check of a guarantee: a throwaway checkout, what must hold, and the defects
// that must make it fail.
//
//   limits, patches   what its checkout has in place of the shipped code
//   defects           [what is wrong, patches, why the check then fails]
//   run(p, more)      p is the checkout; more(options) makes another
import { setTimeout as sleep } from 'node:timers/promises';

import { Checkout, patience } from './checkout.mjs';

export function check(name, { defects = [], skip, ...options }, run) {
  return { name, defects, skip, options, run };
}

// A check that hangs in one long wait after another ends too, and its processes with it.
const HANGS_AFTER = 5;

export async function runCheck({ options, run }, planted = []) {
  const made = [];
  const more = (other = {}) => {
    const checkout = new Checkout({ ...other, patches: [...(other.patches ?? []), ...planted] });
    made.push(checkout);
    return checkout;
  };
  const over = new AbortController();
  try {
    const late = sleep(patience.ms * HANGS_AFTER, undefined, { signal: over.signal })
      .then(() => { throw new Error('waited for the check to end'); });
    late.catch(() => {});
    await Promise.race([run(more(options), more), late]);
  } finally {
    over.abort();
    for (const checkout of made) checkout.end();
  }
}
