import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { MeshSequenceStore, MAX_MESH_SEQUENCE, LEGACY_MIGRATION_FLOOR, minimumSequenceFromEnvironment } from "../src/mesh-sequence.ts";

const root = path.resolve(import.meta.dirname, "..");
const moduleUrl = pathToFileURL(path.join(root, "src/mesh-sequence.ts")).href;
const networkId = "a".repeat(64);
function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amaran-sequence-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { stateFile: path.join(dir, "state.json"), networkId, sourceAddress: 1, minimumNext: 100, blockSize: 4, ...extra };
  return { options, open: () => new MeshSequenceStore(options),
    checkpoint: () => JSON.parse(fs.readFileSync(options.stateFile, "utf8")) };
}
function child(options, body) {
  const source = 'import { MeshSequenceStore } from ' + JSON.stringify(moduleUrl) + '; const store = new MeshSequenceStore(' + JSON.stringify(options) + '); ' + body;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source],
    { cwd: root, encoding: "utf8", timeout: 10000 });
}
test("migration floor exceeds all values from the old random initializer", () => {
  assert.equal(minimumSequenceFromEnvironment(""), LEGACY_MIGRATION_FLOOR);
  assert.equal(minimumSequenceFromEnvironment("1"), LEGACY_MIGRATION_FLOOR);
  assert.equal(minimumSequenceFromEnvironment("16001000"), 16001000);
  for (const bad of ["NaN", "-1", "1.5", "16777216", "16000000oops"]) {
    assert.throws(() => minimumSequenceFromEnvironment(bad));
  }
});
test("reserves durably before issuing a value and advances blocks", (t) => {
  const f = fixture(t); const s = f.open(); t.after(() => s.close());
  assert.equal(s.next(), 100); assert.equal(f.checkpoint().nextSequence, 104);
  assert.deepEqual([s.next(), s.next(), s.next(), s.next()], [101,102,103,104]);
  assert.equal(f.checkpoint().nextSequence,108);
});
test("restart skips the entire unused reservation", (t) => {
  const f=fixture(t); const a=f.open(); assert.equal(a.next(),100); a.close();
  const b=f.open(); t.after(()=>b.close()); assert.equal(b.next(),104);
});
test("a lower override cannot rewind existing state", (t) => {
  const f=fixture(t); const a=f.open(); a.next(); a.close();
  const b=new MeshSequenceStore({...f.options,minimumNext:1}); t.after(()=>b.close());
  assert.equal(b.next(),104);
});
test("two independent owners in the same process are excluded", (t) => {
  const f=fixture(t); const a=f.open(); t.after(()=>a.close());
  assert.throws(()=>f.open(), /sender|lock/);
  assert.equal(a.next(),100);
});
test("a competing process is excluded while the parent holds the lock", (t) => {
  const f=fixture(t); const a=f.open(); t.after(()=>a.close());
  const r=child(f.options,"store.next();");
  assert.notEqual(r.status,0); assert.match(r.stderr,/sender|lock/);
  assert.equal(a.next(),100);
});
test("SIGKILL releases the OS lock and the next owner skips consumed reservation", (t) => {
  const f=fixture(t);
  const r=child(f.options,'console.log(store.next()); process.kill(process.pid,"SIGKILL");');
  assert.equal(r.signal,"SIGKILL"); assert.equal(r.stdout.trim(),"100");
  const s=f.open(); t.after(()=>s.close()); assert.equal(s.next(),104);
});
test("corrupt and wrong-identity checkpoints fail closed", (t) => {
  const f=fixture(t); const s=f.open(); s.close();
  const original=f.checkpoint();
  for (const text of ["bad JSON",JSON.stringify({...original,networkId:"b".repeat(64)}),
    JSON.stringify({...original,nextSequence:-1}),JSON.stringify({...original,nextSequence:1.5})]) {
    fs.writeFileSync(f.options.stateFile,text);
    assert.throws(()=>f.open());
  }
});
test("missing checkpoint after initialization never bootstraps again", (t) => {
  const f=fixture(t); const s=f.open(); s.next(); s.close();
  fs.unlinkSync(f.options.stateFile); assert.throws(()=>f.open(),/missing after initialization/);
});
test("persistence failure before commit emits no value", (t) => {
  const f=fixture(t); const s=f.open(); t.after(()=>s.close());
  const persist=s.persist.bind(s); s.persist=()=>{throw new Error("simulated write failure");};
  assert.throws(()=>s.next(),/simulated/); assert.equal(f.checkpoint().nextSequence,100);
  s.persist=persist; assert.equal(s.next(),100);
});
test("failure after rename sacrifices the reservation rather than reusing it", (t) => {
  const f=fixture(t); const s=f.open();
  const sync=s.syncDirectory.bind(s); s.syncDirectory=()=>{throw new Error("simulated directory sync failure");};
  assert.throws(()=>s.next(),/simulated/); assert.equal(f.checkpoint().nextSequence,104);
  s.syncDirectory=sync; s.close();
  const b=f.open(); t.after(()=>b.close()); assert.equal(b.next(),104);
});
test("final valid sequence is usable once and never wraps", (t) => {
  const f=fixture(t,{minimumNext:MAX_MESH_SEQUENCE}); const s=f.open();
  assert.equal(s.next(),MAX_MESH_SEQUENCE);
  assert.equal(f.checkpoint().nextSequence,MAX_MESH_SEQUENCE+1);
  assert.throws(()=>s.next(),/exhausted/); s.close();
  const b=f.open(); t.after(()=>b.close()); assert.throws(()=>b.next(),/exhausted/);
});
test("closed owners cannot send after releasing ownership", (t) => {
  const f=fixture(t); const s=f.open(); s.close(); assert.throws(()=>s.next(),/closed/);
});

