const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// Compile a source file (path relative to src/) with its relative requires
// replaced by mocks, so unit tests never load prisma.js (startup SQL),
// Supabase, or provider SDKs. Unmocked relative modules resolve to {}.
function loadWithMocks(relPath, mocks = {}) {
  const filename = path.join(__dirname, '..', relPath);
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = module.paths;
  instance.require = (dep) => {
    if (dep in mocks) return mocks[dep];
    if (Module.isBuiltin(dep) || !dep.startsWith('.')) return require(dep);
    return {};
  };
  instance._compile(fs.readFileSync(filename, 'utf8'), filename);
  return instance.exports;
}

function mockResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    cookie() { return this; },
    redirect(url) { this.redirectUrl = new URL(url); return this; },
  };
}

module.exports = { loadWithMocks, mockResponse };
