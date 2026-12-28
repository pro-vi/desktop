'use strict';

const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');

async function exercise() {
  const metadata = '<link rel="canonical" href="https://chatgpt.com/g/g-p-field/project">';
  const page = '<main><h1>Field notes</h1><a href="/c/one">Plain</a>' +
    '<a href="/g/g-p-field/c/two">Second</a><a href="/g/g-p-other/c/foreign">Outside</a>' +
    '<nav><a href="/c/nav">Other</a></nav><a hidden href="/c/hidden">Hidden</a>' +
    '<button data-file-name="survey.csv">Save</button><a download="notes.pdf" href="/c/file">PDF</a>' +
    '<a download="../outside" href="https://example.invalid/?discard=1">Invalid</a>' +
    '<img src="https://example.invalid/beacon"><script>window.pageExecuted=true</script></main>';
  const file = html => new File([html], 'project.html');
  const html = metadata + '<aside><a href="/c/sidebar">Unrelated</a></aside>' + page;
  const loaded = await readFile(file(html));
  const manual = await readFile(file(page), 'g-p-field');
  const text = links({ text: metadata + '<main><a href="/c/plain">Text</a></main>' });
  const errors = [];
  for (const [content, id] of [[html, 'g-p-other'], [html + page], [metadata]]) {
    try { await readFile(file(content), id); }
    catch (error) { errors.push(error.message); }
  }
  const transfer = new DataTransfer();
  transfer.setData('text/html', html);
  transfer.setData('text/plain', '/c/sidebar');
  document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer }));
  await new Promise(resolve => setTimeout(resolve, 0));
  return {
    loaded, manual, plain: text.chats.map(c => c.id), errors,
    selected: document.getElementById('project').value,
    total: document.getElementById('total').textContent,
    executed: !!window.pageExecuted
  };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } });
  let requests = 0;
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, respond) => {
    requests++;
    respond({ cancel: true });
  });
  await win.loadFile(process.argv.at(-1));
  const seen = await win.webContents.executeJavaScript('(' + exercise.toString() + ')()');
  assert.deepEqual(seen.loaded, seen.manual);
  assert.deepEqual(seen.loaded.chats.map(c => c.id), ['one', 'two']);
  assert.deepEqual(seen.loaded.projects, [{ id: 'g-p-field', title: 'Field notes', pageFileNames: ['survey.csv', 'notes.pdf'] }]);
  assert.deepEqual(seen.plain, ['plain']);
  assert.equal(seen.errors.length, 3);
  assert.match(seen.errors[0], /disagree/);
  for (const message of seen.errors.slice(1)) assert.match(message, /one main section/);
  assert.equal(seen.selected, 'g-p-field');
  assert.equal(seen.total, '2');
  assert.equal(seen.executed, false);
  assert.equal(requests, 0);
  console.log('Project page checks passed');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
