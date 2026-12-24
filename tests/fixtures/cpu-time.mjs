// The CPU time that work takes. Unlike the time on the clock it does not grow
// when the machine is busy.
function cpuTime(work) {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return user + system;
}

// Whether the time of `work` grows as its text does. `textOf(times)` gives a text
// so many times as long. One a hundred times as long should take as long as a
// hundred short ones: work that looks through the rest of the text again from each
// place in it takes a hundred times that. The best of three counts, because a
// pause can hit one.
export function growsWithItsText(work, textOf) {
  const short = textOf(1);
  const long = textOf(100);
  const best = (measured) => Math.min(...Array.from({ length: 3 }, () => cpuTime(measured)));
  const ofShort = best(() => {
    for (let i = 0; i < 100; i += 1) work(short);
  });
  return best(() => work(long)) < 10 * ofShort;
}
