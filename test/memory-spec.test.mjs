import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {startWasi, startWasiSync} from '../wasi.mjs';

test('fresh memory honours the supplied memory specification', async () => {
	const previousIsolation = globalThis.crossOriginIsolated;
	globalThis.crossOriginIsolated = true;

	try {
		const bytes = await readFile(new URL('../wasi.wasm', import.meta.url));
		const module = await WebAssembly.compile(bytes);
		const wasi = await startWasi({
			module,
			seedString: 'test',
			memorySpec: {initial: 8, maximum: 8, shared: true},
		});
		const memory = wasi.initObj().memory;

		assert.ok(memory instanceof WebAssembly.Memory);
		assert.throws(() => memory.grow(1), RangeError);
	} finally {
		if (previousIsolation === undefined) delete globalThis.crossOriginIsolated;
		else globalThis.crossOriginIsolated = previousIsolation;
	}
});

test('an explicitly fresh supplied memory initializes the WASI runtime', async () => {
	const bytes = await readFile(new URL('../wasi.wasm', import.meta.url));
	const module = await WebAssembly.compile(bytes);
	const memory = new WebAssembly.Memory({initial: 8, maximum: 8, shared: true});
	const wasi = await startWasi({
		module,
		seedString: 'test',
		memory,
		memorySpec: {initial: 8, maximum: 8, shared: true},
		initializeMemory: true,
	});

	wasi.loadFiles({'/probe.txt': new TextEncoder().encode('ok')});
	assert.equal(wasi.initObj().memory, memory);
	assert.equal('initializeMemory' in wasi.initObj(), false);
});

test('an oversized VFS resource fails before the unbound-memory error path', async () => {
	const bytes = await readFile(new URL('../wasi.wasm', import.meta.url));
	const module = await WebAssembly.compile(bytes);
	const memory = new WebAssembly.Memory({initial: 8, maximum: 8, shared: true});
	const wasi = await startWasi({
		module,
		seedString: 'test',
		memory,
		memorySpec: {initial: 8, maximum: 8, shared: true},
		initializeMemory: true,
	});

	assert.throws(() => wasi.loadFiles({'/large.bin': new Uint8Array(1024*1024)}),
		error => {
			assert.equal(error.name, 'RangeError');
			assert.match(error.message, /WASI VFS could not load \/large\.bin/);
			assert.doesNotMatch(error.message, /undefined|otherModuleMemory/);
			return true;
		});
});

test('an isolated rebinding owns a fresh initialized VFS memory', async () => {
	const previousIsolation = globalThis.crossOriginIsolated;
	globalThis.crossOriginIsolated = true;

	try {
		const bytes = await readFile(new URL('../wasi.wasm', import.meta.url));
		const module = await WebAssembly.compile(bytes);
		const root = await startWasi({
			module,
			seedString: 'test',
			memorySpec: {initial: 8, maximum: 32, shared: true},
		});
		const isolated = await root.copyForIsolatedRebinding();

		assert.notEqual(isolated.initObj().memory, root.initObj().memory);
		root.loadFiles({'/same.txt': new TextEncoder().encode('root')});
		isolated.loadFiles({'/same.txt': new TextEncoder().encode('isolated')});
	} finally {
		if (previousIsolation === undefined) delete globalThis.crossOriginIsolated;
		else globalThis.crossOriginIsolated = previousIsolation;
	}
});

test('synchronous startup and rebinding use the supplied compiled module', async () => {
	const previousIsolation = globalThis.crossOriginIsolated;
	globalThis.crossOriginIsolated = true;

	try {
		const bytes = await readFile(new URL('../wasi.wasm', import.meta.url));
		const module = await WebAssembly.compile(bytes);
		const root = startWasiSync({
			module,
			seedString: 'test',
			memorySpec: {initial: 8, maximum: 32, shared: true},
		});
		const rebound = root.copyForRebindingSync();
		const isolated = root.copyForIsolatedRebindingSync();

		assert.equal(rebound.initObj().memory, root.initObj().memory);
		assert.notEqual(isolated.initObj().memory, root.initObj().memory);
		root.loadFiles({'/root.txt': new TextEncoder().encode('root')});
		isolated.loadFiles({'/isolated.txt': new TextEncoder().encode('isolated')});
	} finally {
		if (previousIsolation === undefined) delete globalThis.crossOriginIsolated;
		else globalThis.crossOriginIsolated = previousIsolation;
	}
});
