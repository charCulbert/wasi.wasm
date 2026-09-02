function fillWasiFromInstance(instance, wasiImports) {
	// Collect WASI methods by matching `{group}__{method}` exports
	for (let name in instance.exports) {
		if (/^wasi32_/.test(name) && typeof instance.exports[name] == 'function') {
			let parts = name.split('__');
			if (parts.length == 2) {
				// Forward to the instance
				let groupName = parts[0].replace(/^wasi32_/, 'wasi_');
				let group = wasiImports[groupName];
				if (!group) group = wasiImports[groupName] = {};
				group[parts[1]] = instance.exports[name];
			}
		}
	}
}

const wasmPageBytes = 65536;

function vfsCapacityError(path, byteLength, maximumPages, cause) {
	let limit = Number.isInteger(maximumPages)
		? `${maximumPages*wasmPageBytes} byte memory ceiling`
		: "available WASI memory";
	let error = new RangeError(
		`WASI VFS could not load ${path} (${byteLength} bytes) within the ${limit}`);
	error.code = "memory-unavailable";
	error.stage = "resource memory";
	error.limitBytes = Number.isInteger(maximumPages)
		? maximumPages*wasmPageBytes : undefined;
	error.requiredBytes = byteLength;
	error.retryable = true;
	if (cause) error.cause = cause;
	return error;
}

// Similar to above, but with an extra layer of indirection so we can do it before it's instantiated
function fillWasiFromModuleExports(module, wasiImports) {
	let instance = {exports:{
		wasi32_snapshot_preview1__random_get(ptr, size) {
			let randomBuffer = new BigUint64Array(Math.ceil(size/8));
			for (let i = 0; i < randomBuffer.length; ++i) {
				randomBuffer[i] = wasiImports.env.getRandom64();
			}
			let bytes = new Uint8Array(wasiImports.env.memory.buffer);
			bytes.set(new Uint8Array(randomBuffer.buffer).subarray(0, size), ptr);
			return 0;
		}
	}};
	
	// Collect WASI methods by matching `{group}__{method}`
	WebAssembly.Module.exports(module).forEach(item => {
		let name = item.name;
		if (/^wasi32_/.test(name) && item.kind == 'function') {
			let parts = name.split('__');
			if (parts.length == 2) {
				instance.exports[name] = instance.exports[name] || function(...args) {
					console.error(`WASI: ${name} called before instance ready`, args);
					return -1; // usually an error code
				};

				// Forward to the instance
				let groupName = parts[0].replace(/^wasi32_/, 'wasi_');
				let group = wasiImports[groupName];
				if (!group) group = wasiImports[groupName] = {};
				group[parts[1]] = (...args) => instance.exports[name](...args);
			}
		}
	});
	return function setWasiInstance(v) {
		instance = v;
	};
}

class Wasi {
	// This config is a plain object with {module, ?memory}
	// The memory is only populated if it's sharable across threads *and* has already been initialised
	#config;
	#memory;
	#otherModuleMemory;
	#api;
	#hostBroker;
	#hostFds = new Map();
	#hostImportsBound = false;
	
	importObj = {};

	constructor(config, singleThreadMemory, synchronous = false) {
		config = Object.assign({}, config);
		let needsInit = !!config.initializeMemory;
		delete config.initializeMemory;
		this.#config = config;
		this.#memory = config.memory || singleThreadMemory;

		if (!this.#memory) {
			needsInit = true;
			this.#memory = new WebAssembly.Memory(config.memorySpec
				|| {initial: 8, maximum: 32768, shared: true});
			if (globalThis.crossOriginIsolated) config.memory = this.#memory;
		}
		
		// String as SHA256 pseudo-random source when we don't have `crypto`
		// We don't really care about performance here
		let seedString = config.seedString + Math.random();
		let shaCounter = 0;
		
