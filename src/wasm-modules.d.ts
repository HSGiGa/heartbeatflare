// Wrangler bundles .wasm imports as precompiled WebAssembly.Module objects.
declare module '*.wasm' {
	const module: WebAssembly.Module;
	export default module;
}
