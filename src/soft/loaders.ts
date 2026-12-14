/** Shared default WASM loaders so main-thread and Worker bundles deduplicate them. */
export const defaultHevcLoader = () => import('@yume-chan/libde265');
export const defaultAvcLoader = () => import('@yume-chan/h264bsd');
export const defaultOpenH264Loader = () => import('@enaium/openh264-kmp');
