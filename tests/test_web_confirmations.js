// Check that async dialogs cannot submit actions before an explicit confirmation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
function interfaceContext() {
  const nodes = new Map();
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) {
    const handlers = {};
    nodes.set(id, {
      hidden: false, value: '', textContent: '', open: false, returnValue: '',
      addEventListener(event, handler) {handlers[event] = handler;},
      setAttribute() {}, classList: {toggle() {}}, replaceChildren() {},
      focus() {this.focused = true;}, showModal() {this.open = true;},
      close(value) {
        if (!this.open) return;
        this.open = false;
        if (value !== undefined) this.returnValue = value;
        queueMicrotask(() => handlers.close?.());
      },
    });
  }
  const context = vm.createContext({
    document: {getElementById(id) {assert(nodes.has(id), `Missing element: ${id}`); return nodes.get(id);}},
    window: {addEventListener() {}}, fetch: () => new Promise(() => {}),
    setInterval() {}, clearInterval() {}, setTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'web/app.js'), 'utf8'), context);
  vm.runInContext(`
    globalThis.requests = [];
    api = async (path, payload) => {requests.push({path, payload}); return {};};
    refreshJob = async () => {};
    refreshCredential = async () => {};
    refreshBackups = async () => {};
  `, context);
  return {context, nodes, run: code => vm.runInContext(code, context)};
}
test('Confirm accepts; Cancel, Escape, duplicate requests and logout refuse', async () => {
  const {run, nodes} = interfaceContext();
  const dialog = nodes.get('action-dialog');
  let result = run("confirmAction('Review this action')");
  assert.equal(dialog.open, true);
  assert.equal(nodes.get('cancel-action').focused, true);
  assert.equal(nodes.get('action-summary').textContent, 'Review this action');
  assert.equal(await run("confirmAction('Second action')"), false);
  nodes.get('confirm-action').onclick();
  assert.equal(await result, true);
  result = run("confirmAction('Cancel me')");
  nodes.get('cancel-action').onclick();
  assert.equal(await result, false);
  result = run("confirmAction('Escape me')");
  dialog.close(); // Escape closes a native dialog without a return value.
  assert.equal(await result, false);
  result = run("confirmAction('Session expired')");
  nodes.get('dashboard').hidden = true;
  dialog.close('confirm');
  assert.equal(await result, false);
  assert.equal(nodes.get('action-summary').textContent, '');
});
test('removing a credential sends nothing until Confirm, and Cancel preserves it', async () => {
  const {run, nodes, context} = interfaceContext();
  let action = nodes.get('remove-credential').onclick();
  assert.equal(context.requests.length, 0);
  nodes.get('cancel-action').onclick();
  await action;
  assert.equal(context.requests.length, 0);
  action = nodes.get('remove-credential').onclick();
  assert.equal(context.requests.length, 0);
  nodes.get('confirm-action').onclick();
  await action;
  assert.equal(context.requests.length, 1);
  assert.equal(context.requests[0].path, '/api/scheduler-credential/remove');
});
test('discarding a draft waits for Confirm and Cancel keeps its contents', async () => {
  const {run, nodes} = interfaceContext();
  run("editingFile = {name:'example.yml', content:'saved'}; $('editor-name').value='example.yml'; $('editor-content').value='unsaved draft';");
  let action = nodes.get('cancel-edit').onclick();
  assert.equal(nodes.get('editor-content').value, 'unsaved draft');
  nodes.get('cancel-action').onclick();
  await action;
  assert.equal(run('editingFile.name'), 'example.yml');
  assert.equal(nodes.get('editor-content').value, 'unsaved draft');
  action = nodes.get('cancel-edit').onclick();
  nodes.get('confirm-action').onclick();
  await action;
  assert.equal(run('editingFile'), null);
  assert.equal(nodes.get('editor-form').hidden, true);
});
test('backup deletion waits for confirmation, including repeated clicks', async () => {
  const {run, nodes, context} = interfaceContext();
  run("backupPreview = {id:'example.yml.1.12345678.bak', name:'example.yml', created:1, revision:'abc'};");
  const action = nodes.get('delete-backup').onclick();
  const repeated = nodes.get('delete-backup').onclick();
  await repeated;
  assert.equal(context.requests.length, 0);
  nodes.get('confirm-action').onclick();
  await action;
  assert.equal(context.requests.length, 1);
  assert.equal(context.requests[0].path, '/api/backups/remove');
});

test('late playbook responses preserve the current draft', async () => {
  const {run, nodes} = interfaceContext();
  run("globalThis.pending = {}; api = path => new Promise(resolve => pending[path] = resolve);");
  const older = run("openPlaybook('older.yml')");
  const newer = run("openPlaybook('newer.yml')");
  await Promise.resolve();
  run("pending['/api/playbook/newer.yml']({name:'newer.yml', content:'saved', revision:'rev'})");
  await newer;
  await run('startEditor(viewedFile)');
  nodes.get('editor-content').value = 'unsaved draft';
  run("pending['/api/playbook/older.yml']({name:'older.yml', content:'old', revision:'rev'})");
  await older;
  assert.equal(run('editingFile.name'), 'newer.yml');
  assert.equal(nodes.get('editor-content').value, 'unsaved draft');

  const next = run("openPlaybook('next.yml')");
  nodes.get('confirm-action').onclick();
  await new Promise(resolve => setImmediate(resolve));
  nodes.get('editor-content').value = 'new edits after confirming';
  run("pending['/api/playbook/next.yml']({name:'next.yml', content:'next', revision:'rev'})");
  await next;
  assert.equal(run('editingFile.name'), 'newer.yml');
  assert.equal(nodes.get('editor-content').value, 'new edits after confirming');
});

test('backup preview keeps the latest selection when responses arrive out of order', async () => {
  const {run, nodes} = interfaceContext();
  run("globalThis.pending = {}; api = path => new Promise(resolve => pending[path] = resolve);");
  const first = run("previewBackup('first')");
  const second = run("previewBackup('second')");
  assert.equal(nodes.get('backup-preview').hidden, true);
  for (const id of ['restore-backup', 'delete-backup', 'download-backup']) {
    assert.equal(nodes.get(id).disabled, true);
  }
  run("pending['/api/backups/second']({id:'second', name:'second.yml', created:0})");
  await second;
  run("pending['/api/backups/first']({id:'first', name:'first.yml', created:0})");
  await first;
  assert.equal(run('backupPreview.id'), 'second');
  assert.match(nodes.get('backup-title').textContent, /^second\.yml/);
});
