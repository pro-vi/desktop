// The CPU time that work takes. Unlike the time on the clock it does not grow
// when the machine is busy, but in a virtual machine it can include the pauses
// that the host makes.
function cpuTime(work) {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return user + system;
}

// Whether the time of `work` grows as its text does. `textOf(times)` gives a text
// so many times as long. One a hundred times as long should take about as long as
// a hundred short ones, and work that looks through the rest of the text again from
// each place in it takes a hundred times that. The limit between them is ten times.
// A pause can only add time, so one long text that is fast enough decides.
export function growsOnlyAsItsText(work, textOf) {
  const short = textOf(1);
  const long = textOf(100);
  const hundredShort = () => {
    for (let i = 0; i < 100; i += 1) work(short);
  };
  const limit = 10 * Math.min(...Array.from({ length: 3 }, () => cpuTime(hundredShort)));
  // Slow work is not repeated for long: two seconds in all, in microseconds.
  for (let spent = 0, i = 0; i < 20 && spent < 2_000_000; i += 1) {
    const took = cpuTime(() => work(long));
    if (took < limit) return true;
    spent += took;
  }
  return false;
}