test("controller shares the allocator and invalidates the proxy on unexpected disconnect", async () => {
  const ts = (await import("typescript")).default;
  const crypto = await import("node:crypto");
  const issued = [];
  const code = ts.transpileModule(fs.readFileSync(path.join(root,"src/mesh-controller.ts"),"utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop:true },
  }).outputText;
  const counter = { next() { const n=100+issued.length; issued.push(n); return n; } };
  const noble = Object.assign(new EventEmitter(), { stopScanningAsync: async () => {} });
  const dataIn = { uuid: "2add", write() {} };
  const dataOut = Object.assign(new EventEmitter(), { uuid: "2ade", subscribeAsync: async () => {} });
  const peripheral = Object.assign(new EventEmitter(), {
    address: "mock",
    advertisement: { localName: "amaran" },
    connectAsync: async () => {},
    discoverSomeServicesAndCharacteristicsAsync: async () => ({ characteristics: [dataIn, dataOut] }),
    async disconnectAsync() { this.emit("disconnect"); },
  });
  const dependencies = {
    crypto,
    "@abandonware/noble": noble,
    "./telink.js": {},
    "./mesh-sequence.js": {
      MeshSequenceStore: class { constructor() { return counter; } },
      sequenceStatePath: () => "mock-state",
      minimumSequenceFromEnvironment: () => 16000000,
    },
  };
  const module = {exports:{}};
  new Function("require","module","exports","setTimeout","clearTimeout","console",code)(
    name => { if (!(name in dependencies)) throw new Error("Unexpected import: "+name); return dependencies[name]; },
    module,module.exports,callback=>{queueMicrotask(callback);return 0;},()=>{},{log(){},error(){},warn(){}},
  );
  let disconnects = 0;
  const controller=new module.exports.MeshController({
    netKey:"00".repeat(16),appKey:"11".repeat(16),relayHub:"mock",lights:[{key:"test",name:"Test",mac:"mock",address:4}],
  }, () => { disconnects++; });
  const connect = () => {
    const connecting = controller.connect();
    noble.emit("discover", peripheral);
    return connecting;
  };
  assert.equal(await connect(), true);
  await controller.setupProxyFilter();
  controller.ivIndex=1;
  await controller.send(4,0x26,Buffer.from([0]),3);
  controller.ivIndex=0;
  await controller.send(4,0x26,Buffer.from([0]),1);
  assert.deepEqual(issued,[100,101,102,103,104,105]);
  peripheral.emit("disconnect");
  assert.equal(disconnects, 1);
  await assert.rejects(controller.send(4, 0x26, Buffer.from([0]), 1), /Not connected/);
  assert.equal(await connect(), true);
  await controller.disconnect();
  assert.equal(disconnects, 1);
});


test("a rolled-back well-formed checkpoint fails closed at rollover", (t) => {
  const f=fixture(t); const s=f.open(); t.after(()=>s.close());
  const old=f.checkpoint();
  assert.deepEqual([s.next(),s.next(),s.next(),s.next()],[100,101,102,103]);
  fs.writeFileSync(f.options.stateFile,JSON.stringify(old));
  assert.throws(()=>s.next(),/moved backwards/);
});
test("directory-sync failure can recover in the same owner without reuse", (t) => {
  const f=fixture(t); const s=f.open(); t.after(()=>s.close());
  const sync=s.syncDirectory.bind(s);
  s.syncDirectory=()=>{throw new Error("simulated directory sync failure");};
  assert.throws(()=>s.next(),/simulated/);
  assert.equal(f.checkpoint().nextSequence,104);
  s.syncDirectory=sync;
  assert.equal(s.next(),104);
  assert.equal(f.checkpoint().nextSequence,108);
});
test("first-run nested state directories initialize successfully", (t) => {
  const f=fixture(t); const stateFile=path.join(path.dirname(f.options.stateFile),"nested","sequences","state.json");
  const s=new MeshSequenceStore({...f.options,stateFile}); t.after(()=>s.close());
  assert.equal(s.next(),100);
  assert.equal(JSON.parse(fs.readFileSync(stateFile,"utf8")).nextSequence,104);
});
