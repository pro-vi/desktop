import { after } from 'node:test';

// `npm test` loads this into every test file. A server or another handle left
// open after a file's last test, such as one that a timed-out test went on to
// start, keeps the file running for good and the suite with it (node:test, Node
// 24.14.0). This ends such a file as a failure that says what was open. Node's
// own --test-force-exit would end it as a success when every test had passed.
// The time starts when no registered test is left, so a file must not await one
// test before it registers the next.
if (process.env.NODE_TEST_CONTEXT) {
  after(() => {
    setTimeout(() => {
      console.error(`Still open 30 s after the last test: ${process.getActiveResourcesInfo().join(', ')}`);
      process.exit(1);
    }, 30_000).unref();
  });
}
