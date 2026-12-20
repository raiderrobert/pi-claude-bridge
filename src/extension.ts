import { createExtension } from "./registration.js";

export default createExtension(async () => (await import("./index.js")).runtime);