		let wasiImplImports = {
			wasi: {
				'thread-spawn': threadArg => {throw Error("WASI can't spawn threads")}
			},
			env: {
				memory: this.#memory,
				hostFileRead: (fileId, offset, ptr, size) => {
					let total = 0;
					while (total < size) {
						let count = this.#brokerRequest(2, fileId,
							Number(offset) + total,
							Math.min(size - total, this.#hostBroker?.data.byteLength || 0));
						if (count < 0) return total || -1;
						new Uint8Array(this.#memory.buffer, ptr + total, count)
							.set(this.#hostBroker.data.subarray(0, count));
						total += count;
						if (!count) break;
					}
					return total;
				},
				memcpyToOther32: (otherP, wasiP, size) => {
					let otherA = new Uint8Array(this.#otherModuleMemory.buffer).subarray(otherP, otherP + size);
					let wasiA = new Uint8Array(this.#memory.buffer).subarray(wasiP, wasiP + size);
					otherA.set(wasiA);
				},
				memcpyFromOther32: (wasiP, otherP, size) => {
					let wasiA = new Uint8Array(this.#memory.buffer).subarray(wasiP, wasiP + size);
					let otherA = new Uint8Array(this.#otherModuleMemory.buffer).subarray(otherP, otherP + size);
					wasiA.set(otherA);
				},
				procExit() {
					debugger;
					throw new Error("Fatal error - but fully stopping is not supported");
				},
				stdoutLine: (wasiP, size) => {
					let bytes = new Uint8Array(this.#memory.buffer).subarray(wasiP, wasiP + size);
					let string = "";
					for (let i = 0; i < size; ++i) string += String.fromCharCode(bytes[i]);
					console.log(string);
				},
				stderrLine: (wasiP, size) => {
					let bytes = new Uint8Array(this.#memory.buffer).subarray(wasiP, wasiP + size);
					let string = "";
					for (let i = 0; i < size; ++i) string += String.fromCharCode(bytes[i]);
					console.error(string);
				},
				getRandom64() {
					if (typeof crypto == 'object') {
						return crypto.getRandomValues(new BigUint64Array(1))[0];
					}
					let v64 = 0n;
					sha256(++shaCounter + seedString).forEach(v32 => {
						v64 = v64*256n + BigInt(v32&0xFF);
					});
					return v64;
				},
				getClockResNs(clockId) {
					if (clockId == 0) {
						return 2000; // 2ms
					}
					return 0;
				},
				getClockMs(clockId) {
					return Date.now();
				},
			}
		};
		// Yes, we recursively pass its own WASI implementation back in, indirectly - it should ever actually *use* these though
		let setWasiInstance = fillWasiFromModuleExports(config.module, wasiImplImports);
		if (config.hostFiles?.length && config.hostBroker) {
			this.#hostBroker = {
				control: new Int32Array(config.hostBroker.control),
				data: new Uint8Array(config.hostBroker.data),
			};
		}

		let finish = instance => {
			if (needsInit) instance.exports._initialize();
			setWasiInstance(instance);
			fillWasiFromInstance(instance, this.importObj);
			this.#api = instance.exports;
			if (config.hostFiles?.length) this.loadHostFiles(config.hostFiles);
			return this;
		};
		this.ready = synchronous
			? finish(new WebAssembly.Instance(this.#config.module, wasiImplImports))
			: (async _ => finish(
				await WebAssembly.instantiate(this.#config.module, wasiImplImports)))();
	}

	#brokerRequest(operation, fileId, offset = 0, size = 0) {
		if (!this.#hostBroker) return -1;
		let control = this.#hostBroker.control;
		while (true) {
			let state = Atomics.load(control, 0);
			if (state === 0) break;
			Atomics.wait(control, 0, state);
		}
		Atomics.store(control, 1, operation);
		Atomics.store(control, 2, fileId);
		Atomics.store(control, 3, offset >>> 0);
		Atomics.store(control, 4, Math.floor(offset / 0x1_0000_0000));
		Atomics.store(control, 5, size);
		Atomics.store(control, 0, 1);
		Atomics.notify(control, 0);
		if (Atomics.wait(control, 0, 1, 30000) === "timed-out") return -1;
		let result = Atomics.load(control, 6);
		if (result < 0) {
			let length = Atomics.load(control, 5);
			console.error("WCLAP OPFS request failed:",
				new TextDecoder().decode(this.#hostBroker.data.subarray(0, length)));
		}
		Atomics.store(control, 0, 0);
		Atomics.notify(control, 0);
		return result;
	}
	
	initObj() {
		let result = Object.assign({
			shared: !!this.#config.memory
		}, this.#config);
		return result;
	}
	
	bindToOtherMemory(memory) {
		this.#otherModuleMemory = memory;
		if (this.#hostImportsBound || !this.#config.hostFiles?.length) return;
		this.#hostImportsBound = true;
		let wasi = this.importObj.wasi_snapshot_preview1;
		let pathOpen = wasi.path_open;
		let fdRead = wasi.fd_read;
		let fdSeek = wasi.fd_seek;
		let fdClose = wasi.fd_close;
		let findHostFile = path => {
			path = "/" + path.replace(/^\/+/, "");
			let resourceOffset = path.indexOf("/resources/");
			let resourcePath = resourceOffset < 0 ? null : path.slice(resourceOffset);
			return this.#config.hostFiles.find(file => file.path === path
				|| (resourcePath && file.path.endsWith(resourcePath)));
		};
		wasi.path_open = (...args) => {
			let pathBytes = Uint8Array.from(
				new Uint8Array(memory.buffer, args[2], args[3]));
			let result = pathOpen(...args);
			if (result !== 0) return result;
			let file = findHostFile(new TextDecoder().decode(pathBytes));
			if (file) {
				let fd = new DataView(memory.buffer).getUint32(args[8], true);
				if (this.#brokerRequest(1, file.id) < 0) {
					fdClose(fd);
					return 8;
				}
				this.#hostFds.set(fd, {file, position: 0});
			}
			return result;
		};
		wasi.fd_read = (fd, iovecs, iovecCount, bytesRead) => {
			let open = this.#hostFds.get(fd);
			if (!open) return fdRead(fd, iovecs, iovecCount, bytesRead);
			let view = new DataView(memory.buffer);
			let total = 0;
			for (let index = 0; index < iovecCount; ++index) {
				let iovec = iovecs + index * 8;
				let ptr = view.getUint32(iovec, true);
				let size = view.getUint32(iovec + 4, true);
				let copied = 0;
				while (copied < size) {
					let requested = Math.min(
						size - copied, this.#hostBroker.data.byteLength);
					let count = this.#brokerRequest(
						2, open.file.id, open.position, requested);
					if (count < 0) return 8;
					new Uint8Array(memory.buffer, ptr + copied, count)
						.set(this.#hostBroker.data.subarray(0, count));
					open.position += count;
					copied += count;
					total += count;
					if (count < requested) break;
				}
				if (copied < size) break;
			}
			view.setUint32(bytesRead, total, true);
			return 0;
		};
		wasi.fd_seek = (fd, offset, whence, newOffset) => {
			let open = this.#hostFds.get(fd);
			if (!open) return fdSeek(fd, offset, whence, newOffset);
			let base = whence === 0 ? 0 : whence === 1 ? open.position : open.file.size;
			let position = base + Number(offset);
			if (!Number.isSafeInteger(position) || position < 0) return 28;
			open.position = position;
			new DataView(memory.buffer).setBigUint64(newOffset, BigInt(position), true);
			return 0;
		};
		wasi.fd_close = fd => {
			let open = this.#hostFds.get(fd);
			if (open) this.#brokerRequest(3, open.file.id);
			this.#hostFds.delete(fd);
			return fdClose(fd);
		};
	}
	
	loadFiles(fileMap) {
		for (let key in fileMap) {
			let buffer = fileMap[key];
			if (ArrayBuffer.isView(buffer)) buffer = buffer.buffer;
			let maximumPages = this.#config.memorySpec?.maximum;
			let currentPages = this.#memory.buffer.byteLength/wasmPageBytes;
			let additionalPages = Math.max(0,
				Math.ceil(buffer.byteLength/wasmPageBytes) - 1);
			if (Number.isInteger(maximumPages)
				&& currentPages + additionalPages > maximumPages) {
				throw vfsCapacityError(key, buffer.byteLength, maximumPages);
			}

			try {
				let ptr = this.#api.vfs_setPath(key.length);
				let strBuffer = new Uint8Array(this.#memory.buffer, ptr, key.length);
				for (let i = 0; i < key.length; ++i) {
					strBuffer[i] = key.charCodeAt(i);
				}
				ptr = this.#api.vfs_createFile(buffer.byteLength);
				if (!ptr) throw Error("invalid path");
				let fileBuffer = new Uint8Array(this.#memory.buffer, ptr, buffer.byteLength);
				fileBuffer.set(new Uint8Array(buffer));
			} catch (error) {
				throw vfsCapacityError(key, buffer.byteLength, maximumPages, error);
			}
		}
	}

	loadHostFiles(files) {
		this.#config.hostFiles = files;
		for (let file of files) {
			let key = file.path;
			let ptr = this.#api.vfs_setPath(key.length);
			let bytes = new Uint8Array(this.#memory.buffer, ptr, key.length);
			for (let index = 0; index < key.length; ++index)
				bytes[index] = key.charCodeAt(index);
			if (!this.#api.vfs_createHostFile(BigInt(file.size), file.id))
				throw Error(`Invalid host file path: ${key}`);
		}
	}
	
	// Makes another instance, using the same memory (even if it's on the same thread)
	async copyForRebinding(overrides = {}) {
		return new Wasi(Object.assign({}, this.#config, overrides), this.#memory).ready;
	}

	copyForRebindingSync(overrides = {}) {
		return new Wasi(
			Object.assign({}, this.#config, overrides), this.#memory, true).ready;
	}

	async copyForIsolatedRebinding(memorySpec, overrides = {}) {
		let config = Object.assign(
			{}, this.#config, overrides, {initializeMemory: true});
		delete config.memory;
		if (memorySpec) config.memorySpec = memorySpec;
		return new Wasi(config).ready;
	}

	copyForIsolatedRebindingSync(memorySpec, overrides = {}) {
		let config = Object.assign(
			{}, this.#config, overrides, {initializeMemory: true});
		delete config.memory;
		if (memorySpec) config.memorySpec = memorySpec;
		return new Wasi(config, undefined, true).ready;
	}
}

// SHA256 used for pseudo-random values if `crypto` isn't available
// Used because I had it lying around, and it minifies well
function sha256(ascii) {
	function rightRotate(value, amount) {
		return (value>>>amount) | (value<<(32 - amount));
	};
	
	var mathPow = Math.pow;
	var maxWord = mathPow(2, 32);
	var lengthProperty = 'length';
	var i, j; // Used as a counter across the whole file
	var result = '';

	var words = [];
	var asciiBitLength = ascii[lengthProperty]*8;
	
	// Initial hash value: first 32 bits of the fractional parts of the square roots of the first 8 primes
	// (we actually calculate the first 64, but extra values are just ignored)
	var hash = sha256.h = sha256.h || [];
	// Round constants: first 32 bits of the fractional parts of the cube roots of the first 64 primes
	var k = sha256.k = sha256.k || [];
	var primeCounter = k[lengthProperty];

	var isComposite = {};
	for (var candidate = 2; primeCounter < 64; candidate++) {
		if (!isComposite[candidate]) {
			for (i = 0; i < 313; i += candidate) {
				isComposite[i] = candidate;
			}
			hash[primeCounter] = (mathPow(candidate, .5)*maxWord)|0;
			k[primeCounter++] = (mathPow(candidate, 1/3)*maxWord)|0;
		}
	}
	
	ascii += '\x80'; // Append '1' bit (plus zero padding)
	while (ascii[lengthProperty]%64 - 56) ascii += '\x00'; // More zero padding
	for (i = 0; i < ascii[lengthProperty]; i++) {
		j = ascii.charCodeAt(i);
		if (j>>8) return; // ASCII check: only accept characters in range 0-255
		words[i>>2] |= j << ((3 - i)%4)*8;
	}
	words[words[lengthProperty]] = ((asciiBitLength/maxWord)|0);
	words[words[lengthProperty]] = (asciiBitLength)
	
	// process each chunk
	for (j = 0; j < words[lengthProperty];) {
		var w = words.slice(j, j += 16); // The message is expanded into 64 words as part of the iteration
		var oldHash = hash;
		// This is now the "working hash", often labelled as variables a...g
		// (we have to truncate as well, otherwise extra entries at the end accumulate
		hash = hash.slice(0, 8);
		
		for (i = 0; i < 64; i++) {
			var i2 = i + j;
			// Expand the message into 64 words
			// Used below if 
			var w15 = w[i - 15], w2 = w[i - 2];

			// Iterate
			var a = hash[0], e = hash[4];
			var temp1 = hash[7]
				+ (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) // S1
				+ ((e&hash[5])^((~e)&hash[6])) // ch
				+ k[i]
				// Expand the message schedule if needed
				+ (w[i] = (i < 16) ? w[i] : (
						w[i - 16]
						+ (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15>>>3)) // s0
						+ w[i - 7]
						+ (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2>>>10)) // s1
					)|0
				);
			// This is only used once, so *could* be moved below, but it only saves 4 bytes and makes things unreadble
			var temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) // S0
				+ ((a&hash[1])^(a&hash[2])^(hash[1]&hash[2])); // maj
			
			hash = [(temp1 + temp2)|0].concat(hash); // We don't bother trimming off the extra ones, they're harmless as long as we're truncating when we do the slice()
			hash[4] = (hash[4] + temp1)|0;
		}
		
		for (i = 0; i < 8; i++) {
			hash[i] = (hash[i] + oldHash[i])|0;
		}
	}
	return hash.slice(0, 8);
};


export async function startWasi(initObj) {
	if (!initObj?.module) initObj = await getWasi(initObj);
	return new Wasi(initObj).ready;
}

export function startWasiSync(initObj) {
	if (!initObj?.module) throw Error("Synchronous WASI startup requires a compiled module");
	return new Wasi(initObj, undefined, true).ready;
}

let wasiModulePromise;
let fromBase64 = Uint8Array.fromBase64 || (b64 => {
	let binary = atob(b64);
	let array = new Uint8Array(binary.length);
	for (let i = 0; i < array.length; ++i) array[i] = binary.charCodeAt(i);
	return array;
});

export async function getWasi(initObj) {
	if (initObj?.module) return initObj;

	if (!wasiModulePromise) {
		// inline WASM start
		let wasmUrl = new URL("./wasi.wasm", import.meta.url).href;
		wasiModulePromise = WebAssembly.compileStreaming(fetch(wasmUrl));
		// inline WASM replace: wasiModulePromise = WebAssembly.compile(fromBase64(WASM_BASE64_STRING));
	}
	
	// Contexts which have `fetch()` almost certainly have `crypto`, but use a fallback anyway
	let seed = "seed" + Math.random();
	if (typeof crypto === 'object') {
		seed = Array.from(crypto.getRandomValues(new Uint32Array(8))).join(',');
	}
	return {module: await wasiModulePromise, seedString: seed};
}
