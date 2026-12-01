/**
 * Ambient declarations for the self-hosted zxing-wasm binaries.
 *
 * Both WASM assets are imported through Vite's `?url` handling so
 * they are emitted into `dist/assets/` and loaded from the app's own
 * origin — never from the library's default CDN (`03-receiver-design.md`
 * §3.2, `05-implementation-plan.md` R2). The project does not include
 * `vite/client` types globally, so the two exact specifiers are
 * declared here.
 */

declare module 'zxing-wasm/reader/zxing_reader.wasm?url' {
  const url: string;
  export default url;
}

declare module 'zxing-wasm/writer/zxing_writer.wasm?url' {
  const url: string;
  export default url;
}
