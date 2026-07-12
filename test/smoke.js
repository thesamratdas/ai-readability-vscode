'use strict';
// Headless activation smoke test: mocks the `vscode` module, requires the
// built dist/extension.js, and calls activate() -- catches bundling errors
// (missing imports, broken require() resolution) and command-registration
// regressions without needing a real VS Code window.
const Module = require('module');
const path = require('path');

class FakeEventEmitter {
  constructor() { this._listeners = []; this.event = (fn) => { this._listeners.push(fn); return { dispose() {} }; }; }
  fire(x) { this._listeners.forEach(fn => fn(x)); }
  dispose() {}
}

const registered = [];

const vscodeMock = {
  ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
  EventEmitter: FakeEventEmitter,
  FileDecoration: class FileDecoration { constructor(badge, tooltip, color) { this.badge = badge; this.tooltip = tooltip; this.color = color; } },
  ProgressLocation: { Window: 1, Notification: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { One: 1 },
  Uri: { file: (p) => ({ fsPath: p, toString: () => 'file://' + p }) },
  commands: {
    registerCommand: (id) => { registered.push(id); return { dispose() {} }; },
  },
  window: {
    createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, hide() {}, dispose() {} }),
    createWebviewPanel: () => ({
      webview: { html: '', onDidReceiveMessage: () => ({ dispose() {} }), postMessage: () => {} },
      onDidDispose: () => ({ dispose() {} }),
      reveal: () => {},
      dispose: () => {},
    }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    registerFileDecorationProvider: () => ({ dispose() {} }),
    showErrorMessage: async () => {},
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
    showSaveDialog: async () => null,
    showTextDocument: async () => {},
    withProgress: async (opts, task) => task({ report() {} }, { isCancellationRequested: false }),
  },
  workspace: {
    fs: { writeFile: async () => {} },
    getConfiguration: () => ({ get: (key, def) => def }),
    getWorkspaceFolder: () => undefined,
    onDidCreateFiles: () => ({ dispose() {} }),
    onDidDeleteFiles: () => ({ dispose() {} }),
    onDidRenameFiles: () => ({ dispose() {} }),
    onDidSaveTextDocument: () => ({ dispose() {} }),
    openTextDocument: async () => ({}),
    workspaceFolders: undefined,
  },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeMock;
  return origLoad.call(this, request, ...rest);
};

const distPath = path.resolve(__dirname, '..', 'dist', 'extension.js');
const ext = require(distPath);

if (typeof ext.activate !== 'function') throw new Error('activate() not exported from ' + distPath);

const fakeContext = { subscriptions: { push: () => {} }, globalState: { get: () => undefined, update: async () => {} } };

Promise.resolve(ext.activate(fakeContext)).then(() => {
  const expected = [
    'aiReadability.scan',
    'aiReadability.fix',
    'aiReadability.sessionReport',
    'aiReadability.distill',
    'aiReadability.changeSessionScope',
  ];
  const missing = expected.filter(c => !registered.includes(c));
  if (missing.length) throw new Error('Missing command registrations: ' + missing.join(', '));
  console.log('smoke test passed -- activate() ran, registered:', registered.join(', '));
  process.exit(0);
}).catch(err => {
  console.error('smoke test FAILED:', err);
  process.exit(1);
});
