// Vite asset URL imports for WebAssembly modules (used by
// gridDecoder.ts; the zxing decoder follows the same pattern,
// 03 §3.2). If a global `vite/client` types reference is added to
// the project, this declaration can be removed.
declare module '*.wasm?url' {
  const url: string;
  export default url;
}
